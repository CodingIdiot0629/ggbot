import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { outputReserve, tokenEstimate } from '../../../src/agent/context/budget.ts'
import { computeContextBreakdown, toggleCheckpointFold } from '../../../src/agent/context/context-stats.ts'
import { emptyCheckpoint, toolReference } from '../../../src/agent/context/history.ts'
import { createChatCompletionsModel } from '../../../src/agent/models/chat-completions.ts'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import { ToolRegistry } from '../../../src/agent/tools/tool-registry.ts'
import type { ChatMessage } from '../../../src/shared/chat.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

test('computeContextBreakdown splits segments accurately and sums to totalEstimated', () => {
  const bigOutput = JSON.stringify({ status: 'success', result: { text: 'alpha beta gamma '.repeat(400) } })
  const messages: ChatMessage[] = [
    { id: 'm1', sessionId: 's1', role: 'user', text: '旧问题', createdAt: 1 },
    { id: 'm2', sessionId: 's1', role: 'assistant', text: '旧回答', createdAt: 2 },
    { id: 'm3', sessionId: 's1', role: 'user', text: '帮我读一个很长的文件', createdAt: 3 },
    {
      id: 'm4',
      sessionId: 's1',
      role: 'tool_calls',
      text: '',
      createdAt: 4,
      data: { calls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' }] },
    },
    {
      id: 'm5',
      sessionId: 's1',
      role: 'tool',
      text: bigOutput,
      createdAt: 5,
      data: { callId: 'c1', status: 'success' },
    },
    { id: 'm6', sessionId: 's1', role: 'assistant', text: '我已经读完了文件。', createdAt: 6 },
  ]

  const checkpoint = {
    ...emptyCheckpoint(),
    summaries: [{ firstId: 'm1', lastId: 'm2', text: '旧轮次摘要内容', sourceIds: ['m1'] }],
    state: [{ kind: 'goal' as const, text: '分析项目文档', sourceIds: ['m1'] }],
    compressions: 1,
    cachedTokens: 512,
  }

  const tools = [
    { name: 'read_file', description: 'Read a file from workspace', parameters: { type: 'object', properties: {} } },
  ]
  const skills = new Map([
    ['sk1', { id: 'sk1', name: '代码审查', description: '检查代码质量', source: 'library' as const, root: '/tmp/sk1' }],
  ])

  const breakdown = computeContextBreakdown({
    sessionId: 's1',
    modelRef: 'ref-1',
    modelName: 'TestModel',
    contextWindow: 32_768,
    messages,
    checkpoint,
    tools,
    workspacePath: '/workspace/demo',
    skills,
  })

  assert.equal(breakdown.contextWindow, 32_768)
  assert.equal(breakdown.outputReserve, outputReserve(32_768))
  assert.equal(breakdown.usableBudget, 32_768 - outputReserve(32_768))
  assert.equal(breakdown.cachedTokens, 512)
  assert.equal(breakdown.compressions, 1)

  const byKey = new Map(breakdown.segments.map((seg) => [seg.key, seg]))
  assert.equal(breakdown.segments.length, 6)
  assert.ok(byKey.get('system')!.tokens > 32)
  assert.ok(byKey.get('tools')!.tokens > 0)
  assert.ok(byKey.get('skills')!.tokens > 0)
  assert.ok(byKey.get('summary')!.tokens > 0)
  assert.ok(byKey.get('messages')!.tokens > 0)
  assert.ok(byKey.get('toolResults')!.tokens > tokenEstimate(bigOutput))

  const segmentSum = breakdown.segments.reduce((sum, seg) => sum + seg.tokens, 0)
  assert.equal(breakdown.totalEstimated, segmentSum)

  // Foldable item for m5 should be present and unfolded
  assert.equal(breakdown.foldableItems.length, 1)
  const item = breakdown.foldableItems[0]
  assert.equal(item.messageId, 'm5')
  assert.equal(item.toolName, 'read_file')
  assert.equal(item.folded, false)
  assert.equal(item.originalTokens, tokenEstimate(bigOutput))
  assert.equal(item.estimatedTokens, item.originalTokens)
  assert.ok(item.savingsTokens > 500)

  // Manually folding m5 shrinks toolResults & totalEstimated significantly
  const foldedCheckpoint = toggleCheckpointFold(checkpoint, 'm5', true)
  const afterFold = computeContextBreakdown({
    sessionId: 's1',
    modelRef: 'ref-1',
    modelName: 'TestModel',
    contextWindow: 32_768,
    messages,
    checkpoint: foldedCheckpoint,
    tools,
    workspacePath: '/workspace/demo',
    skills,
  })

  const afterByKey = new Map(afterFold.segments.map((seg) => [seg.key, seg]))
  assert.equal(afterFold.foldableItems[0].folded, true)
  assert.equal(afterFold.foldableItems[0].estimatedTokens, tokenEstimate(toolReference(messages[4] as Extract<ChatMessage, { role: 'tool' }>, 'read_file')))
  assert.ok(afterByKey.get('toolResults')!.tokens < byKey.get('toolResults')!.tokens - 500)
  assert.ok(afterFold.totalEstimated < breakdown.totalEstimated - 500)

  // Unfolding restores the exact previous estimate
  const unfoldedCheckpoint = toggleCheckpointFold(foldedCheckpoint, 'm5', false)
  const afterUnfold = computeContextBreakdown({
    sessionId: 's1',
    modelRef: 'ref-1',
    modelName: 'TestModel',
    contextWindow: 32_768,
    messages,
    checkpoint: unfoldedCheckpoint,
    tools,
    workspacePath: '/workspace/demo',
    skills,
  })
  assert.equal(afterUnfold.totalEstimated, breakdown.totalEstimated)
  assert.equal(afterUnfold.foldableItems[0].folded, false)
})

test('AgentRuntime.toggleSessionContextFold persists checkpoint.folded without mutating messages and affects subsequent turns', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const registry = new ToolRegistry()
  const hugePayload = 'LINE_OF_TOOL_OUTPUT_'.repeat(300)
  registry.register({
    definition: {
      name: 'dump_log',
      description: 'Return a long log',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
    label: '读取日志',
    permission: 'allow',
    run: async () => hugePayload,
  })
  const runtime = new AgentRuntime(sessions, registry)

  const seenBodies: Array<{ messages: Array<{ role: string; content: string | null }> }> = []
  let callIndex = 0
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as { messages: Array<{ role: string; content: string | null }> }
    seenBodies.push(body)
    callIndex++
    if (callIndex === 1) {
      return Response.json({
        choices: [{
          message: {
            tool_calls: [{ id: 'call_log', type: 'function', function: { name: 'dump_log', arguments: '{}' } }],
          },
        }],
      })
    }
    return Response.json({ choices: [{ message: { content: '完成第 ' + callIndex + ' 次回复' } }] })
  })

  const model = createChatCompletionsModel({
    baseUrl: 'https://context-fold.invalid/v1',
    modelId: 'demo',
    apiKey: null,
    contextWindow: 32_768,
  })

  const first = await runtime.send({ sessionId: null, projectPath: null, text: '读取日志' }, model)
  assert.equal(first.error, null)
  const sessionId = first.conversation!.id
  const toolMsg = first.conversation!.messages.find((m) => m.role === 'tool')!
  assert.ok(toolMsg.text.includes('LINE_OF_TOOL_OUTPUT_'))

  const initialBreakdown = await runtime.inspectSessionContext({
    sessionId,
    modelRef: 'ref',
    modelName: 'demo',
    contextWindow: 32_768,
  })
  assert.equal(initialBreakdown.foldableItems[0].messageId, toolMsg.id)
  assert.equal(initialBreakdown.foldableItems[0].folded, false)

  // Fold the tool output
  const foldedBreakdown = await runtime.toggleSessionContextFold(sessionId, toolMsg.id, true, {
    modelRef: 'ref',
    modelName: 'demo',
    contextWindow: 32_768,
  })
  assert.ok(foldedBreakdown)
  assert.equal(foldedBreakdown.foldableItems[0].folded, true)
  assert.ok(foldedBreakdown.totalEstimated < initialBreakdown.totalEstimated - 500)

  // Original raw message in SQLite messages table MUST remain completely intact
  const savedMsg = store.getMessage(toolMsg.id, sessionId)
  assert.equal(savedMsg?.text, toolMsg.text)

  // Next turn sends folded reference instead of hugePayload
  await runtime.send({ sessionId, projectPath: null, text: '继续下一步' }, model)
  const sentWithFold = seenBodies.at(-1)!.messages.find((m) => m.role === 'tool')
  assert.ok(sentWithFold)
  assert.ok(!sentWithFold.content!.includes('LINE_OF_TOOL_OUTPUT_'))
  assert.ok(sentWithFold.content!.includes(toolMsg.id))

  // Unfold and verify full output is sent again and toolResults tokens return to initial value
  const unfoldedBreakdown = await runtime.toggleSessionContextFold(sessionId, toolMsg.id, false, {
    modelRef: 'ref',
    modelName: 'demo',
    contextWindow: 32_768,
  })
  assert.ok(unfoldedBreakdown)
  assert.equal(unfoldedBreakdown.foldableItems[0].folded, false)
  const initialToolTokens = initialBreakdown.segments.find((s) => s.key === 'toolResults')!.tokens
  const unfoldedToolTokens = unfoldedBreakdown.segments.find((s) => s.key === 'toolResults')!.tokens
  assert.equal(unfoldedToolTokens, initialToolTokens)
  assert.ok(unfoldedBreakdown.totalEstimated > foldedBreakdown.totalEstimated + 500)

  await runtime.send({ sessionId, projectPath: null, text: '再看一次完整日志' }, model)
  const sentAfterUnfold = seenBodies.at(-1)!.messages.find((m) => m.role === 'tool')
  assert.ok(sentAfterUnfold?.content!.includes('LINE_OF_TOOL_OUTPUT_'))
})

test('computeContextBreakdown in collaboration mode uses Architect window baseline, strips historical tool outputs, and reports dual-role budgets', () => {
  const bigToolOutput = JSON.stringify({ status: 'success', result: { text: 'huge tool payload '.repeat(500) } })
  const messages: ChatMessage[] = [
    { id: 'u1', sessionId: 's-collab', role: 'user', text: '重构登录模块', createdAt: 1 },
    {
      id: 'tc1',
      sessionId: 's-collab',
      role: 'tool_calls',
      text: '',
      createdAt: 2,
      data: { calls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"auth.ts"}' }] },
    },
    {
      id: 'tr1',
      sessionId: 's-collab',
      role: 'tool',
      text: bigToolOutput,
      createdAt: 3,
      data: { callId: 'c1', status: 'success' },
    },
    { id: 'a1', sessionId: 's-collab', role: 'assistant', text: '### 架构师规划\n已完成规划与修改。', createdAt: 4 },
  ]

  const tools = [
    { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } },
    { name: 'edit_file', description: 'Edit file', parameters: { type: 'object', properties: {} } },
    { name: 'Agent', description: 'Spawn subagent', parameters: { type: 'object', properties: {} } },
  ]

  const normal = computeContextBreakdown({
    sessionId: 's-collab',
    modelRef: 'main-ref',
    modelName: 'Main-64k',
    contextWindow: 65_536,
    messages,
    checkpoint: emptyCheckpoint(),
    tools,
    workspacePath: '/workspace/app',
  })

  const collab = computeContextBreakdown({
    sessionId: 's-collab',
    modelRef: 'main-ref',
    modelName: 'Main-64k',
    contextWindow: 65_536,
    messages,
    checkpoint: emptyCheckpoint(),
    tools,
    workspacePath: '/workspace/app',
    collaboration: {
      architect: { modelRef: 'arch-ref', modelName: 'Claude-200k', contextWindow: 200_000 },
      editor: { modelRef: 'edit-ref', modelName: 'Coder-32k', contextWindow: 32_768 },
    },
  })

  // Primary bar reflects Architect's 200k window (not main 64k and not min 32k)
  assert.equal(collab.contextWindow, 200_000)
  assert.equal(collab.modelRef, 'arch-ref')
  assert.equal(collab.modelName, 'Claude-200k')
  assert.ok(collab.collaboration)
  assert.equal(collab.collaboration.sameModel, false)
  assert.equal(collab.collaboration.architect.usableBudget, 200_000 - outputReserve(200_000))
  assert.equal(collab.collaboration.editor.usableBudget, 32_768 - outputReserve(32_768))

  // Historical tool outputs are auto-stripped from cross-turn memory in collaboration mode
  const collabToolSeg = collab.segments.find((s) => s.key === 'toolResults')!
  assert.equal(collabToolSeg.tokens, 0)
  assert.ok(collab.collaboration.autoStrippedToolTokens > 1000)
  assert.ok(collab.totalEstimated < normal.totalEstimated - 1000)

  // Tools segment only counts Architect's read-only toolset (1 tool: read_file; excludes edit_file & Agent)
  const normalToolsSeg = normal.segments.find((s) => s.key === 'tools')!
  const collabToolsSeg = collab.segments.find((s) => s.key === 'tools')!
  assert.ok(collabToolsSeg.tokens < normalToolsSeg.tokens)
  assert.match(collabToolsSeg.note ?? '', /架构只读 1 个 · 执笔阶段 2 个/)
})
