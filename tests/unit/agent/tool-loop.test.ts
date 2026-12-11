import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createChatCompletionsModel } from '../../../src/agent/models/chat-completions.ts'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import { ToolRegistry } from '../../../src/agent/tools/tool-registry.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

const request = { sessionId: null, projectPath: null, text: '原文' }
const name = 'get_session_message'
const call = (id: string, messageId: string, tool = name) => ({ id, name: tool, arguments: JSON.stringify({ messageId }) })
const gated = 'gated_lookup'

function setup(t: TestContext, gatedLookup = false) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sessions = new Sessions(new SessionStore(db))
  const tools = new ToolRegistry()
  if (gatedLookup) tools.register({
    definition: { name: gated, description: 'Approval fixture', parameters: {
      type: 'object', properties: { messageId: { type: 'string', description: 'ID', minLength: 1 } },
      required: ['messageId'], additionalProperties: false,
    } },
    label: 'Approval fixture', permission: 'ask',
    async run({ messageId }, { sessionId }) { return sessions.getMessageInSession(sessionId, messageId) },
  })
  return { sessions, runtime: new AgentRuntime(sessions, tools) }
}

test('the adapter sends tool definitions and returns ordered results with their call IDs', async (t) => {
  const { sessions, runtime } = setup(t)
  const previous = sessions.recordUser(request)!
  const other = sessions.recordUser({ ...request, text: '另一会话的原文' })!
  const calls = [call('first', previous.messages[0].id), call('second', other.messages[0].id)]
  const wireCalls = calls.map(({ id, ...fn }) => ({ id, type: 'function', function: fn }))
  let modelRequests = 0
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(init.body as string)
    assert.equal(body.tools[0].function.name, name)
    if (++modelRequests === 1) {
      return Response.json({ choices: [{ message: { content: null, tool_calls: wireCalls } }] })
    }
    assert.deepEqual(body.messages.at(-3).tool_calls, wireCalls)
    const results = body.messages.slice(-2)
    assert.deepEqual(results.map(({ role, tool_call_id }: { role: string; tool_call_id: string }) =>
      [role, tool_call_id]), [['tool', 'first'], ['tool', 'second']])
    const text = JSON.parse(results[0].content).result.text
    assert.equal(text, '原文')
    assert.match(results[1].content, /当前会话中找不到/)
    return Response.json({ choices: [{ message: { content: '引用' + text } }] })
  })

  const model = createChatCompletionsModel({ baseUrl: 'https://test.invalid', modelId: 'test', apiKey: null })
  const result = await runtime.send({ ...request, sessionId: previous.id, text: '回查指定消息' }, model, {
    requestApproval: async () => assert.fail('session lookup should not prompt for approval'),
  })
  assert.equal(result.error, null)
  assert.equal(modelRequests, 2)
  assert.equal(result.conversation?.messages.at(-1)?.text, '引用原文')
  const saved = sessions.get(previous.id)
  assert.deepEqual(saved, result.conversation)
  assert.deepEqual(saved?.messages.filter((message) => message.role === 'tool').map(({ data }) => data.callId), ['first', 'second'])
})

test('first-reply forks preserve the parent user message and share the wire prefix up to the child task', async (t) => {
  const { runtime } = setup(t)
  const send = (message: object) => Response.json({ choices: [{ message }] })
  const calls = ['left', 'right'].map((id) => ({
    id, type: 'function', function: { name: 'Agent', arguments: JSON.stringify({ description: id, prompt: id }) },
  }))
  const childPrefixes: unknown[] = []
  const parents: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const { messages, tools } = JSON.parse(init.body as string)
    const tail = messages.at(-1)
    if (tail.content === request.text) {
      parents.push({ messages, tools })
      return send({ content: '分派任务', reasoning_content: '两项独立', tool_calls: calls })
    }
    if (tail.role === 'user') {
      assert.match(tail.content, /尚待完成的事项。\n\n(left|right)$/)
      const prefix = messages.slice(0, -1)
      assert.deepEqual(prefix.slice(0, 2), (parents[0] as { messages: unknown[] }).messages)
      assert.equal(prefix[2].content, '分派任务')
      assert.equal(prefix[2].reasoning_content, '两项独立')
      assert.deepEqual(prefix[2].tool_calls, calls)
      assert.deepEqual(prefix.slice(3), ['left', 'right'].map((id) => ({
        role: 'tool', tool_call_id: id, content: '{"status":"issued"}',
      })))
      childPrefixes.push({ prefix, tools })
      return send({ content: '子答复' })
    }
    return send({ content: '父答复' })
  })
  const model = createChatCompletionsModel({ baseUrl: 'https://test.invalid', modelId: 'test', apiKey: null })
  const response = await runtime.send(request, model, { forkEnabled: true })
  assert.equal(response.error, null)
  assert.equal(childPrefixes.length, 2)
  assert.deepEqual(childPrefixes[0], childPrefixes[1])
  assert.equal(response.conversation?.messages.at(-1)?.text, '父答复')
})

test('denied and invalid calls return matched results without reading history', async (t) => {
  const { sessions, runtime } = setup(t, true)
  const read = t.mock.method(sessions, 'getMessageInSession')
  const approve = t.mock.fn(async () => false)
  const denied = call('denied', 'history-id', gated)
  const invalid = { ...call('invalid', 'history-id', gated), arguments: '{"messageId":42}' }

  const result = await runtime.send(request, {
    async reply(messages) {
      if (messages.length === 1) return { text: '', calls: [denied, invalid] }
      return '无法读取消息'
    },
  }, { requestApproval: approve })

  assert.equal(read.mock.callCount(), 0)
  assert.equal(approve.mock.callCount(), 1)
  assert.deepEqual(result.conversation?.messages.filter((message) => message.role === 'tool').map(({ data }) => data), [
    { callId: 'denied', status: 'denied' }, { callId: 'invalid', status: 'error' },
  ])
  assert.equal(result.conversation?.messages.at(-1)?.text, '无法读取消息')
})

test('stopping during approval records cancellation for pending calls and releases the session', async (t) => {
  const { sessions, runtime } = setup(t, true)
  const read = t.mock.method(sessions, 'getMessageInSession')
  const controller = new AbortController()
  const approvalStarted = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<boolean>()
  const previous = sessions.recordUser(request)!
  const input = { ...request, sessionId: previous.id }
  const sending = runtime.send(input, {
    async reply() {
      return { text: '', calls: [call('waiting', previous.messages[0].id, gated), call('queued', previous.messages[0].id, gated)] }
    },
  }, {
    signal: controller.signal,
    requestApproval: () => {
      approvalStarted.resolve()
      return answer.promise
    },
  })
  await approvalStarted.promise
  controller.abort()
  const stopped = await sending
  answer.resolve(true)
  assert.equal(stopped.cancelled, true)
  assert.deepEqual(stopped.conversation?.messages.filter((message) => message.role === 'tool').map(({ data }) => data), [
    { callId: 'waiting', status: 'cancelled' }, { callId: 'queued', status: 'cancelled' },
  ])
  const saved = sessions.get(previous.id)!
  assert.deepEqual(saved, stopped.conversation)
  assert.deepEqual(saved.messages.at(-1), {
    id: saved.messages.at(-1)?.id, sessionId: previous.id, createdAt: saved.messages.at(-1)?.createdAt,
    role: 'turn_cancelled', text: '本轮已停止。', data: { userMessageId: saved.messages[1].id },
  })
  const next = await runtime.send({ ...input, text: '继续' }, { async reply() { return '新一轮' } })
  assert.equal(next.error, null)
  assert.equal(next.conversation?.id, previous.id)
  assert.equal(next.conversation?.messages.at(-1)?.text, '新一轮')
  assert.equal(read.mock.callCount(), 0)
})

test('a stopped model request cannot append a late reply', async (t) => {
  const { sessions, runtime } = setup(t)
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<string>()
  const sending = runtime.send(request, {
    reply() {
      started.resolve()
      return reply.promise
    },
  }, { signal: controller.signal })
  await started.promise
  controller.abort()
  const stopped = await sending
  assert.equal(stopped.cancelled, true)
  const id = stopped.conversation!.id
  reply.resolve('过期回复')
  const next = await runtime.send({ ...request, sessionId: id, text: '下一轮' }, {
    async reply() { return '新回复' },
  })
  assert.deepEqual(sessions.get(id)?.messages.map(({ role }) => role), ['user', 'turn_cancelled', 'user', 'assistant'])
  assert.equal(next.conversation?.messages.at(-1)?.text, '新回复')
})

test('migrating chat-only storage preserves message IDs, ordering and history lookup', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, project_path TEXT, updated_at INTEGER NOT NULL, model_ref TEXT
    ) STRICT;
    INSERT INTO sessions VALUES ('session', '旧会话', NULL, 2, NULL);
    CREATE TABLE messages (
      sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')), text TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX messages_by_session ON messages(session_id, sequence);
    INSERT INTO messages VALUES (1, 'original', 'session', 'user', '旧原文', 1);
    INSERT INTO messages VALUES (2, 'reply', 'session', 'assistant', '旧回复', 2);
  `)
  const sessions = new Sessions(new SessionStore(db))
  const runtime = new AgentRuntime(sessions)
  const result = await runtime.send({ ...request, sessionId: 'session' }, {
    async reply(messages) {
      if (messages.length === 3) return { text: '', calls: [call('lookup', 'original')] }
      return JSON.parse(messages.at(-1)!.text).result.text
    },
  }, { requestApproval: async () => true })
  assert.equal(result.error, null)
  const records = new SessionStore(db).get('session')!.messages
  assert.deepEqual(records.slice(0, 2).map(({ id }) => id), ['original', 'reply'])
  assert.equal(records.at(-1)?.text, '旧原文')
})
