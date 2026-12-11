import type { ArchitectEditorStageRole } from '../../shared/architect-editor.ts'
import type { ChatMessage, ToolCall } from '../../shared/chat.ts'
import type { StageBudgetSnapshot } from '../../shared/turn-steps.ts'
import { ModelError, type ChatModel, type ModelReplyOptions, type ModelUsage } from '../models/model.ts'
import type { ToolDefinition } from '../tools/tool-registry.ts'
import {
  defaultContextWindow,
  estimateRequest,
  fitText,
  outputReserve,
  recentAllowance,
  tokenEstimate,
  toolAllowance,
} from './budget.ts'
import {
  agentEventReference,
  emptyCheckpoint,
  isHistoryLookup,
  previewResult,
  projectTurn,
  splitTurns,
  toolReference,
  type ContextCheckpoint,
  type StateItem,
  type Summary,
} from './history.ts'
import { writeSummary } from './summary.ts'
import { formatStateText, formatSummaryText } from './turn-context.ts'

type ToolMessage = Extract<ChatMessage, { role: 'tool' }>

export interface CollectedEditItem {
  path: string
  created: boolean
  edits: number
  diff: string
}

export interface StageCrossTurnView {
  history: ChatMessage[]
  summary: string
  state: string
}

export interface StageFlexBudgetInfo {
  window: number
  maxOutputTokens: number
  usableBudget: number
  fixedCost: number
  reserve: number
  flexBudget: number
}

const statePriority: readonly StateItem['kind'][] = ['constraint', 'decision', 'goal', 'pending']

function sortStateByPriority(items: readonly StateItem[]): StateItem[] {
  return [...items].sort((a, b) => statePriority.indexOf(a.kind) - statePriority.indexOf(b.kind))
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function estimateModelInput(
  model: ChatModel,
  messages: readonly ChatMessage[],
  options: ModelReplyOptions,
): number {
  return model.estimateInput?.(messages, options) ?? estimateRequest(messages, options)
}

/**
 * Projects a historical turn for cross-turn memory in Architect/Editor mode:
 * keeps user, assistant, and agent_event messages while stripping intermediate
 * cross-model tool_calls, tool outputs, and provider-specific reasoning fields.
 */
export function projectCollaborativeTurnTextOnly(turn: readonly ChatMessage[]): ChatMessage[] {
  const projected = projectTurn(turn, (msg) => msg, true).map(agentEventReference)
  if (!projected.length) return []
  const hasAssistant = projected.some((msg) => msg.role === 'assistant')
  if (!hasAssistant && projected.some((msg) => msg.role === 'user')) {
    const anchor = turn.at(-1)!
    projected.push({
      id: `${anchor.id}:incomplete`,
      sessionId: turn[0].sessionId,
      createdAt: anchor.createdAt,
      role: 'assistant',
      text: `（该轮未完成或已停止，原消息 ${turn[0].id}）`,
    })
  }
  return projected
}

export function fitTokenBudget(
  text: string,
  maxTokens: number,
  truncationNotice = '\n…（内容因阶段窗口预算限制已截断，可按需调用工具查阅完整内容）',
): string {
  if (!text || maxTokens <= 0) return ''
  if (tokenEstimate(text) <= maxTokens) return text
  const noticeTokens = tokenEstimate(truncationNotice)
  if (maxTokens <= noticeTokens + 8) {
    return fitText(text, (excerpt) => excerpt, (candidate) => tokenEstimate(candidate) <= maxTokens)
  }
  return fitText(
    text,
    (excerpt) => (excerpt ? excerpt + truncationNotice : ''),
    (candidate) => tokenEstimate(candidate) <= maxTokens,
  )
}

export function computeStageFlexBudget(params: {
  model: ChatModel
  tools: readonly ToolDefinition[]
  systemPrefix: string
  basePromptText: string
  stateText?: string
  summaryText?: string
  history?: readonly ChatMessage[]
}): StageFlexBudgetInfo {
  const window = params.model.contextWindow ?? defaultContextWindow
  const maxOutputTokens = outputReserve(window)
  const usableBudget = Math.max(1, window - maxOutputTokens)
  const history = params.history ?? []
  const probeMessages: ChatMessage[] = [
    ...history,
    { id: 'probe', sessionId: '', role: 'user', text: params.basePromptText, createdAt: 0 },
  ]
  const probeOptions: ModelReplyOptions = {
    tools: params.tools,
    signal: new AbortController().signal,
    maxOutputTokens,
    context: {
      prefix: params.systemPrefix,
      summary: params.summaryText ?? '',
      state: params.stateText ?? '',
      historyLength: history.length,
    },
  }
  const fixedCost = estimateModelInput(params.model, probeMessages, probeOptions)
  const headroom = Math.max(0, usableBudget - fixedCost)
  const reserve = Math.min(512, Math.floor(headroom * 0.05))
  const flexBudget = Math.max(0, headroom - reserve)
  return { window, maxOutputTokens, usableBudget, fixedCost, reserve, flexBudget }
}

/**
 * Formats collected file diffs using water-filling fair-share token allocation:
 * - Always lists every edited file's path, operation type, and edit count.
 * - Small diffs get their full untruncated content first; oversized diffs split
 *   the remaining token pool fairly instead of starving later files.
 */
export function formatCollectedDiffsWithBudget(
  edits: ReadonlyMap<string, CollectedEditItem>,
  maxDiffTokens: number,
): string {
  if (edits.size === 0) return '（本轮执笔人未修改任何文件）'
  const items = [...edits.values()]
  const headers = items.map((item) => `- ${item.path}（${item.created ? '新建' : '修改'}，编辑 ${item.edits} 次）`)
  const headersCost = headers.reduce((sum, line) => sum + tokenEstimate(line) + 2, 0)
  let remainingPool = Math.max(0, maxDiffTokens - headersCost)

  const diffEntries = items
    .map((item, idx) => ({
      idx,
      diff: item.diff,
      fullCost: item.diff ? tokenEstimate(`\`\`\`diff\n${item.diff}\n\`\`\``) : 0,
    }))
    .filter((entry) => entry.fullCost > 0)

  const allowances = new Map<number, number>()
  const sorted = [...diffEntries].sort((a, b) => a.fullCost - b.fullCost)
  let remainingCount = sorted.length
  for (const entry of sorted) {
    const fairShare = remainingCount > 0 ? Math.floor(remainingPool / remainingCount) : 0
    const granted = Math.min(entry.fullCost, fairShare)
    allowances.set(entry.idx, granted)
    remainingPool = Math.max(0, remainingPool - granted)
    remainingCount--
  }

  const sections: string[] = []
  for (const [idx, item] of items.entries()) {
    sections.push(headers[idx])
    if (!item.diff) continue
    const allowance = allowances.get(idx) ?? 0
    const fullBlock = `\`\`\`diff\n${item.diff}\n\`\`\``
    if (tokenEstimate(fullBlock) <= allowance) {
      sections.push('```diff', item.diff, '```')
    } else if (allowance >= 48) {
      const notice = '\n…（该文件 Diff 因预算限制已截断，如需核查请调用 read_file 查看当前文件内容）'
      const fittedBlock = fitText(
        item.diff,
        (excerpt) => (excerpt ? `\`\`\`diff\n${excerpt}${notice}\n\`\`\`` : ''),
        (candidate) => tokenEstimate(candidate) <= allowance,
      )
      if (fittedBlock) {
        sections.push(fittedBlock)
      } else {
        sections.push('  （diff 因预算限制略过，如需核查请调用 read_file 查看当前文件内容）')
      }
    } else {
      sections.push('  （diff 因预算限制略过，如需核查请调用 read_file 查看当前文件内容）')
    }
  }
  return sections.join('\n')
}

function fitSummariesToCheck(
  summaries: readonly Summary[],
  fits: (summaryText: string) => boolean,
): Summary[] {
  const selected: Summary[] = []
  for (const item of summaries.slice().reverse()) {
    const complete = [item, ...selected]
    if (fits(formatSummaryText(complete))) {
      selected.unshift(item)
      continue
    }
    const excerpt = fitText(
      item.text,
      (text) => text,
      (text) => fits(formatSummaryText([{ ...item, text, sourceIds: [] }, ...selected])),
    )
    if (excerpt) selected.unshift({ ...item, text: excerpt, sourceIds: [] })
    break
  }
  return selected
}

export interface ProjectStageMemoryOptions {
  model: ChatModel
  tools: readonly ToolDefinition[]
  systemPrefix: string
  promptProbeText: string
  maxHistoryRatio: number
  maxHistoryTokens?: number
  includeRecentTurns: boolean
  extraStateNotes?: readonly string[]
}

export class CollaborativeMemory {
  readonly checkpoint: ContextCheckpoint
  readonly #rawTurns: ChatMessage[][]
  #dirty: boolean

  constructor(checkpoint: ContextCheckpoint, rawTurns: ChatMessage[][], dirty: boolean) {
    this.checkpoint = checkpoint
    this.#rawTurns = rawTurns
    this.#dirty = dirty
  }

  get dirty(): boolean {
    return this.#dirty
  }

  markSaved(): void {
    this.#dirty = false
  }

  recordCachedTokens(tokens: number): void {
    if (this.checkpoint.cachedTokens === tokens) return
    this.checkpoint.cachedTokens = tokens
    this.#dirty = true
  }

  /**
   * Projects session memory (state + summaries + recent text-only turns) into a
   * read-only view tailored to the target stage model's window and ratio cap,
   * never mutating the underlying ContextCheckpoint.
   */
  projectForStage(options: ProjectStageMemoryOptions): StageCrossTurnView {
    const {
      model,
      tools,
      systemPrefix,
      promptProbeText,
      maxHistoryRatio,
      maxHistoryTokens,
      includeRecentTurns,
      extraStateNotes = [],
    } = options

    const baseInfo = computeStageFlexBudget({
      model,
      tools,
      systemPrefix,
      basePromptText: promptProbeText,
    })
    const probeMsg: ChatMessage = { id: 'probe', sessionId: '', role: 'user', text: promptProbeText, createdAt: 0 }
    const measureCost = (history: readonly ChatMessage[], summary: string, state: string) => {
      const msgs = [...history, probeMsg]
      const replyOpts: ModelReplyOptions = {
        tools,
        signal: new AbortController().signal,
        maxOutputTokens: baseInfo.maxOutputTokens,
        context: {
          prefix: systemPrefix,
          summary,
          state,
          historyLength: history.length,
        },
      }
      return Math.max(0, estimateModelInput(model, msgs, replyOpts) - baseInfo.fixedCost)
    }

    const totalCap = Math.min(
      maxHistoryTokens ?? Number.POSITIVE_INFINITY,
      Math.floor(baseInfo.flexBudget * Math.max(0, maxHistoryRatio)),
    )

    // 1. Fit high-density session state + stage notes first
    const notesText = extraStateNotes.filter(Boolean).join('\n\n')
    const stateItems = sortStateByPriority(this.checkpoint.state)
    const stateCap = Math.min(
      Math.floor(baseInfo.flexBudget / 3),
      Math.max(256, totalCap > 0 ? totalCap : Math.floor(baseInfo.flexBudget * 0.15)),
    )
    const composeState = (items: readonly StateItem[]) =>
      [formatStateText(items), notesText].filter(Boolean).join('\n\n')
    while (stateItems.length && measureCost([], '', composeState(stateItems)) > stateCap) {
      stateItems.pop()
    }
    const state = composeState(stateItems)
    const stateCost = measureCost([], '', state)
    const remainingBudget = Math.max(0, totalCap - stateCost)

    if (remainingBudget <= 0) {
      return { history: [], summary: '', state }
    }

    const summaries = this.checkpoint.summaries
    if (!includeRecentTurns || this.#rawTurns.length === 0) {
      const fitted = fitSummariesToCheck(summaries, (summaryText) => measureCost([], summaryText, state) <= remainingBudget)
      return { history: [], summary: formatSummaryText(fitted), state }
    }

    // 2. Pack recent uncompressed turns (newest backwards), reserving space if summaries exist
    const summaryReserve = summaries.length > 0 ? Math.floor(remainingBudget * 0.30) : 0
    const turnBudget = Math.max(0, remainingBudget - summaryReserve)

    const projectedTurns = this.#rawTurns.map((turn) => ({
      raw: turn,
      projected: projectCollaborativeTurnTextOnly(turn),
    })).filter((entry) => entry.projected.length > 0)

    const selectedTurns: ChatMessage[][] = []
    let omittedTurnCount = 0
    for (let i = projectedTurns.length - 1; i >= 0; i--) {
      const candidate = [projectedTurns[i].projected, ...selectedTurns]
      if (measureCost(candidate.flat(), '', state) <= stateCost + turnBudget) {
        selectedTurns.unshift(projectedTurns[i].projected)
      } else if (selectedTurns.length === 0 && turnBudget >= 96) {
        // Fit a truncated version of at least the single most recent turn on very small windows
        const latest = projectedTurns[i].projected.map((msg) => ({ ...msg }))
        const lastAssistantIdx = latest.findLastIndex((msg) => msg.role === 'assistant')
        if (lastAssistantIdx >= 0) {
          const targetMsg = latest[lastAssistantIdx]
          const shrunkText = fitText(
            targetMsg.text,
            (excerpt) => (excerpt ? `${excerpt}\n…（近期回复已按当前模型窗口裁剪，原消息 ${targetMsg.id}）` : ''),
            (candidateText) => {
              latest[lastAssistantIdx] = { ...targetMsg, text: candidateText }
              return measureCost(latest, '', state) <= stateCost + turnBudget
            },
          )
          if (shrunkText) {
            latest[lastAssistantIdx] = { ...targetMsg, text: shrunkText }
            selectedTurns.unshift(latest)
          } else {
            omittedTurnCount = i + 1
          }
        } else {
          omittedTurnCount = i + 1
        }
        omittedTurnCount = Math.max(omittedTurnCount, i)
        break
      } else {
        omittedTurnCount = i + 1
        break
      }
    }

    const history = selectedTurns.flat()
    const omittedHint = omittedTurnCount > 0
      ? `（另有 ${omittedTurnCount} 轮较早未展开对话，原消息 ${projectedTurns[0].raw[0].id} .. ${projectedTurns[omittedTurnCount - 1].raw.at(-1)!.id}，可按需用 search_session_messages / get_session_message 查阅）`
      : ''

    // 3. Fit summaries (+ omitted range hint if any) into remaining allowance
    const composeSummary = (items: readonly Summary[]) =>
      [formatSummaryText(items), omittedHint].filter(Boolean).join('\n')
    const fittedSummaries = summaries.length
      ? fitSummariesToCheck(summaries, (summaryText) => {
        const combined = [summaryText, omittedHint].filter(Boolean).join('\n')
        return measureCost(history, combined, state) <= totalCap
      })
      : []

    let summary = composeSummary(fittedSummaries)
    if (measureCost(history, summary, state) > totalCap) {
      summary = measureCost(history, omittedHint, state) <= totalCap ? omittedHint : ''
    }

    return { history, summary, state }
  }
}

export async function prepareCollaborativeMemory(params: {
  past: readonly ChatMessage[]
  saved: ContextCheckpoint | null
  architectModel: ChatModel
  architectTools: readonly ToolDefinition[]
  architectPrefix: string
  userGoal: string
  signal: AbortSignal
  onSummaryUsage?: (usage: ModelUsage) => void
}): Promise<CollaborativeMemory> {
  const {
    past,
    saved,
    architectModel,
    architectTools,
    architectPrefix,
    userGoal,
    signal,
    onSummaryUsage,
  } = params

  const checkpoint = saved ? structuredClone(saved) : emptyCheckpoint()
  let dirty = false
  const missing = checkpoint.summaries.findIndex(({ text }) => !text.trim())
  if (missing >= 0) {
    checkpoint.summaries = checkpoint.summaries.slice(0, missing)
    dirty = true
  }

  const index = new Map(past.map(({ id }, i) => [id, i]))
  const boundary = index.get(checkpoint.summaries.at(-1)?.lastId ?? '') ?? -1
  const rawTurns = splitTurns(past.slice(boundary + 1))

  if (past.length === 0 && checkpoint.summaries.length === 0) {
    return new CollaborativeMemory(checkpoint, rawTurns, dirty)
  }

  const archWindow = architectModel.contextWindow ?? defaultContextWindow
  const archMaxOut = outputReserve(archWindow)
  const probeTail: ChatMessage[] = [{
    id: 'arch-probe',
    sessionId: '',
    role: 'user',
    text: `【当前用户需求】\n${userGoal}`,
    createdAt: 0,
  }]

  const requestCost = (historyMsgs: readonly ChatMessage[], summaryStr: string, stateStr: string) => {
    const msgs = [...historyMsgs, ...probeTail]
    const opts: ModelReplyOptions = {
      tools: architectTools,
      signal,
      maxOutputTokens: archMaxOut,
      context: {
        prefix: architectPrefix,
        summary: summaryStr,
        state: stateStr,
        historyLength: historyMsgs.length,
      },
    }
    return estimateModelInput(architectModel, msgs, opts) + archMaxOut
  }

  const baseCost = requestCost([], '', '')
  const headroom = Math.max(0, archWindow - baseCost)
  const reserve = Math.min(512, Math.floor(headroom * 0.05))

  const fitStateForArch = () => {
    const items = sortStateByPriority(checkpoint.state)
    const ceiling = Math.min(archWindow, baseCost + Math.floor(headroom / 3))
    while (items.length && requestCost([], '', formatStateText(items)) > ceiling) {
      items.pop()
    }
    return formatStateText(items)
  }

  let stateText = fitStateForArch()
  const baseWithState = () => requestCost([], '', stateText)
  const budget = Math.max(0, archWindow - baseWithState() - reserve)
  const projectedHistory = () => rawTurns.flatMap(projectCollaborativeTurnTextOnly)
  const historyCost = (msgs: readonly ChatMessage[], summaryStr: string) =>
    Math.max(0, requestCost(msgs, summaryStr, stateText) - baseWithState())

  // Architect owns the 80% session-level ContextCheckpoint compaction threshold
  if (budget > 0 && historyCost(projectedHistory(), formatSummaryText(checkpoint.summaries)) > Math.floor(budget * 0.80)) {
    const target = Math.floor(budget * 0.625)
    const maxProtected = recentAllowance(budget)
    let summaries = checkpoint.summaries
    let merged = summaries
    let attempted: Summary[] | undefined
    let compressedNewHistory = false
    let mergedSummaries = false

    const cost = () => historyCost(projectedHistory(), formatSummaryText(merged))
    const fitsTarget = (summaryStr: string) => historyCost(projectedHistory(), summaryStr) <= target

    let protectedCount = 0
    let protectedTokens = 0
    for (const turn of rawTurns.slice().reverse()) {
      const tokens = historyCost(projectCollaborativeTurnTextOnly(turn), '')
      if (protectedCount && protectedTokens + tokens > maxProtected) break
      protectedCount++
      protectedTokens += tokens
    }

    const merge = async () => {
      if (attempted === summaries || !summaries.length || target < 128 || cost() <= target) return
      attempted = summaries
      const start = index.get(summaries[0].firstId)
      const end = index.get(summaries.at(-1)!.lastId)
      if (start === undefined || end === undefined) return
      const result = await writeSummary(
        architectModel,
        archWindow,
        signal,
        past.slice(start, end + 1),
        [],
        target,
        summaries,
        0,
        onSummaryUsage,
      )
      const candidate = [result.summary]
      if (result.generated && historyCost(projectedHistory(), formatSummaryText(candidate)) < cost()) {
        merged = candidate
        if ((compressedNewHistory || rawTurns.length === 0) && summaries.length > 1 && fitsTarget(formatSummaryText(candidate))) {
          checkpoint.summaries = summaries = candidate
          attempted = candidate
          mergedSummaries = true
        }
      }
    }

    while (cost() > target && rawTurns.length > 0) {
      const unprotected = rawTurns.length - protectedCount
      if (unprotected <= 0) {
        await merge()
        if (cost() <= target) break
        if (protectedCount === 1 && fitsTarget('')) break
        if (protectedCount === 0) break
        protectedCount = Math.max(0, protectedCount - 1)
        continue
      }

      const batch: ChatMessage[][] = []
      let batchCost = 0
      for (const turn of rawTurns.slice(0, unprotected)) {
        const tokens = historyCost(projectCollaborativeTurnTextOnly(turn), '')
        if (batch.length && batchCost + tokens > archWindow / 2) break
        batch.push(turn)
        batchCost += tokens
      }
      const records = batch.flat()
      const frontier = index.get(checkpoint.stateThroughId ?? '') ?? -1
      const first = index.get(records[0].id)!
      const result = await writeSummary(
        architectModel,
        archWindow,
        signal,
        records,
        checkpoint.state,
        Math.max(target, 512),
        [],
        Math.max(0, frontier - first + 1),
        onSummaryUsage,
      )
      checkpoint.summaries = summaries = merged = [...summaries, result.summary]
      compressedNewHistory = true
      if (result.updated && index.get(records.at(-1)!.id)! > frontier) {
        checkpoint.state = result.state
        checkpoint.stateThroughId = records.at(-1)!.id
        stateText = fitStateForArch()
      }
      rawTurns.splice(0, batch.length)
      for (const { id } of records) checkpoint.folded = checkpoint.folded.filter((item) => item !== id)
      for (const turn of batch) checkpoint.filtered = checkpoint.filtered.filter((item) => item !== turn[0].id)
    }

    await merge()
    if (compressedNewHistory || mergedSummaries) {
      checkpoint.compressions++
      checkpoint.protectedTurns = protectedCount
      checkpoint.protectedTokens = protectedCount
        ? rawTurns.slice(-protectedCount).reduce(
          (total, turn) => total + historyCost(projectCollaborativeTurnTextOnly(turn), ''),
          0,
        )
        : 0
      dirty = true
    }
  }

  return new CollaborativeMemory(checkpoint, rawTurns, dirty)
}

interface StageToolEntry {
  call: ToolCall
  original: ToolMessage
  preview: ToolMessage
  foldedRef: ToolMessage
  folded: boolean
}

interface StageRound {
  callMsg: ChatMessage
  entries: StageToolEntry[]
}

function buildStageFoldedReference(call: ToolCall, message: ToolMessage): ToolMessage {
  if (message.data.skill || isHistoryLookup(call.name)) {
    return { ...message, text: toolReference(message, call.name) }
  }
  const args = parseJsonRecord(call.arguments)
  const payload = parseJsonRecord(message.text)
  const result = payload?.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
    ? payload.result as Record<string, unknown>
    : null

  const path = (typeof result?.path === 'string' && result.path.trim())
    || (typeof args?.outputPath === 'string' && args.outputPath.trim())
    || (typeof args?.path === 'string' && args.path.trim())
    || undefined
  const query = typeof args?.query === 'string' && args.query.trim()
    ? args.query.trim().slice(0, 48)
    : typeof args?.pattern === 'string' && args.pattern.trim()
      ? args.pattern.trim().slice(0, 48)
      : undefined

  const isWriteTool = call.name === 'edit_file'
    || call.name === 'write_file'
    || call.name === 'edit_pdf'
    || call.name === 'create_directory'

  const compact: Record<string, unknown> = {
    status: message.data.status,
    messageId: message.id,
    folded: true,
    ...(path ? { path } : {}),
    ...(query ? { query } : {}),
    ...(isWriteTool && message.data.status === 'success'
      ? {
        applied: true,
        ...(typeof result?.created === 'boolean' ? { created: result.created } : {}),
      }
      : {}),
  }

  const refText = JSON.stringify(compact)
  return tokenEstimate(refText) < tokenEstimate(message.text)
    ? { ...message, text: refText }
    : message
}

/**
 * Intra-stage context manager that guards each stage's own model window:
 * 1. Applies single-tool preview allowance (`toolAllowance`) while preserving raw IDs.
 * 2. Folds earlier rounds' tool outputs down to 62.5% whenever stage usage exceeds 80%,
 *    always protecting the latest tool round first.
 * 3. Hard-caps requests at 100% of `usableBudget` (`contextWindow - outputReserve`).
 */
export class StageTurnContext {
  readonly #role: ArchitectEditorStageRole
  readonly #model: ChatModel
  readonly #modelLabel: string
  readonly #window: number
  readonly #maxOutputTokens: number
  readonly #usableBudget: number
  readonly #tools: readonly ToolDefinition[]
  readonly #signal: AbortSignal
  readonly #systemPrefix: string
  readonly #historyTurns: ChatMessage[][]
  #summary: string
  readonly #state: string
  #initialPrompt: ChatMessage
  readonly #rounds: StageRound[] = []
  readonly #onUsage?: (usage: ModelUsage) => void
  readonly #onCachedTokens?: (tokens: number) => void
  #foldedSteps = 0

  constructor(params: {
    role: ArchitectEditorStageRole
    model: ChatModel
    modelLabel: string
    tools: readonly ToolDefinition[]
    signal: AbortSignal
    systemPrefix: string
    crossTurn: StageCrossTurnView
    initialPrompt: ChatMessage
    onUsage?: (usage: ModelUsage) => void
    onCachedTokens?: (tokens: number) => void
  }) {
    this.#role = params.role
    this.#model = params.model
    this.#modelLabel = params.modelLabel
    this.#window = params.model.contextWindow ?? defaultContextWindow
    this.#maxOutputTokens = outputReserve(this.#window)
    this.#usableBudget = Math.max(1, this.#window - this.#maxOutputTokens)
    this.#tools = params.tools
    this.#signal = params.signal
    this.#systemPrefix = params.systemPrefix
    this.#historyTurns = params.crossTurn.history.length ? splitTurns(params.crossTurn.history) : []
    this.#summary = params.crossTurn.summary
    this.#state = params.crossTurn.state
    this.#initialPrompt = params.initialPrompt
    this.#onUsage = params.onUsage
    this.#onCachedTokens = params.onCachedTokens
  }

  #buildRoundMessages(): ChatMessage[] {
    const out: ChatMessage[] = []
    for (const round of this.#rounds) {
      out.push(round.callMsg)
      for (const entry of round.entries) {
        out.push(entry.folded ? entry.foldedRef : entry.preview)
      }
    }
    return out
  }

  #buildRequest(
    historyMsgs = this.#historyTurns.flat(),
    roundMsgs = this.#buildRoundMessages(),
    summary = this.#summary,
    initialPrompt = this.#initialPrompt,
  ): { messages: ChatMessage[]; options: ModelReplyOptions; inputTokens: number } {
    const messages = [...historyMsgs, initialPrompt, ...roundMsgs]
    const options: ModelReplyOptions = {
      tools: this.#tools,
      signal: this.#signal,
      maxOutputTokens: this.#maxOutputTokens,
      ...(this.#onUsage ? { onUsage: this.#onUsage } : {}),
      ...(this.#onCachedTokens ? { onCachedTokens: this.#onCachedTokens } : {}),
      context: {
        prefix: this.#systemPrefix,
        summary,
        state: this.#state,
        historyLength: historyMsgs.length,
      },
    }
    const inputTokens = estimateModelInput(this.#model, messages, options)
    return { messages, options, inputTokens }
  }

  appendToolRound(
    callMsg: ChatMessage,
    results: ReadonlyArray<{ call: ToolCall; savedMessage: ToolMessage }>,
  ): void {
    const baseWithoutRounds = this.#buildRequest(this.#historyTurns.flat(), []).inputTokens
    const stageToolPool = Math.max(0, this.#usableBudget - baseWithoutRounds)
    const reserve = Math.min(512, Math.floor(stageToolPool * 0.05))
    const singleLimit = Math.max(96, toolAllowance(Math.max(0, stageToolPool - reserve)))

    const entries: StageToolEntry[] = results.map(({ call, savedMessage }) => ({
      call,
      original: savedMessage,
      preview: savedMessage,
      foldedRef: buildStageFoldedReference(call, savedMessage),
      folded: false,
    }))

    // Initialize with folded references first so sibling previews calculate accurate headroom
    for (const entry of entries) {
      entry.preview = entry.foldedRef
    }
    const round: StageRound = { callMsg, entries }
    this.#rounds.push(round)

    const ceiling = Math.max(this.#buildRequest().inputTokens, this.#usableBudget - reserve)
    for (const entry of entries) {
      const candidate = previewResult(entry.original, singleLimit, entry.call.name, (candidateText) => {
        entry.preview = { ...entry.original, text: candidateText }
        return this.#buildRequest().inputTokens <= ceiling
      })
      entry.preview = candidate
      if (this.#buildRequest().inputTokens > this.#usableBudget) {
        entry.preview = entry.foldedRef
      }
      if (entry.preview.text !== entry.original.text && entry.preview.text === entry.foldedRef.text) {
        entry.folded = true
        this.#foldedSteps++
      }
    }
  }

  assemble(): {
    messages: ChatMessage[]
    options: ModelReplyOptions
    budgetSnapshot: StageBudgetSnapshot
  } {
    const highWatermark = Math.floor(this.#usableBudget * 0.80)
    const foldTarget = Math.floor(this.#usableBudget * 0.625)

    // 1. Intra-stage 80% watermark guard: fold older rounds first (protecting the latest round)
    if (this.#buildRequest().inputTokens > highWatermark) {
      const olderRounds = this.#rounds.slice(0, Math.max(0, this.#rounds.length - 1))
      for (const round of olderRounds) {
        if (this.#buildRequest().inputTokens <= foldTarget) break
        const foldable = round.entries
          .filter((entry) => !entry.folded && tokenEstimate(entry.foldedRef.text) < tokenEstimate(entry.preview.text))
          .sort((a, b) =>
            (tokenEstimate(b.preview.text) - tokenEstimate(b.foldedRef.text))
            - (tokenEstimate(a.preview.text) - tokenEstimate(a.foldedRef.text)))
        for (const entry of foldable) {
          entry.folded = true
          this.#foldedSteps++
          if (this.#buildRequest().inputTokens <= foldTarget) break
        }
      }

      // 2. If still above 80%, drop oldest mounted cross-turn history turns in-memory
      while (this.#historyTurns.length > 0 && this.#buildRequest().inputTokens > foldTarget) {
        this.#historyTurns.shift()
      }
    }

    // 3. Hard 100% ceiling guard: never exceed usableBudget (`contextWindow - maxOutputTokens`)
    if (this.#buildRequest().inputTokens > this.#usableBudget && this.#summary) {
      this.#summary = fitText(
        this.#summary,
        (excerpt) => excerpt,
        (candidateSummary) =>
          this.#buildRequest(this.#historyTurns.flat(), this.#buildRoundMessages(), candidateSummary).inputTokens
          <= this.#usableBudget,
      )
    }

    if (this.#buildRequest().inputTokens > this.#usableBudget && this.#rounds.length > 0) {
      const latestRound = this.#rounds.at(-1)!
      const latestFoldable = [...latestRound.entries]
        .filter((entry) => !entry.folded && tokenEstimate(entry.foldedRef.text) < tokenEstimate(entry.preview.text))
        .sort((a, b) => tokenEstimate(b.preview.text) - tokenEstimate(a.preview.text))
      for (const entry of latestFoldable) {
        // First try shrinking preview to fit before collapsing completely to foldedRef
        const shrunk = previewResult(entry.original, Number.MAX_SAFE_INTEGER, entry.call.name, (candidateText) => {
          entry.preview = { ...entry.original, text: candidateText }
          return this.#buildRequest().inputTokens <= this.#usableBudget
        })
        entry.preview = shrunk
        if (this.#buildRequest().inputTokens > this.#usableBudget) {
          entry.folded = true
          this.#foldedSteps++
        } else if (entry.preview.text === entry.foldedRef.text) {
          entry.folded = true
          this.#foldedSteps++
        }
        if (this.#buildRequest().inputTokens <= this.#usableBudget) break
      }
    }

    if (this.#buildRequest().inputTokens > this.#usableBudget && this.#rounds.length === 0) {
      const shrunkPrompt = fitText(
        this.#initialPrompt.text,
        (excerpt) => (excerpt ? `${excerpt}\n…（提示内容已按模型窗口上限裁剪）` : ''),
        (candidateText) => {
          const candidatePrompt = { ...this.#initialPrompt, text: candidateText }
          return this.#buildRequest(this.#historyTurns.flat(), [], this.#summary, candidatePrompt).inputTokens
            <= this.#usableBudget
        },
      )
      if (shrunkPrompt) {
        this.#initialPrompt = { ...this.#initialPrompt, text: shrunkPrompt }
      }
    }

    const built = this.#buildRequest()
    if (built.inputTokens > this.#usableBudget) {
      throw new ModelError('当前阶段请求已超出所选模型的上下文窗口。')
    }

    return {
      messages: built.messages,
      options: built.options,
      budgetSnapshot: {
        role: this.#role,
        modelLabel: this.#modelLabel,
        contextWindow: this.#window,
        usableBudget: this.#usableBudget,
        usedTokens: built.inputTokens,
        usageRatio: built.inputTokens / this.#usableBudget,
        foldedSteps: this.#foldedSteps,
      },
    }
  }
}
