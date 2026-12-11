import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import type { ChatModel, ModelToolReply } from '../../../src/agent/models/model.ts'
import { generateReviewRoute, submitReviewRouteToolName } from '../../../src/agent/review/review-route-engine.ts'
import {
  extractWorkspaceGitChanges,
  inspectWorkspaceGitDiffStatus,
  WorkspaceGitDiffError,
} from '../../../src/agent/review/workspace-git-diff.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import type { ChatMessage } from '../../../src/shared/chat.ts'
import {
  buildRouteGraphLayout,
  extractAddedLineNumbers,
  extractChangedRangesFromDiff,
  extractTurnChanges,
  formatNodeFollowUpDraft,
  formatReviewCommentsPrompt,
  isDiffReviewMode,
  relocateNodeTarget,
  shouldAutoTriggerReview,
  type ReviewRouteNode,
} from '../../../src/shared/review-route.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

const execFileAsync = promisify(execFile)

async function runGitTest(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return stdout
}

async function createSampleWorkspace(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ggbot-review-route-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src', 'types.ts'), [
    'export interface Order {',
    '  id: string',
    '  amount: number',
    '}',
    '',
    'export interface OrderResult {',
    '  ok: boolean',
    '  total: number',
    '}',
  ].join('\n'), 'utf8')
  await writeFile(join(dir, 'src', 'service.ts'), [
    "import type { Order, OrderResult } from './types.ts'",
    '',
    'export function validateOrder(order: Order): boolean {',
    '  return order.amount > 0',
    '}',
    '',
    'export function processOrder(order: Order): OrderResult {',
    '  if (!validateOrder(order)) {',
    '    return { ok: false, total: 0 }',
    '  }',
    '  const tax = Math.round(order.amount * 0.1)',
    '  return { ok: true, total: order.amount + tax }',
    '}',
  ].join('\n'), 'utf8')
  return dir
}

test('relocateNodeTarget handles exact match, shifted lines, symbol fallback, and stale code', () => {
  const originalLines = [
    '// header comment',
    '// added line 1',
    '// added line 2',
    'export function processOrder(order: Order): OrderResult {',
    '  if (!validateOrder(order)) {',
    '    return { ok: false, total: 0 }',
    '  }',
    '  return { ok: true, total: order.amount }',
    '}',
  ]

  // Exact match
  const exact = relocateNodeTarget(originalLines, {
    target: { path: 'src/service.ts', startLine: 4, endLine: 9 },
    anchor: {
      symbol: 'processOrder',
      startText: 'export function processOrder(order: Order): OrderResult {',
      endText: '}',
    },
  })
  assert.deepEqual(exact, { startLine: 4, endLine: 9, status: 'exact' })

  // Shifted down by 2 lines (stored target thought it started at line 2)
  const relocated = relocateNodeTarget(originalLines, {
    target: { path: 'src/service.ts', startLine: 2, endLine: 7 },
    anchor: {
      symbol: 'processOrder',
      startText: 'export function processOrder(order: Order): OrderResult {',
      endText: '}',
    },
  })
  assert.deepEqual(relocated, { startLine: 4, endLine: 9, status: 'relocated' })

  // Symbol fallback when startText changed
  const bySymbol = relocateNodeTarget(originalLines, {
    target: { path: 'src/service.ts', startLine: 1, endLine: 5 },
    anchor: {
      symbol: 'validateOrder',
      startText: 'completely deleted line text',
    },
  })
  assert.equal(bySymbol.status, 'relocated')
  assert.equal(bySymbol.startLine, 5)

  // Stale when neither startText nor symbol exists
  const stale = relocateNodeTarget(originalLines, {
    target: { path: 'src/service.ts', startLine: 3, endLine: 6 },
    anchor: {
      symbol: 'removedFunction',
      startText: 'function removedFunction() {',
    },
  })
  assert.equal(stale.status, 'stale')
  assert.equal(stale.startLine, 3)
  assert.equal(stale.endLine, 6)
})

test('extractTurnChanges aggregates edits and diffs accurately and gates auto-trigger', () => {
  const diffA = [
    '--- a/src/service.ts',
    '+++ b/src/service.ts',
    '@@ -1,3 +1,5 @@',
    ' line1',
    '+added1',
    '+added2',
    ' line2',
  ].join('\n')

  const smallTurn: ChatMessage[] = [
    { id: 'u1', sessionId: 's1', role: 'user', text: '修复一个小拼写', createdAt: 1 },
    {
      id: 'tc1',
      sessionId: 's1',
      role: 'tool_calls',
      text: '',
      data: { calls: [{ id: 'c1', name: 'edit_file', arguments: JSON.stringify({ path: 'src/service.ts', oldText: 'a', newText: 'b' }) }] },
      createdAt: 2,
    },
    {
      id: 'tr1',
      sessionId: 's1',
      role: 'tool',
      text: JSON.stringify({ status: 'success', result: { path: 'src/service.ts', replacements: 1, diff: diffA } }),
      data: { callId: 'c1', status: 'success' },
      createdAt: 3,
    },
    { id: 'a1', sessionId: 's1', role: 'assistant', text: '已修复。', createdAt: 4 },
  ]

  const smallChanges = extractTurnChanges(smallTurn)
  assert.equal(smallChanges.assistantMessageId, 'a1')
  assert.equal(smallChanges.files.length, 1)
  assert.equal(smallChanges.changedLines, 2)
  assert.equal(shouldAutoTriggerReview(smallChanges), false)
  assert.deepEqual([...extractAddedLineNumbers(diffA)], [2, 3])

  const multiFileTurn: ChatMessage[] = [
    ...smallTurn,
    { id: 'u2', sessionId: 's1', role: 'user', text: '新增下单模块', createdAt: 10 },
    {
      id: 'tc2',
      sessionId: 's1',
      role: 'tool_calls',
      text: '',
      data: {
        calls: [
          { id: 'c2', name: 'edit_file', arguments: JSON.stringify({ path: 'src/service.ts', oldText: 'a', newText: 'b' }) },
          { id: 'c3', name: 'write_file', arguments: JSON.stringify({ path: 'src/types.ts', content: 'export type A = 1\n' }) },
        ],
      },
      createdAt: 11,
    },
    {
      id: 'tr2',
      sessionId: 's1',
      role: 'tool',
      text: JSON.stringify({ status: 'success', result: { path: 'src/service.ts', replacements: 1, diff: diffA } }),
      data: { callId: 'c2', status: 'success' },
      createdAt: 12,
    },
    {
      id: 'tr3',
      sessionId: 's1',
      role: 'tool',
      text: JSON.stringify({ status: 'success', result: { path: 'src/types.ts', created: true, bytes: 18, lines: 1 } }),
      data: { callId: 'c3', status: 'success' },
      createdAt: 13,
    },
    { id: 'a2', sessionId: 's1', role: 'assistant', text: '已实现下单模块。', createdAt: 14 },
  ]

  const bigChanges = extractTurnChanges(multiFileTurn)
  assert.equal(bigChanges.assistantMessageId, 'a2')
  assert.equal(bigChanges.files.length, 2)
  assert.equal(shouldAutoTriggerReview(bigChanges), true)
})

test('generateReviewRoute grounds line numbers, allows same file in multiple nodes, and recovers from invalid path', async (t) => {
  const workspacePath = await createSampleWorkspace(t)
  let round = 0
  const model: ChatModel = {
    async reply(messages): Promise<string | ModelToolReply> {
      round++
      if (round === 1) {
        return {
          text: '',
          calls: [{
            id: 'call-read',
            name: 'read_file',
            arguments: JSON.stringify({ path: 'src/service.ts', startLine: 1, limit: 50 }),
          }],
        }
      }
      if (round === 2) {
        // Intentionally submit a non-existent path to test server-side grounding feedback & recovery
        return {
          text: '',
          calls: [{
            id: 'call-bad-submit',
            name: submitReviewRouteToolName,
            arguments: JSON.stringify({
              title: '订单处理链路审查',
              overview: '先看入口与校验，再看主计算逻辑。',
              nodes: [{
                title: '不存在的文件',
                kind: 'core',
                changeKind: 'changed',
                path: 'src/missing.ts',
                startLine: 1,
                endLine: 3,
                explanation: '错误路径测试',
              }],
            }),
          }],
        }
      }
      // Verify the model received the tool error from round 2
      const lastTool = messages.at(-1)
      assert.equal(lastTool?.role, 'tool')
      assert.equal(lastTool?.data.status, 'error')

      // Now submit a valid route where src/service.ts appears TWICE in different nodes,
      // and node 3 intentionally passes drifted line numbers (startLine: 4 instead of 7) with anchor
      return {
        text: '',
        calls: [{
          id: 'call-good-submit',
          name: submitReviewRouteToolName,
          arguments: JSON.stringify({
            title: '订单校验与计税链路',
            overview: '从类型约束出发，经过校验函数，再回到主流程计税逻辑。',
            groups: [
              { id: 'g1', title: '第一阶段：前置约定与校验' },
              { id: 'g2', title: '第二阶段：核心计算' },
            ],
            nodes: [
              {
                id: 'n1',
                groupId: 'g1',
                title: '校验入口：检查订单金额合法性',
                kind: 'entry',
                changeKind: 'changed',
                path: 'src/service.ts',
                startLine: 3,
                endLine: 5,
                explanation: '确保金额为正数，拦住非法订单。',
                transition: '先确认 Order 类型定义',
              },
              {
                id: 'n2',
                groupId: 'g1',
                title: '订单类型与返回结构',
                kind: 'data_flow',
                changeKind: 'context',
                path: 'src/types.ts',
                startLine: 1,
                endLine: 9,
                explanation: '未改动但理解后续返回值必备的类型声明。',
                transition: '回到 service.ts 查看计税实现',
              },
              {
                id: 'n3',
                groupId: 'g2',
                title: '主流程：计税并组装结果',
                kind: 'core',
                changeKind: 'changed',
                path: 'src/service.ts',
                startLine: 4,
                endLine: 10,
                anchor: {
                  symbol: 'processOrder',
                  startText: 'export function processOrder(order: Order): OrderResult {',
                  endText: '}',
                },
                explanation: '按 10% 计算税费并返回总价。',
                reviewChecklist: ['确认税率四舍五入是否符合财务精度要求'],
              },
            ],
          }),
        }],
      }
    },
  }

  const route = await generateReviewRoute({
    sessionId: 'session-1',
    workspacePath,
    mode: 'turn_review',
    sourceMessageId: 'assistant-1',
    model,
    signal: new AbortController().signal,
  })

  assert.equal(route.mode, 'turn_review')
  assert.equal(route.nodes.length, 3)
  assert.equal(route.groups.length, 2)
  // Same file appears in node 1 and node 3
  assert.equal(route.nodes[0].target.path, 'src/service.ts')
  assert.equal(route.nodes[1].target.path, 'src/types.ts')
  assert.equal(route.nodes[2].target.path, 'src/service.ts')
  // Node 1 had anchor auto-populated from real file line 3
  assert.equal(route.nodes[0].anchor?.startText, 'export function validateOrder(order: Order): boolean {')
  // Node 3 drifted line 4 was grounded to actual line 7 via anchor!
  assert.equal(route.nodes[2].target.startLine, 7)
  assert.equal(route.nodes[2].target.endLine, 13)
  assert.deepEqual(route.nodes[2].reviewChecklist, ['确认税率四舍五入是否符合财务精度要求'])
})

test('generateReviewRoute supports standalone module_tour mode and JSON text fallback', async (t) => {
  const workspacePath = await createSampleWorkspace(t)
  const model: ChatModel = {
    async reply(): Promise<string> {
      return [
        '已分析完成，路线如下：',
        '```json',
        JSON.stringify({
          title: '订单模块导览',
          overview: '按类型与核心实现理解订单模块。',
          nodes: [{
            title: '核心下单函数',
            kind: 'core',
            changeKind: 'changed', // should be normalized to 'context' for module_tour
            path: 'src/service.ts',
            startLine: 7,
            endLine: 13,
            explanation: '负责校验并计算订单总金额。',
          }],
        }),
        '```',
      ].join('\n')
    },
  }

  const route = await generateReviewRoute({
    sessionId: 'session-tour',
    workspacePath,
    mode: 'module_tour',
    instruction: '帮我理解订单处理模块',
    model,
    signal: new AbortController().signal,
  })

  assert.equal(route.mode, 'module_tour')
  assert.equal(route.sourceMessageId, null)
  assert.equal(route.instruction, '帮我理解订单处理模块')
  assert.equal(route.nodes[0].changeKind, 'context')
  assert.equal(route.nodes[0].target.startLine, 7)
})

test('review_mode and review_routes persist in SQLite, format follow-up/comments, and cascade on session delete', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = new SessionStore(db)
  const sessions = new Sessions(store)

  const session = sessions.createEmptySession({
    title: '审查测试会话',
    reviewMode: true,
  })
  assert.equal(session.reviewMode, true)
  assert.equal(sessions.getReviewMode(session.id), true)

  assert.equal(sessions.setReviewMode(session.id, false), true)
  assert.equal(sessions.getReviewMode(session.id), false)
  assert.equal(sessions.setReviewMode(session.id, true), true)

  const saved = store.reviewRoutes.save({
    id: 'route-1',
    sessionId: session.id,
    sourceMessageId: null,
    mode: 'module_tour',
    title: '订单导览',
    overview: '总览',
    groups: [],
    nodes: [
      {
        id: 'n1',
        title: '金额校验',
        kind: 'entry',
        changeKind: 'context',
        target: { path: 'src/service.ts', startLine: 3, endLine: 5 },
        explanation: '校验金额 > 0',
      },
      {
        id: 'n2',
        title: '税费计算',
        kind: 'core',
        changeKind: 'context',
        target: { path: 'src/service.ts', startLine: 7, endLine: 13 },
        explanation: '计算 10% 税费',
      },
    ],
    checkedNodeIds: [],
    comments: [],
    createdAt: 1000,
    updatedAt: 1000,
  })

  const updated = store.reviewRoutes.updateProgress(
    saved.id,
    ['n1', 'nonexistent-id'],
    [
      { nodeId: 'n2', text: '税率建议提取为可配置常量', updatedAt: 2000 },
      { nodeId: 'n1', text: '   ', updatedAt: 2000 },
      { nodeId: 'nonexistent-id', text: '会被过滤掉', updatedAt: 2000 },
    ],
  )
  assert.ok(updated)
  assert.deepEqual(updated.checkedNodeIds, ['n1'])
  assert.equal(updated.comments.length, 1)
  assert.equal(updated.comments[0].nodeId, 'n2')

  const followUp = formatNodeFollowUpDraft(updated, updated.nodes[0])
  assert.match(followUp, /src\/service\.ts:3-5/)
  assert.match(followUp, /金额校验/)

  const reviewPrompt = formatReviewCommentsPrompt(updated)
  assert.match(reviewPrompt, /订单导览/)
  assert.match(reviewPrompt, /1\. \[税费计算\] `src\/service\.ts:7-13`/)
  assert.match(reviewPrompt, /税率建议提取为可配置常量/)

  assert.equal(store.reviewRoutes.listBySession(session.id).length, 1)
  assert.equal(store.deleteSession(session.id), true)
  assert.equal(store.reviewRoutes.listBySession(session.id).length, 0)
})


test('buildRouteGraphLayout produces serpentine coordinates, turn curves, and same-file revisit links', () => {
  const sampleNodes: ReviewRouteNode[] = Array.from({ length: 8 }, (_, index) => ({
    id: `n-${index + 1}`,
    title: `步骤 ${index + 1}`,
    kind: 'core',
    changeKind: 'changed',
    target: {
      path: index === 0 || index === 2 || index === 6 ? 'src/service.ts' : `src/mod-${index}.ts`,
      startLine: 1 + index * 5,
      endLine: 4 + index * 5,
    },
    explanation: '说明',
  }))

  const layout = buildRouteGraphLayout(sampleNodes, { maxColumns: 4 })
  assert.equal(layout.columns, 4)
  assert.equal(layout.rows, 2)
  assert.equal(layout.nodes.length, 8)
  assert.equal(layout.edges.length, 7)

  // Row 0 flows left-to-right (cols 0, 1, 2, 3)
  assert.deepEqual(layout.nodes.slice(0, 4).map((n) => n.col), [0, 1, 2, 3])
  // Row 1 flows right-to-left (cols 3, 2, 1, 0)
  assert.deepEqual(layout.nodes.slice(4, 8).map((n) => n.col), [3, 2, 1, 0])

  // Horizontal arrow angles: 0 on row 0, 180 on row 1; turn edge 3 -> 4 points down (90)
  assert.equal(layout.edges[0].arrowAngle, 0)
  assert.equal(layout.edges[3].kind, 'turn')
  assert.equal(layout.edges[3].arrowAngle, 90)
  assert.match(layout.edges[3].d, /^M .* C /)
  assert.equal(layout.edges[4].arrowAngle, 180)

  // Same-file revisit detection across steps 1, 3, and 7 (0-based 0, 2, 6)
  assert.equal(layout.nodes[0].revisitedFile, true)
  assert.deepEqual(layout.nodes[0].sameFileIndices, [0, 2, 6])
  assert.equal(layout.nodes[2].fileColorIndex, layout.nodes[6].fileColorIndex)
  assert.equal(layout.nodes[1].revisitedFile, false)
})

test('relocateNodeTarget resists weak endText brace mismatch and uses symbol hint to disambiguate', () => {
  const lines = [
    'export function alpha() {',
    '  if (true) {',
    '    return 1',
    '  }',
    '  return 2',
    '}',
    '',
    'export function beta() {',
    '  if (true) {',
    '    return 1',
    '  }',
    '  const extra = 3',
    '  return extra',
    '}',
  ]

  // Even when endText is '}', refineEnd should NOT snap early to inner '}' at line 4
  const exactEnd = relocateNodeTarget(lines, {
    target: { path: 'src/a.ts', startLine: 1, endLine: 6 },
    anchor: { symbol: 'alpha', startText: 'export function alpha() {', endText: '}' },
  })
  assert.deepEqual(exactEnd, { startLine: 1, endLine: 6, status: 'exact' })

  // Duplicate startText 'if (true) {' disambiguates toward beta() via symbol hint
  const disambiguated = relocateNodeTarget(lines, {
    target: { path: 'src/a.ts', startLine: 6, endLine: 11 },
    anchor: { symbol: 'beta', startText: 'if (true) {' },
  })
  assert.equal(disambiguated.status, 'relocated')
  assert.equal(disambiguated.startLine, 9)
})

test('extractChangedRangesFromDiff handles deletion-leading hunks and extractTurnChanges preserves created files across edits', () => {
  const delOnlyDiff = [
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,3 +10,1 @@',
    '-removed line 1',
    '-removed line 2',
    ' kept line',
  ].join('\n')
  const parsed = extractChangedRangesFromDiff(delOnlyDiff)
  assert.equal(parsed.changedLines, 2)
  assert.deepEqual(parsed.ranges, [{ startLine: 10, endLine: 10 }])

  const followUpDiff = [
    '--- a/src/new.ts',
    '+++ b/src/new.ts',
    '@@ -1,2 +1,3 @@',
    ' export const a = 1',
    '+export const b = 2',
    ' export const c = 3',
  ].join('\n')

  const messages: ChatMessage[] = [
    { id: 'u1', sessionId: 's1', role: 'user', text: '新建并微调文件', createdAt: 1 },
    {
      id: 'tc1',
      sessionId: 's1',
      role: 'tool_calls',
      text: '',
      data: {
        calls: [
          { id: 'c1', name: 'write_file', arguments: JSON.stringify({ path: 'src/new.ts', content: 'export const a = 1\nexport const c = 3\n' }) },
          { id: 'c2', name: 'edit_file', arguments: JSON.stringify({ path: 'src/new.ts', oldText: 'a = 1', newText: 'a = 1\nexport const b = 2' }) },
        ],
      },
      createdAt: 2,
    },
    {
      id: 'tr1',
      sessionId: 's1',
      role: 'tool',
      text: JSON.stringify({ status: 'success', result: { path: 'src/new.ts', created: true, bytes: 38, lines: 2 } }),
      data: { callId: 'c1', status: 'success' },
      createdAt: 3,
    },
    {
      id: 'tr2',
      sessionId: 's1',
      role: 'tool',
      text: JSON.stringify({ status: 'success', result: { path: 'src/new.ts', replacements: 1, diff: followUpDiff } }),
      data: { callId: 'c2', status: 'success' },
      createdAt: 4,
    },
    { id: 'a1', sessionId: 's1', role: 'assistant', text: '已完成', createdAt: 5 },
  ]

  const summary = extractTurnChanges(messages)
  assert.equal(summary.files.length, 1)
  assert.equal(summary.files[0].created, true)
  assert.equal(summary.files[0].edits, 2)
  assert.equal(summary.files[0].diff, '')
})

test('generateReviewRoute reports field-level Ajv errors, rejects stale anchors & interleaved groups, prefetches tree, and emits progress', async (t) => {
  const workspacePath = await createSampleWorkspace(t)
  const progressEvents: string[] = []
  let round = 0
  let firstUserPrompt = ''

  const model: ChatModel = {
    async reply(messages): Promise<string | ModelToolReply> {
      round++
      if (round === 1) {
        firstUserPrompt = messages[0]?.text ?? ''
        // Trigger a schema validation error (empty nodes array) to verify Ajv error detail reaches the model
        return {
          text: '',
          calls: [{
            id: 'call-schema-bad',
            name: submitReviewRouteToolName,
            arguments: JSON.stringify({ title: '测试', overview: '测试', nodes: [] }),
          }],
        }
      }
      if (round === 2) {
        const prev = messages.at(-1)
        assert.equal(prev?.role, 'tool')
        assert.equal(prev?.data.status, 'error')
        assert.match(prev?.text ?? '', /nodes/)

        // Trigger stale anchor error
        return {
          text: '',
          calls: [{
            id: 'call-stale-anchor',
            name: submitReviewRouteToolName,
            arguments: JSON.stringify({
              title: '订单导览',
              overview: '总览',
              nodes: [{
                title: '不存在的锚点',
                kind: 'core',
                changeKind: 'context',
                path: 'src/service.ts',
                startLine: 1,
                endLine: 5,
                anchor: { startText: 'export function totallyHallucinatedFunction() {' },
                explanation: '测试失配拦截',
              }],
            }),
          }],
        }
      }
      if (round === 3) {
        const prev = messages.at(-1)
        assert.equal(prev?.role, 'tool')
        assert.equal(prev?.data.status, 'error')
        assert.match(prev?.text ?? '', /找不到锚点代码/)

        // Trigger non-contiguous group error (g1 -> g2 -> g1)
        return {
          text: '',
          calls: [{
            id: 'call-bad-groups',
            name: submitReviewRouteToolName,
            arguments: JSON.stringify({
              title: '订单导览',
              overview: '总览',
              groups: [
                { id: 'g1', title: '阶段一' },
                { id: 'g2', title: '阶段二' },
              ],
              nodes: [
                { groupId: 'g1', title: '类型', kind: 'data_flow', changeKind: 'context', path: 'src/types.ts', startLine: 1, endLine: 4, explanation: '类型定义' },
                { groupId: 'g2', title: '校验', kind: 'entry', changeKind: 'context', path: 'src/service.ts', startLine: 3, endLine: 5, explanation: '校验金额' },
                { groupId: 'g1', title: '计税', kind: 'core', changeKind: 'context', path: 'src/service.ts', startLine: 7, endLine: 13, explanation: '计算税费' },
              ],
            }),
          }],
        }
      }

      const prev = messages.at(-1)
      assert.equal(prev?.role, 'tool')
      assert.equal(prev?.data.status, 'error')
      assert.match(prev?.text ?? '', /不连续/)

      // Finally submit a clean contiguous route (with an unused group g3 that should be pruned)
      return {
        text: '',
        calls: [{
          id: 'call-valid',
          name: submitReviewRouteToolName,
          arguments: JSON.stringify({
            title: '订单处理主链路',
            overview: '先看数据结构，再沿校验进入核心计税实现。',
            groups: [
              { id: 'g3', title: '空分组' },
              { id: 'g2', title: '核心执行' },
              { id: 'g1', title: '前置类型' },
            ],
            nodes: [
              {
                id: 'n1',
                groupId: 'g1',
                title: '订单数据结构',
                kind: 'data_flow',
                changeKind: 'context',
                path: 'src/types.ts',
                startLine: 1,
                endLine: 9,
                anchor: { symbol: 'Order', startText: 'export interface Order {' },
                explanation: '定义输入订单与输出结果的契约。',
                transition: '带着 Order 类型进入校验函数',
              },
              {
                id: 'n2',
                groupId: 'g2',
                title: '订单校验与计税',
                kind: 'core',
                changeKind: 'context',
                path: 'src/service.ts',
                startLine: 3,
                endLine: 13,
                anchor: { symbol: 'validateOrder', startText: 'export function validateOrder(order: Order): boolean {' },
                explanation: '校验金额合法性后按 10% 计税。',
              },
            ],
          }),
        }],
      }
    },
  }

  const route = await generateReviewRoute({
    sessionId: 'session-strict',
    workspacePath,
    mode: 'module_tour',
    instruction: '帮我理解订单处理链路',
    recentContext: '用户：刚才在看税费计算',
    onProgress: (detail) => progressEvents.push(detail),
    model,
    signal: new AbortController().signal,
  })

  // Prefetched workspace tree and recentContext should be included in the initial prompt
  assert.match(firstUserPrompt, /工作区目录概览/)
  assert.match(firstUserPrompt, /service\.ts/)
  assert.match(firstUserPrompt, /刚才在看税费计算/)
  assert.ok(progressEvents.length >= 2)

  // Empty group g3 pruned, groups ordered by first appearance (g1 then g2)
  assert.deepEqual(route.groups.map((g) => g.id), ['g1', 'g2'])

  // Group start metadata in layout & relocated ranges in formatReviewCommentsPrompt
  const graph = buildRouteGraphLayout(route.nodes)
  assert.equal(graph.nodes[0].groupId, 'g1')
  assert.equal(graph.nodes[0].isGroupStart, true)
  assert.equal(graph.nodes[1].groupId, 'g2')
  assert.equal(graph.nodes[1].isGroupStart, true)

  const prompt = formatReviewCommentsPrompt(
    { ...route, comments: [{ nodeId: 'n2', text: '税率建议提取常量', updatedAt: 1 }] },
    new Map([['n2', { startLine: 10, endLine: 20 }]]),
  )
  assert.match(prompt, /src\/service\.ts:10-20/)
})

test('workspace git diff inspector & extractor handle non-git, unborn HEAD, uncommitted vs unstaged, untracked, deleted, binary, and lockfiles', async (t) => {
  // 1. Non-git directory
  const nonGitDir = await mkdtemp(join(tmpdir(), 'ggbot-review-nongit-'))
  t.after(() => rm(nonGitDir, { recursive: true, force: true }))
  const nonGitStatus = await inspectWorkspaceGitDiffStatus(nonGitDir)
  assert.equal(nonGitStatus.isGitRepo, false)
  assert.ok(nonGitStatus.error)
  await assert.rejects(() => extractWorkspaceGitChanges(nonGitDir, 'uncommitted'), WorkspaceGitDiffError)

  // 2. Fresh Git repo with unborn HEAD (0 commits)
  const repoDir = await mkdtemp(join(tmpdir(), 'ggbot-review-git-'))
  t.after(() => rm(repoDir, { recursive: true, force: true }))
  await runGitTest(repoDir, ['init'])
  await runGitTest(repoDir, ['config', 'user.email', 'test@example.com'])
  await runGitTest(repoDir, ['config', 'user.name', 'Test User'])

  await mkdir(join(repoDir, 'src'), { recursive: true })
  await writeFile(join(repoDir, 'src', 'init.ts'), 'export const init = 1\n', 'utf8')
  await runGitTest(repoDir, ['add', 'src/init.ts'])
  await writeFile(join(repoDir, 'src', 'untracked-init.ts'), 'export const u = 2\n', 'utf8')

  const unbornStatus = await inspectWorkspaceGitDiffStatus(repoDir)
  assert.equal(unbornStatus.isGitRepo, true)
  assert.equal(unbornStatus.hasHead, false)
  assert.equal(unbornStatus.uncommittedCount, 2)
  assert.equal(unbornStatus.stagedCount, 1)
  assert.equal(unbornStatus.unstagedCount, 1)
  assert.equal(unbornStatus.untrackedCount, 1)

  const unbornUncommitted = await extractWorkspaceGitChanges(repoDir, 'uncommitted')
  assert.deepEqual(unbornUncommitted.changes.files.map((f) => f.path).sort(), ['src/init.ts', 'src/untracked-init.ts'])
  assert.equal(unbornUncommitted.changes.files.every((f) => f.created), true)

  const unbornUnstaged = await extractWorkspaceGitChanges(repoDir, 'unstaged')
  assert.deepEqual(unbornUnstaged.changes.files.map((f) => f.path), ['src/untracked-init.ts'])

  // 3. Commit baseline files, then create mixed staged/unstaged/untracked/deleted/binary/lockfile changes
  await writeFile(join(repoDir, 'src', 'staged.ts'), 'export const a = 1\n', 'utf8')
  await writeFile(join(repoDir, 'src', 'unstaged.ts'), 'export const b = 1\n', 'utf8')
  await writeFile(join(repoDir, 'src', 'legacy.ts'), 'export const oldVal = true\n', 'utf8')
  await writeFile(join(repoDir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8')
  await runGitTest(repoDir, ['add', '.'])
  await runGitTest(repoDir, ['commit', '-m', 'initial'])

  // Clean workspace throws
  const cleanStatus = await inspectWorkspaceGitDiffStatus(repoDir)
  assert.equal(cleanStatus.isGitRepo, true)
  assert.equal(cleanStatus.hasHead, true)
  assert.equal(cleanStatus.uncommittedCount, 0)
  await assert.rejects(() => extractWorkspaceGitChanges(repoDir, 'uncommitted'), WorkspaceGitDiffError)

  // Staged-only change: unstaged scope should throw helpful message mentioning staged count
  await writeFile(join(repoDir, 'src', 'staged.ts'), 'export const a = 2\nexport const a2 = 3\n', 'utf8')
  await runGitTest(repoDir, ['add', 'src/staged.ts'])
  await assert.rejects(
    () => extractWorkspaceGitChanges(repoDir, 'unstaged'),
    (err: unknown) => err instanceof WorkspaceGitDiffError && /已暂存/.test(err.message),
  )

  // Add unstaged edit, untracked file, deleted file, lockfile edit, and binary file
  await writeFile(join(repoDir, 'src', 'unstaged.ts'), 'export const b = 2\nexport const b2 = 4\n', 'utf8')
  await writeFile(join(repoDir, 'src', 'new-agent.ts'), 'export function addedByAgent() {\n  return 42\n}\n', 'utf8')
  await rm(join(repoDir, 'src', 'legacy.ts'))
  await writeFile(join(repoDir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n', 'utf8')
  await writeFile(join(repoDir, 'src', 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))

  const mixedStatus = await inspectWorkspaceGitDiffStatus(repoDir)
  assert.equal(mixedStatus.isGitRepo, true)
  assert.equal(mixedStatus.hasHead, true)
  assert.equal(mixedStatus.stagedCount, 1)
  assert.equal(mixedStatus.untrackedCount, 2) // new-agent.ts + blob.bin
  assert.equal(mixedStatus.deletedCount, 1)
  assert.equal(mixedStatus.uncommittedCount, 6)
  assert.equal(mixedStatus.unstagedCount, 5) // excludes src/staged.ts

  const allUncommitted = await extractWorkspaceGitChanges(repoDir, 'uncommitted')
  const byPathAll = new Map(allUncommitted.changes.files.map((f) => [f.path, f]))
  assert.equal(byPathAll.size, 6)
  assert.equal(byPathAll.get('src/staged.ts')?.staged, true)
  assert.match(byPathAll.get('src/staged.ts')?.diff ?? '', /\+export const a2 = 3/)
  assert.match(byPathAll.get('src/unstaged.ts')?.diff ?? '', /\+export const b2 = 4/)
  assert.equal(byPathAll.get('src/new-agent.ts')?.created, true)
  assert.equal(byPathAll.get('src/new-agent.ts')?.changedLines, 3)
  assert.equal(byPathAll.get('src/legacy.ts')?.deleted, true)
  assert.equal(byPathAll.get('package-lock.json')?.omittedReason, 'lockfile')
  assert.equal(byPathAll.get('package-lock.json')?.diff, '')
  assert.equal(byPathAll.get('src/blob.bin')?.binary, true)
  assert.equal(byPathAll.get('src/blob.bin')?.omittedReason, 'binary')

  const onlyUnstaged = await extractWorkspaceGitChanges(repoDir, 'unstaged')
  const byPathUnstaged = new Map(onlyUnstaged.changes.files.map((f) => [f.path, f]))
  assert.equal(byPathUnstaged.has('src/staged.ts'), false)
  assert.equal(byPathUnstaged.has('src/unstaged.ts'), true)
  assert.equal(byPathUnstaged.has('src/new-agent.ts'), true)
  assert.equal(byPathUnstaged.has('src/legacy.ts'), true)

  // 4. End-to-end generateReviewRoute in workspace_diff mode
  let capturedPrompt = ''
  const model: ChatModel = {
    async reply(messages): Promise<string | ModelToolReply> {
      capturedPrompt = messages[0]?.text ?? ''
      return {
        text: '',
        calls: [{
          id: 'call-ws-submit',
          name: submitReviewRouteToolName,
          arguments: JSON.stringify({
            title: '工作区累计改动审查',
            overview: '本次改动移除了 legacy.ts，并新增了 addedByAgent 与 unstaged 更新。',
            nodes: [
              {
                id: 'n1',
                title: '查看未暂存修改',
                kind: 'core',
                changeKind: 'changed',
                path: 'src/unstaged.ts',
                startLine: 1,
                endLine: 2,
                anchor: { startText: 'export const b = 2' },
                explanation: '更新了 b 并新增 b2。',
                transition: '接着查看新建文件 addedByAgent',
              },
              {
                id: 'n2',
                title: '新建模块实现',
                kind: 'core',
                changeKind: 'changed',
                path: 'src/new-agent.ts',
                startLine: 1,
                endLine: 3,
                anchor: { symbol: 'addedByAgent', startText: 'export function addedByAgent() {' },
                explanation: '外部 Agent 新增的函数实现。',
                transition: '对照未改动基础文件 init.ts',
              },
              {
                id: 'n3',
                title: '未改动上下文文件',
                kind: 'state',
                changeKind: 'changed', // should normalize to 'context' because init.ts was not modified
                path: 'src/init.ts',
                startLine: 1,
                endLine: 1,
                anchor: { startText: 'export const init = 1' },
                explanation: '未改动但用于对比。',
              },
            ],
          }),
        }],
      }
    },
  }

  assert.equal(isDiffReviewMode('workspace_diff'), true)
  assert.equal(isDiffReviewMode('turn_review'), true)
  assert.equal(isDiffReviewMode('module_tour'), false)

  const route = await generateReviewRoute({
    sessionId: 'session-ws',
    workspacePath: repoDir,
    mode: 'workspace_diff',
    diffScope: 'unstaged',
    changes: onlyUnstaged.changes,
    instruction: '重点检查新增函数',
    recentContext: '用户：刚才跑了另一个 agent',
    model,
    signal: new AbortController().signal,
  })

  assert.match(capturedPrompt, /未暂存改动/)
  assert.match(capturedPrompt, /切勿将其路径作为路线节点 target/)
  assert.match(capturedPrompt, /重点检查新增函数/)
  assert.match(capturedPrompt, /刚才跑了另一个 agent/)

  assert.equal(route.mode, 'workspace_diff')
  assert.equal(route.diffScope, 'unstaged')
  assert.equal(route.nodes[0].changeKind, 'changed')
  assert.equal(route.nodes[1].changeKind, 'changed')
  assert.equal(route.nodes[2].changeKind, 'context')
  const diffPaths = (route.fileDiffs ?? []).map((d) => d.path).sort()
  assert.deepEqual(diffPaths, ['src/new-agent.ts', 'src/unstaged.ts'])
})

test('ReviewRouteStore migrates legacy CHECK constraint and persists workspace_diff routes with diffScope', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  // Simulate legacy schema before workspace_diff mode existed
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      project_id TEXT,
      updated_at INTEGER NOT NULL,
      model_ref TEXT,
      reasoning_effort TEXT,
      workspace_path TEXT,
      approval_mode TEXT,
      review_mode INTEGER NOT NULL DEFAULT 0,
      architect_editor TEXT,
      parent_session_id TEXT,
      fork_from_message_id TEXT
    ) STRICT;
    CREATE TABLE review_routes (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      source_message_id TEXT,
      mode TEXT NOT NULL CHECK (mode IN ('turn_review', 'module_tour')),
      title TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    INSERT INTO sessions (id, title, updated_at) VALUES ('s-legacy', 'Legacy', 100);
    INSERT INTO review_routes (id, session_id, source_message_id, mode, title, payload, created_at, updated_at)
    VALUES ('r-legacy', 's-legacy', NULL, 'module_tour', '旧导览', '{"overview":"旧总览","groups":[],"nodes":[],"checkedNodeIds":[],"comments":[]}', 100, 100);
  `)

  const store = new SessionStore(db)
  const saved = store.reviewRoutes.save({
    id: 'r-ws',
    sessionId: 's-legacy',
    sourceMessageId: null,
    mode: 'workspace_diff',
    diffScope: 'unstaged',
    title: '工作区未暂存审查',
    overview: '审查未暂存改动',
    groups: [],
    nodes: [{
      id: 'n1',
      title: '改动点',
      kind: 'core',
      changeKind: 'changed',
      target: { path: 'src/a.ts', startLine: 1, endLine: 5 },
      explanation: '说明',
    }],
    checkedNodeIds: [],
    comments: [],
    createdAt: 200,
    updatedAt: 200,
  })

  assert.equal(saved.mode, 'workspace_diff')
  assert.equal(saved.diffScope, 'unstaged')
  const list = store.reviewRoutes.listBySession('s-legacy')
  assert.equal(list.length, 2)
  assert.equal(list[0].id, 'r-ws')
  assert.equal(list[0].diffScope, 'unstaged')
  assert.equal(list[1].id, 'r-legacy')
  assert.equal(list[1].mode, 'module_tour')
})
