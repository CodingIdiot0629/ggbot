import type { WorkspaceFilesScope } from './file-preview.ts'

export type GitWorkspaceScope = WorkspaceFilesScope

export type GitRepoState =
  | 'no_workspace'
  | 'not_repo'
  | 'git_unavailable'
  | 'ready'
  | 'error'

export type GitFileSection = 'conflicted' | 'staged' | 'unstaged' | 'untracked'

export type GitChangeKind =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflicted'

export interface GitFileChange {
  /** POSIX path relative to the git repository root (used for git pathspecs). */
  repoPath: string
  /** POSIX path relative to the current workspace directory, or null if outside a subfolder workspace. */
  workspacePath: string | null
  /** Display path shown in the UI (workspace-relative when available, otherwise repoPath). */
  displayPath: string
  origRepoPath?: string
  section: GitFileSection
  kind: GitChangeKind
  statusCode: string
}

export interface GitBranchInfo {
  name: string
  current: boolean
}

export interface GitCommitSummary {
  hash: string
  shortHash: string
  subject: string
  author: string
  relativeTime: string
}

export interface GitRepoStatus {
  state: GitRepoState
  error?: string
  workspacePath?: string
  repoRoot?: string
  branch: string | null
  detached: boolean
  hasHead: boolean
  headShortHash: string | null
  headSubject: string | null
  staged: GitFileChange[]
  unstaged: GitFileChange[]
  untracked: GitFileChange[]
  conflicted: GitFileChange[]
  totalChanges: number
  branches: GitBranchInfo[]
  recentCommits: GitCommitSummary[]
}

export interface GitFileDiffResult {
  path: string
  repoPath: string
  section: GitFileSection
  diff: string
  binary: boolean
  truncated: boolean
  created: boolean
  deleted: boolean
  error: string | null
}

export interface GitActionResult {
  ok: boolean
  message?: string
  error?: string
  status?: GitRepoStatus
}

export type GitStatusRequest = GitWorkspaceScope

export interface GitFileDiffRequest extends GitWorkspaceScope {
  repoPath: string
  section: GitFileSection
}

export interface GitInitRequest extends GitWorkspaceScope {
  createInitialCommit?: boolean
}

export interface GitStageRequest extends GitWorkspaceScope {
  paths?: string[]
}

export interface GitUnstageRequest extends GitWorkspaceScope {
  paths?: string[]
}

export interface GitDiscardRequest extends GitWorkspaceScope {
  paths: string[]
  untracked?: boolean
}

export interface GitCommitRequest extends GitWorkspaceScope {
  message: string
  stageAllIfEmpty?: boolean
}

export interface GitSwitchBranchRequest extends GitWorkspaceScope {
  branch: string
  create?: boolean
}

export function isGitFileSection(value: unknown): value is GitFileSection {
  return value === 'conflicted' || value === 'staged' || value === 'unstaged' || value === 'untracked'
}

export function gitChangeBadgeLabel(kind: GitChangeKind): string {
  switch (kind) {
    case 'added': return 'A'
    case 'modified': return 'M'
    case 'deleted': return 'D'
    case 'renamed': return 'R'
    case 'copied': return 'C'
    case 'untracked': return 'U'
    case 'conflicted': return '!'
  }
}

export function gitChangeKindTitle(kind: GitChangeKind): string {
  switch (kind) {
    case 'added': return '新增'
    case 'modified': return '已修改'
    case 'deleted': return '已删除'
    case 'renamed': return '已重命名'
    case 'copied': return '已复制'
    case 'untracked': return '未跟踪'
    case 'conflicted': return '存在冲突'
  }
}
