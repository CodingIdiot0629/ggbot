export type ArenaSlotId = 'a' | 'b'

export type ArenaRunStatus =
  | 'running'
  | 'completed'
  | 'adopted'
  | 'discarded'
  | 'cancelled'
  | 'failed'

export type ArenaCompetitorStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type ArenaFileStatus = 'added' | 'modified' | 'deleted' | 'renamed'

export interface ArenaFileDiff {
  path: string
  status: ArenaFileStatus
  additions: number
  deletions: number
  diff: string
  binary?: boolean
  truncated?: boolean
}

export interface ArenaDiffStats {
  filesChanged: number
  filesAdded: number
  filesModified: number
  filesDeleted: number
  additions: number
  deletions: number
}

export interface ArenaCompetitorStep {
  id: string
  label: string
  detail?: string
  status: 'running' | 'success' | 'error' | 'denied' | 'cancelled'
  note?: string
}

export interface ArenaCompetitor {
  slot: ArenaSlotId
  modelRef: string
  modelLabel: string
  reasoningEffort?: string
  status: ArenaCompetitorStatus
  phaseLabel?: string
  worktreePath: string | null
  startedAt: number
  finishedAt?: number
  durationMs?: number
  summary: string
  error?: string
  steps: ArenaCompetitorStep[]
  files: ArenaFileDiff[]
  stats: ArenaDiffStats
}

export type ArenaArchitectPhaseStatus =
  | 'idle'
  | 'planning'
  | 'planned'
  | 'judging'
  | 'judged'
  | 'failed'
  | 'cancelled'

export interface ArenaArchitectConfig {
  enabled: boolean
  modelRef: string
  modelLabel: string
  reasoningEffort?: string
  judgeAfterRun: boolean
}

export interface ArenaJudgeVerdict {
  recommendedSlot: ArenaSlotId | 'tie' | null
  summary: string
  createdAt: number
}

export interface ArenaArchitectState {
  config: ArenaArchitectConfig
  status: ArenaArchitectPhaseStatus
  phaseLabel?: string
  planText?: string
  planDurationMs?: number
  judgeDurationMs?: number
  steps: ArenaCompetitorStep[]
  judge?: ArenaJudgeVerdict
  error?: string
}

export interface ArenaRun {
  id: string
  sessionId: string
  workspacePath: string
  baseCommit: string
  includeUncommitted: boolean
  blindMode: boolean
  revealed: boolean
  prompt: string
  status: ArenaRunStatus
  winnerSlot: ArenaSlotId | null
  error?: string
  architect?: ArenaArchitectState
  competitors: {
    a: ArenaCompetitor
    b: ArenaCompetitor
  }
  createdAt: number
  updatedAt: number
}

export interface ArenaWorkspaceCheckResult {
  valid: boolean
  repoRoot?: string
  headCommit?: string
  hasUncommittedChanges?: boolean
  uncommittedCount?: number
  hasConflicts?: boolean
  error?: string
}

export interface StartArenaInput {
  sessionId: string | null
  projectId?: string | null
  workspacePath?: string | null
  prompt: string
  slotA: { modelRef: string; reasoningEffort?: string }
  slotB: { modelRef: string; reasoningEffort?: string }
  architect?: {
    enabled: boolean
    modelRef: string | null
    reasoningEffort?: string
    judgeAfterRun: boolean
  }
  blindMode: boolean
  includeUncommitted: boolean
}

export interface StartArenaResult {
  sessionId: string | null
  run: ArenaRun | null
  error: string | null
}

export interface ArenaActionResult {
  run: ArenaRun | null
  error: string | null
}

export type ArenaFilePresence = 'only_a' | 'only_b' | 'both'

export interface MergedArenaFileEntry {
  path: string
  presence: ArenaFilePresence
  a?: ArenaFileDiff
  b?: ArenaFileDiff
}

export function isArenaSlotId(value: unknown): value is ArenaSlotId {
  return value === 'a' || value === 'b'
}

export function emptyArenaDiffStats(): ArenaDiffStats {
  return {
    filesChanged: 0,
    filesAdded: 0,
    filesModified: 0,
    filesDeleted: 0,
    additions: 0,
    deletions: 0,
  }
}

export function countUnifiedDiffLines(diff: string): { additions: number; deletions: number } {
  if (!diff) return { additions: 0, deletions: 0 }
  let additions = 0
  let deletions = 0
  for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

export function computeDiffStats(files: readonly ArenaFileDiff[]): ArenaDiffStats {
  const stats = emptyArenaDiffStats()
  stats.filesChanged = files.length
  for (const file of files) {
    if (file.status === 'added') stats.filesAdded++
    else if (file.status === 'deleted') stats.filesDeleted++
    else stats.filesModified++
    stats.additions += file.additions
    stats.deletions += file.deletions
  }
  return stats
}

export function mergeArenaFileList(
  filesA: readonly ArenaFileDiff[],
  filesB: readonly ArenaFileDiff[],
): MergedArenaFileEntry[] {
  const mapA = new Map(filesA.map((file) => [file.path, file]))
  const mapB = new Map(filesB.map((file) => [file.path, file]))
  const allPaths = [...new Set([...mapA.keys(), ...mapB.keys()])].sort((left, right) => left.localeCompare(right))
  return allPaths.map((path) => {
    const a = mapA.get(path)
    const b = mapB.get(path)
    const presence: ArenaFilePresence = a && b ? 'both' : a ? 'only_a' : 'only_b'
    return {
      path,
      presence,
      ...(a ? { a } : {}),
      ...(b ? { b } : {}),
    }
  })
}

export function arenaSlotTitle(slot: ArenaSlotId): string {
  return slot === 'a' ? '方案 A' : '方案 B'
}

export function formatCompetitorDisplayName(run: Pick<ArenaRun, 'blindMode' | 'revealed' | 'competitors'>, slot: ArenaSlotId): string {
  const base = arenaSlotTitle(slot)
  if (run.blindMode && !run.revealed) return base
  const label = run.competitors[slot].modelLabel
  return label ? `${base} · ${label}` : base
}

export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const mins = Math.floor(seconds / 60)
  const rem = Math.round(seconds % 60)
  return `${mins}m ${rem}s`
}

export function deriveArenaRunStatus(
  statusA: ArenaCompetitorStatus,
  statusB: ArenaCompetitorStatus,
  current: ArenaRunStatus,
  architectStatus?: ArenaArchitectPhaseStatus,
): ArenaRunStatus {
  if (current === 'adopted' || current === 'discarded') return current
  if (architectStatus === 'planning' || architectStatus === 'judging') return 'running'
  const activeA = statusA === 'queued' || statusA === 'running'
  const activeB = statusB === 'queued' || statusB === 'running'
  if (activeA || activeB) return 'running'
  if (statusA === 'completed' || statusB === 'completed') return 'completed'
  if (statusA === 'cancelled' && statusB === 'cancelled') return 'cancelled'
  return 'failed'
}
