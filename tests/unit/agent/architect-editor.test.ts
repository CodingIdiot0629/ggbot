import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { estimateRequest, outputReserve } from '../../../src/agent/context/budget.ts'
import {
  formatCollectedDiffsWithBudget,
  type CollectedEditItem,
} from '../../../src/agent/context/stage-context.ts'
import type { ChatModel, ModelReplyOptions } from '../../../src/agent/models/model.ts'
import { AgentRuntime, type RuntimeUsageEvent } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import type { ChatMessage, ToolCall } from '../../../src/shared/chat.ts'
import type { TurnProgressEvent } from '../../../src/shared/turn-steps.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

async function createTempWorkspace(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ggbot-arch-edit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'greet.ts'), 'export function greet(name: string) {\n  return "hi " + name\n}\n', 'utf8')
  return dir
}

function setupRuntime(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const runtime = new AgentRuntime(sessions)
  t.after(async () => {
    await runtime.close()
    db.close()
  })
  return { db, store, sessions, runtime }
}

const toolCall = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
  id,
  name,
  arguments: JSON.stringify(args),
})

const hasToolResult = (messages: readonly ChatMessage[], callId: string) =>
  messages.some((m) => m.role === 'tool' && m.data.callId === callId)

const toolResultPayload = (messages: readonly ChatMessage[], callId: string) => {
  const found = messages.find((m) => m.role === 'tool' && m.data.callId === callId)
  assert.ok(found && found.role === 'tool')
  return JSON.parse(found.text) as { status: string; result?: Record<string, unknown>; error?: string }
}

test('Architect stage exposes only read-only tools and denies hallucinated writes; Editor receives plan, write tools, and respects approvals', async (t) => {
  const workspace = await createTempWorkspace(t)
  const { runtime } = setupRuntime(t)

  const architectSeenTools: string[][] = []
  const editorSeenTools: string[][] = []
  let editorSawPlan = false
  const approvalsRequested: string[] = []
  const progressEvents: TurnProgressEvent[] = []

  const architectModel: ChatModel = {
    async reply(messages, options?: ModelReplyOptions) {
      architectSeenTools.push((options?.tools ?? []).map((tool) => tool.name))
      if (!hasToolResult(messages, 'arch-read')) {
        return {
          text: '先读取文件并尝试非法写入',
          calls: [
            toolCall('arch-read', 'read_file', { path: 'greet.ts' }),
            toolCall('arch-illegal-write', 'edit_file', { path: 'greet.ts', oldText: 'hi ', newText: 'hello ' }),
          ],
        }
      }
      assert.equal(toolResultPayload(messages, 'arch-read').status, 'success')
      assert.equal(toolResultPayload(messages, 'arch-illegal-write').status, 'denied')
      return 'PLAN-MARKER-123: 将 greet.ts 中的 "hi " 改为 "hello "，保持函数签名不变。'
    },
  }

  const editorModel: ChatModel = {
    async reply(messages, options?: ModelReplyOptions) {
      editorSeenTools.push((options?.tools ?? []).map((tool) => tool.name))
      if (messages.some((m) => m.role === 'user' && m.text.includes('PLAN-MARKER-123'))) {
        editorSawPlan = true
      }
      if (!hasToolResult(messages, 'edit-1')) {
        return {
          text: '执行编辑',
          calls: [
            toolCall('edit-1', 'edit_file', { path: 'greet.ts', oldText: '"hi "', newText: '"hello "' }),
          ],
        }
      }
      assert.equal(toolResultPayload(messages, 'edit-1').status, 'success')
      return '已按架构师方案完成 greet.ts 修改。'
    },
  }

  const result = await runtime.send(
    {
      sessionId: null,
      projectPath: null,
      workspacePath: workspace,
      text: '把 greet 返回值从 hi 改成 hello',
      approvalMode: 'human_in_loop',
    },
    architectModel,
    {
      onProgress: (event) => progressEvents.push(event),
      requestApproval: async (req) => {
        approvalsRequested.push(req.callId)
        return true
      },
      architectEditor: {
        architectModel,
        architectModelLabel: 'Arch-Pro',
        editorModel,
        editorModelLabel: 'Editor-Fast',
        reviewAfterEdit: false,
      },
    },
  )

  assert.equal(result.error, null)
  assert.ok(result.conversation)

  // Architect only ever received read-only tools (never edit_file / write_file / Agent)
  assert.ok(architectSeenTools.length >= 2)
  for (const names of architectSeenTools) {
    assert.ok(names.includes('read_file'))
    assert.ok(names.includes('search_files'))
    assert.ok(!names.includes('edit_file'))
    assert.ok(!names.includes('write_file'))
    assert.ok(!names.includes('Agent'))
  }

  // Editor received write tools and the Architect's plan
  assert.ok(editorSeenTools.length >= 2)
  assert.ok(editorSeenTools[0].includes('edit_file'))
  assert.ok(editorSeenTools[0].includes('write_file'))
  assert.equal(editorSawPlan, true)
  assert.deepEqual(approvalsRequested, ['edit-1'])

  // File on disk was updated by Editor
  const updated = await readFile(join(workspace, 'greet.ts'), 'utf8')
  assert.match(updated, /return "hello " \+ name/)

  // Progress events clearly reported architect_planning and editor_implementing phases
  assert.ok(progressEvents.some((e) => e.type === 'phase' && e.phase === 'architect_planning'))
  assert.ok(progressEvents.some((e) => e.type === 'phase' && e.phase === 'editor_implementing'))

  // Final assistant message includes both model names and collaboration metadata
  const last = result.conversation.messages.at(-1)
  assert.ok(last && last.role === 'assistant')
  assert.match(last.text, /Arch-Pro/)
  assert.match(last.text, /Editor-Fast/)
  assert.equal(last.collaboration?.architectModelLabel, 'Arch-Pro')
  assert.equal(last.collaboration?.editorModelLabel, 'Editor-Fast')
  assert.equal(last.collaboration?.reworkCount, 0)
})

test('Architect final review caps rework rounds at 1 even when review keeps rejecting', async (t) => {
  const workspace = await createTempWorkspace(t)
  const { runtime } = setupRuntime(t)

  let architectCalls = 0
  let editorRuns = 0
  const reviewSeenDiffs: string[] = []

  const architectModel: ChatModel = {
    async reply(messages, options?: ModelReplyOptions) {
      architectCalls++
      const names = (options?.tools ?? []).map((tool) => tool.name)
      assert.ok(!names.includes('edit_file'))
      assert.ok(!names.includes('write_file'))
      if (architectCalls === 1) {
        return '方案：修改 greet.ts 添加感叹号。'
      }
      // Review stage (calls 2 and 3)
      const prompt = messages.find((m) => m.role === 'user')?.text ?? ''
      reviewSeenDiffs.push(prompt)
      return 'VERDICT: REVISE\n问题：仍缺少单元测试与边界检查。'
    },
  }

  const editorModel: ChatModel = {
    async reply(messages) {
      const prompt = messages.find((m) => m.role === 'user')?.text ?? ''
      const isRework = prompt.includes('架构师终审打回意见')
      const callId = isRework ? 'edit-rework' : 'edit-initial'
      if (!hasToolResult(messages, callId)) {
        editorRuns++
        if (!isRework) {
          return {
            text: '初次修改',
            calls: [toolCall(callId, 'edit_file', { path: 'greet.ts', oldText: '"hi " + name', newText: '"hello " + name' })],
          }
        }
        return {
          text: '修订修改',
          calls: [toolCall(callId, 'edit_file', { path: 'greet.ts', oldText: '"hello " + name', newText: '"hello " + name + "!"' })],
        }
      }
      return isRework ? '已按终审意见补充感叹号。' : '初次修改已完成。'
    },
  }

  const result = await runtime.send(
    {
      sessionId: null,
      projectPath: null,
      workspacePath: workspace,
      text: '优化 greet 输出',
      approvalMode: 'full_access',
    },
    architectModel,
    {
      architectEditor: {
        architectModel,
        architectModelLabel: 'Arch-Strong',
        editorModel,
        editorModelLabel: 'Edit-Quick',
        reviewAfterEdit: true,
      },
    },
  )

  assert.equal(result.error, null)
  assert.ok(result.conversation)
  // Architect ran: 1 planning + 1 initial review + 1 post-rework final review = 3 calls
  assert.equal(architectCalls, 3)
  // Editor ran: 1 initial + 1 rework = 2 runs (strictly capped at 1 rework!)
  assert.equal(editorRuns, 2)
  assert.equal(reviewSeenDiffs.length, 2)
  assert.match(reviewSeenDiffs[0], /greet\.ts/)

  const finalContent = await readFile(join(workspace, 'greet.ts'), 'utf8')
  assert.match(finalContent, /"hello " \+ name \+ "!"/)

  const last = result.conversation.messages.at(-1)
  assert.ok(last && last.role === 'assistant')
  assert.equal(last.collaboration?.reworkCount, 1)
  assert.equal(last.collaboration?.reviewVerdict, 'max_rework_reached')
})

test('Architect + Editor honors AbortSignal cleanly and records turn_cancelled', async (t) => {
  const workspace = await createTempWorkspace(t)
  const { runtime } = setupRuntime(t)
  const controller = new AbortController()

  const architectModel: ChatModel = {
    async reply() {
      return '规划完成：修改 greet.ts'
    },
  }

  const editorModel: ChatModel = {
    async reply(_messages, options) {
      controller.abort()
      options?.signal.throwIfAborted()
      return 'unreachable'
    },
  }

  const result = await runtime.send(
    {
      sessionId: null,
      projectPath: null,
      workspacePath: workspace,
      text: '测试中止',
      approvalMode: 'full_access',
    },
    architectModel,
    {
      signal: controller.signal,
      architectEditor: {
        architectModel,
        architectModelLabel: 'Arch',
        editorModel,
        editorModelLabel: 'Edit',
        reviewAfterEdit: true,
      },
    },
  )

  assert.equal(result.error, null)
  assert.equal(result.cancelled, true)
  assert.ok(result.conversation)
  assert.equal(result.conversation.messages.at(-1)?.role, 'turn_cancelled')
})

test('SessionStore persists architect_editor configuration per session', (t) => {
  const { store, sessions } = setupRuntime(t)
  const created = sessions.createEmptySession({
    title: '分工持久化测试',
    architectEditor: {
      enabled: true,
      architectModelRef: 'model-strong',
      architectReasoningEffort: 'high',
      editorModelRef: 'model-fast',
      reviewAfterEdit: true,
    },
  })

  const loaded = store.getSummary(created.id)
  assert.deepEqual(loaded?.architectEditor, {
    enabled: true,
    architectModelRef: 'model-strong',
    architectReasoningEffort: 'high',
    editorModelRef: 'model-fast',
    reviewAfterEdit: true,
  })

  assert.equal(store.setArchitectEditorConfig(created.id, {
    enabled: false,
    architectModelRef: null,
    editorModelRef: 'model-fast',
    reviewAfterEdit: false,
  }), true)

  const updated = store.getArchitectEditorConfig(created.id)
  assert.deepEqual(updated, {
    enabled: false,
    architectModelRef: null,
    editorModelRef: 'model-fast',
    reviewAfterEdit: false,
  })
})

test('Dual-model asymmetric windows: small Editor projects read-only without crushing large Architect history, while Architect 80% threshold compacts and persists ContextCheckpoint', async (t) => {
  const workspace = await createTempWorkspace(t)
  const db = new DatabaseSync(':memory:')
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const usageEvents: RuntimeUsageEvent[] = []
  const runtime = new AgentRuntime(sessions, undefined, undefined, undefined, {
    onUsage: (event) => usageEvents.push(event),
  })
  t.after(async () => {
    await runtime.close()
    db.close()
  })

  let archSeenHistoryOnTurn2: ChatMessage[] = []
  let editorSeenStateOnTurn3 = ''
  let archSummaryCalls = 0

  const makeArchitect = (contextWindow: number): ChatModel => ({
    contextWindow,
    async reply(messages, options?: ModelReplyOptions) {
      // Detect writeSummary calls (tools is empty and system prefix starts with 归档对话记录)
      if ((options?.tools.length ?? 0) === 0 && options?.context?.prefix.startsWith('归档对话记录')) {
        archSummaryCalls++
        options?.onUsage?.({ inputTokens: 120, outputTokens: 60, cachedTokens: 0, totalTokens: 180, estimated: false })
        return JSON.stringify({
          summary: 'SUMMARY_MARKER_ARCH: 已重构 greet 模块并约定禁止默认导出。',
          sourceIds: ['m1'],
          state: [
            { kind: 'constraint', text: 'CONSTRAINT_NO_DEFAULT_EXPORT: 严禁使用 export default', sourceIds: ['m1'] },
          ],
        })
      }

      if (options?.context?.prefix.includes('【规划阶段（只读）】')) {
        const histLen = options.context.historyLength
        archSeenHistoryOnTurn2 = messages.slice(0, histLen)
        if (!hasToolResult(messages, 'arch-t-read')) {
          return {
            text: '读取 greet.ts',
            calls: [toolCall('arch-t-read', 'read_file', { path: 'greet.ts' })],
          }
        }
        return '架构规划说明：' + '详细步骤描述内容，用于撑开首段长度超过五百字限制。'.repeat(42)
      }

      return 'VERDICT: APPROVE\n终审结论：' + '核对各项边界与类型契约均满足要求。'.repeat(18) + 'FINAL_REVIEW_TAIL_MARKER_999 完全符合规范。'
    },
  })

  const smallEditor: ChatModel = {
    contextWindow: 5_600,
    async reply(messages, options?: ModelReplyOptions) {
      editorSeenStateOnTurn3 = options?.context?.state ?? ''
      const histLen = options?.context?.historyLength ?? 0
      // Historical messages passed to Editor must NEVER contain cross-model raw tool_calls
      for (const priorMsg of messages.slice(0, histLen)) {
        assert.notEqual(priorMsg.role, 'tool_calls')
        assert.notEqual(priorMsg.role, 'tool')
      }
      return '实施汇报：已完成本轮代码核对与处理。' + '补充实施细节说明与修改条目。'.repeat(35)
    },
  }

  // Turn 1: Large Architect (32k) + Small Editor (5.6k)
  const largeArchitect = makeArchitect(32_000)
  const turn1 = await runtime.send(
    {
      sessionId: null,
      projectPath: null,
      workspacePath: workspace,
      text: '第一轮：检查 greet.ts，注意严禁使用 export default',
      approvalMode: 'full_access',
    },
    largeArchitect,
    {
      architectEditor: {
        architectModel: largeArchitect,
        architectModelLabel: 'Arch-24k',
        architectModelRef: 'ref-arch-large',
        editorModel: smallEditor,
        editorModelLabel: 'Edit-2.6k',
        editorModelRef: 'ref-edit-small',
        reviewAfterEdit: true,
      },
    },
  )
  assert.equal(turn1.error, null)
  const sessionId = turn1.conversation!.id

  // Turn 2: Still Large Architect (24k) + Small Editor (2.6k)
  // Architect must receive full Turn 1 assistant message (including FINAL_REVIEW_TAIL_MARKER_999 beyond 500 chars)
  // AND Small Editor must NOT overwrite/compress the session ContextCheckpoint!
  const turn2 = await runtime.send(
    {
      sessionId,
      projectPath: null,
      text: '第二轮：继续检查刚才的终审结论',
      approvalMode: 'full_access',
    },
    largeArchitect,
    {
      architectEditor: {
        architectModel: largeArchitect,
        architectModelLabel: 'Arch-24k',
        architectModelRef: 'ref-arch-large',
        editorModel: smallEditor,
        editorModelLabel: 'Edit-2.6k',
        editorModelRef: 'ref-edit-small',
        reviewAfterEdit: true,
      },
    },
  )
  assert.equal(turn2.error, null)
  assert.equal(archSummaryCalls, 0)
  assert.equal(sessions.getContext(sessionId)?.compressions ?? 0, 0)
  // Architect saw full Turn 1 reply including tail review marker (not chopped at 500 chars!) and zero raw tool_calls
  assert.ok(archSeenHistoryOnTurn2.some((m) => m.role === 'assistant' && m.text.includes('FINAL_REVIEW_TAIL_MARKER_999')))
  assert.ok(archSeenHistoryOnTurn2.every((m) => m.role !== 'tool_calls' && m.role !== 'tool'))

  // Turn 3: Switch Architect to a tight 6,400 window so Turn 1 + Turn 2 exceed 80% of Architect's history budget
  const tightArchitect = makeArchitect(6_400)
  const turn3 = await runtime.send(
    {
      sessionId,
      projectPath: null,
      text: '第三轮：在窄窗口架构师下继续推进',
      approvalMode: 'full_access',
    },
    tightArchitect,
    {
      architectEditor: {
        architectModel: tightArchitect,
        architectModelLabel: 'Arch-3.2k',
        architectModelRef: 'ref-arch-tight',
        editorModel: smallEditor,
        editorModelLabel: 'Edit-2.6k',
        editorModelRef: 'ref-edit-small',
        reviewAfterEdit: false,
      },
    },
  )
  assert.equal(turn3.error, null)
  assert.ok(archSummaryCalls >= 1)

  const savedCheckpoint = sessions.getContext(sessionId)
  assert.ok(savedCheckpoint)
  assert.equal(savedCheckpoint.compressions, 1)
  assert.ok(savedCheckpoint.summaries.some((s) => s.text.includes('SUMMARY_MARKER_ARCH')))
  assert.ok(savedCheckpoint.state.some((s) => s.text.includes('CONSTRAINT_NO_DEFAULT_EXPORT')))
  assert.match(editorSeenStateOnTurn3, /CONSTRAINT_NO_DEFAULT_EXPORT/)
  assert.ok(usageEvents.some((e) => e.source === 'summary' && e.modelRef === 'ref-arch-tight'))
})

test('StageTurnContext guards intra-stage 80% watermark: folds older tool outputs, preserves latest round, keeps raw SQLite messages intact, and emits stageBudget', async (t) => {
  const workspace = await createTempWorkspace(t)
  for (let i = 1; i <= 4; i++) {
    const body = `export const MODULE_${i}_MARKER = "${`PAYLOAD_BLOCK_${i}_`.repeat(160)}"\n`
    await writeFile(join(workspace, `mod${i}.ts`), body, 'utf8')
  }

  const { runtime } = setupRuntime(t)
  const progressEvents: TurnProgressEvent[] = []
  let editorCallCount = 0
  let finalRoundMessages: ChatMessage[] = []

  const architectModel: ChatModel = {
    contextWindow: 32_000,
    async reply() {
      return '依次读取 mod1.ts 至 mod4.ts 核对常量后汇报。'
    },
  }

  const editorWindow = 6_800
  const editorUsable = editorWindow - outputReserve(editorWindow)
  const editorModel: ChatModel = {
    contextWindow: editorWindow,
    async reply(messages, options?: ModelReplyOptions) {
      editorCallCount++
      const estimated = estimateRequest(messages, options!)
      assert.ok(
        estimated <= editorUsable,
        `Editor request (${estimated} tok) must stay within usableBudget (${editorUsable} tok)`,
      )

      if (editorCallCount <= 4) {
        return {
          text: `读取 mod${editorCallCount}.ts`,
          calls: [toolCall(`read-mod-${editorCallCount}`, 'read_file', { path: `mod${editorCallCount}.ts` })],
        }
      }
      finalRoundMessages = [...messages]
      return '已全部核对完毕。'
    },
  }

  const result = await runtime.send(
    {
      sessionId: null,
      projectPath: null,
      workspacePath: workspace,
      text: '核对 4 个模块文件',
      approvalMode: 'full_access',
    },
    architectModel,
    {
      onProgress: (ev) => progressEvents.push(ev),
      architectEditor: {
        architectModel,
        architectModelLabel: 'Arch-32k',
        editorModel,
        editorModelLabel: 'Editor-3.4k',
        reviewAfterEdit: false,
      },
    },
  )

  assert.equal(result.error, null)
  assert.equal(editorCallCount, 5)

  // Earlier round (read-mod-1) was folded in-stage after crossing 80%, while latest round (read-mod-4) kept its body
  const round1ToolInPrompt = finalRoundMessages.find((m) => m.role === 'tool' && m.data.callId === 'read-mod-1')
  const round4ToolInPrompt = finalRoundMessages.find((m) => m.role === 'tool' && m.data.callId === 'read-mod-4')
  assert.ok(round1ToolInPrompt && round4ToolInPrompt)
  assert.match(round1ToolInPrompt.text, /"folded":true/)
  assert.match(round1ToolInPrompt.text, /mod1\.ts/)
  assert.ok(!round1ToolInPrompt.text.includes('PAYLOAD_BLOCK_1_'))
  assert.ok(round4ToolInPrompt.text.includes('PAYLOAD_BLOCK_4_'))

  // Live stageBudget telemetry reported foldedSteps > 0 for editor stage
  const editorBudgets = progressEvents
    .filter((e): e is Extract<TurnProgressEvent, { type: 'phase' }> => e.type === 'phase' && e.stageBudget?.role === 'editor')
    .map((e) => e.stageBudget!)
  assert.ok(editorBudgets.length >= 5)
  assert.ok(editorBudgets.at(-1)!.foldedSteps >= 1)

  // Raw persisted tool message in conversation history still preserves the full original file read
  const persistedMod1 = result.conversation!.messages.find((m) => m.role === 'tool' && m.data.callId === 'read-mod-1')
  assert.ok(persistedMod1 && persistedMod1.text.includes('PAYLOAD_BLOCK_1_'))
})

test('Dynamic handoff & fair-share Diff budget: preserves 25k+ diffs on 200k Architect and never starves small files when budget is tight', async (t) => {
  // 1. Unit check on water-filling fair allocation across small + huge files
  const edits = new Map<string, CollectedEditItem>([
    ['huge.ts', { path: 'huge.ts', created: false, edits: 2, diff: '+const HUGE_LINE = 1\n'.repeat(800) }],
    ['small-a.ts', { path: 'small-a.ts', created: false, edits: 1, diff: '@@ -1 +1 @@\n-oldA\n+SMALL_A_EXACT_DIFF' }],
    ['small-b.ts', { path: 'small-b.ts', created: true, edits: 1, diff: '@@ -0,0 +1 @@\n+SMALL_B_EXACT_DIFF' }],
  ])
  const tightFormatted = formatCollectedDiffsWithBudget(edits, 360)
  // Every file header is listed, and both small files keep their full diffs despite huge.ts coming first!
  assert.match(tightFormatted, /huge\.ts（修改，编辑 2 次）/)
  assert.match(tightFormatted, /small-a\.ts（修改，编辑 1 次）/)
  assert.match(tightFormatted, /small-b\.ts（新建，编辑 1 次）/)
  assert.match(tightFormatted, /SMALL_A_EXACT_DIFF/)
  assert.match(tightFormatted, /SMALL_B_EXACT_DIFF/)

  // 2. End-to-end check: 200k Architect receives >22,000-char diff completely untruncated (exceeding old 18k/4.5k limits)
  const workspace = await createTempWorkspace(t)
  const { runtime } = setupRuntime(t)
  let reviewPromptReceived = ''

  const bigContent = Array.from({ length: 550 }, (_, idx) => `export const ITEM_${idx} = "VALUE_${idx}_PADDING";`).join('\n') + '\nEND_OF_22K_DIFF_MARKER\n'
  assert.ok(bigContent.length > 22_000)

  const architect200k: ChatModel = {
    contextWindow: 200_000,
    async reply(messages, options) {
      if (options?.context?.prefix.includes('【规划阶段（只读）】')) {
        return '新建 generated-constants.ts 写入常量表。'
      }
      reviewPromptReceived = messages.at(-1)?.text ?? ''
      return 'VERDICT: APPROVE\n完整审阅通过。'
    },
  }

  const editor64k: ChatModel = {
    contextWindow: 64_000,
    async reply(messages) {
      if (!hasToolResult(messages, 'write-big')) {
        return {
          text: '写入大文件',
          calls: [toolCall('write-big', 'write_file', { path: 'generated-constants.ts', content: bigContent })],
        }
      }
      return '已完成 generated-constants.ts 创建。'
    },
  }

  const res = await runtime.send(
    {
      sessionId: null,
      projectPath: null,
      workspacePath: workspace,
      text: '生成常量表文件',
      approvalMode: 'full_access',
    },
    architect200k,
    {
      architectEditor: {
        architectModel: architect200k,
        architectModelLabel: 'Arch-200k',
        editorModel: editor64k,
        editorModelLabel: 'Editor-64k',
        reviewAfterEdit: true,
      },
    },
  )

  assert.equal(res.error, null)
  assert.ok(reviewPromptReceived.includes('END_OF_22K_DIFF_MARKER'))
  assert.ok(!reviewPromptReceived.includes('Diff 因预算限制已截断'))
})
