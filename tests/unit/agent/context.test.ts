import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { ChatMessage } from '../../../src/shared/chat.ts'
import { emptyCheckpoint, previewResult, splitTurns, toolReference } from '../../../src/agent/context/history.ts'
import { writeSummary } from '../../../src/agent/context/summary.ts'
import { restoreFork, TurnContext } from '../../../src/agent/context/turn-context.ts'
import { outputReserve, recentAllowance, tokenEstimate } from '../../../src/agent/context/budget.ts'
import { createChatCompletionsModel } from '../../../src/agent/models/chat-completions.ts'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import { ToolRegistry } from '../../../src/agent/tools/tool-registry.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

interface Message {
  role: string
  content: string
  tool_call_id?: string
  tool_calls?: { id: string }[]
}

const response = (content: string, cachedTokens = 0) => Response.json({
  choices: [{ message: { content } }],
  usage: { prompt_tokens_details: { cached_tokens: cachedTokens } },
})

const toolResponse = (...calls: [id: string, name: string, args: object][]) => Response.json({
  choices: [{ message: { tool_calls: calls.map(([id, name, args]) => ({
    id, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) } }],
})

function assertPaired(messages: readonly Message[]) {
  const flattenedIds = messages.flatMap((message) => message.tool_calls?.map(({ id }) => id) ?? [])
  assert.deepEqual(messages.filter(({ role }) => role === 'tool').map(({ tool_call_id }) => tool_call_id), flattenedIds)
  for (const [index, message] of messages.entries()) {
    if (!message.tool_calls) continue
    assert.deepEqual(messages.slice(index + 1, index + 1 + message.tool_calls.length)
      .map(({ tool_call_id }) => tool_call_id), message.tool_calls.map(({ id }) => id))
  }
}

function assertWireBudget(body: { messages: Message[]; tools?: unknown; max_tokens?: number; max_completion_tokens?: number }, window: number) {
  assert.equal(body.max_tokens, undefined)
  assert.equal(body.max_completion_tokens, undefined)
  const input = 32 + (body.tools ? tokenEstimate(body.tools) : 0) + body.messages.reduce(
    (total, { content, ...fields }) => total + 8 + tokenEstimate(content ?? '') + tokenEstimate(fields), 0,
  )
  assert.ok(input + outputReserve(window) <= window)
}

test('repeated compression and a smaller model preserve corrections and exact source retrieval', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sessions = new Sessions(new SessionStore(db))
  let runtime = new AgentRuntime(sessions)
  const original = '最初拍板：发布标记涂成琥珀色。'
  const correction = '更正：发布标记采用靛蓝色。'
  const large = 8200
  const small = 4300
  let lookupId = ''
  let quote = ''
  let smallRequests = 0
  let lastPayload: Message[] = []

  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(init.body as string)
    const messages: Message[] = body.messages
    assertWireBudget(body, body.model === 'small' ? small : large)
    const turns = messages.filter(({ role }) => role !== 'system' && role !== 'tool')
    assert.equal(turns[0].role, 'user')
    assert.ok(!messages.some((message, index) => message.role === 'assistant' && messages[index - 1]?.role === 'assistant'))
    lastPayload = messages
    assertPaired(messages)
    if (body.model === 'small') smallRequests++

    if (!body.tools) {
      const { records, state } = JSON.parse(messages.at(-1)!.content)
      assert.ok(!records.some(({ text }: { text: string }) => text === '现在用哪个值？'))
      const latest = records.findLast((record: { role?: string; text: string }) =>
        record.role === 'user' && [original, correction].includes(record.text))
      const record = latest ? [{ kind: 'decision', text: latest.text, sourceIds: [latest.id] }] : state
      return response(JSON.stringify({ summary: '对话已归档。', sourceIds: latest ? [latest.id] : [], state: record }))
    }

    const current = messages.findLast(({ role }) => role === 'user')!.content.split('\n\n').at(-1)
    if (current === '现在用哪个值？') {
      const state = messages.find(({ content }) => content?.includes('会话状态（'))
      assert.ok(state?.content.includes(correction), state?.content)
      assert.ok(!state?.content.includes(original))
      return response('靛蓝色', 128)
    }
    if (current === '当初原话是什么？') {
      const last = messages.at(-1)!
      if (last.tool_call_id?.startsWith('get')) {
        const cite = JSON.parse(last.content).result
        quote += cite.text
        if (cite.nextOffset !== undefined) {
          return toolResponse(['get-' + cite.nextOffset, 'get_session_message',
            { messageId: cite.id, offset: String(cite.nextOffset) }])
        }
        assert.equal(quote, original)
        return response(quote)
      }
      if (last.tool_call_id === 'search') {
        const found = JSON.parse(last.content)
        const id = found.result?.matches.find(({ role }: { role: string }) => role === 'user')?.id ?? found.sourceIds?.[0]
        assert.equal(id, lookupId)
        return toolResponse(['get', 'get_session_message', { messageId: id }])
      }
      assert.ok(!messages.some(({ content }) => content === original))
      return toolResponse(['search', 'search_session_messages', { query: '琥珀色' }])
    }
    if (current === '下一个任务') {
      assert.ok(!messages.some(({ role, content }) => role === 'tool' && content.includes(original)))
      const archived = messages.find(({ tool_call_id }) => tool_call_id === 'get')
      assert.equal(JSON.parse(archived!.content).sourceIds[0], lookupId)
    }
    return response('收到。')
  })

  const model = (modelId: string, contextWindow: number) => createChatCompletionsModel({
    apiKey: null, baseUrl: 'https://context.invalid', modelId, contextWindow,
  })
  let sessionId: string | null = null
  const send = async (text: string, window = large) => {
    const result = await runtime.send({ sessionId, projectPath: null, text }, model(window === small ? 'small' : 'large', window), {
      requestApproval: async () => true,
    })
    assert.equal(result.error, null, result.error ? JSON.stringify(lastPayload).slice(0, 1800) : undefined)
    sessionId = result.conversation!.id
    return result.conversation!
  }

  lookupId = (await send(original)).messages[0].id
  await send(correction)
  for (let i = 0; i < 24; i++) await send('补充背景 ' + i + ' ' + 'context_'.repeat(410))
  const before = sessions.getContext(sessionId!)!
  assert.ok(before.compressions >= 2)
  runtime = new AgentRuntime(new Sessions(new SessionStore(db)))
  assert.equal((await send('现在用哪个值？', small)).messages.at(-1)?.text, '靛蓝色')
  assert.equal(sessions.getContext(sessionId!)?.cachedTokens, 128)
  assert.equal((await send('当初原话是什么？', small)).messages.at(-1)?.text, original)
  assert.equal(sessions.getMessage(lookupId)?.text, original)
  await send('下一个任务', small)
  assert.ok(smallRequests >= 5)
})

test('oversized tool results are previewed, folded and retrievable in ordered pages', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sessions = new Sessions(new SessionStore(db))
  const tools = new ToolRegistry()
  const raw = '内容'.repeat(9000) + '"\\\n😀末段'
  tools.register({
    definition: { name: 'big', description: '读取样本', parameters: {
      type: 'object', properties: {}, required: [], additionalProperties: false,
    } },
    label: '读取样本', permission: 'allow', async run() { return raw },
  })
  const runtime = new AgentRuntime(sessions, tools)
  const window = 8500
  let reference = ''
  let firstRequest: Message[] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(init.body as string)
    const messages: Message[] = body.messages
    assertWireBudget(body, window)
    assertPaired(messages)
    const last = messages.at(-1)!
    if (last.content === '读取样本') return toolResponse(['big-1', 'big', {}], ['big-2', 'big', {}])
    if (last.tool_call_id === 'big-3') {
      assert.deepEqual(messages.slice(0, firstRequest.length), firstRequest)
      return response('读取完成')
    }
    if (last.tool_call_id === 'big-2') {
      const preview = JSON.parse(messages.at(-2)!.content)
      assert.ok(preview.preview.length < 1000)
      assert.ok(preview.preview.length > 0)
      assert.equal(preview.status, 'success')
      reference = preview.messageId
      firstRequest = messages
      return toolResponse(['big-3', 'big', {}])
    }
    if (last.content === '读取末段') {
      assert.deepEqual(messages[0], firstRequest[0])
      assert.deepEqual(messages.slice(1, 3), firstRequest.slice(1, 3))
      const short = JSON.parse(messages.find(({ tool_call_id }) => tool_call_id === 'big-1')!.content)
      assert.deepEqual(short, { status: 'success', messageId: reference })
      const offset = Array.from(raw.slice(0, raw.indexOf('末段'))).length
      return toolResponse(['page', 'get_session_message', { messageId: reference, offset, limit: 2 }])
    }
    assert.equal(JSON.parse(last.content).result.text, '末段')
    return response('末段')
  })
  const model = createChatCompletionsModel({ baseUrl: 'https://context.invalid', modelId: 'fixture', apiKey: null, contextWindow: window })
  const first = await runtime.send({ projectPath: null, sessionId: null, text: '读取样本' }, model)
  assert.equal(first.error, null)
  assert.equal(JSON.parse(sessions.getMessage(reference)!.text).result, raw)
  const second = await runtime.send({ projectPath: null, sessionId: first.conversation!.id, text: '读取末段' }, model,
    { requestApproval: async () => true })
  assert.equal(second.error, null)
  assert.equal(second.conversation?.messages.at(-1)?.text, '末段')
})

function userMessage(id: string, text: string): ChatMessage {
  return { id, role: 'user', sessionId: 'session', createdAt: 0, text }
}

const summaryReply = JSON.stringify({ summary: '已归档旧事项', state: [], sourceIds: [] })

test('recent protection keeps the longest contiguous suffix of complete turns', async () => {
  for (const [budget, expected] of [[100_000, 12_000], [400_000, 24_000]]) {
    assert.equal(recentAllowance(budget), expected)
    const contextWindow = budget + 4096 + 512 + 100
    const past = [
      userMessage('old', 'a'.repeat(Math.floor(budget * 0.85))),
      userMessage('skip', 'b'.repeat(Math.floor(expected * 0.5))),
      userMessage('keep1', 'c'.repeat(Math.floor(expected * 0.45))),
      userMessage('keep2', 'd'.repeat(Math.floor(expected * 0.45))),
    ]
    const context = new TurnContext({
      contextWindow,
      estimateInput(messages) { return messages.reduce((total, { text }) => total + text.length, 0) },
      async reply() { return summaryReply },
    }, [], new AbortController().signal, past, null)
    const { messages } = await context.assemble([userMessage('now', '.'.repeat(100))])
    assert.equal(context.checkpoint.protectedTurns, 2)
    assert.equal(context.checkpoint.protectedTokens, 2 * Math.floor(expected * 0.45))
    assert.deepEqual(messages.slice(-3).map(({ id }) => id), ['keep1', 'keep2', 'now'])
  }
})

test('an oversized recent turn is folded only when needed and keeps its tool pair', async () => {
  const largeText = 'x'.repeat(24_800)
  const latest = userMessage('latest', '读取样本')
  const call: ChatMessage = { ...latest, id: 'call', role: 'tool_calls', text: '',
    data: { calls: [{ id: 'pair', name: 'big', arguments: '{}' }, { id: 'short-pair', name: 'big', arguments: '{}' }] } }
  const result: ChatMessage = { ...latest, id: 'result', role: 'tool', text: largeText,
    data: { callId: 'pair', status: 'success' } }
  const short: ChatMessage = { ...result, id: 'short', text: '短结果'.repeat(30),
    data: { callId: 'short-pair', status: 'success' } }
  for (const contextWindow of [16_000, 7500]) {
    const past: ChatMessage[] = [userMessage('old', 'a'.repeat(52_000)), latest, call, result, short]
    const context = new TurnContext({
      contextWindow,
      async reply() { return summaryReply },
    }, [], new AbortController().signal, past, null)
    const { messages } = await context.assemble([userMessage('now', '继续')])
    assert.deepEqual(messages.slice(-5).map(({ id }) => id), ['latest', 'call', 'result', 'short', 'now'])
    assert.equal(messages.at(-2)!.text, short.text)
    if (contextWindow === 16_000) {
      assert.equal(messages.at(-3)!.text, largeText)
      assert.equal(context.checkpoint.protectedTurns, 1)
    } else {
      assert.deepEqual(JSON.parse(messages.at(-3)!.text), { status: 'success', messageId: 'result' })
      assert.equal(context.checkpoint.protectedTurns, 0)
    }
  }
})

test('a temporary narrow window preserves the full checkpoint and does not refresh state on later ordinary turns', async () => {
  const saved = emptyCheckpoint()
  const old = userMessage('old', '原始记录')
  const canonical = { firstId: old.id, lastId: old.id, text: '要保留的决定'.repeat(800), sourceIds: [old.id] }
  saved.summaries = [structuredClone(canonical)]
  saved.state = [{ kind: 'constraint', text: '继续沿用约束', sourceIds: [old.id] }]
  let archiveCalls = 0
  const model = (contextWindow: number) => ({
    contextWindow,
    async reply() {
      archiveCalls++
      return JSON.stringify({ summary: '窄窗口下的临时摘要' })
    },
  })
  const signal = new AbortController().signal
  const narrow = new TurnContext(model(1300), [], signal, [old], saved)
  const small = await narrow.assemble([userMessage('small', '继续')])
  assert.ok(small.cost <= 1300)
  assert.match(small.options.context!.summary, /临时摘要/)
  assert.deepEqual(narrow.finish().summaries, [canonical])
  assert.equal(archiveCalls, 1)

  const wide = new TurnContext(model(16_384), [], signal, [old], narrow.finish())
  const restored = await wide.assemble([userMessage('wide', '继续')])
  assert.ok(restored.options.context!.summary.includes(canonical.text))
  assert.match(restored.options.context!.state, /沿用约束/)
  assert.equal(archiveCalls, 1)
})

test('fork compaction applies a child correction to inherited structured state', async () => {
  const original = userMessage('old', '采用端口 7878')
  const visible = userMessage('visible', '查询旧记录')
  const lookup: ChatMessage = { ...visible, id: 'lookup', role: 'tool_calls', text: '',
    data: { calls: [{ id: 'query', name: 'get_session_message', arguments: '{}' }] } }
  const rejection: ChatMessage = { ...visible, id: 'rejected', role: 'tool', text: '{"status":"denied","error":"查询被拒绝"}',
    data: { callId: 'query', status: 'denied' } }
  const parent = emptyCheckpoint()
  parent.summaries = [{ firstId: original.id, lastId: original.id, text: '约定发布端口', sourceIds: [original.id] }]
  parent.state = [{ kind: 'decision', text: original.text, sourceIds: [original.id] }]
  parent.stateThroughId = original.id
  const inherited = restoreFork({
    messages: [visible, lookup, rejection], checkpoint: parent,
    context: { prefix: '父会话', summary: '约定发布端口', state: '', historyLength: 0 },
  }, [original, visible, lookup, rejection], null)
  assert.equal(inherited.messages.at(-1)?.text, rejection.text)
  const correction = userMessage('change', '更正为端口 8888 ' + 'x'.repeat(680))
  let corrected = false
  const context = new TurnContext({
    contextWindow: 1700,
    estimateInput(messages, options) {
      const { prefix, summary, state } = options.context!
      return prefix.length + summary.length + state.length + messages.reduce((cost, entry) => cost + entry.text.length, 0)
    },
    async reply([message]) {
      const { records, state } = JSON.parse(message.text)
      const change = records.find((entry: { text: string }) => entry.text.startsWith('更正为端口'))
      if (!change) return JSON.stringify({ summary: '归档已有请求', state })
      assert.equal(state[0].text, '采用端口 7878')
      corrected = true
      return JSON.stringify({ summary: '已更新发布端口', state: [{ kind: 'decision', text: '采用端口 8888', sourceIds: [change.id] }] })
    },
  }, [], new AbortController().signal, [...inherited.messages, correction, userMessage('recent', 'y'.repeat(650))], inherited.checkpoint)
  const request = await context.assemble([userMessage('now', '当前端口是什么？')])
  assert.equal(corrected, true)
  assert.deepEqual(JSON.parse(request.options.context!.state.split('\n')[1]), [
    { kind: 'decision', text: '采用端口 8888', sourceIds: [correction.id] },
  ])
  assert.match(request.options.context!.summary, /已更新发布端口/)
  assert.equal(parent.state[0].text, original.text)
})

test('a frozen fork uses the full history budget for tool limits and compacts on crossing the history watermark', async () => {
  for (const size of [1400, 1800]) {
    const old = userMessage('old', 'x'.repeat(size))
    const now = userMessage('now', '读取样本')
    const batch: ChatMessage = { ...now, id: 'batch', role: 'tool_calls', text: '',
      data: { calls: [{ id: 'call', name: 'fixture', arguments: '{}' }] } }
    const result: ChatMessage = { ...now, id: 'result', role: 'tool', text: 'z'.repeat(3000),
      data: { callId: 'call', status: 'success' } }
    const context = new TurnContext({
      contextWindow: 2400,
      estimateInput(messages, { context }) {
        return context!.prefix.length + context!.summary.length + messages.reduce((cost, entry) => cost + entry.text.length + 8, 0)
      },
      async reply() { return JSON.stringify({ summary: '已归档父历史', state: [] }) },
    }, [], new AbortController().signal, [old], null, {
      prefix: '', state: '', temporaryResults: new Map(),
      useFrozen: true, fork: { messages: [old], context: { prefix: '父会话', summary: '', state: '', historyLength: 0 } },
    })
    assert.equal((await context.assemble([now])).options.context!.prefix, '父会话')
    const request = await context.assemble([now, batch, result])
    assert.ok(request.cost <= 2400)
    assert.ok(tokenEstimate(request.messages.at(-1)!.text) > 100)
    if (size === 1400) assert.equal(request.options.context!.prefix, '父会话')
    else {
      assert.match(request.options.context!.summary, /历史摘要/)
      assert.ok(!request.messages.some(({ id }) => id === old.id))
      assert.equal(context.checkpoint.compressions, 1)
    }
  }
})

test('status previews keep an independent answer cursor and preserve a folded delegation failure', () => {
  const result = { agentId: 'agent', runId: 'run', status: 'failed', offset: 0, text: '答复'.repeat(650),
    messages: [{ id: 'one', role: 'tool_calls', text: '' }], nextOffset: 1, truncated: true, nextAnswerOffset: 1300 }
  const message: Extract<ChatMessage, { role: 'tool' }> = {
    id: 'status', sessionId: 'session', createdAt: 0, role: 'tool', data: { callId: 'call', status: 'success' },
    text: JSON.stringify({ status: 'success', result }),
  }
  const preview = JSON.parse(previewResult(message, 240, 'AgentStatus', () => true).text).result
  assert.ok(preview.text.length > 0 && result.text.startsWith(preview.text))
  assert.equal(preview.nextAnswerOffset, Array.from(preview.text).length)
  assert.equal(preview.nextOffset, 1)
  assert.deepEqual(JSON.parse(toolReference(message, 'Agent')), {
    status: 'error', messageId: 'status', agentId: 'agent', runId: 'run', subagentStatus: 'failed',
  })
  const work = [userMessage('start', '开始'), { ...userMessage('steer', '补充'), steering: true as const }, userMessage('resume', '续跑')]
  assert.deepEqual(splitTurns(work).map((turn) => turn.map(({ id }) => id)), [['start', 'steer'], ['resume']])
})

test('newly summarized protection turns can be merged again before dropping the latest turn', async () => {
  const old = userMessage('old', '已归档')
  const saved = emptyCheckpoint()
  saved.summaries = [{ text: 'a'.repeat(1600), firstId: old.id, lastId: old.id, sourceIds: [] }]
  const past = [old, ...['first', 'middle', 'latest'].map((id) => userMessage(id, id.repeat(9)))]
  const batches: string[][] = []
  const context = new TurnContext({
    contextWindow: 2000,
    estimateInput(messages, options) {
      return messages.reduce((total, { text }) => total + text.length, 0) + options.context!.summary.length
    },
    async reply(messages) {
      const records: { text: string }[] = JSON.parse(messages[0].text).records
      batches.push(records.map(({ text }) => text))
      return JSON.stringify({ summary: records.length === 1 && records[0].text === old.text
        ? 'a'.repeat(1600) : '旧事项', state: [] })
    },
  }, [], new AbortController().signal, past, saved)
  const assembled = await context.assemble([userMessage('now', '继续')])
  assert.deepEqual(batches, [[old.text], [past[1].text], [old.text, past[1].text]])
  assert.deepEqual(assembled.messages.map(({ id }) => id), ['middle', 'latest', 'now'])
})

test('archive replies may include prose and missing citations while valid short IDs resolve to source IDs', async () => {
  const old = userMessage('stored-id', '约束内容')
  const result = await writeSummary({
    async reply([input]) {
      const [{ id }] = JSON.parse(input.text).records
      assert.notEqual(id, old.id)
      return '归档结果如下。\n```json\n' + JSON.stringify({
        summary: '选择 { 甲 }', sourceIds: [id, 'unknown'],
        state: [{ kind: 'decision', text: '甲', sourceIds: [id] }, { kind: 'constraint', text: '保留' }],
      }) + '\n```\n完毕。'
    },
  }, 4000, new AbortController().signal, [old], [], 1000)
  assert.equal(result.summary.text, '选择 { 甲 }')
  assert.deepEqual(result.summary.sourceIds, [old.id])
  assert.deepEqual(result.state, [
    { kind: 'decision', text: '甲', sourceIds: [old.id] }, { kind: 'constraint', text: '保留', sourceIds: [] },
  ])
})

test('history lookup previews retain neighbors and page offsets when the request budget truncates them', () => {
  const main = '😀"\\\n'.repeat(200)
  const tool: Extract<ChatMessage, { role: 'tool' }> = {
    id: 'tool', sessionId: 'session', createdAt: 0, role: 'tool', data: { callId: 'call', status: 'success' },
    text: JSON.stringify({ status: 'success', result: {
      id: 'main', role: 'user', offset: 5, text: main, nextOffset: 805,
      neighbors: [{ id: 'neighbor', role: 'assistant', text: '较长内容'.repeat(100) }],
    } }),
  }
  const budget = 320
  const preview = previewResult(tool, 1000, 'get_session_message', (text) => JSON.stringify(text).length <= budget)
  assert.ok(JSON.stringify(preview.text).length <= budget)
  const { result } = JSON.parse(preview.text)
  assert.ok(result.text.length > 0)
  assert.ok(main.startsWith(result.text))
  assert.equal(result.offset, 5)
  assert.equal(result.nextOffset, 5 + Array.from(result.text).length)
  assert.equal(result.neighbors[0].id, 'neighbor')
  assert.equal(result.neighbors[0].nextOffset, Array.from(result.neighbors[0].text).length)
})

test('consecutive ordinary turns append to the same wire history with an existing summary', async (t) => {
  const history = [
    userMessage('old', '已归档的请求'),
    userMessage('first', '先前的问题'),
    { ...userMessage('answer', '先前的回答'), role: 'assistant' as const },
  ]
  const checkpoint = emptyCheckpoint()
  checkpoint.summaries = [{ firstId: 'old', lastId: 'old', text: '已归档事项', sourceIds: ['old'] }]
  const bodies: Message[][] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string).messages)
    return response('回答')
  })
  const model = createChatCompletionsModel({ apiKey: null, baseUrl: 'https://context.invalid', modelId: 'fixture' })
  const signal = new AbortController().signal
  for (const id of ['next', 'last']) {
    const user = userMessage(id, id)
    const context = new TurnContext(model, [], signal, history, checkpoint)
    const request = await context.assemble([user])
    const answer = await model.reply(request.messages, request.options)
    assert.equal(typeof answer, 'string')
    history.push(user, { ...userMessage(id + '-answer', answer as string), role: 'assistant' })
  }
  assert.equal(bodies.length, 2)
  assert.deepEqual(bodies[1].slice(0, bodies[0].length), bodies[0])
})

test('a 16K chat request accepts a 5500-character Chinese prompt', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => response('收到'))
  const signal = new AbortController().signal
  const model = createChatCompletionsModel({ apiKey: null, baseUrl: 'https://context.invalid', modelId: 'fixture' })
  const user = userMessage('long', '汉'.repeat(5500))
  const context = new TurnContext(model, [], signal, [], null)
  const { messages, options } = await context.assemble([user])
  assert.equal(await model.reply(messages, options), '收到')
  assert.equal(fetch.mock.callCount(), 1)
})

