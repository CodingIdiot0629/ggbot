import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { emptyCheckpoint } from '../../../src/agent/context/history.ts'
import type { ChatMessage } from '../../../src/shared/chat.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

test('forkSession copies prefix with intact tool_calls/tool pairs, inherits settings, and truncates future checkpoint state', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = new SessionStore(db)
  const project = store.saveProject(null, 'Demo Project', '/tmp/demo')
  store.insertLibrarySkill({ id: 'sk-1', name: 'Skill One', description: 'desc', tag: '' })

  const messages: ChatMessage[] = [
    { id: 'm1', sessionId: 'root', role: 'user', text: '第一轮问题', createdAt: 10 },
    { id: 'm2', sessionId: 'root', role: 'assistant', text: '第一轮回答', createdAt: 20 },
    { id: 'm3', sessionId: 'root', role: 'user', text: '第二轮调工具', createdAt: 30 },
    {
      id: 'm4',
      sessionId: 'root',
      role: 'tool_calls',
      text: '',
      createdAt: 40,
      data: {
        calls: [
          { id: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' },
          { id: 'c2', name: 'read_file', arguments: '{"path":"b.ts"}' },
        ],
      },
    },
    { id: 'm5', sessionId: 'root', role: 'tool', text: '{"status":"success","result":"A"}', createdAt: 41, data: { callId: 'c1', status: 'success' } },
    { id: 'm6', sessionId: 'root', role: 'tool', text: '{"status":"success","result":"B"}', createdAt: 42, data: { callId: 'c2', status: 'success' } },
    { id: 'm7', sessionId: 'root', role: 'assistant', text: '第二轮回答', createdAt: 50 },
    { id: 'm8', sessionId: 'root', role: 'user', text: '第三轮未来消息', createdAt: 60 },
    { id: 'm9', sessionId: 'root', role: 'assistant', text: '第三轮未来决定：改用方案 Z', createdAt: 70 },
  ]

  store.create(
    {
      id: 'root',
      title: '重构任务',
      projectPath: null,
      projectId: project.id,
      workspacePath: '/tmp/custom-ws',
      updatedAt: 70,
      modelRef: 'model-1',
      reasoningEffort: 'high',
      approvalMode: 'ai_guard',
      reviewMode: true,
    },
    messages,
    false,
    ['sk-1'],
  )

  // Save checkpoint with one summary before fork point (m1..m2) and one summary + state AFTER fork point (m8..m9)
  store.saveContext('root', {
    ...emptyCheckpoint(),
    summaries: [
      { firstId: 'm1', lastId: 'm2', text: '早期摘要', sourceIds: ['m1'] },
      { firstId: 'm8', lastId: 'm9', text: '未来摘要（不应泄漏）', sourceIds: ['m9'] },
    ],
    state: [{ kind: 'decision', text: '改用方案 Z', sourceIds: ['m9'] }],
    stateThroughId: 'm9',
    folded: ['m5'],
    filtered: ['m8'],
    compressions: 2,
    cachedTokens: 888,
  })

  // Fork right at mid-batch tool message m5 -> MUST keep complete tool batch (m4, m5, m6)
  const fork1 = store.forkSession('root', 'm5')
  assert.ok(fork1)
  assert.equal(fork1.parentSessionId, 'root')
  assert.equal(fork1.forkFromMessageId, 'm5')
  assert.equal(fork1.title, '重构任务 · 分支 1')
  assert.equal(fork1.projectId, project.id)
  assert.equal(fork1.workspacePath, '/tmp/custom-ws')
  assert.equal(fork1.modelRef, 'model-1')
  assert.equal(fork1.reasoningEffort, 'high')
  assert.equal(fork1.approvalMode, 'ai_guard')
  assert.equal(fork1.reviewMode, true)
  assert.deepEqual(store.getSessionSkills(fork1.id)?.skillIds, ['sk-1'])

  // 6 messages: m1, m2, m3, m4 (tool_calls), m5 (tool c1), m6 (tool c2)
  assert.equal(fork1.messages.length, 6)
  assert.equal(fork1.messages[3].role, 'tool_calls')
  assert.equal(fork1.messages[4].role, 'tool')
  assert.equal(fork1.messages[5].role, 'tool')
  assert.notEqual(fork1.messages[0].id, 'm1')

  // Verify checkpoint truncation prevents future leak
  const forkCp = store.getContext(fork1.id)
  assert.ok(forkCp)
  assert.equal(forkCp.summaries.length, 1)
  assert.equal(forkCp.summaries[0].text, '早期摘要')
  assert.equal(forkCp.summaries[0].firstId, fork1.messages[0].id)
  assert.equal(forkCp.summaries[0].lastId, fork1.messages[1].id)
  // State through m9 was AFTER fork point -> discarded!
  assert.deepEqual(forkCp.state, [])
  assert.equal(forkCp.stateThroughId, undefined)
  // Folded m5 was remapped to new message ID; filtered m8 was dropped
  assert.deepEqual(forkCp.folded, [fork1.messages[4].id])
  assert.deepEqual(forkCp.filtered, [])
  assert.equal(forkCp.cachedTokens, undefined)

  // Forking a second time from root increments branch index to 分支 2
  const fork2 = store.forkSession('root', 'm7')
  assert.ok(fork2)
  assert.equal(fork2.title, '重构任务 · 分支 2')
  assert.equal(fork2.messages.length, 7)

  // Renaming branch works normally
  assert.equal(store.renameSession(fork2.id, '方案 B 探索'), true)
  assert.equal(store.getSummary(fork2.id)?.title, '方案 B 探索')
})

test('getForkTree builds full family hierarchy including fork subagents and deleting parent preserves children', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = new SessionStore(db)

  store.create({ id: 'root', title: '主线会话', projectPath: null, updatedAt: 100, modelRef: null }, [
    { id: 'r1', sessionId: 'root', role: 'user', text: '设计一个缓存层架构', createdAt: 100 },
    { id: 'r2', sessionId: 'root', role: 'assistant', text: '可以用 LRU 或 LFU 方案。', createdAt: 110 },
  ])

  // Add a fork subagent under root
  store.subagents.create({
    id: 'sub-fork-1',
    parentId: 'root',
    callId: 'call-sub',
    type: 'fork',
    description: '调研 LRU 实现细节',
    environment: { id: 'sub-fork-1', title: '调研 LRU 实现细节', projectPath: null, updatedAt: 115, modelRef: null },
    instructions: 'fork',
    worktree: false,
    fork: {
      throughMessageId: 'r2',
      context: { messages: [], context: { prefix: '', summary: '', state: '', historyLength: 0 } },
    },
  }, '调研细节', false)

  const branchA = store.forkSession('root', 'r2')!
  const branchB = store.forkSession('root', 'r1')!
  const branchA1 = store.forkSession(branchA.id, branchA.messages[1].id)!

  // Querying tree from leaf node branchA1 returns entire 4-session family rooted at 'root'
  const tree = store.getForkTree(branchA1.id)
  assert.ok(tree)
  assert.equal(tree.rootSessionId, 'root')
  assert.equal(tree.currentSessionId, branchA1.id)
  assert.equal(tree.nodes.length, 4)

  const rootNode = tree.nodes.find((n) => n.id === 'root')!
  const nodeA = tree.nodes.find((n) => n.id === branchA.id)!
  const nodeA1 = tree.nodes.find((n) => n.id === branchA1.id)!
  assert.equal(rootNode.depth, 0)
  assert.equal(rootNode.subagents.length, 1)
  assert.equal(rootNode.subagents[0].description, '调研 LRU 实现细节')
  assert.equal(nodeA.depth, 1)
  assert.ok(nodeA.forkFromPreview?.includes('LRU'))
  assert.equal(nodeA1.depth, 2)
  assert.equal(nodeA1.isCurrent, true)

  // Deleting root preserves branchA, branchB, and branchA1 safely with parentSessionId cleared on direct children
  assert.equal(store.deleteSession('root'), true)
  const survivingA = store.get(branchA.id)
  const survivingB = store.get(branchB.id)
  const survivingA1 = store.get(branchA1.id)
  assert.ok(survivingA)
  assert.ok(survivingB)
  assert.ok(survivingA1)
  assert.equal(survivingA.parentSessionId, undefined)
  assert.equal(survivingB.parentSessionId, undefined)
  assert.equal(survivingA1.parentSessionId, branchA.id)
  assert.equal(survivingA.messages.length, 2)

  // BranchA is now the root of its subtree (branchA -> branchA1)
  const subTree = store.getForkTree(branchA1.id)
  assert.ok(subTree)
  assert.equal(subTree.rootSessionId, branchA.id)
  assert.equal(subTree.nodes.length, 2)
})
