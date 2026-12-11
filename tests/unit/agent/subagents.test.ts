import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { emptyCheckpoint } from '../../../src/agent/context/history.ts'
import { ModelError, type ChatModel, type ModelReplyOptions } from '../../../src/agent/models/model.ts'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import { partialReply } from '../../../src/agent/subagents/subagents.ts'
import { ToolRegistry } from '../../../src/agent/tools/tool-registry.ts'
import type { ChatMessage, SendMessageResult, ToolCall } from '../../../src/shared/chat.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

const request = { sessionId: null, projectPath: null, text: '父会话' }
const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall =>
  ({ id, name, arguments: JSON.stringify(args) })
const delegate = (id: string, prompt: string, extra: Record<string, unknown> = {}) =>
  call(id, 'Agent', { description: prompt, prompt, ...extra })
const batch = (...calls: ToolCall[]) => ({ text: '', calls })
const user = (messages: readonly ChatMessage[]) => messages.findLast(({ role }) => role === 'user')?.text
const tool = (messages: readonly ChatMessage[], callId: string) => messages.find((message) =>
  message.role === 'tool' && message.data.callId === callId)
const answer = (messages: readonly ChatMessage[], callId: string) => JSON.parse(tool(messages, callId)!.text)
const events = (messages: readonly ChatMessage[]) => messages.filter((message) => message.role === 'agent_event')
const emptyParameters = { type: 'object' as const, properties: {}, required: [], additionalProperties: false as const }

function setup(t: TestContext, tools?: ToolRegistry, options?: ConstructorParameters<typeof AgentRuntime>[4]) {
  const db = new DatabaseSync(':memory:')
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const runtime = new AgentRuntime(sessions, tools, undefined, undefined, options)
  t.after(async () => { await runtime.close(); db.close() })
  return { runtime, sessions, store, db }
}

function ok(result: SendMessageResult) {
  assert.equal(result.error, null)
  assert.equal(result.cancelled, undefined)
  assert.ok(result.conversation)
  return result.conversation
}

test('ordinary children start with a role and task, inherit approvals, and keep their own transcript', async (t) => {
  const tools = new ToolRegistry()
  let ran = 0
  tools.register({
    definition: { name: 'gated', description: 'Approval fixture', parameters: emptyParameters },
    label: 'Approval fixture', permission: 'ask',
    async run() { ran++; return 'private-child-tool-output' },
  })
  const { runtime, sessions, store } = setup(t, tools)
  const parent = sessions.recordUser({ ...request, text: 'private-parent-history' })!
  const approvals: string[] = []
  const result = ok(await runtime.send({ ...request, sessionId: parent.id }, {
    async reply(messages, options) {
      if (user(messages) === 'child task') {
        assert.match(options!.context!.prefix, /独立完成委派任务/)
        assert.ok(!options!.tools.some(({ name }) => name === 'Agent'))
        assert.ok(!messages.some(({ text }) => /private-parent-history/.test(text)))
        if (!tool(messages, 'allowed')) return batch(call('denied', 'gated'), call('allowed', 'gated'))
        assert.equal(answer(messages, 'denied').status, 'denied')
        assert.equal(answer(messages, 'allowed').result, 'private-child-tool-output')
        return 'child final answer'
      }
      if (!tool(messages, 'delegate')) return batch(
        delegate('delegate', 'child task', { subagent_type: 'general-purpose' }),
        delegate('unknown', 'must not run', { subagent_type: 'unknown' }),
      )
      assert.equal(answer(messages, 'unknown').status, 'error')
      assert.equal(answer(messages, 'delegate').result.text, 'child final answer')
      assert.ok(!messages.some(({ text }) => /private-child-tool-output/.test(text)))
      return 'parent final answer'
    },
  }, { forkEnabled: true, requestApproval: async ({ callId }) => {
    approvals.push(callId)
    return callId === 'allowed'
  } }))
  const { agentId, status } = answer(result.messages, 'delegate').result
  assert.equal(status, 'completed')
  assert.equal(result.messages.at(-1)?.text, 'parent final answer')
  assert.equal(ran, 1)
  assert.deepEqual(approvals, ['denied', 'allowed'])
  assert.deepEqual(sessions.list().map(({ id }) => id), [parent.id])
  assert.deepEqual(store.subagents.messages(agentId).map(({ role }) => role), ['user', 'tool_calls', 'tool', 'tool', 'assistant'])
  assert.equal(store.subagents.get(parent.id, agentId)?.callId, 'delegate')
  assert.equal(store.subagents.get('different-parent', agentId), undefined)
})

test('ordinary fallback and restricted roles cannot expand the parent tool and type scope', async (t) => {
  const { runtime } = setup(t)
  const result = ok(await runtime.send(request, {
    async reply(messages, options) {
      const prompt = user(messages)
      if (prompt === 'explore' || prompt === 'fallback') {
        assert.ok(!options!.tools.some(({ name }) => name === 'search_session_messages'))
        assert.match(options!.context!.prefix, prompt === 'fallback' ? /独立完成/ : /返回证据/)
        if (!tool(messages, 'out-of-scope')) return batch(call('out-of-scope', 'search_session_messages', { query: 'secret' }))
        assert.equal(answer(messages, 'out-of-scope').status, 'denied')
        return 'done'
      }
      assert.match(options!.tools.find(({ name }) => name === 'Agent')!.description, /省略 subagent_type 会启动通用/)
      if (!tool(messages, 'explore')) return batch(delegate('explore', 'explore', { subagent_type: 'explore' }), delegate('fallback', 'fallback'))
      return 'done'
    },
  }, { allowedTools: new Set(['Agent', 'get_session_message']) }))
  assert.equal(answer(result.messages, 'explore').result.status, 'completed')
  assert.equal(answer(result.messages, 'fallback').result.status, 'completed')
  const denied = ok(await runtime.send(request, {
    async reply(messages) {
      if (!tool(messages, 'blocked-type')) return batch(delegate('blocked-type', 'invalid', { subagent_type: 'explore' }))
      return 'done'
    },
  }, { allowedSubagentTypes: new Set(['general-purpose']) }))
  assert.equal(answer(denied.messages, 'blocked-type').status, 'error')
})

test('two forks share the exact sent prefix, retain decisions, and isolate subsequent messages', { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const bothEnded = Promise.withResolvers<void>()
  const seen = new Map<string, { messages: readonly ChatMessage[]; options: ModelReplyOptions }>()
  let delivered = 0
  const { runtime, sessions, store } = setup(t, undefined, { onSessionChange: () => {
    if (++delivered === 2) bothEnded.resolve()
  } })
  const decision = '采用蓝色发布方案，端口 7878。'
  const earlier = sessions.recordUser({ ...request, text: '旧历史' })!
  const oldTurn = sessions.recordAssistant(earlier, '旧回复')
  const parent = sessions.record(oldTurn, { role: 'user', text: decision })
  const messageId = parent.messages.at(-1)!.id
  const checkpoint = {
    ...emptyCheckpoint(), cachedTokens: 123,
    summaries: [{ firstId: earlier.messages[0].id, lastId: oldTurn.messages.at(-1)!.id,
      text: '已经压缩的旧历史', sourceIds: [earlier.messages[0].id] }],
    state: [{ kind: 'decision' as const, text: decision, sourceIds: [messageId] }],
  }
  sessions.saveContext(parent.id, checkpoint)
  sessions.record(parent, { role: 'tool_calls', text: 'interrupted', data: { calls: [call('open', 'unclosed')] } })
  let snapshot: { messages: readonly ChatMessage[]; options: ModelReplyOptions } | undefined
  let sameBatchResultId = ''
  const model: ChatModel = {
    async reply(messages, options) {
      const prompt = user(messages)!
      if (prompt === 'fork-one' || prompt === 'fork-two') {
        if (!tool(messages, 'read-later')) {
          seen.set(prompt, { messages, options: options! })
          options!.onCachedTokens?.(21)
          if (seen.size === 2) started.resolve()
          await release.promise
          return batch(call('read-later', 'search_session_messages', { query: 'parent-added-after-fork' }),
            call('same-batch-original', 'get_session_message', { messageId: sameBatchResultId }))
        }
        assert.deepEqual(answer(messages, 'read-later').result.matches, [])
        assert.match(answer(messages, 'same-batch-original').result.error, /找不到/)
        return prompt + ' uses port 7878'
      }
      if (prompt === 'parent-added-after-fork') return 'updated parent only'
      if (!tool(messages, 'parent-lookup')) return batch(call('parent-lookup', 'get_session_message', { messageId }))
      if (!tool(messages, 'first')) {
        snapshot = { messages, options: options! }
        return { text: '委派并回查', reasoningContent: '先保留父历史', calls: [
          delegate('first', 'fork-one', { run_in_background: true }),
          call('same-batch-read', 'get_session_message', { messageId }),
          delegate('second', 'fork-two', { run_in_background: true }),
        ] }
      }
      return 'both queued'
    },
  }
  const preparing = ok(await runtime.send({ ...request, sessionId: parent.id }, model, { forkEnabled: true }))
  await started.promise
  assert.ok(snapshot)
  assert.match(snapshot.options.context!.summary, /已经压缩的旧历史/)
  assert.match(snapshot.options.context!.state, /端口 7878/)
  assert.ok(snapshot.messages.some(({ text }) => text === decision))
  assert.ok(!snapshot.messages.some(({ text }) => text === 'interrupted'))
  const shared = seen.get('fork-one')!.messages.slice(0, -1)
  const batchStart = snapshot.messages.length
  const delegation = shared[batchStart]
  assert.equal(delegation.role, 'tool_calls')
  assert.equal(delegation.text, '委派并回查')
  assert.equal(delegation.data.reasoningContent, '先保留父历史')
  const sameBatchResult = tool(preparing.messages, 'same-batch-read')!
  assert.ok(sameBatchResult)
  sameBatchResultId = sameBatchResult.id
  assert.deepEqual(shared.slice(batchStart + 1).map((message) => {
    assert.equal(message.role, 'tool')
    assert.equal(message.data.placeholder, true)
    assert.deepEqual(JSON.parse(message.text), { status: 'issued' })
    return message.data.callId
  }), ['first', 'same-batch-read', 'second'])
  for (const [prompt, fork] of seen) {
    assert.deepEqual(fork.messages.slice(0, batchStart), snapshot.messages)
    assert.deepEqual(fork.messages.slice(0, -1), shared)
    assert.equal(fork.messages.at(-1)?.text, prompt)
    assert.deepEqual(fork.options.tools, snapshot.options.tools)
    const { task, ...prefixContext } = fork.options.context!
    assert.deepEqual(prefixContext, snapshot.options.context)
    assert.equal(task?.index, shared.length)
    assert.match(task!.instructions, /仅供父会话使用。说明完成情况/)
  }

  ok(await runtime.send({ ...request, sessionId: parent.id, text: 'parent-added-after-fork' }, model))
  release.resolve()
  await bothEnded.promise
  const ids = ['first', 'second'].map((id) => answer(preparing.messages, id).result.agentId as string)
  for (const id of ids) {
    assert.equal(store.subagents.latest(id)?.status, 'completed')
    assert.equal(store.subagents.checkpoint(id)?.cachedTokens, 21)
    assert.deepEqual(store.subagents.checkpoint(id)?.state, checkpoint.state)
    const restored = store.subagents.get(parent.id, id)!.fork!
    assert.equal('originals' in restored, false)
    assert.deepEqual(answer(restored.context.messages, 'parent-lookup').sourceIds, [messageId])
    assert.equal(answer(restored.context.messages, 'parent-lookup').result, undefined)
    assert.ok(store.subagents.messages(id).every(({ text }) => text !== decision && text !== 'parent-added-after-fork'))
  }
  assert.deepEqual(sessions.getContext(parent.id), checkpoint)
  assert.deepEqual(new Set(events(runtime.getSession(parent.id)!.messages).map(({ data }) => data.agentId)), new Set(ids))
  const resume = ok(await runtime.send({ ...request, sessionId: parent.id, text: 'resume a fork' }, {
    async reply(messages, options) {
      if (user(messages) === 'fork-resume') {
        const archived = answer(messages, 'parent-lookup')
        assert.equal(typeof archived.messageId, 'string')
        assert.equal(archived.result, undefined)
        assert.deepEqual(archived.sourceIds, [messageId])
        assert.ok(messages.some(({ text }) => text === decision))
        assert.match(options!.context!.state, /端口 7878/)
        assert.doesNotMatch(options!.context!.summary, /会话状态/)
        assert.ok(!options!.tools.some(({ name }) => name.startsWith('Agent')))
        if (!tool(messages, 'original')) return batch(call('original', 'get_session_message', { messageId }),
          call('preceding', 'get_session_message', { messageId: sameBatchResult.id }))
        assert.equal(answer(messages, 'original').result.text, decision)
        assert.match(answer(messages, 'preceding').result.error, /找不到/)
        return 'resumed'
      }
      if (!tool(messages, 'resume')) return batch(call('resume', 'AgentResume', { agentId: ids[0], prompt: 'fork-resume' }))
      return 'seen'
    },
  }))
  assert.equal(answer(resume.messages, 'resume').result.text, 'resumed')
})

test('the background queue supports steering between tool batches, cancellation, lookup, and one new event on resume', { timeout: 5000 }, async (t) => {
  const tools = new ToolRegistry()
  const inTool = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const steered = Promise.withResolvers<void>()
  const resumed = Promise.withResolvers<void>()
  const approval = Promise.withResolvers<void>()
  const never = Promise.withResolvers<string>()
  let agentId = ''
  const changes: string[] = []
  tools.register({
    definition: { name: 'slow_tool', description: 'Tool boundary fixture', parameters: emptyParameters },
    label: 'Tool boundary fixture', permission: 'ask',
    async run() {
      inTool.resolve()
      await release.promise
      return { evidence: 'saved-tool-progress' }
    },
  })
  const { runtime, sessions, store } = setup(t, tools, { backgroundConcurrency: 1, onSessionChange(id) {
    changes.push(id)
    if (agentId && store.subagents.latest(agentId)?.result?.text === 'resumed result') resumed.resolve()
  } })
  const parent = ok(await runtime.send(request, {
    async reply(messages, options) {
      if (user(messages) === 'long child') return batch(call('progress', 'slow_tool'))
      if (user(messages) === '追加指令') {
        assert.equal(answer(messages, 'progress').result.evidence, 'saved-tool-progress')
        options!.onText?.('已保存部分答复')
        steered.resolve()
        return never.promise
      }
      if (user(messages) === 'queued second') assert.fail('second task must stay queued')
      if (!tool(messages, 'long')) return batch(delegate('long', 'long child', { run_in_background: true }),
        delegate('queued', 'queued second', { run_in_background: true }))
      return 'parent continues'
    },
  }, {
    requestApproval: async () => assert.fail('the background request must use its own approval route'),
    requestBackgroundApproval: async ({ callId }, childId, id) => {
      assert.equal(callId, 'progress')
      assert.equal(store.subagents.get(id, childId)?.parentId, id)
      approval.resolve()
      return true
    },
  }))
  const parentId = parent.id
  agentId = answer(parent.messages, 'long').result.agentId
  const queued = answer(parent.messages, 'queued').result.agentId
  assert.equal(answer(parent.messages, 'long').result.status, 'queued')
  await approval.promise
  await inTool.promise
  const command = async (...calls: ToolCall[]) => ok(await runtime.send({ ...request, sessionId: parentId, text: calls[0].name }, {
    async reply(messages) { return tool(messages, calls[0].id) ? 'parent acknowledged' : batch(...calls) },
  }))
  const steer = await command(call('steer', 'AgentSend', { agentId, prompt: '追加指令' }),
    call('steer-queued', 'AgentSend', { agentId: queued, prompt: '不应进入续跑的旧指令' }),
    call('cancel-queued', 'AgentCancel', { agentId: queued }))
  assert.equal(answer(steer.messages, 'steer').result.status, 'running')
  assert.equal(store.subagents.latest(queued)?.status, 'cancelled')
  assert.deepEqual(store.subagents.messages(agentId).map(({ role }) => role), ['user', 'tool_calls'])
  release.resolve()
  await steered.promise
  const cancelled = await command(call('cancel-running', 'AgentCancel', { agentId }), call('read-progress', 'AgentStatus', { agentId }))
  assert.equal(answer(cancelled.messages, 'cancel-running').result.status, 'cancelled')
  const progress = answer(cancelled.messages, 'read-progress').result
  assert.equal(progress.text, '已保存部分答复')
  assert.ok(progress.messages.some(({ text }: ChatMessage) => text.includes('saved-tool-progress')))
  assert.ok(progress.messages.some(({ text }: ChatMessage) => text === '追加指令'))
  const log = store.subagents.messages(agentId)
  assert.deepEqual(progress.messages.find(({ role }: ChatMessage) => role === 'tool_calls').calls,
    [{ id: 'progress', name: 'slow_tool' }])
  const progressId = progress.messages.find(({ role }: ChatMessage) => role === 'tool').id
  const inspected = await command(call('read-raw', 'AgentStatus', { agentId, messageId: progressId }))
  assert.deepEqual(answer(inspected.messages, 'read-raw').result.message, log.find(({ id }) => id === progressId))
  assert.equal(log.at(-1)?.role, 'turn_cancelled')
  assert.ok(!sessions.get(parentId)!.messages.some(({ role, text }) => role === 'user' && text === '追加指令'))
  const firstEvents = events(cancelled.messages)
  assert.equal(firstEvents.length, 2)
  assert.equal(new Set(firstEvents.map(({ id }) => id)).size, 2)

  const resumeResult = ok(await runtime.send({ ...request, sessionId: parentId, text: 'resume' }, {
    async reply(messages) {
      if (user(messages) === '续跑指令') {
        assert.ok(messages.some(({ text }) => text === '追加指令'))
        return 'resumed result'
      }
      return tool(messages, 'resume') ? 'resume queued'
        : batch(call('resume', 'AgentResume', { agentId, prompt: '续跑指令', run_in_background: true }))
    },
  }))
  assert.equal(answer(resumeResult.messages, 'resume').result.agentId, agentId)
  await resumed.promise
  never.resolve('must not be recorded')
  const reloaded = runtime.getSession(parentId)!
  const allEvents = events(reloaded.messages)
  assert.equal(allEvents.length, 3)
  assert.equal(new Set(allEvents.map(({ id }) => id)).size, 3)
  assert.deepEqual(allEvents.filter(({ data }) => data.agentId === agentId).map(({ data }) => data.status), ['cancelled', 'completed'])
  assert.deepEqual(changes, [parentId, parentId, parentId])
  assert.deepEqual(events((await command(call('check-again', 'AgentStatus', { agentId }))).messages), allEvents)
  assert.ok(store.subagents.messages(agentId).every(({ text }) => text !== 'must not be recorded'))
  const fresh = ok(await runtime.send({ ...request, sessionId: parentId, text: 'resume queued' }, {
    async reply(messages) {
      if (user(messages) === 'queued fresh instruction') {
        assert.ok(!messages.some(({ text }) => text === '不应进入续跑的旧指令'))
        return 'fresh result'
      }
      return tool(messages, 'fresh') ? 'parent acknowledged'
        : batch(call('fresh', 'AgentResume', { agentId: queued, prompt: 'queued fresh instruction' }))
    },
  }))
  assert.equal(answer(fresh.messages, 'fresh').result.text, 'fresh result')
})

test('parent cancellation waits for both foreground forks and preserves their partial answers', { timeout: 5000 }, async (t) => {
  const { runtime, store } = setup(t)
  const stop = new AbortController()
  const started = Promise.withResolvers<void>()
  const seen = new Set<string>()
  const never = Promise.withResolvers<string>()
  const sending = runtime.send(request, {
    async reply(messages, options) {
      const current = user(messages)!
      if (current === request.text) return batch(delegate('one', 'one'), delegate('two', 'two'))
      options!.onText?.('partial ' + current)
      seen.add(current)
      if (seen.size === 2) started.resolve()
      return never.promise
    },
  }, { signal: stop.signal, forkEnabled: true })
  await started.promise
  stop.abort()
  const cancelled = await sending
  assert.equal(cancelled.cancelled, true)
  const { id, messages } = cancelled.conversation!
  assert.equal(runtime.hasSubagentWork(id), false)
  assert.deepEqual(messages.filter((entry) => entry.role === 'tool').map(({ data }) => data.callId), ['one', 'two'])
  for (const callId of ['one', 'two']) {
    const outcome = answer(messages, callId)
    assert.equal(outcome.status, 'cancelled')
    const { agentId, runId, text, error } = outcome.result
    assert.equal(text, 'partial ' + callId)
    assert.equal(error, undefined)
    assert.equal(store.subagents.latest(agentId)?.id, runId)
    assert.equal(store.subagents.latest(agentId)?.status, 'cancelled')
    assert.equal(store.subagents.messages(agentId).at(-1)?.role, 'turn_cancelled')
  }
  never.resolve('late answer')
})

test('a failed terminal write can be retried before resuming a child', async (t) => {
  const { runtime, db, store } = setup(t)
  t.mock.method(console, 'error', () => {})
  db.exec(`CREATE TRIGGER fail_finish BEFORE UPDATE ON subagent_runs
    WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`)
  const parent = ok(await runtime.send(request, {
    async reply(messages) {
      if (user(messages) === 'first reply') return 'saved output'
      return tool(messages, 'delegate') ? 'parent acknowledged' : batch(delegate('delegate', 'first reply'))
    },
  }))
  const { agentId, status } = answer(parent.messages, 'delegate').result
  assert.equal(status, 'failed')
  assert.equal(store.subagents.latest(agentId)?.status, 'running')
  db.exec('DROP TRIGGER fail_finish')
  const resumed = ok(await runtime.send({ ...request, sessionId: parent.id, text: 'resume' }, {
    async reply(messages) {
      if (user(messages) === 'continue') return 'finished retry'
      return tool(messages, 'resumed') ? 'parent acknowledged' : batch(call('resumed', 'AgentResume', {
        agentId, prompt: 'continue',
      }))
    },
  }))
  assert.equal(answer(resumed.messages, 'resumed').result.text, 'finished retry')
  assert.equal(store.subagents.latest(agentId)?.status, 'completed')
})

test('resume uses the current model when the original is unavailable and keeps historical run IDs', async (t) => {
  const { runtime, sessions, store } = setup(t)
  const existing = sessions.recordUser({ ...request, modelRef: 'retired-model', reasoningEffort: 'old' })!
  const parent = ok(await runtime.send({ ...request, sessionId: existing.id }, {
    async reply(messages) {
      if (user(messages) === 'first child') return 'original reply'
      return tool(messages, 'first') ? 'parent done' : batch(delegate('first', 'first child'))
    },
  }))
  const { agentId, runId } = answer(parent.messages, 'first').result
  const unavailable = t.mock.fn(async () => null)
  const resume = ok(await runtime.send({ ...request, sessionId: parent.id, text: 'resume' }, {
    async reply(messages) {
      if (user(messages) === 'resume child') return 'current model reply'
      return tool(messages, 'resume') ? 'parent done' : batch(call('resume', 'AgentResume', { agentId, prompt: 'resume child' }))
    },
  }, { resolveSubagentModel: unavailable }))
  assert.equal(unavailable.mock.callCount(), 1)
  assert.equal(answer(resume.messages, 'resume').result.text, 'current model reply')
  const runList = ok(await runtime.send({ ...request, sessionId: parent.id, text: 'list' }, {
    async reply(messages) {
      if (tool(messages, 'list')) return 'done'
      return batch(call('list', 'AgentStatus', { agentId, runs: true }), call('old', 'AgentStatus', { agentId, runId }))
    },
  }))
  assert.deepEqual(answer(runList.messages, 'list').result.runs.map((run: { runId: string }) => run.runId),
    [store.subagents.latest(agentId)?.id, runId])
  assert.equal(answer(runList.messages, 'old').result.text, 'original reply')
})

test('AgentStatus reads large call arguments by index and archives the lookup as a reference', async (t) => {
  const { runtime, store } = setup(t)
  const args = JSON.stringify({ evidence: '资料'.repeat(1800) })
  const parent = ok(await runtime.send(request, {
    async reply(messages) {
      if (user(messages) === 'child fixture') {
        return tool(messages, 'unknown-tool') ? 'child done' : {
          ...batch({ id: 'unknown-tool', name: 'unregistered', arguments: args }), reasoningContent: 'stored provider field',
        }
      }
      return tool(messages, 'child') ? 'parent done' : batch(delegate('child', 'child fixture'))
    },
  }))
  const { agentId } = answer(parent.messages, 'child').result
  const messageId = store.subagents.messages(agentId).find(({ role }) => role === 'tool_calls')!.id
  const read = ok(await runtime.send({ ...request, sessionId: parent.id, text: 'read raw' }, {
    async reply(messages) {
      return tool(messages, 'argument-tail') ? 'done' : batch(
        call('call-message', 'AgentStatus', { agentId, messageId }),
        call('argument-head', 'AgentStatus', { agentId, messageId, callIndex: 0 }),
        call('argument-tail', 'AgentStatus', { agentId, messageId, callIndex: 0, offset: 3000 }),
        call('reasoning', 'AgentStatus', { agentId, messageId, reasoning: true }),
      )
    },
  }))
  const metadata = answer(read.messages, 'call-message').result.message.data
  assert.deepEqual(metadata.calls, [{ id: 'unknown-tool', name: 'unregistered' }])
  assert.equal(metadata.hasReasoning, true)
  assert.equal(answer(read.messages, 'reasoning').result.reasoningContent, 'stored provider field')
  const head = answer(read.messages, 'argument-head').result
  const tail = answer(read.messages, 'argument-tail').result
  assert.equal(head.nextOffset, 3000)
  assert.equal(head.call.arguments + tail.call.arguments, args)
  ok(await runtime.send({ ...request, sessionId: parent.id, text: 'continue' }, {
    async reply(messages) {
      const archived = answer(messages, 'argument-head')
      assert.equal(archived.agentId, agentId)
      assert.equal(archived.subagentMessageId, messageId)
      assert.equal(archived.result, undefined)
      return 'done'
    },
  }))
})

test('partial replies keep saved text when the stream is blank and point only to the message actually used', (t) => {
  const { sessions } = setup(t)
  const parent = sessions.recordUser(request)!
  const saved = sessions.record(parent, { role: 'tool_calls', text: 'partial reply', data: { calls: [] } })
  assert.deepEqual(partialReply(saved, 0, '\n'), { text: 'partial reply', messageId: saved.messages.at(-1)!.id })
  assert.deepEqual(partialReply(saved, 0, 'partial reply'), { text: 'partial reply' })
})

test('the desktop-facing runtime can list and cancel a background task in its parent session', { timeout: 5000 }, async (t) => {
  const states = new Set<string>()
  const started = Promise.withResolvers<void>()
  const never = Promise.withResolvers<string>()
  const { runtime } = setup(t, undefined, { onBackgroundChange: () => {
    for (const { status } of runtime.backgroundWork()) states.add(status)
  } })
  const result = ok(await runtime.send(request, {
    async reply(messages) {
      if (user(messages) === 'wait') {
        started.resolve()
        return never.promise
      }
      return tool(messages, 'child') ? 'parent done' : batch(delegate('child', 'wait', { run_in_background: true }))
    },
  }))
  await started.promise
  const [{ agentId, parentId }] = runtime.backgroundWork()
  assert.equal(parentId, result.id)
  assert.deepEqual(states, new Set(['queued', 'running']))
  assert.equal(await runtime.cancelBackground('different-session', agentId), false)
  assert.equal(await runtime.cancelBackground(parentId, agentId), true)
  assert.deepEqual(runtime.backgroundWork(), [])
  assert.equal(events(runtime.getSession(parentId)!.messages)[0].data.status, 'cancelled')
})

test('background tools that require approval cannot fall back to the parent approval', { timeout: 5000 }, async (t) => {
  const tools = new ToolRegistry()
  const finished = Promise.withResolvers<void>()
  tools.register({
    definition: { name: 'gated', description: 'Approval fixture', parameters: emptyParameters },
    label: 'Approval fixture', permission: 'ask',
    async run() { assert.fail('unapproved tool was run') },
  })
  const { runtime } = setup(t, tools, { onSessionChange: () => finished.resolve() })
  const approval = t.mock.fn(async () => true)
  const parent = ok(await runtime.send(request, {
    async reply(messages) {
      if (user(messages) === 'background approval') {
        if (!tool(messages, 'gated')) return batch(call('gated', 'gated'))
        assert.equal(answer(messages, 'gated').status, 'denied')
        return 'denied safely'
      }
      return tool(messages, 'start') ? 'ok' : batch(delegate('start', 'background approval', { run_in_background: true }))
    },
  }, { requestApproval: approval }))
  await finished.promise
  assert.equal(approval.mock.callCount(), 0)
  assert.equal(JSON.parse(events(runtime.getSession(parent.id)!.messages)[0].text).text, 'denied safely')
})

test('long background results can be read using the run and message references in their event', { timeout: 5000 }, async (t) => {
  const finished = Promise.withResolvers<void>()
  const { runtime } = setup(t, undefined, { onSessionChange: () => finished.resolve() })
  const longReply = '答复'.repeat(2300)
  const parent = ok(await runtime.send(request, {
    async reply(messages) {
      if (user(messages) === 'long answer') return longReply
      return tool(messages, 'long') ? 'parent acknowledged' : batch(delegate('long', 'long answer', { run_in_background: true }))
    },
  }))
  await finished.promise
  const notification = JSON.parse(events(runtime.getSession(parent.id)!.messages)[0].text)
  const { agentId, runId, messageId } = notification
  assert.equal(notification.truncated, true)
  assert.equal(notification.text.length, 1600)
  assert.equal(typeof messageId, 'string')
  const inspect = (query: Record<string, unknown>) => runtime.send({ ...request, sessionId: parent.id, text: '查阅' }, {
    contextWindow: 8192,
    async reply(messages) {
      const current = messages.slice(messages.findLastIndex((message) => message.role === 'user'))
      if (tool(current, 'read-answer')) return 'parent acknowledged'
      return batch(call('read-answer', 'AgentStatus', { agentId, ...query }))
    },
  })
  const read = async (query: Record<string, unknown>) => {
    const result = ok(await inspect(query))
    return answer(result.messages.slice(result.messages.findLastIndex((message) => message.role === 'user')), 'read-answer').result
  }
  const head = await read({ runId })
  assert.equal(head.nextOffset, 3000)
  const tail = await read({ runId, offset: head.nextOffset })
  assert.equal(head.text + tail.text, longReply)
  const raw = await read({ messageId })
  assert.equal(raw.message.text, head.text)
})

test('failed background replies produce one persisted event and can be reopened for inspection', { timeout: 5000 }, async (t) => {
  const finished = Promise.withResolvers<void>()
  const { runtime, db } = setup(t, undefined, { onSessionChange: () => finished.resolve() })
  const result = ok(await runtime.send(request, {
    async reply(messages) {
      if (user(messages) === 'fails') throw new ModelError('fixture model failure')
      return tool(messages, 'fail') ? 'parent done' : batch(delegate('fail', 'fails', { run_in_background: true }))
    },
  }))
  await finished.promise
  await runtime.close()
  const reopened = new AgentRuntime(new Sessions(new SessionStore(db)))
  const agentId = answer(result.messages, 'fail').result.agentId
  const restored = events(reopened.getSession(result.id)!.messages)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].data.agentId, agentId)
  assert.equal(restored[0].data.status, 'failed')
  assert.equal(JSON.parse(restored[0].text).error, 'fixture model failure')
  assert.deepEqual(events(reopened.getSession(result.id)!.messages), restored)
  await reopened.close()
})

test('adding agent events to existing storage preserves tags and delivers interrupted runs after restart', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, project_path TEXT, updated_at INTEGER NOT NULL, model_ref TEXT) STRICT;
    CREATE TABLE messages (
      sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool_calls', 'tool', 'turn_cancelled')),
      text TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT
    ) STRICT;
    CREATE TABLE session_tags (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, description TEXT NOT NULL,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, PRIMARY KEY (session_id, description)
    ) STRICT;
    INSERT INTO sessions VALUES ('existing', 'Existing chat', NULL, 1, NULL);
    INSERT INTO messages VALUES (10, 'kept-message', 'existing', 'user', 'old conversation', 1, NULL);
    INSERT INTO session_tags VALUES ('existing', 'old tag', 'kept-message');
  `)
  const store = new SessionStore(db)
  const parent = store.get('existing')!
  assert.deepEqual(store.listSessionTags(parent.id), [{ description: 'old tag', messageId: 'kept-message' }])
  const record = {
    id: 'interrupted', parentId: parent.id, callId: 'started', description: 'unfinished work',
    type: 'general-purpose', environment: { ...store.getSummary(parent.id)!, id: 'interrupted' }, tools: [], instructions: '',
  }
  const run = store.subagents.create(record, 'persist this instruction', true)
  store.subagents.start(run.id)
  store.subagents.queueInstruction(record.id, 'crashed before reading')
  store.subagents.append(record.id, { role: 'assistant', text: 'saved before restart' })
  const reopened = new AgentRuntime(new Sessions(new SessionStore(db)))
  const recovered = reopened.getSession(parent.id)!
  assert.equal(recovered.messages[0].id, 'kept-message')
  assert.equal(events(recovered.messages)[0].id, run.id)
  assert.equal(events(recovered.messages)[0].data.status, 'failed')
  assert.equal(JSON.parse(events(recovered.messages)[0].text).text, 'saved before restart')
  assert.equal(JSON.parse(events(recovered.messages)[0].text).messageId, store.subagents.messages(record.id).at(-1)?.id)
  assert.deepEqual(store.subagents.takeInstructions(record.id), [])
  assert.equal(store.subagents.messages(record.id).at(-1)?.text, 'saved before restart')
  assert.deepEqual(store.listSessionTags(parent.id), [{ description: 'old tag', messageId: 'kept-message' }])
  assert.deepEqual(reopened.getSession(parent.id), recovered)
  await reopened.close()
})
