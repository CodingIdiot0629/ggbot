import type { ChatMessage } from './chat.ts'
import type { FilePreviewTarget } from './file-preview.ts'

export type ReviewRouteMode = 'turn_review' | 'workspace_diff' | 'module_tour'

export type WorkspaceDiffScope = 'uncommitted' | 'unstaged'

export type ReviewNodeKind =
  | 'entry'
  | 'data_flow'
  | 'core'
  | 'state'
  | 'ui'
  | 'risk'
  | 'test'

export type ReviewNodeChangeKind = 'changed' | 'context'

export interface ReviewRouteAnchor {
  symbol?: string
  startText: string
  endText?: string
}

export interface ReviewRouteGroup {
  id: string
  title: string
  summary?: string
}

export interface ReviewRouteNodeTarget {
  /** Workspace-relative POSIX path */
  path: string
  /** 1-based inclusive start line */
  startLine: number
  /** 1-based inclusive end line */
  endLine: number
}

export interface ReviewRouteNode {
  id: string
  groupId?: string
  title: string
  kind: ReviewNodeKind
  changeKind: ReviewNodeChangeKind
  target: ReviewRouteNodeTarget
  anchor?: ReviewRouteAnchor
  explanation: string
  transition?: string
  reviewChecklist?: string[]
}

export interface ReviewNodeComment {
  nodeId: string
  text: string
  updatedAt: number
}

export interface ReviewFileDiff {
  path: string
  diff: string
  created?: boolean
  changedLines?: number
}

export interface ReviewRoute {
  id: string
  sessionId: string
  sourceMessageId: string | null
  mode: ReviewRouteMode
  diffScope?: WorkspaceDiffScope
  title: string
  overview: string
  instruction?: string
  groups: ReviewRouteGroup[]
  nodes: ReviewRouteNode[]
  checkedNodeIds: string[]
  comments: ReviewNodeComment[]
  fileDiffs?: ReviewFileDiff[]
  createdAt: number
  updatedAt: number
}

export interface ReviewRouteJob {
  jobId: string
  sessionId: string
  sourceMessageId: string | null
  mode: ReviewRouteMode
  diffScope?: WorkspaceDiffScope
  label: string
  instruction?: string
  detail?: string
  status: 'running' | 'failed' | 'cancelled'
  error?: string
  startedAt: number
}

export interface GenerateReviewRouteInput {
  sessionId: string | null
  projectId?: string | null
  workspacePath?: string | null
  modelRef?: string | null
  reasoningEffort?: string
  mode: ReviewRouteMode
  diffScope?: WorkspaceDiffScope
  sourceMessageId?: string | null
  instruction?: string
}

export interface WorkspaceDiffStatus {
  isGitRepo: boolean
  hasHead: boolean
  uncommittedCount: number
  unstagedCount: number
  stagedCount: number
  untrackedCount: number
  deletedCount: number
  error?: string
}

export interface GenerateReviewRouteResult {
  sessionId: string | null
  job: ReviewRouteJob | null
  error: string | null
}

export type AnchorRelocationStatus = 'exact' | 'relocated' | 'stale'

export interface AnchorRelocationResult {
  startLine: number
  endLine: number
  status: AnchorRelocationStatus
}

export interface TurnChangedFile {
  path: string
  created: boolean
  deleted?: boolean
  binary?: boolean
  omittedReason?: 'binary' | 'lockfile' | 'oversized'
  staged?: boolean
  unstaged?: boolean
  edits: number
  changedLines: number
  ranges: Array<{ startLine: number; endLine: number }>
  diff: string
}

export interface TurnChangeSummary {
  userMessageId: string | null
  userText: string
  assistantMessageId: string | null
  assistantText: string
  files: TurnChangedFile[]
  changedLines: number
}

export interface ParsedDiffLine {
  kind: 'header' | 'hunk' | 'context' | 'add' | 'del'
  text: string
  oldLine?: number
  newLine?: number
}

export const reviewNodeKinds: readonly ReviewNodeKind[] = [
  'entry',
  'data_flow',
  'core',
  'state',
  'ui',
  'risk',
  'test',
] as const

export const reviewNodeKindLabels: Readonly<Record<ReviewNodeKind, string>> = {
  entry: '入口',
  data_flow: '数据流',
  core: '核心逻辑',
  state: '状态与存储',
  ui: '界面交互',
  risk: '重点核查',
  test: '测试验证',
}

export const reviewModeLabels: Readonly<Record<ReviewRouteMode, string>> = {
  turn_review: '改动审查',
  workspace_diff: '工作区审查',
  module_tour: '模块导览',
}

export const workspaceDiffScopeLabels: Readonly<Record<WorkspaceDiffScope, string>> = {
  uncommitted: '全部未提交',
  unstaged: '仅未暂存',
}

export const reviewAutoTriggerMinFiles = 2
export const reviewAutoTriggerMinChangedLines = 15

export function isReviewRouteMode(value: unknown): value is ReviewRouteMode {
  return value === 'turn_review' || value === 'workspace_diff' || value === 'module_tour'
}

export function isWorkspaceDiffScope(value: unknown): value is WorkspaceDiffScope {
  return value === 'uncommitted' || value === 'unstaged'
}

export function isDiffReviewMode(mode: ReviewRouteMode): boolean {
  return mode === 'turn_review' || mode === 'workspace_diff'
}

export function isReviewNodeKind(value: unknown): value is ReviewNodeKind {
  return typeof value === 'string' && (reviewNodeKinds as readonly string[]).includes(value)
}

export function normalizeLineText(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

const weakAnchorPattern = /^[\s{}()[\];,:<>.,+\-*/=?&|!~`'"\\]*$|^(?:else|try|catch|finally|return|break|continue|default|case|do|end|pass|fi|done)[\s{}()[\];:]*$/i

export function isWeakAnchorSnippet(text: string): boolean {
  const normalized = normalizeLineText(text)
  if (normalized.length < 4) return true
  return weakAnchorPattern.test(normalized)
}

function lineMatchesSnippet(line: string, snippet: string): boolean {
  const normalizedLine = normalizeLineText(line)
  const normalizedSnippet = normalizeLineText(snippet)
  if (!normalizedSnippet) return false
  if (normalizedLine === normalizedSnippet) return true
  if (isWeakAnchorSnippet(normalizedSnippet)) return false
  if (normalizedSnippet.length >= 6 && normalizedLine.includes(normalizedSnippet)) return true
  if (normalizedLine.length >= 6 && normalizedSnippet.includes(normalizedLine)) return true
  return false
}

function clampLine(line: number, totalLines: number): number {
  if (totalLines <= 0) return 1
  return Math.max(1, Math.min(totalLines, Math.trunc(line)))
}

function findNearestLineMatch(
  lines: readonly string[],
  anchorText: string,
  preferredLine: number,
  windowRadius?: number,
  symbolHint?: string,
): number | null {
  const total = lines.length
  if (total === 0 || !normalizeLineText(anchorText)) return null
  const start = windowRadius !== undefined ? Math.max(1, preferredLine - windowRadius) : 1
  const end = windowRadius !== undefined ? Math.min(total, preferredLine + windowRadius) : total
  const normalizedSymbol = symbolHint ? normalizeLineText(symbolHint) : ''
  let bestLine: number | null = null
  let bestScore = Number.POSITIVE_INFINITY
  for (let lineNum = start; lineNum <= end; lineNum++) {
    if (!lineMatchesSnippet(lines[lineNum - 1], anchorText)) continue
    const distance = Math.abs(lineNum - preferredLine)
    let score = distance
    if (normalizedSymbol && normalizedSymbol.length >= 3) {
      const ctxStart = Math.max(1, lineNum - 4)
      let nearSymbol = false
      for (let ctx = ctxStart; ctx <= lineNum; ctx++) {
        if (normalizeLineText(lines[ctx - 1]).includes(normalizedSymbol)) {
          nearSymbol = true
          break
        }
      }
      if (!nearSymbol) score += 25
    }
    if (score < bestScore) {
      bestScore = score
      bestLine = lineNum
      if (score === 0) break
    }
  }
  return bestLine
}

/**
 * Verifies or relocates a review node's line range against the current file lines
 * using its text/symbol anchor so minor edits or model line-number drift stay accurate.
 */
export function relocateNodeTarget(
  lines: readonly string[],
  node: Pick<ReviewRouteNode, 'target' | 'anchor'>,
): AnchorRelocationResult {
  const total = lines.length
  if (total === 0) {
    return { startLine: 1, endLine: 1, status: 'stale' }
  }

  const rawStart = Math.max(1, Math.trunc(node.target.startLine))
  const rawEnd = Math.max(rawStart, Math.trunc(node.target.endLine))
  const span = Math.max(0, rawEnd - rawStart)
  const clampedStart = clampLine(rawStart, total)
  const clampedEnd = clampLine(Math.max(clampedStart, rawEnd), total)
  const anchor = node.anchor

  if (!anchor || (!normalizeLineText(anchor.startText) && !normalizeLineText(anchor.symbol ?? ''))) {
    const outOfRange = rawStart > total
    return {
      startLine: clampedStart,
      endLine: clampedEnd,
      status: outOfRange ? 'stale' : 'exact',
    }
  }

  const refineEnd = (startLine: number, expectedEnd: number): number => {
    const fallback = clampLine(Math.max(startLine, expectedEnd), total)
    if (!anchor.endText || !normalizeLineText(anchor.endText)) return fallback
    if (lineMatchesSnippet(lines[fallback - 1], anchor.endText)) return fallback

    const weakEnd = isWeakAnchorSnippet(anchor.endText)
    const searchStart = weakEnd ? Math.max(startLine, fallback - 3) : startLine
    const searchEnd = weakEnd
      ? Math.min(total, fallback + 3)
      : Math.min(total, Math.max(fallback + 12, startLine + span + 20))
    let best: number | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (let lineNum = searchStart; lineNum <= searchEnd; lineNum++) {
      if (lineMatchesSnippet(lines[lineNum - 1], anchor.endText)) {
        const distance = Math.abs(lineNum - fallback)
        if (distance < bestDistance) {
          bestDistance = distance
          best = lineNum
        }
      }
    }
    return best ?? fallback
  }

  const normalizedStart = normalizeLineText(anchor.startText)
  const normalizedSymbol = normalizeLineText(anchor.symbol ?? '')
  const weakStart = isWeakAnchorSnippet(anchor.startText)

  if (normalizedStart) {
    if (rawStart <= total && lineMatchesSnippet(lines[rawStart - 1], anchor.startText)) {
      const endLine = refineEnd(rawStart, rawEnd)
      return { startLine: rawStart, endLine, status: 'exact' }
    }

    if (!weakStart) {
      const nearby = findNearestLineMatch(lines, anchor.startText, clampedStart, 30, normalizedSymbol || undefined)
      if (nearby !== null) {
        const endLine = refineEnd(nearby, nearby + span)
        return { startLine: nearby, endLine, status: nearby === rawStart ? 'exact' : 'relocated' }
      }

      const anywhere = findNearestLineMatch(lines, anchor.startText, clampedStart, undefined, normalizedSymbol || undefined)
      if (anywhere !== null) {
        const endLine = refineEnd(anywhere, anywhere + span)
        return { startLine: anywhere, endLine, status: 'relocated' }
      }
    } else if (!normalizedSymbol) {
      const tight = findNearestLineMatch(lines, anchor.startText, clampedStart, 3)
      if (tight !== null) {
        const endLine = refineEnd(tight, tight + span)
        return { startLine: tight, endLine, status: tight === rawStart ? 'exact' : 'relocated' }
      }
    }
  }

  if (normalizedSymbol) {
    const symbolMatch = findNearestLineMatch(lines, anchor.symbol!, clampedStart, 40)
      ?? findNearestLineMatch(lines, anchor.symbol!, clampedStart)
    if (symbolMatch !== null) {
      const endLine = refineEnd(symbolMatch, symbolMatch + span)
      return {
        startLine: symbolMatch,
        endLine,
        status: symbolMatch === rawStart ? 'exact' : 'relocated',
      }
    }
  }

  return {
    startLine: clampedStart,
    endLine: clampedEnd,
    status: 'stale',
  }
}

export function parseUnifiedDiff(diff: string): ParsedDiffLine[] {
  if (!diff.trim()) return []
  const result: ParsedDiffLine[] = []
  let oldLine = 0
  let newLine = 0

  for (const line of diff.split(/\r?\n/)) {
    const hunkMatch = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/)
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1])
      newLine = Number(hunkMatch[2])
      result.push({ kind: 'hunk', text: line, oldLine, newLine })
      continue
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('Index:') || line.startsWith('===')) {
      result.push({ kind: 'header', text: line })
      continue
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      result.push({ kind: 'add', text: line.slice(1), newLine })
      newLine++
      continue
    }
    if (line.startsWith('-') && !line.startsWith('---')) {
      result.push({ kind: 'del', text: line.slice(1), oldLine })
      oldLine++
      continue
    }
    if (line.startsWith(' ')) {
      result.push({ kind: 'context', text: line.slice(1), oldLine, newLine })
      oldLine++
      newLine++
      continue
    }
    if (line.startsWith('\\ No newline')) {
      result.push({ kind: 'header', text: line })
    }
  }

  return result
}

export function extractAddedLineNumbers(diff: string): Set<number> {
  const added = new Set<number>()
  for (const entry of parseUnifiedDiff(diff)) {
    if (entry.kind === 'add' && entry.newLine !== undefined) {
      added.add(entry.newLine)
    }
  }
  return added
}

export function extractChangedRangesFromDiff(diff: string): {
  changedLines: number
  ranges: Array<{ startLine: number; endLine: number }>
} {
  const parsed = parseUnifiedDiff(diff)
  let changedLines = 0
  const addedOrModifiedNewLines: number[] = []
  let lastNewLine = 1

  for (const entry of parsed) {
    if (entry.kind === 'hunk') {
      if (entry.newLine !== undefined) {
        lastNewLine = Math.max(1, entry.newLine)
      }
      continue
    }
    if (entry.kind === 'add') {
      changedLines++
      if (entry.newLine !== undefined) {
        addedOrModifiedNewLines.push(entry.newLine)
        lastNewLine = entry.newLine
      }
    } else if (entry.kind === 'del') {
      changedLines++
      addedOrModifiedNewLines.push(lastNewLine)
    } else if (entry.kind === 'context' && entry.newLine !== undefined) {
      lastNewLine = entry.newLine
    }
  }

  const sorted = [...new Set(addedOrModifiedNewLines)].sort((a, b) => a - b)
  const ranges: Array<{ startLine: number; endLine: number }> = []
  for (const line of sorted) {
    const prev = ranges.at(-1)
    if (prev && line <= prev.endLine + 3) {
      prev.endLine = Math.max(prev.endLine, line)
    } else {
      ranges.push({ startLine: line, endLine: line })
    }
  }

  return { changedLines, ranges }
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

/**
 * Extracts exact file edits and diffs made during a specific turn (identified by its
 * assistant message ID, or defaulting to the latest completed turn).
 */
export function extractTurnChanges(
  messages: readonly ChatMessage[],
  targetAssistantMessageId?: string | null,
): TurnChangeSummary {
  const empty: TurnChangeSummary = {
    userMessageId: null,
    userText: '',
    assistantMessageId: null,
    assistantText: '',
    files: [],
    changedLines: 0,
  }
  if (!messages.length) return empty

  let assistantIndex = -1
  if (targetAssistantMessageId) {
    assistantIndex = messages.findIndex((m) => m.id === targetAssistantMessageId && m.role === 'assistant')
  } else {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') {
        assistantIndex = i
        break
      }
    }
  }
  if (assistantIndex < 0) return empty

  let userIndex = -1
  for (let i = assistantIndex - 1; i >= 0; i--) {
    const candidate = messages[i]
    if (candidate.role === 'user' && !candidate.steering) {
      userIndex = i
      break
    }
  }
  const sliceStart = userIndex >= 0 ? userIndex : 0
  const turnMessages = messages.slice(sliceStart, assistantIndex + 1)

  const callById = new Map<string, { name: string; args: Record<string, unknown> | null }>()
  for (const msg of turnMessages) {
    if (msg.role !== 'tool_calls') continue
    for (const call of msg.data.calls) {
      callById.set(call.id, { name: call.name, args: parseJsonRecord(call.arguments) })
    }
  }

  const fileMap = new Map<string, TurnChangedFile>()

  for (const msg of turnMessages) {
    if (msg.role !== 'tool' || msg.data.status !== 'success') continue
    const call = callById.get(msg.data.callId)
    if (!call || (call.name !== 'edit_file' && call.name !== 'write_file')) continue

    const envelope = parseJsonRecord(msg.text)
    const result = envelope && typeof envelope.result === 'object' && envelope.result !== null
      ? envelope.result as Record<string, unknown>
      : envelope
    if (!result) continue

    const path = typeof result.path === 'string' && result.path.trim()
      ? result.path.trim().replace(/\\/g, '/')
      : typeof call.args?.path === 'string'
        ? call.args.path.trim().replace(/\\/g, '/').replace(/^\.\//, '')
        : ''
    if (!path) continue

    const diff = typeof result.diff === 'string' ? result.diff : ''
    const created = result.created === true
    const writtenLines = typeof result.lines === 'number' && Number.isFinite(result.lines)
      ? Math.max(0, Math.trunc(result.lines))
      : 0

    let deltaLines = 0
    let ranges: Array<{ startLine: number; endLine: number }> = []
    if (diff) {
      const parsed = extractChangedRangesFromDiff(diff)
      deltaLines = parsed.changedLines
      ranges = parsed.ranges
    } else if (created) {
      deltaLines = Math.max(1, writtenLines)
      ranges = writtenLines > 0 ? [{ startLine: 1, endLine: writtenLines }] : []
    } else if (writtenLines > 0) {
      deltaLines = writtenLines
      ranges = [{ startLine: 1, endLine: writtenLines }]
    }

    const existing = fileMap.get(path)
    if (existing) {
      existing.edits++
      existing.changedLines += deltaLines
      existing.ranges.push(...ranges)
      if (existing.created) {
        // Keep newly created files marked as whole-file additions instead of replacing with a small follow-up patch.
        existing.diff = ''
      } else if (diff) {
        existing.diff = existing.diff ? `${existing.diff}\n${diff}` : diff
      }
    } else {
      fileMap.set(path, {
        path,
        created,
        edits: 1,
        changedLines: deltaLines,
        ranges,
        diff: created ? '' : diff,
      })
    }
  }

  const files = [...fileMap.values()].map((file) => {
    const sortedRanges = [...file.ranges].sort((a, b) => a.startLine - b.startLine)
    const merged: Array<{ startLine: number; endLine: number }> = []
    for (const range of sortedRanges) {
      const prev = merged.at(-1)
      if (prev && range.startLine <= prev.endLine + 3) {
        prev.endLine = Math.max(prev.endLine, range.endLine)
      } else {
        merged.push({ ...range })
      }
    }
    return { ...file, ranges: merged }
  })

  const changedLines = files.reduce((sum, file) => sum + file.changedLines, 0)
  const userMessage = userIndex >= 0 ? messages[userIndex] : null
  const assistantMessage = messages[assistantIndex]

  return {
    userMessageId: userMessage?.id ?? null,
    userText: userMessage?.text ?? '',
    assistantMessageId: assistantMessage.id,
    assistantText: assistantMessage.text,
    files,
    changedLines,
  }
}

export function shouldAutoTriggerReview(changes: TurnChangeSummary): boolean {
  if (changes.files.length === 0) return false
  return changes.files.length >= reviewAutoTriggerMinFiles || changes.changedLines >= reviewAutoTriggerMinChangedLines
}

export function toFilePreviewTarget(target: ReviewRouteNodeTarget): FilePreviewTarget {
  return {
    path: target.path,
    startLine: target.startLine,
    endLine: target.endLine,
  }
}

export function formatNodeRangeRef(target: ReviewRouteNodeTarget): string {
  return target.endLine > target.startLine
    ? `${target.path}:${target.startLine}-${target.endLine}`
    : `${target.path}:${target.startLine}`
}

export function formatNodeFollowUpDraft(route: Pick<ReviewRoute, 'title'>, node: ReviewRouteNode): string {
  return `关于 \`${formatNodeRangeRef(node.target)}\`（路线「${route.title}」- ${node.title}）：\n`
}

export function formatReviewCommentsPrompt(
  route: ReviewRoute,
  relocatedRanges?: ReadonlyMap<string, { startLine: number; endLine: number }>,
): string {
  const commentByNodeId = new Map(
    route.comments
      .map((item) => [item.nodeId, item.text.trim()] as const)
      .filter(([, text]) => text.length > 0),
  )
  const items: string[] = []
  let index = 0
  for (const node of route.nodes) {
    const comment = commentByNodeId.get(node.id)
    if (!comment) continue
    index++
    const effectiveRange = relocatedRanges?.get(node.id)
    const target = effectiveRange ? { ...node.target, ...effectiveRange } : node.target
    items.push(`${index}. [${node.title}] \`${formatNodeRangeRef(target)}\`\n   - 审查意见：${comment}`)
  }
  if (!items.length) return ''
  return [
    `以下是我在审查「${route.title}」时整理的修改意见，请逐项核对并修改相关代码：`,
    '',
    ...items,
  ].join('\n')
}


export interface RouteGraphNodeLayout {
  index: number
  id: string
  row: number
  col: number
  x: number
  y: number
  fileKey: string
  fileColorIndex: number
  revisitedFile: boolean
  sameFileIndices: number[]
  groupId?: string
  groupIndex?: number
  isGroupStart?: boolean
}

export interface RouteGraphEdgeLayout {
  fromIndex: number
  toIndex: number
  d: string
  arrowX: number
  arrowY: number
  arrowAngle: number
  kind: 'horizontal' | 'turn'
}

export interface RouteGraphLayout {
  width: number
  height: number
  columns: number
  rows: number
  nodes: RouteGraphNodeLayout[]
  edges: RouteGraphEdgeLayout[]
}

const filePaletteSize = 6

/**
 * Computes a responsive serpentine (S-curve) node-link graph layout for a review route.
 * Consecutive steps flow left-to-right on even rows and right-to-left on odd rows,
 * connected by smooth U-turn Bezier curves at row ends so adjacent steps stay visually close.
 */
export function buildRouteGraphLayout(
  nodes: readonly ReviewRouteNode[],
  options: { maxColumns?: number } = {},
): RouteGraphLayout {
  const count = nodes.length
  if (count === 0) {
    return { width: 240, height: 80, columns: 1, rows: 0, nodes: [], edges: [] }
  }

  const maxColumns = Math.max(1, Math.min(6, Math.trunc(options.maxColumns ?? 4)))
  const columns = Math.min(maxColumns, count)
  const rows = Math.ceil(count / columns)

  const padX = 56
  const colGap = 98
  const padTop = 34
  const rowGap = 78
  const padBottom = 46

  const width = columns === 1 ? 240 : padX * 2 + (columns - 1) * colGap
  const height = padTop + Math.max(0, rows - 1) * rowGap + padBottom

  const fileIndicesMap = new Map<string, number[]>()
  const fileColorMap = new Map<string, number>()

  nodes.forEach((node, index) => {
    const key = node.target.path.replace(/\\/g, '/').replace(/^\.\//, '')
    const list = fileIndicesMap.get(key) ?? []
    list.push(index)
    fileIndicesMap.set(key, list)
    if (!fileColorMap.has(key)) {
      fileColorMap.set(key, fileColorMap.size % filePaletteSize)
    }
  })

  const groupOrderMap = new Map<string, number>()
  const layoutNodes: RouteGraphNodeLayout[] = nodes.map((node, index) => {
    const row = Math.floor(index / columns)
    const posInRow = index % columns
    const col = row % 2 === 0 ? posInRow : columns - 1 - posInRow
    const x = columns === 1 ? width / 2 : padX + col * colGap
    const y = padTop + row * rowGap
    const fileKey = node.target.path.replace(/\\/g, '/').replace(/^\.\//, '')
    const sameFileIndices = fileIndicesMap.get(fileKey) ?? [index]
    const groupId = node.groupId?.trim() || undefined
    let groupIndex: number | undefined
    let isGroupStart: boolean | undefined
    if (groupId) {
      if (!groupOrderMap.has(groupId)) {
        groupOrderMap.set(groupId, groupOrderMap.size)
      }
      groupIndex = groupOrderMap.get(groupId)
      const prevGroupId = index > 0 ? (nodes[index - 1].groupId?.trim() || undefined) : undefined
      if (prevGroupId !== groupId) isGroupStart = true
    }
    return {
      index,
      id: node.id,
      row,
      col,
      x,
      y,
      fileKey,
      fileColorIndex: fileColorMap.get(fileKey) ?? 0,
      revisitedFile: sameFileIndices.length > 1,
      sameFileIndices,
      ...(groupId ? { groupId, groupIndex } : {}),
      ...(isGroupStart ? { isGroupStart: true } : {}),
    }
  })

  const edges: RouteGraphEdgeLayout[] = []
  for (let i = 0; i < layoutNodes.length - 1; i++) {
    const a = layoutNodes[i]
    const b = layoutNodes[i + 1]
    if (a.row === b.row) {
      const goingRight = b.x >= a.x
      edges.push({
        fromIndex: i,
        toIndex: i + 1,
        d: `M ${a.x} ${a.y} L ${b.x} ${b.y}`,
        arrowX: (a.x + b.x) / 2,
        arrowY: a.y,
        arrowAngle: goingRight ? 0 : 180,
        kind: 'horizontal',
      })
    } else if (columns === 1) {
      edges.push({
        fromIndex: i,
        toIndex: i + 1,
        d: `M ${a.x} ${a.y} L ${b.x} ${b.y}`,
        arrowX: a.x,
        arrowY: (a.y + b.y) / 2,
        arrowAngle: 90,
        kind: 'turn',
      })
    } else {
      const turnRight = a.col === columns - 1
      const bendX = turnRight ? a.x + 36 : a.x - 36
      const midX = 0.25 * a.x + 0.75 * bendX
      const midY = (a.y + b.y) / 2
      edges.push({
        fromIndex: i,
        toIndex: i + 1,
        d: `M ${a.x} ${a.y} C ${bendX} ${a.y}, ${bendX} ${b.y}, ${b.x} ${b.y}`,
        arrowX: midX,
        arrowY: midY,
        arrowAngle: 90,
        kind: 'turn',
      })
    }
  }

  return {
    width,
    height,
    columns,
    rows,
    nodes: layoutNodes,
    edges,
  }
}
