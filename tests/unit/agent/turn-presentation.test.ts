import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { ChatModel } from '../../../src/agent/models/model.ts'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import { ToolRegistry } from '../../../src/agent/tools/tool-registry.ts'
import type { ChatMessage } from '../../../src/shared/chat.ts'
import {
  applyTurnProgress,
  buildConversationBlocks,
  createTurnLiveState,
  describeToolCall,
  extractProcessSteps,
  summarizeToolOutcome,
  type TurnProgressEvent,
} from '../../../src/shared/turn-steps.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

test('describeToolCall and summarizeToolOutcome produce concise, accurate step summaries', () => {
  const readCall = {
    id: 'call-read-1',
    name: 'read_file',
    arguments: JSON.stringify({ path: 'src/desktop/renderer/index.ts', startLine: 100, limit: 50 }),
  }
  const readStep = describeToolCall(readCall)
  assert.deepEqual(readStep, {
    id: 'call-read-1',
    kind: 'tool',
    label: '读取文件',
    detail: 'src/desktop/renderer/index.ts (L100+)',
    status: 'running',
  })
  const readDone = summarizeToolOutcome(
    readCall,
    'success',
    JSON.stringify({ status: 'success', result: { startLine: 100, endLine: 149, totalLines: 500, hasMore: true } }),
  )
  assert.deepEqual(readDone, { status: 'success', note: '第 100-149 行' })

  const mcpCall = {
    id: 'call-mcp-1',
    name: 'mcp_github_search',
    arguments: JSON.stringify({ query: 'renderConversation' }),
    mcp: { service: 'github', tool: 'search_code' },
  }
  assert.deepEqual(describeToolCall(mcpCall), {
    id: 'call-mcp-1',
    kind: 'tool',
    label: 'MCP · github',
    detail: 'search_code · renderConversation',
    status: 'running',
  })

  const writeCall = {
    id: 'call-write-1',
    name: 'write_file',
    arguments: JSON.stringify({ path: 'src/new.ts', content: 'a\nb\n' }),
  }
  const writeDone = summarizeToolOutcome(
    writeCall,
    'success',
    JSON.stringify({ status: 'success', result: { path: 'src/new.ts', created: true, lines: 2 } }),
  )
  assert.deepEqual(writeDone, { status: 'success', label: '创建文件', note: '2 行' })

  const deniedDone = summarizeToolOutcome(
    writeCall,
    'denied',
    JSON.stringify({ status: 'denied', error: '工具调用未获批准。' }),
    { mode: 'human_in_loop', decision: 'human_denied', reason: '涉及敏感配置' },
  )
  assert.deepEqual(deniedDone, { status: 'denied', note: '已拒绝（涉及敏感配置）' })

  const malformed = describeToolCall({ id: 'bad-json', name: 'search_files', arguments: '{not-json' })
  assert.equal(malformed.label, '搜索文件内容')
  assert.equal(malformed.status, 'running')
})

test('buildConversationBlocks collapses intermediate tool messages into compact traces while keeping message IDs', () => {
  const base = { sessionId: 's1', createdAt: 1 }
  const history: ChatMessage[] = [
    { ...base, id: 'm-user-1', role: 'user', text: '帮我看下代码结构' },
    {
      ...base,
      id: 'm-tc-1',
      role: 'tool_calls',
      text: '我先查看目录和文件',
      data: {
        calls: [
          { id: 'c1', name: 'project_tree', arguments: JSON.stringify({ path: 'src' }) },
          { id: 'c2', name: 'read_file', arguments: JSON.stringify({ path: 'src/app.ts' }) },
        ],
      },
    },
    {
      ...base,
      id: 'm-tool-1',
      role: 'tool',
      text: JSON.stringify({ status: 'success', result: { shownEntries: 12 } }),
      data: { callId: 'c1', status: 'success' },
    },
    {
      ...base,
      id: 'm-tool-2',
      role: 'tool',
      text: JSON.stringify({ status: 'error', error: '找不到文件\n详细堆栈' }),
      data: { callId: 'c2', status: 'error' },
    },
    { ...base, id: 'm-asst-1', role: 'assistant', text: '这是项目结构说明。' },
    {
      ...base,
      id: 'm-bg-1',
      role: 'agent_event',
      text: JSON.stringify({ text: '后台审查完成\n详情内容', mcpIssues: [] }),
      data: { agentId: 'agent-uuid-1234', eventId: 'evt-1', status: 'completed' },
    },
    { ...base, id: 'm-user-2', role: 'user', text: '谢谢' },
    { ...base, id: 'm-asst-2', role: 'assistant', text: '不客气！' },
  ]

  const blocks = buildConversationBlocks(history)
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ['message', 'process', 'message', 'agent_notice', 'message', 'message'],
  )

  const processBlock = blocks[1]
  assert.equal(processBlock.kind, 'process')
  assert.equal(processBlock.completed, true)
  assert.equal(processBlock.issueCount, 1)
  assert.equal(processBlock.summary, '梳理目录结构、读取文件')
  assert.deepEqual(processBlock.messageIds, ['m-tc-1', 'm-tool-1', 'm-tool-2'])
  assert.deepEqual(
    processBlock.steps.map(({ label, detail, status, note, messageIds }) => ({ label, detail, status, note, messageIds })),
    [
      { label: '梳理目录结构', detail: 'src', status: 'success', note: '12 项', messageIds: ['m-tc-1', 'm-tool-1'] },
      { label: '读取文件', detail: 'src/app.ts', status: 'error', note: '找不到文件', messageIds: ['m-tool-2'] },
    ],
  )

  const noticeBlock = blocks[3]
  assert.equal(noticeBlock.kind, 'agent_notice')
  assert.equal(noticeBlock.messageId, 'm-bg-1')
  assert.equal(noticeBlock.label, '后台子任务已完成')
  assert.equal(noticeBlock.preview, '后台审查完成')
  assert.equal(noticeBlock.detail, '后台审查完成\n详情内容')
})

test('buildConversationBlocks hides retry tail steps when seeded into the live streaming screen', () => {
  const base = { sessionId: 's1', createdAt: 1 }
  const history: ChatMessage[] = [
    { ...base, id: 'u1', role: 'user', text: '查一下记录' },
    {
      ...base,
      id: 'tc1',
      role: 'tool_calls',
      text: '',
      data: { calls: [{ id: 'c1', name: 'search_session_messages', arguments: JSON.stringify({ query: 'foo' }) }] },
    },
    {
      ...base,
      id: 't1',
      role: 'tool',
      text: JSON.stringify({ status: 'success', result: { matches: [{ id: 'x' }] } }),
      data: { callId: 'c1', status: 'success' },
    },
  ]

  const seed = extractProcessSteps(history.slice(1))
  assert.equal(seed.length, 1)
  assert.equal(seed[0].status, 'success')
  assert.equal(seed[0].note, '1 条匹配')

  const blocks = buildConversationBlocks(history, { hideTailAfterMessageId: 'u1' })
  assert.deepEqual(blocks.map((block) => block.kind), ['message'])
})

test('AgentRuntime emits live turn progress events accurately through tool rounds and final response', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sessions = new Sessions(new SessionStore(db))
  const runtime = new AgentRuntime(sessions, new ToolRegistry())

  const events: TurnProgressEvent[] = []
  let live = createTurnLiveState()
  const model: ChatModel = {
    async reply(messages, options) {
      if (!messages.some(({ role }) => role === 'tool')) {
        options?.onActivity?.('reasoning')
        options?.onActivity?.('tool_calls')
        return {
          text: '正在检索历史消息',
          calls: [{
            id: 'call-search',
            name: 'search_session_messages',
            arguments: JSON.stringify({ query: '关键词' }),
          }],
        }
      }
      options?.onText?.('最终')
      options?.onText?.('回复')
      return '最终回复'
    },
  }

  const result = await runtime.send(
    { sessionId: null, projectPath: null, text: '帮我检索关键词' },
    model,
    {
      onText() {},
      onProgress(event) {
        events.push(event)
        live = applyTurnProgress(live, event)
      },
    },
  )

  assert.equal(result.error, null)
  assert.equal(result.conversation?.messages.at(-1)?.text, '最终回复')

  assert.deepEqual(
    events.map((event) => event.type === 'phase' ? `phase:${event.phase}` : `${event.type}:${event.type === 'step_start' ? event.step.label : event.status}`),
    [
      'phase:preparing',
      'phase:thinking',
      'phase:reasoning',
      'phase:planning_tools',
      'phase:executing_tools',
      'step_start:检索会话记录',
      'step_finish:success',
      'phase:thinking',
      'phase:responding',
    ],
  )
  assert.equal(live.phase, 'responding')
  assert.equal(live.steps.length, 1)
  assert.equal(live.steps[0].status, 'success')
  assert.equal(live.steps[0].detail, '“关键词”')
  assert.equal(live.steps[0].note, '0 条匹配')
})

test('AgentRuntime marks in-flight steps as cancelled when a turn is stopped', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sessions = new Sessions(new SessionStore(db))
  const tools = new ToolRegistry()
  const started = Promise.withResolvers<void>()
  tools.register({
    definition: {
      name: 'slow_tool',
      description: 'slow',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
    label: '慢速工具',
    permission: 'allow',
    async run(_args, { signal }) {
      started.resolve()
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return { ok: true }
    },
  })
  const runtime = new AgentRuntime(sessions, tools)
  const controller = new AbortController()
  let live = createTurnLiveState()
  const model: ChatModel = {
    async reply() {
      return { text: '', calls: [{ id: 'slow-1', name: 'slow_tool', arguments: '{}' }] }
    },
  }

  const pending = runtime.send(
    { sessionId: null, projectPath: null, text: '执行慢速步骤' },
    model,
    {
      signal: controller.signal,
      onProgress(event) {
        live = applyTurnProgress(live, event)
      },
    },
  )
  await started.promise
  assert.equal(live.steps.length, 1)
  assert.equal(live.steps[0].status, 'running')

  controller.abort()
  const result = await pending
  assert.equal(result.cancelled, true)
  assert.equal(live.steps[0].status, 'cancelled')
  assert.equal(live.steps[0].note, '已停止')
})
