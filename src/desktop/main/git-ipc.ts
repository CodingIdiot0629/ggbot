import { ipcMain } from 'electron'
import {
  commitGitChanges,
  discardGitFiles,
  initGitRepo,
  inspectGitStatus,
  readGitFileDiff,
  stageGitFiles,
  switchGitBranch,
  unstageGitFiles,
} from '../../agent/git/workspace-git.ts'
import {
  isGitFileSection,
  type GitActionResult,
  type GitFileDiffResult,
  type GitRepoStatus,
} from '../../shared/git.ts'
import { chatChannels } from '../ipc-contracts.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePathArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  if (value.length > 500) return null
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > 4096 || item.includes('\0')) {
      return null
    }
    result.push(item)
  }
  return result
}

function noWorkspaceStatus(): GitRepoStatus {
  return {
    state: 'no_workspace',
    branch: null,
    detached: false,
    hasHead: false,
    headShortHash: null,
    headSubject: null,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    totalChanges: 0,
    branches: [],
    recentCommits: [],
  }
}

export interface GitController {
  registerHandlers(): void
}

export function createGitController(deps: {
  resolveAuthorizedWorkspace(input: unknown): string | null
  isWorkspaceBusy?(workspacePath: string): boolean
}): GitController {
  const { resolveAuthorizedWorkspace, isWorkspaceBusy } = deps

  function checkBusy(workspacePath: string): GitActionResult | null {
    if (isWorkspaceBusy?.(workspacePath)) {
      return {
        ok: false,
        error: '当前工作区有正在执行的 AI 任务，请等待完成后再执行此 Git 操作。',
      }
    }
    return null
  }

  return {
    registerHandlers(): void {
      ipcMain.handle(chatChannels.gitGetStatus, async (_event, input: unknown): Promise<GitRepoStatus> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) return noWorkspaceStatus()
        return inspectGitStatus(workspacePath)
      })

      ipcMain.handle(chatChannels.gitGetFileDiff, async (_event, input: unknown): Promise<GitFileDiffResult> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) {
          return {
            path: '',
            repoPath: '',
            section: 'unstaged',
            diff: '',
            binary: false,
            truncated: false,
            created: false,
            deleted: false,
            error: '当前会话未绑定工作区目录。',
          }
        }
        if (!isRecord(input) || typeof input.repoPath !== 'string' || !isGitFileSection(input.section)) {
          return {
            path: '',
            repoPath: '',
            section: 'unstaged',
            diff: '',
            binary: false,
            truncated: false,
            created: false,
            deleted: false,
            error: '无法识别要查看差异的文件参数。',
          }
        }
        return readGitFileDiff(workspacePath, input.repoPath, input.section)
      })

      ipcMain.handle(chatChannels.gitInitRepo, async (_event, input: unknown): Promise<GitActionResult> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) return { ok: false, error: '当前会话未绑定工作区目录。' }
        const busy = checkBusy(workspacePath)
        if (busy) return busy
        const createInitialCommit = isRecord(input) && input.createInitialCommit === true
        return initGitRepo(workspacePath, createInitialCommit)
      })

      ipcMain.handle(chatChannels.gitStage, async (_event, input: unknown): Promise<GitActionResult> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) return { ok: false, error: '当前会话未绑定工作区目录。' }
        let paths: string[] | undefined
        if (isRecord(input) && input.paths !== undefined) {
          const parsed = parsePathArray(input.paths)
          if (!parsed) return { ok: false, error: '无法识别要暂存的文件路径列表。' }
          paths = parsed
        }
        return stageGitFiles(workspacePath, paths)
      })

      ipcMain.handle(chatChannels.gitUnstage, async (_event, input: unknown): Promise<GitActionResult> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) return { ok: false, error: '当前会话未绑定工作区目录。' }
        let paths: string[] | undefined
        if (isRecord(input) && input.paths !== undefined) {
          const parsed = parsePathArray(input.paths)
          if (!parsed) return { ok: false, error: '无法识别要取消暂存的文件路径列表。' }
          paths = parsed
        }
        return unstageGitFiles(workspacePath, paths)
      })

      ipcMain.handle(chatChannels.gitDiscard, async (_event, input: unknown): Promise<GitActionResult> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) return { ok: false, error: '当前会话未绑定工作区目录。' }
        const busy = checkBusy(workspacePath)
        if (busy) return busy
        if (!isRecord(input)) return { ok: false, error: '无法识别丢弃改动请求。' }
        const paths = parsePathArray(input.paths)
        if (!paths || paths.length === 0) return { ok: false, error: '请指定要丢弃改动的文件。' }
        const untracked = input.untracked === true
        return discardGitFiles(workspacePath, paths, untracked)
      })

      ipcMain.handle(chatChannels.gitCommit, async (_event, input: unknown): Promise<GitActionResult> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) return { ok: false, error: '当前会话未绑定工作区目录。' }
        if (!isRecord(input) || typeof input.message !== 'string') {
          return { ok: false, error: '请输入提交信息。' }
        }
        const stageAllIfEmpty = input.stageAllIfEmpty === true
        return commitGitChanges(workspacePath, input.message, stageAllIfEmpty)
      })

      ipcMain.handle(chatChannels.gitSwitchBranch, async (_event, input: unknown): Promise<GitActionResult> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) return { ok: false, error: '当前会话未绑定工作区目录。' }
        const busy = checkBusy(workspacePath)
        if (busy) return busy
        if (!isRecord(input) || typeof input.branch !== 'string') {
          return { ok: false, error: '请指定目标分支名称。' }
        }
        const create = input.create === true
        return switchGitBranch(workspacePath, input.branch, create)
      })
    },
  }
}
