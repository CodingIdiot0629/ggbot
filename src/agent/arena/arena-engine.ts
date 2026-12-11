import { randomUUID } from 'node:crypto'
import {
  computeDiffStats,
  deriveArenaRunStatus,
  emptyArenaDiffStats,
  type ArenaActionResult,
  type ArenaArchitectState,
  type ArenaCompetitor,
  type ArenaCompetitorStep,
  type ArenaFileDiff,
  type ArenaRun,
  type ArenaSlotId,
} from '../../shared/arena.ts'
import type { ChatMessage } from '../../shared/chat.ts'
import { describeToolCall, summarizeToolOutcome } from '../../shared/turn-steps.ts'
import type { ArenaStore } from '../../storage/arena-store.ts'
import { ModelError, type ChatModel } from '../models/model.ts'
import { withAbort } from '../permissions/abort.ts'
import { ToolRegistry, toolError, type ToolOutcome } from '../tools/tool-registry.ts'
import { registerWorkspaceTools, workspaceReadToolNames, workspaceToolNames } from '../tools/workspace-tools.ts'
import {
  adoptWorktreeToMain,
  ArenaWorktreeError,
  cleanupOrphanArenaWorktrees,
  collectWorktreeDiff,
  createArenaWorktree,
  defaultArenaBaseDir,
  inspectGitWorkspace,
  removeArenaWorktree,
} from './arena-worktree.ts'

export interface ArenaSlotModelSpec {
  modelRef: string
  modelLabel: string
  reasoningEffort?: string
  model: ChatModel
}

export interface ArenaArchitectSpec extends ArenaSlotModelSpec {
  judgeAfterRun: boolean
}

export interface StartArenaRunParams {
  sessionId: string
  workspacePath: string
  prompt: string
  blindMode: boolean
  includeUncommitted: boolean
  slotA: ArenaSlotModelSpec
  slotB: ArenaSlotModelSpec
  architect?: ArenaArchitectSpec
}

interface ActiveRunEntry {
  run: ArenaRun
  baselineCommits: Record<ArenaSlotId, string>
  runController: AbortController
  slotControllers: Record<ArenaSlotId, AbortController>
  finished: Promise<void>
}

const maxArchitectRounds = 12
const maxCompetitorRounds = 16
const maxStepsStored = 60
const maxDiffCharsPerSlotForJudge = 14_000
const readOnlyToolNameSet = new Set<string>(workspaceReadToolNames)

function clampJudgeText(text: string, limit: number): string {
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  return chars.slice(0, limit).join('') + '\n…（内容过长已截断）'
}

function formatSlotDiffsForJudge(files: readonly ArenaFileDiff[]): string {
  if (!files.length) return '（未产生文件改动）'
  const parts: string[] = []
  let budget = maxDiffCharsPerSlotForJudge
  for (const file of files) {
    parts.push(`- ${file.path}（${file.status}，+${file.additions}/-${file.deletions}）`)
    if (file.binary) {
      parts.push('  （二进制文件改动）')
      continue
    }
    if (file.diff && budget > 0) {
      const snippet = clampJudgeText(file.diff, Math.min(budget, 4000))
      budget -= snippet.length
      parts.push('```diff', snippet, '```')
    } else if (file.diff) {
      parts.push('  （Diff 因长度预算省略）')
    }
  }
  return parts.join('\n')
}

function parseJudgeRecommendation(text: string): ArenaSlotId | 'tie' | null {
  const explicit = text.match(/RECOMMEND\s*[:：]\s*(A|B|TIE)/i)
  if (explicit) {
    const val = explicit[1].toUpperCase()
    if (val === 'A') return 'a'
    if (val === 'B') return 'b'
    return 'tie'
  }
  const zh = text.match(/推荐(?:方案)?\s*[:：]?\s*(?:方案\s*)?(A|B|平手|相当)/i)
  if (zh) {
    const val = zh[1].toUpperCase()
    if (val === 'A') return 'a'
    if (val === 'B') return 'b'
    return 'tie'
  }
  return null
}

export class ArenaEngine {
  readonly #store: ArenaStore
  readonly #baseRootDir: string
  readonly #onUpdate?: (run: ArenaRun) => void
  readonly #active = new Map<string, ActiveRunEntry>()
  readonly #baselines = new Map<string, Record<ArenaSlotId, string>>()
  readonly #tools: ToolRegistry

  constructor(store: ArenaStore, options: { baseRootDir?: string; onUpdate?: (run: ArenaRun) => void } = {}) {
    this.#store = store
    this.#baseRootDir = options.baseRootDir ?? defaultArenaBaseDir
    this.#onUpdate = options.onUpdate
    this.#tools = new ToolRegistry()
    registerWorkspaceTools(this.#tools)
  }

  listRuns(sessionId: string): ArenaRun[] {
    return this.#store.listBySession(sessionId)
  }

  getRun(runId: string): ArenaRun | null {
    return this.#active.get(runId)?.run ?? this.#store.get(runId)
  }

  hasActiveRun(sessionId: string): boolean {
    for (const entry of this.#active.values()) {
      if (entry.run.sessionId === sessionId) return true
    }
    return false
  }

  async waitForRun(runId: string): Promise<ArenaRun | null> {
    const active = this.#active.get(runId)
    if (active) await active.finished
    return this.getRun(runId)
  }

  async recoverOnStartup(knownRepoRoots: readonly string[] = []): Promise<void> {
    const interrupted = this.#store.interruptUnfinished()
    const repoRoots = new Set<string>(knownRepoRoots)
    for (const run of interrupted) {
      repoRoots.add(run.workspacePath)
      await Promise.allSettled([
        removeArenaWorktree(run.workspacePath, run.competitors.a.worktreePath),
        removeArenaWorktree(run.workspacePath, run.competitors.b.worktreePath),
      ])
      const cleaned: ArenaRun = {
        ...run,
        competitors: {
          a: { ...run.competitors.a, worktreePath: null },
          b: { ...run.competitors.b, worktreePath: null },
        },
        updatedAt: Date.now(),
      }
      this.#store.save(cleaned)
    }
    const activeIds = new Set(this.#active.keys())
    await cleanupOrphanArenaWorktrees(this.#baseRootDir, [...repoRoots], activeIds)
  }

  async startRun(params: StartArenaRunParams): Promise<{ run: ArenaRun | null; error: string | null }> {
    const prompt = params.prompt.trim()
    if (!prompt) return { run: null, error: '请输入赛马任务需求。' }

    const check = await inspectGitWorkspace(params.workspacePath)
    if (!check.valid || !check.repoRoot || !check.headCommit) {
      return { run: null, error: check.error ?? '当前工作区不是有效的 Git 仓库。' }
    }

    const runId = randomUUID()
    const now = Date.now()

    let wtA: { worktreePath: string; baselineCommit: string }
    let wtB: { worktreePath: string; baselineCommit: string }
    try {
      wtA = await createArenaWorktree({
        repoRoot: check.repoRoot,
        baseRootDir: this.#baseRootDir,
        runId,
        slot: 'a',
        baseCommit: check.headCommit,
        includeUncommitted: params.includeUncommitted,
      })
      try {
        wtB = await createArenaWorktree({
          repoRoot: check.repoRoot,
          baseRootDir: this.#baseRootDir,
          runId,
          slot: 'b',
          baseCommit: check.headCommit,
          includeUncommitted: params.includeUncommitted,
        })
      } catch (error) {
        await removeArenaWorktree(check.repoRoot, wtA.worktreePath).catch(() => {})
        throw error
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : '无法创建隔离 Git Worktree。'
      return { run: null, error: `创建隔离 Worktree 失败：${msg}` }
    }

    const hasArchitect = Boolean(params.architect)
    const makeCompetitor = (slot: ArenaSlotId, spec: ArenaSlotModelSpec, worktreePath: string): ArenaCompetitor => ({
      slot,
      modelRef: spec.modelRef,
      modelLabel: spec.modelLabel,
      ...(spec.reasoningEffort ? { reasoningEffort: spec.reasoningEffort } : {}),
      status: hasArchitect ? 'queued' : 'running',
      phaseLabel: hasArchitect ? '等待主模型规划统一方案…' : '准备隔离工作区…',
      worktreePath,
      startedAt: now,
      summary: '',
      steps: [],
      files: [],
      stats: emptyArenaDiffStats(),
    })

    const initialArchitect: ArenaArchitectState | undefined = params.architect
      ? {
          config: {
            enabled: true,
            modelRef: params.architect.modelRef,
            modelLabel: params.architect.modelLabel,
            ...(params.architect.reasoningEffort ? { reasoningEffort: params.architect.reasoningEffort } : {}),
            judgeAfterRun: params.architect.judgeAfterRun,
          },
          status: 'planning',
          phaseLabel: `主模型（${params.architect.modelLabel}）正在只读分析代码并规划统一方案…`,
          steps: [],
        }
      : undefined

    const run: ArenaRun = {
      id: runId,
      sessionId: params.sessionId,
      workspacePath: check.repoRoot,
      baseCommit: check.headCommit,
      includeUncommitted: params.includeUncommitted,
      blindMode: params.blindMode,
      revealed: !params.blindMode,
      prompt,
      status: 'running',
      winnerSlot: null,
      ...(initialArchitect ? { architect: initialArchitect } : {}),
      competitors: {
        a: makeCompetitor('a', params.slotA, wtA.worktreePath),
        b: makeCompetitor('b', params.slotB, wtB.worktreePath),
      },
      createdAt: now,
      updatedAt: now,
    }

    const baselineCommits: Record<ArenaSlotId, string> = {
      a: wtA.baselineCommit,
      b: wtB.baselineCommit,
    }
    this.#baselines.set(runId, baselineCommits)
    this.#store.save(run)
    this.#onUpdate?.(run)

    const runController = new AbortController()
    const slotControllers: Record<ArenaSlotId, AbortController> = {
      a: new AbortController(),
      b: new AbortController(),
    }

    const doneDeferred = Promise.withResolvers<void>()
    const entry: ActiveRunEntry = {
      run,
      baselineCommits,
      runController,
      slotControllers,
      finished: doneDeferred.promise,
    }
    this.#active.set(runId, entry)

    void (async () => {
      try {
        let sharedPlan: string | undefined
        if (params.architect) {
          const planOutcome = await this.#executeArchitectPlan(entry, params.architect, wtA.worktreePath)
          if (!planOutcome.ok) {
            const failTime = Date.now()
            const compStatus = planOutcome.cancelled ? 'cancelled' : 'failed'
            const compError = planOutcome.cancelled ? undefined : (planOutcome.error ?? '主模型规划失败，未启动双选手。')
            for (const slot of ['a', 'b'] as const) {
              this.#updateCompetitor(entry, slot, (prev) => ({
                ...prev,
                status: compStatus,
                phaseLabel: planOutcome.cancelled ? '已取消' : '因主模型规划失败未启动',
                finishedAt: failTime,
                durationMs: 0,
                ...(compError ? { error: compError } : {}),
              }))
            }
            this.#finalizeRun(entry)
            return
          }
          sharedPlan = planOutcome.planText
        }

        const raceStart = Date.now()
        for (const slot of ['a', 'b'] as const) {
          this.#updateCompetitor(entry, slot, (prev) => ({
            ...prev,
            status: 'running',
            startedAt: raceStart,
            phaseLabel: sharedPlan ? '承接主模型方案开始实施…' : '准备隔离工作区…',
          }))
        }

        await Promise.allSettled([
          this.#executeSlot(entry, 'a', params.slotA.model, sharedPlan),
          this.#executeSlot(entry, 'b', params.slotB.model, sharedPlan),
        ])

        if (params.architect?.judgeAfterRun && !entry.runController.signal.aborted) {
          const aDone = entry.run.competitors.a.status === 'completed'
          const bDone = entry.run.competitors.b.status === 'completed'
          if (aDone || bDone) {
            await this.#executeArchitectJudge(entry, params.architect, sharedPlan)
          }
        }

        this.#finalizeRun(entry)
      } finally {
        this.#active.delete(runId)
        doneDeferred.resolve()
      }
    })()

    return { run, error: null }
  }

  #persist(entry: ActiveRunEntry): void {
    entry.run = {
      ...entry.run,
      status: deriveArenaRunStatus(
        entry.run.competitors.a.status,
        entry.run.competitors.b.status,
        entry.run.status,
        entry.run.architect?.status,
      ),
      updatedAt: Date.now(),
    }
    try {
      this.#store.save(entry.run)
    } catch {
      // Session may have been deleted while running.
    }
    this.#onUpdate?.(entry.run)
  }

  #updateArchitect(entry: ActiveRunEntry, updater: (arch: ArenaArchitectState) => ArenaArchitectState): void {
    if (!entry.run.architect) return
    entry.run = {
      ...entry.run,
      architect: updater(entry.run.architect),
    }
    this.#persist(entry)
  }

  #updateCompetitor(entry: ActiveRunEntry, slot: ArenaSlotId, updater: (comp: ArenaCompetitor) => ArenaCompetitor): void {
    const nextComp = updater(entry.run.competitors[slot])
    entry.run = {
      ...entry.run,
      competitors: {
        ...entry.run.competitors,
        [slot]: nextComp,
      },
    }
    this.#persist(entry)
  }

  #finalizeRun(entry: ActiveRunEntry): void {
    entry.run = {
      ...entry.run,
      status: deriveArenaRunStatus(
        entry.run.competitors.a.status,
        entry.run.competitors.b.status,
        entry.run.status,
        entry.run.architect?.status,
      ),
      updatedAt: Date.now(),
    }
    try {
      this.#store.save(entry.run)
    } catch {
      // Session may have been deleted.
    }
    this.#onUpdate?.(entry.run)
  }

  async #executeArchitectPlan(
    entry: ActiveRunEntry,
    architect: ArenaArchitectSpec,
    readWorkspacePath: string,
  ): Promise<{ ok: true; planText: string } | { ok: false; cancelled?: true; error?: string }> {
    const signal = entry.runController.signal
    const startedAt = Date.now()
    const readToolDefs = this.#tools.definitions().filter(({ name }) => readOnlyToolNameSet.has(name))

    const systemPrefix = [
      '你是资深软件架构师（主模型），正在「主模型统筹 + 双执笔人并行赛马」的【统一规划阶段（只读）】。',
      '职责与约束：',
      '1. 你只能使用只读工具（project_tree / find_files / search_files / read_file）查阅代码，禁止尝试直接修改文件。',
      '2. 先摸清真实代码结构、类型定义与边界条件，再输出一份清晰、无歧义的统一实施方案，交给两位并行执笔人（方案 A / 方案 B）各自独立编码落地：',
      '   - **目标文件**：精确文件路径与涉及的函数/类型',
      '   - **设计方案与改动步骤**：明确架构决策与核心逻辑',
      '   - **边界条件与验收标准**：需要重点保障的约束与测试点',
      '当前工作区路径（JSON 字符串）\n' + JSON.stringify(readWorkspacePath),
    ].join('\n\n')

    const messages: ChatMessage[] = [{
      id: randomUUID(),
      sessionId: `${entry.run.id}:architect`,
      role: 'user',
      text: `【开发需求】\n${entry.run.prompt}\n\n请先只读查阅相关代码，再输出交给双执笔人并行实现的统一技术方案。`,
      createdAt: Date.now(),
    }]

    try {
      let rounds = 0
      for (;;) {
        signal.throwIfAborted()
        this.#updateArchitect(entry, (prev) => ({
          ...prev,
          phaseLabel: rounds === 0
            ? `主模型（${architect.modelLabel}）正在只读分析代码并规划统一方案…`
            : `主模型（${architect.modelLabel}）第 ${rounds + 1} 轮规划中…`,
          planDurationMs: Date.now() - startedAt,
        }))

        const reply = await withAbort(signal, () => architect.model.reply(messages, {
          tools: readToolDefs,
          signal,
          context: { prefix: systemPrefix, summary: '', state: '', historyLength: 0 },
        }))
        signal.throwIfAborted()

        if (typeof reply === 'string') {
          const planText = reply.trim()
          this.#updateArchitect(entry, (prev) => ({
            ...prev,
            status: 'planned',
            phaseLabel: '统一方案已就绪，双选手并行实施中…',
            planText,
            planDurationMs: Math.max(0, Date.now() - startedAt),
          }))
          return { ok: true, planText }
        }

        messages.push({
          id: randomUUID(),
          sessionId: `${entry.run.id}:architect`,
          role: 'tool_calls',
          text: reply.text,
          data: {
            calls: reply.calls,
            ...(reply.reasoningContent !== undefined ? { reasoningContent: reply.reasoningContent } : {}),
          },
          createdAt: Date.now(),
        })

        const limitReached = rounds++ >= maxArchitectRounds
        for (const call of reply.calls) {
          signal.throwIfAborted()
          const described = describeToolCall(call)
          this.#updateArchitect(entry, (prev) => ({
            ...prev,
            phaseLabel: described.detail ? `主模型 · ${described.label}（${described.detail}）` : `主模型 · ${described.label}`,
            steps: [...prev.steps, {
              id: call.id,
              label: described.label,
              ...(described.detail ? { detail: described.detail } : {}),
              status: 'running' as const,
            }].slice(-maxStepsStored),
          }))

          let outcome: ToolOutcome
          try {
            outcome = limitReached
              ? toolError('error', '主模型规划轮次已达上限。')
              : await this.#tools.dispatch(call, {
                sessionId: `${entry.run.id}:architect`,
                workspacePath: readWorkspacePath,
                signal,
                allowedTools: readOnlyToolNameSet,
              })
          } catch (error) {
            if (signal.aborted) throw error
            outcome = toolError('error', error instanceof Error ? error.message : '工具执行失败。')
          }

          const summarized = summarizeToolOutcome(call, outcome.status, outcome.text, outcome.approval)
          this.#updateArchitect(entry, (prev) => ({
            ...prev,
            steps: prev.steps.map((step) => step.id === call.id
              ? { ...step, status: summarized.status, ...(summarized.note !== undefined ? { note: summarized.note } : {}) }
              : step),
          }))

          messages.push({
            id: randomUUID(),
            sessionId: `${entry.run.id}:architect`,
            role: 'tool',
            text: outcome.text,
            data: { callId: call.id, status: outcome.status },
            createdAt: Date.now(),
          })
        }

        if (limitReached) {
          const error = '主模型规划工具调用次数已达上限。'
          this.#updateArchitect(entry, (prev) => ({
            ...prev,
            status: 'failed',
            phaseLabel: '主模型规划失败',
            planDurationMs: Math.max(0, Date.now() - startedAt),
            error,
          }))
          return { ok: false, error }
        }
      }
    } catch (error) {
      if (signal.aborted) {
        this.#updateArchitect(entry, (prev) => ({
          ...prev,
          status: 'cancelled',
          phaseLabel: '已取消',
          planDurationMs: Math.max(0, Date.now() - startedAt),
        }))
        return { ok: false, cancelled: true }
      }
      const message = error instanceof ModelError
        ? error.message
        : error instanceof Error
          ? error.message
          : '主模型规划失败。'
      this.#updateArchitect(entry, (prev) => ({
        ...prev,
        status: 'failed',
        phaseLabel: '主模型规划失败',
        planDurationMs: Math.max(0, Date.now() - startedAt),
        error: message,
      }))
      return { ok: false, error: message }
    }
  }

  async #executeArchitectJudge(
    entry: ActiveRunEntry,
    architect: ArenaArchitectSpec,
    sharedPlan?: string,
  ): Promise<void> {
    const signal = entry.runController.signal
    const startedAt = Date.now()
    this.#updateArchitect(entry, (prev) => ({
      ...prev,
      status: 'judging',
      phaseLabel: `主模型（${architect.modelLabel}）正在盲评对比方案 A 与方案 B 的 Diff…`,
    }))

    const compA = entry.run.competitors.a
    const compB = entry.run.competitors.b

    const systemPrefix = [
      '你是客观严谨的代码评审裁判（主模型），负责盲评对比两位匿名执笔人（方案 A 与方案 B）的落地实现。',
      '输出要求：',
      '1. 第一行必须明确输出结论标签：`RECOMMEND: A`、`RECOMMEND: B` 或 `RECOMMEND: TIE`。',
      '2. 从「方案遵循度与正确性」「边界条件与潜在缺陷」「代码简洁度与可维护性」三个维度分别点评方案 A 与方案 B 的优缺点。',
      '3. 最后给出清晰的一句话采纳建议（如某方存在需人工补修的小问题也请点出）。',
    ].join('\n')

    // Strictly anonymized: never pass modelRef / modelLabel of A or B to the judge!
    const judgePrompt = [
      `【原始需求】\n${entry.run.prompt}`,
      sharedPlan ? `【赛前统一架构方案】\n${clampJudgeText(sharedPlan, 5000)}` : '',
      `【方案 A 状态与总结】\n状态：${compA.status}，耗时 ${compA.durationMs ?? 0}ms，改动 ${compA.stats.filesChanged} 个文件（+${compA.stats.additions}/-${compA.stats.deletions}）\n${compA.error ? `错误：${compA.error}` : clampJudgeText(compA.summary || '（无总结）', 2000)}`,
      `【方案 A 变更 Diff】\n${formatSlotDiffsForJudge(compA.files)}`,
      `【方案 B 状态与总结】\n状态：${compB.status}，耗时 ${compB.durationMs ?? 0}ms，改动 ${compB.stats.filesChanged} 个文件（+${compB.stats.additions}/-${compB.stats.deletions}）\n${compB.error ? `错误：${compB.error}` : clampJudgeText(compB.summary || '（无总结）', 2000)}`,
      `【方案 B 变更 Diff】\n${formatSlotDiffsForJudge(compB.files)}`,
      '请保持客观盲评，第一行以 `RECOMMEND: A` / `RECOMMEND: B` / `RECOMMEND: TIE` 开头给出完整评审结论。',
    ].filter(Boolean).join('\n\n')

    try {
      const reply = await withAbort(signal, () => architect.model.reply(
        [{ id: randomUUID(), sessionId: `${entry.run.id}:judge`, role: 'user', text: judgePrompt, createdAt: Date.now() }],
        {
          tools: [],
          signal,
          context: { prefix: systemPrefix, summary: '', state: '', historyLength: 0 },
        },
      ))
      signal.throwIfAborted()
      const text = (typeof reply === 'string' ? reply : reply.text).trim()
      const recommendedSlot = parseJudgeRecommendation(text)
      this.#updateArchitect(entry, (prev) => ({
        ...prev,
        status: 'judged',
        phaseLabel: recommendedSlot === 'a'
          ? '裁判推荐：方案 A'
          : recommendedSlot === 'b'
            ? '裁判推荐：方案 B'
            : recommendedSlot === 'tie'
              ? '裁判结论：旗鼓相当'
              : '主模型评审完成',
        judgeDurationMs: Math.max(0, Date.now() - startedAt),
        judge: {
          recommendedSlot,
          summary: text,
          createdAt: Date.now(),
        },
      }))
    } catch (error) {
      if (signal.aborted) {
        this.#updateArchitect(entry, (prev) => ({
          ...prev,
          status: 'planned',
          phaseLabel: '主模型评审已取消',
          judgeDurationMs: Math.max(0, Date.now() - startedAt),
        }))
        return
      }
      const msg = error instanceof ModelError
        ? error.message
        : error instanceof Error
          ? error.message
          : '主模型裁判评审失败。'
      this.#updateArchitect(entry, (prev) => ({
        ...prev,
        status: 'planned',
        phaseLabel: '主模型评审失败（仍可人工对比采纳）',
        judgeDurationMs: Math.max(0, Date.now() - startedAt),
        error: msg,
      }))
    }
  }

  async #executeSlot(entry: ActiveRunEntry, slot: ArenaSlotId, model: ChatModel, sharedPlan?: string): Promise<void> {
    const signal = AbortSignal.any([entry.runController.signal, entry.slotControllers[slot].signal])
    const comp = entry.run.competitors[slot]
    const worktreePath = comp.worktreePath
    if (!worktreePath) return

    const baselineCommit = entry.baselineCommits[slot]
    const toolDefs = this.#tools.definitions().filter(({ name }) => workspaceToolNames.has(name))
    const allowedTools = new Set<string>(workspaceToolNames)

    const systemPrefix = [
      sharedPlan
        ? '你是高效精准的代码执笔人（Editor），正在专属隔离 Git Worktree 中按主模型制定的统一架构方案落地代码。'
        : '你是独立完成代码开发任务的资深工程师，正在专属隔离 Git Worktree 中工作。',
      '要求：',
      '1. 仅使用提供的工作区读写工具（project_tree / find_files / search_files / read_file / edit_file / write_file）阅读代码并直接完成所需修改。',
      sharedPlan
        ? '2. 严格遵循主模型给出的统一架构方案落地修改，同时注意核对真实代码上下文、类型约束与边界情况。'
        : '2. 保持改动精炼、自洽，符合项目既有代码风格与类型约束。',
      '3. 完成后输出简洁清晰的改动总结（改了哪些文件、核心思路与注意事项）。',
      '当前工作区路径（JSON 字符串）\n' + JSON.stringify(worktreePath),
    ].join('\n\n')

    const userPrompt = sharedPlan
      ? `【原始开发需求】\n${entry.run.prompt}\n\n【主模型统一规划方案】\n${sharedPlan}\n\n请依据上述统一方案在当前隔离工作区完成代码实现，并给出简洁总结。`
      : entry.run.prompt

    const messages: ChatMessage[] = [{
      id: randomUUID(),
      sessionId: `${entry.run.id}:${slot}`,
      role: 'user',
      text: userPrompt,
      createdAt: Date.now(),
    }]

    let summaryText = ''
    let slotError: string | undefined
    let cancelled = false

    const appendStep = (step: ArenaCompetitorStep) => {
      this.#updateCompetitor(entry, slot, (prev) => ({
        ...prev,
        steps: [...prev.steps, step].slice(-maxStepsStored),
      }))
    }

    const finishStep = (stepId: string, status: Exclude<ArenaCompetitorStep['status'], 'running'>, note?: string, label?: string) => {
      this.#updateCompetitor(entry, slot, (prev) => ({
        ...prev,
        steps: prev.steps.map((step) => step.id === stepId
          ? { ...step, status, ...(label ? { label } : {}), ...(note !== undefined ? { note } : {}) }
          : step),
      }))
    }

    try {
      let rounds = 0
      for (;;) {
        signal.throwIfAborted()
        this.#updateCompetitor(entry, slot, (prev) => ({
          ...prev,
          phaseLabel: rounds === 0 ? '分析需求与代码…' : `第 ${rounds + 1} 轮思考与实现…`,
          durationMs: Date.now() - prev.startedAt,
        }))

        const reply = await withAbort(signal, () => model.reply(messages, {
          tools: toolDefs,
          signal,
          context: { prefix: systemPrefix, summary: '', state: '', historyLength: 0 },
        }))
        signal.throwIfAborted()

        if (typeof reply === 'string') {
          summaryText = reply
          break
        }

        messages.push({
          id: randomUUID(),
          sessionId: `${entry.run.id}:${slot}`,
          role: 'tool_calls',
          text: reply.text,
          data: {
            calls: reply.calls,
            ...(reply.reasoningContent !== undefined ? { reasoningContent: reply.reasoningContent } : {}),
          },
          createdAt: Date.now(),
        })

        const limitReached = rounds++ >= maxCompetitorRounds
        for (const call of reply.calls) {
          signal.throwIfAborted()
          const described = describeToolCall(call)
          appendStep({
            id: call.id,
            label: described.label,
            ...(described.detail ? { detail: described.detail } : {}),
            status: 'running',
          })
          this.#updateCompetitor(entry, slot, (prev) => ({
            ...prev,
            phaseLabel: described.detail ? `${described.label} · ${described.detail}` : described.label,
            durationMs: Date.now() - prev.startedAt,
          }))

          let outcome: ToolOutcome
          try {
            outcome = limitReached
              ? toolError('error', '工具调用轮次已达上限。')
              : await this.#tools.dispatch(call, {
                sessionId: `${entry.run.id}:${slot}`,
                workspacePath: worktreePath,
                signal,
                allowedTools,
                approval: {
                  // Isolated disposable git worktree: auto-approve workspace edits inside sandbox while keeping resolveWorkspacePath containment.
                  mode: () => 'full_access',
                  reviewerModel: model,
                  userGoal: entry.run.prompt,
                  workspacePath: worktreePath,
                },
              })
          } catch (error) {
            if (signal.aborted) throw error
            outcome = toolError('error', error instanceof Error ? error.message : '工具执行失败。')
          }

          const summarized = summarizeToolOutcome(call, outcome.status, outcome.text, outcome.approval)
          finishStep(call.id, summarized.status, summarized.note, summarized.label)
          messages.push({
            id: randomUUID(),
            sessionId: `${entry.run.id}:${slot}`,
            role: 'tool',
            text: outcome.text,
            data: { callId: call.id, status: outcome.status },
            createdAt: Date.now(),
          })
        }

        // Periodically refresh diff stats after write tool batches so UI shows live file/line counts
        if (reply.calls.some((call) => call.name === 'edit_file' || call.name === 'write_file')) {
          try {
            const liveDiff = await collectWorktreeDiff(worktreePath, baselineCommit, signal)
            this.#updateCompetitor(entry, slot, (prev) => ({
              ...prev,
              files: liveDiff.files,
              stats: liveDiff.stats,
              durationMs: Date.now() - prev.startedAt,
            }))
          } catch {
            // ignore transient diff errors during live run
          }
        }

        if (limitReached) {
          slotError = '工具调用轮次已达上限。'
          break
        }
      }
    } catch (error) {
      if (signal.aborted) {
        cancelled = true
      } else {
        slotError = error instanceof ModelError
          ? error.message
          : error instanceof Error
            ? error.message
            : '选手执行失败。'
      }
    }

    // Collect final diff from isolated worktree even if partially completed
    let finalFiles = entry.run.competitors[slot].files
    let finalStats = entry.run.competitors[slot].stats
    try {
      const collected = await collectWorktreeDiff(worktreePath, baselineCommit)
      finalFiles = collected.files
      finalStats = computeDiffStats(collected.files)
    } catch {
      // Keep last known stats
    }

    const finishedAt = Date.now()
    this.#updateCompetitor(entry, slot, (prev) => ({
      ...prev,
      status: cancelled ? 'cancelled' : slotError ? 'failed' : 'completed',
      phaseLabel: cancelled ? '已取消' : slotError ? '执行失败' : '已完成',
      finishedAt,
      durationMs: Math.max(0, finishedAt - prev.startedAt),
      summary: summaryText.trim(),
      ...(slotError ? { error: slotError } : {}),
      steps: prev.steps.map((step) => step.status === 'running'
        ? { ...step, status: cancelled ? 'cancelled' : 'error', note: cancelled ? '已取消' : '未完成' }
        : step),
      files: finalFiles,
      stats: finalStats,
    }))
  }

  async cancelRun(runId: string, slot?: ArenaSlotId): Promise<ArenaActionResult> {
    const active = this.#active.get(runId)
    if (!active) {
      const saved = this.#store.get(runId)
      return { run: saved, error: saved ? null : '找不到该赛马记录。' }
    }
    if (slot) {
      active.slotControllers[slot].abort()
    } else {
      active.runController.abort()
      await active.finished
    }
    return { run: this.getRun(runId), error: null }
  }

  revealRun(runId: string): ArenaActionResult {
    const active = this.#active.get(runId)
    if (active) {
      active.run = { ...active.run, revealed: true, updatedAt: Date.now() }
      this.#persist(active)
      return { run: active.run, error: null }
    }
    const saved = this.#store.get(runId)
    if (!saved) return { run: null, error: '找不到该赛马记录。' }
    if (saved.revealed) return { run: saved, error: null }
    const updated = this.#store.save({ ...saved, revealed: true, updatedAt: Date.now() })
    this.#onUpdate?.(updated)
    return { run: updated, error: null }
  }

  async adoptRun(runId: string, slot: ArenaSlotId): Promise<ArenaActionResult> {
    const active = this.#active.get(runId)
    if (active) {
      const targetComp = active.run.competitors[slot]
      if (targetComp.status === 'running' || targetComp.status === 'queued') {
        return { run: active.run, error: '该方案仍在运行中，请等待完成或取消后再采纳。' }
      }
      // Cancel the other side if it is still running
      const otherSlot: ArenaSlotId = slot === 'a' ? 'b' : 'a'
      if (active.run.competitors[otherSlot].status === 'running') {
        active.slotControllers[otherSlot].abort()
      }
      await active.finished
    }

    const saved = this.#store.get(runId)
    if (!saved) return { run: null, error: '找不到该赛马记录。' }
    if (saved.status === 'adopted') return { run: saved, error: '此场赛马已采纳过方案。' }
    if (saved.status === 'discarded') return { run: saved, error: '此场赛马已放弃并清理，无法采纳。' }

    const winner = saved.competitors[slot]
    if (winner.status !== 'completed') {
      return { run: saved, error: '所选方案未正常完成，无法采纳。' }
    }
    if (!winner.worktreePath) {
      return { run: saved, error: '所选方案的临时 Worktree 已清理，无法采纳。' }
    }

    const baselineCommit = this.#baselines.get(runId)?.[slot] ?? saved.baseCommit
    try {
      await adoptWorktreeToMain({
        mainWorkspace: saved.workspacePath,
        worktreePath: winner.worktreePath,
        baselineCommit,
        expectedHeadCommit: saved.baseCommit,
        includeUncommitted: saved.includeUncommitted,
      })
    } catch (error) {
      const message = error instanceof ArenaWorktreeError || error instanceof Error
        ? error.message
        : '采纳方案时发生未知错误，未修改主工作区。'
      return { run: saved, error: message }
    }

    // Clean up both temporary worktrees after successful adoption
    await Promise.allSettled([
      removeArenaWorktree(saved.workspacePath, saved.competitors.a.worktreePath),
      removeArenaWorktree(saved.workspacePath, saved.competitors.b.worktreePath),
    ])
    this.#baselines.delete(runId)

    const updated: ArenaRun = {
      ...saved,
      status: 'adopted',
      winnerSlot: slot,
      revealed: true,
      competitors: {
        a: { ...saved.competitors.a, worktreePath: null },
        b: { ...saved.competitors.b, worktreePath: null },
      },
      updatedAt: Date.now(),
    }
    this.#store.save(updated)
    this.#onUpdate?.(updated)
    return { run: updated, error: null }
  }

  async discardRun(runId: string): Promise<ArenaActionResult> {
    const active = this.#active.get(runId)
    if (active) {
      active.runController.abort()
      await active.finished
    }
    const saved = this.#store.get(runId)
    if (!saved) return { run: null, error: '找不到该赛马记录。' }

    await Promise.allSettled([
      removeArenaWorktree(saved.workspacePath, saved.competitors.a.worktreePath),
      removeArenaWorktree(saved.workspacePath, saved.competitors.b.worktreePath),
    ])
    this.#baselines.delete(runId)

    const updated: ArenaRun = {
      ...saved,
      status: 'discarded',
      competitors: {
        a: { ...saved.competitors.a, worktreePath: null },
        b: { ...saved.competitors.b, worktreePath: null },
      },
      updatedAt: Date.now(),
    }
    this.#store.save(updated)
    this.#onUpdate?.(updated)
    return { run: updated, error: null }
  }

  async deleteRun(runId: string): Promise<boolean> {
    const active = this.#active.get(runId)
    if (active) {
      active.runController.abort()
      await active.finished
    }
    const saved = this.#store.get(runId)
    if (!saved) return false
    await Promise.allSettled([
      removeArenaWorktree(saved.workspacePath, saved.competitors.a.worktreePath),
      removeArenaWorktree(saved.workspacePath, saved.competitors.b.worktreePath),
    ])
    this.#baselines.delete(runId)
    return this.#store.delete(runId)
  }

  async cancelForSession(sessionId: string): Promise<void> {
    const matching: ActiveRunEntry[] = []
    for (const entry of this.#active.values()) {
      if (entry.run.sessionId === sessionId) {
        entry.runController.abort()
        matching.push(entry)
      }
    }
    await Promise.allSettled(matching.map((entry) => entry.finished))
    const runs = this.#store.listBySession(sessionId)
    for (const run of runs) {
      await Promise.allSettled([
        removeArenaWorktree(run.workspacePath, run.competitors.a.worktreePath),
        removeArenaWorktree(run.workspacePath, run.competitors.b.worktreePath),
      ])
      this.#baselines.delete(run.id)
    }
  }

  async dispose(): Promise<void> {
    const entries = [...this.#active.values()]
    for (const entry of entries) {
      entry.runController.abort()
    }
    await Promise.allSettled(entries.map((entry) => entry.finished))
    const repoRoots = new Set<string>()
    for (const run of this.#store.listAll()) {
      if (run.competitors.a.worktreePath || run.competitors.b.worktreePath) {
        repoRoots.add(run.workspacePath)
        await Promise.allSettled([
          removeArenaWorktree(run.workspacePath, run.competitors.a.worktreePath),
          removeArenaWorktree(run.workspacePath, run.competitors.b.worktreePath),
        ])
        this.#store.save({
          ...run,
          competitors: {
            a: { ...run.competitors.a, worktreePath: null },
            b: { ...run.competitors.b, worktreePath: null },
          },
          updatedAt: Date.now(),
        })
      }
    }
    this.#baselines.clear()
    await cleanupOrphanArenaWorktrees(this.#baseRootDir, [...repoRoots])
  }
}
