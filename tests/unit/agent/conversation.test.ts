import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import { openDatabase } from '../../../src/storage/database.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'
import { ToolRegistry } from '../../../src/agent/tools/tool-registry.ts'
import type { ChatModel } from '../../../src/agent/models/model.ts'
import { defaultSessionTitle } from '../../../src/shared/chat.ts'

test('session tags are saved per session and keep their messages when removed', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const input = { sessionId: null, projectPath: null, text: '消息原文' }
  const first = sessions.recordUser(input)!
  const second = sessions.recordUser(input)!
  const firstTag = { description: '关键决定', messageId: first.messages[0].id }
  const secondTag = { ...firstTag, messageId: second.messages[0].id }
  assert.equal(store.addSessionTag(first.id, secondTag), 'missing')
  assert.equal(store.addSessionTag(first.id, firstTag), 'added')
  assert.equal(store.addSessionTag(first.id, firstTag), 'duplicate')
  assert.equal(store.addSessionTag(second.id, secondTag), 'added')
  const reopened = new SessionStore(db)
  assert.deepEqual(reopened.listSessionTags(first.id), [firstTag])
  assert.deepEqual(reopened.listSessionTags(second.id), [secondTag])
  reopened.deleteSessionTag(first.id, firstTag.description)
  assert.deepEqual(reopened.listSessionTags(first.id), [])
  assert.deepEqual(reopened.listSessionTags(second.id), [secondTag])
  assert.equal(reopened.getMessage(firstTag.messageId)?.text, input.text)
  assert.equal(reopened.deleteSession(second.id), true)
  assert.deepEqual(reopened.listSessionTags(second.id), [])
})

test('new sessions use a short model title for the first message and keep an explicit title', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sessions = new Sessions(new SessionStore(db))
  const runtime = new AgentRuntime(sessions)
  const input = { sessionId: null, projectPath: null, text: 'git status --short\n看看工作区有哪些改动' }
  const replyStarted = Promise.withResolvers<void>()
  const model: ChatModel = {
    async reply() {
      replyStarted.resolve()
      return '聊天模型的回复'
    },
  }
  let titleRequests = 0
  const titleModel: ChatModel = {
    async reply(messages, options) {
      titleRequests++
      assert.deepEqual(messages.map(({ role, text }) => [role, text]), [['user', input.text]])
      assert.deepEqual(options?.tools, [])
      assert.match(options!.context!.prefix, /提炼用户的主要目的/)
      assert.equal(options?.onText, undefined)
      await replyStarted.promise
      return '「查看工作区改动」'
    },
  }
  const generated = await runtime.send(input, model, { titleModel })
  assert.ok(generated.conversation)
  const { id, title, messages } = generated.conversation
  assert.equal(title, '查看工作区改动')
  assert.equal(new Sessions(new SessionStore(db)).get(id)?.title, title)
  assert.deepEqual(messages.map(({ text }) => text), [input.text, '聊天模型的回复'])
  const followUp = await runtime.send({ ...input, sessionId: id, text: '继续' }, model, { titleModel })
  assert.equal(followUp.conversation?.title, title)
  const named = await runtime.send({ ...input, newSessionTitle: '手动名称' }, model, { titleModel })
  assert.equal(named.conversation?.title, '手动名称')
  assert.equal(titleRequests, 1)
})

test('title failures and copied commands keep the default title and preserve the reply', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const runtime = new AgentRuntime(new Sessions(new SessionStore(db)))
  const input = { sessionId: null, projectPath: null, text: 'git status --short\n看看工作区有哪些改动' }
  const model: ChatModel = { async reply() { return '聊天模型的回复' } }
  const titleModels: ChatModel[] = [
    { async reply() { throw new Error('provider error') } },
    { async reply() { return 'git status --short' } },
  ]
  for (const titleModel of titleModels) {
    const result = await runtime.send(input, model, { titleModel })
    assert.equal(result.error, null)
    assert.equal(result.conversation?.title, defaultSessionTitle)
    assert.equal(result.conversation?.messages.at(-1)?.text, '聊天模型的回复')
  }
})

test('fixed replies and full original texts survive reopening with their IDs and order', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ggbot-session-test-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const path = join(folder, 'ggbot.sqlite')
  const question = '第一行\n完整的第二行  \n'
  const fixedReply = '固定回复\n第二行'
  const db = openDatabase(path)
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
  assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
  let conversation
  try {
    const sessions = new Sessions(new SessionStore(db))
    const runtime = new AgentRuntime(sessions)
    const model: ChatModel = {
      async reply(messages) {
        assert.deepEqual(messages.map(({ id }) => sessions.getMessage(id)), messages)
        return fixedReply
      },
    }

    const first = await runtime.send({ sessionId: null, projectPath: 'my-project', modelRef: 'first-model', text: question }, model)
    assert.equal(first.error, null)
    assert.ok(first.conversation)
    assert.equal(first.conversation.modelRef, 'first-model')
    assert.equal(sessions.setModelRef(first.conversation.id, 'chosen-model'), true)
    const second = await runtime.send({
      sessionId: first.conversation.id, projectPath: null, modelRef: 'first-model', text: '追问',
    }, model)
    assert.equal(second.error, null)
    assert.ok(second.conversation)
    assert.equal(second.conversation.id, first.conversation.id)
    assert.equal(second.conversation.modelRef, 'chosen-model')
    assert.deepEqual(second.conversation.messages.slice(0, 2), first.conversation.messages)
    conversation = second.conversation
  } finally {
    db.close()
  }

  const reopened = openDatabase(path)
  try {
    const sessions = new Sessions(new SessionStore(reopened))
    assert.deepEqual(sessions.get(conversation.id), conversation)
    assert.equal(sessions.list()[0].projectPath, 'my-project')
    assert.equal(sessions.list()[0].modelRef, 'chosen-model')
    assert.deepEqual(
      conversation.messages.map(({ role, text }) => [role, text]),
      [['user', question], ['assistant', fixedReply], ['user', '追问'], ['assistant', fixedReply]],
    )
    assert.equal(new Set(conversation.messages.map(({ id }) => id)).size, 4)
    for (const message of conversation.messages) assert.deepEqual(sessions.getMessage(message.id), message)
  } finally {
    reopened.close()
  }
})

test('a failed model call keeps the user message and allows another turn', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ggbot-session-test-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const db = openDatabase(join(folder, 'ggbot.sqlite'))
  try {
    const sessions = new Sessions(new SessionStore(db))
    const runtime = new AgentRuntime(sessions)
    const failed = await runtime.send({ sessionId: null, projectPath: null, text: '已保存' }, {
      async reply() { throw new Error('provider error') },
    })
    assert.ok(failed.error)
    assert.ok(failed.conversation)
    const { id, messages } = failed.conversation
    assert.deepEqual(sessions.get(id)?.messages, messages)

    const next = await runtime.send({ sessionId: id, projectPath: null, text: '继续' }, {
      async reply() { return '成功' },
    })
    assert.deepEqual(next.conversation?.messages.map(({ text }) => text), ['已保存', '继续', '成功'])
  } finally {
    db.close()
  }
})

test('retry after reopening reuses the original user message and saved tool results', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sessions = new Sessions(new SessionStore(db))
  const runtime = new AgentRuntime(sessions, new ToolRegistry())
  const text = '查历史'
  const failed = await runtime.send({ sessionId: null, projectPath: null, text }, {
    async reply(messages) {
      if (messages.some(({ role }) => role === 'tool')) throw new Error('provider interrupted')
      return { text: '', calls: [{
        id: 'original-call', name: 'get_session_message', arguments: JSON.stringify({ id: messages.at(-1)?.id }),
      }] }
    },
  })
  assert.ok(failed.conversation)
  const { id, messages } = failed.conversation
  assert.deepEqual(messages.map(({ role }) => role), ['user', 'tool_calls', 'tool'])
  const restarted = new AgentRuntime(new Sessions(new SessionStore(db)))
  const input = { sessionId: id, projectPath: null, text: '', retryMessageId: messages[0].id }
  const success = await restarted.send(input, {
    async reply(history) {
      assert.deepEqual(history.map(({ id }) => id), messages.map(({ id }) => id))
      return '成功'
    },
  })
  assert.equal(success.error, null)
  assert.deepEqual(success.conversation?.messages.map(({ role }) => role), ['user', 'tool_calls', 'tool', 'assistant'])
  assert.ok((await restarted.send(input, { async reply() { assert.fail('completed turn was retried') } })).error)
})

test('legacy imports keep the old session ID, contents and assigned message IDs', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const store = new SessionStore(db)
    const sessions = new Sessions(store)
    const legacy = {
      id: 'original-session-id',
      title: '原会话',
      updatedAt: 5,
      messages: [{ role: 'user', text: '原文' }],
    } as const
    const records = [{ ...legacy, messages: [...legacy.messages] }]
    sessions.importLegacy(records)
    const imported = sessions.get(legacy.id)
    assert.equal(imported?.messages[0].text, '原文')
    assert.equal(imported?.updatedAt, legacy.updatedAt)
    sessions.importLegacy(records)
    assert.deepEqual(sessions.get(legacy.id), imported)
    assert.equal(store.deleteSession(legacy.id), true)
    sessions.importLegacy(records)
    assert.equal(sessions.get(legacy.id), null)
    assert.equal(sessions.getMessage(imported!.messages[0].id), null)
  } finally {
    db.close()
  }
})

test('project migration preserves session links through workspace changes and removal', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, project_path TEXT,
    updated_at INTEGER NOT NULL, model_ref TEXT) STRICT;
    INSERT INTO sessions VALUES ('old-chat', '旧会话', '/work/old', 10, 'existing-model');`)
  const store = new SessionStore(db)
  const oldProject = store.listProjects()[0]
  const legacy = [{ name: '原项目名', path: '/work/old' }]
  store.importProjects(legacy)
  assert.deepEqual(store.listProjects(), [{ ...oldProject, name: '原项目名' }])
  assert.equal(store.get('old-chat')?.projectId, oldProject.id)

  const moved = store.saveProject(oldProject.id, '已改名', '/work/new')
  assert.equal(store.get('old-chat')?.projectPath, moved.path)
  const sessions = new Sessions(store)
  const conversation = sessions.recordUser({
    sessionId: null, projectId: moved.id, projectPath: null, modelRef: 'model', reasoningEffort: 'high', text: '长'.repeat(100),
  })
  assert.ok(conversation)
  assert.equal(conversation.title, defaultSessionTitle)
  const reopened = new SessionStore(db)
  assert.equal(reopened.get(conversation.id)?.reasoningEffort, 'high')
  assert.equal(reopened.deleteProject(moved.id), true)
  reopened.importProjects(legacy)
  assert.deepEqual(reopened.listProjects(), [])
  assert.equal(reopened.get('old-chat')?.projectId, null)
  assert.deepEqual(reopened.get(conversation.id)?.messages, conversation.messages)
})

test('existing chats retain the former app-wide model and future chats have independent selections', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec([
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, project_path TEXT, updated_at INTEGER NOT NULL) STRICT;',
    "INSERT INTO sessions VALUES ('old-chat', '旧会话', NULL, 10);",
    'CREATE TABLE active_model (singleton INTEGER PRIMARY KEY, model_ref TEXT NOT NULL) STRICT;',
    "INSERT INTO active_model VALUES (1, 'previous-model');",
  ].join(' '))

  const sessions = new Sessions(new SessionStore(db))
  assert.equal(sessions.getModelRef('old-chat'), 'previous-model')
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'active_model'").get(), undefined)
  const created = sessions.recordUser({ sessionId: null, projectPath: null, modelRef: 'first-model', text: '新会话' })
  assert.ok(created)
  assert.equal(sessions.getModelRef(created.id), 'first-model')
  assert.equal(sessions.setModelRef(created.id, 'other-model'), true)
  assert.equal(sessions.getModelRef(created.id), 'other-model')
  assert.equal(sessions.getModelRef('old-chat'), 'previous-model')
})
