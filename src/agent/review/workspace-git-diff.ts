import { execFile } from 'node:child_process'
import { lstat, open, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import {
  extractChangedRangesFromDiff,
  type TurnChangedFile,
  type TurnChangeSummary,
  type WorkspaceDiffScope,
  type WorkspaceDiffStatus,
} from '../../shared/review-route.ts'
import { maxReadBytes, normalizeLf, readUtf8File } from '../tools/workspace-fs.ts'

const maxGitBuffer = 32 * 1024 * 1024
const maxStoredFileDiffChars = 60_000
const maxNewFileInspectBytes = maxReadBytes
const binarySniffBytes = 8192

const noisyBasenames = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'uv.lock',
  'gemfile.lock',
  'composer.lock',
  'go.sum',
  'podfile.lock',
  'flake.lock',
])

const noisySuffixes = ['.min.js', '.min.css', '.js.map', '.css.map']

export class WorkspaceGitDiffError extends Error {}

interface GitExecResult {
  stdout: string
  stderr: string
}

function runGit(
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd,
        windowsHide: true,
        signal,
        maxBuffer: maxGitBuffer,
        encoding: 'buffer',
      },
      (error, stdoutBuf, stderrBuf) => {
        const out = Buffer.isBuffer(stdoutBuf) ? stdoutBuf.toString('utf8') : String(stdoutBuf ?? '')
        const err = Buffer.isBuffer(stderrBuf) ? stderrBuf.toString('utf8') : String(stderrBuf ?? '')
        if (error) {
          const wrapped = error as Error & { stderr?: string; stdout?: string; code?: string | number }
          wrapped.stderr = err
          wrapped.stdout = out
          reject(wrapped)
          return
        }
        resolve({ stdout: out, stderr: err })
      },
    )
  })
}

interface PorcelainEntry {
  x: string
  y: string
  repoPath: string
  origRepoPath?: string
}

export function parseGitPorcelainZ(raw: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = []
  const parts = raw.split('\0')
  let i = 0
  while (i < parts.length) {
    const token = parts[i]
    i++
    if (!token || token.length < 4) continue
    const x = token[0]
    const y = token[1]
    const repoPath = token.slice(3).replace(/\\/g, '/')
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origRepoPath = parts[i]?.replace(/\\/g, '/') || undefined
      i++
      entries.push({ x, y, repoPath, origRepoPath })
    } else {
      entries.push({ x, y, repoPath })
    }
  }
  return entries
}

interface NumstatEntry {
  repoPath: string
  added: number
  deleted: number
  binary: boolean
}

export function parseGitNumstatZ(raw: string): Map<string, NumstatEntry> {
  const map = new Map<string, NumstatEntry>()
  const parts = raw.split('\0')
  let i = 0
  while (i < parts.length) {
    const token = parts[i]
    i++
    if (!token) continue
    const firstTab = token.indexOf('\t')
    if (firstTab < 0) continue
    const secondTab = token.indexOf('\t', firstTab + 1)
    if (secondTab < 0) continue
    const addedStr = token.slice(0, firstTab)
    const deletedStr = token.slice(firstTab + 1, secondTab)
    const restPath = token.slice(secondTab + 1)

    let repoPath = restPath
    if (repoPath === '') {
      // Rename/copy format under `git diff --numstat -z`: "<add>\t<del>\t\0<old>\0<new>\0"
      const _oldPath = parts[i] ?? ''
      const newPath = parts[i + 1] ?? ''
      i += 2
      repoPath = newPath || _oldPath
    }
    repoPath = repoPath.replace(/\\/g, '/')
    if (!repoPath) continue

    const binary = addedStr === '-' && deletedStr === '-'
    const added = binary ? 0 : Math.max(0, Number.parseInt(addedStr, 10) || 0)
    const deleted = binary ? 0 : Math.max(0, Number.parseInt(deletedStr, 10) || 0)
    map.set(repoPath, { repoPath, added, deleted, binary })
  }
  return map
}

export function splitGitUnifiedDiffByPath(rawDiff: string): Map<string, { diff: string; binary: boolean }> {
  const result = new Map<string, { diff: string; binary: boolean }>()
  if (!rawDiff.trim()) return result

  const lines = normalizeLf(rawDiff).split('\n')
  const sections: string[][] = []
  let current: string[] | null = null

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) sections.push(current)
      current = [line]
    } else if (current) {
      current.push(line)
    }
  }
  if (current) sections.push(current)

  for (const section of sections) {
    let targetPath = ''
    let oldPath = ''
    let renameTo = ''
    let isBinary = false

    for (const line of section) {
      if (line.startsWith('+++ b/')) {
        targetPath = line.slice(6)
      } else if (line.startsWith('--- a/')) {
        oldPath = line.slice(6)
      } else if (line.startsWith('rename to ')) {
        renameTo = line.slice(10)
      } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        isBinary = true
      }
    }

    const repoPath = (targetPath || renameTo || oldPath).replace(/\\/g, '/')
    if (!repoPath) continue

    // Keep from --- header onwards so parseUnifiedDiff stays concise and clean.
    const firstHeaderIdx = section.findIndex((line) => line.startsWith('--- '))
    const trimmedDiff = firstHeaderIdx >= 0 ? section.slice(firstHeaderIdx).join('\n') : ''
    const clampedDiff = trimmedDiff.length > maxStoredFileDiffChars
      ? trimmedDiff.slice(0, maxStoredFileDiffChars)
      : trimmedDiff

    result.set(repoPath, {
      diff: isBinary ? '' : clampedDiff,
      binary: isBinary,
    })
  }

  return result
}

export function isNoisyReviewFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').toLowerCase()
  const base = normalized.split('/').at(-1) ?? normalized
  if (noisyBasenames.has(base)) return true
  return noisySuffixes.some((suffix) => base.endsWith(suffix))
}

async function isLikelyBinaryFile(fullPath: string): Promise<boolean> {
  let handle
  try {
    handle = await open(fullPath, 'r')
    const buf = Buffer.alloc(binarySniffBytes)
    const { bytesRead } = await handle.read(buf, 0, binarySniffBytes, 0)
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true
    }
    return false
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

interface ResolvedGitContext {
  canonicalWorkspace: string
  repoRoot: string
  subPrefix: string
  hasHead: boolean
  entries: Array<PorcelainEntry & { workspacePath: string }>
}

function toWorkspaceRelativePath(repoPath: string, subPrefix: string): string | null {
  const clean = repoPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!subPrefix) return clean
  if (clean === subPrefix) return ''
  if (clean.startsWith(`${subPrefix}/`)) return clean.slice(subPrefix.length + 1)
  return null
}

async function resolveGitContext(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<{ ok: true; ctx: ResolvedGitContext } | { ok: false; error: string }> {
  let canonicalWorkspace: string
  try {
    canonicalWorkspace = await realpath(workspacePath)
    if (!(await lstat(canonicalWorkspace)).isDirectory()) {
      return { ok: false, error: '当前工作区路径不是有效目录。' }
    }
  } catch {
    return { ok: false, error: '当前工作区目录不存在或无法访问。' }
  }

  let repoRoot: string
  try {
    const { stdout } = await runGit(['rev-parse', '--path-format=absolute', '--show-toplevel'], canonicalWorkspace, signal)
    repoRoot = await realpath(stdout.trim())
  } catch (error) {
    const err = error as Error & { code?: string | number; stderr?: string }
    if (err.code === 'ENOENT') {
      return { ok: false, error: '未检测到 git 命令，请确认系统已安装 Git 并加入 PATH。' }
    }
    return { ok: false, error: '当前工作区不是 Git 仓库，无法按 Git 改动生成审查路线。' }
  }

  let hasHead = false
  try {
    await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot, signal)
    hasHead = true
  } catch {
    hasHead = false
  }

  const relFromRepo = relative(repoRoot, canonicalWorkspace).replace(/\\/g, '/')
  const subPrefix = relFromRepo && relFromRepo !== '.' && !relFromRepo.startsWith('..') ? relFromRepo : ''

  let statusOut = ''
  try {
    const res = await runGit(['status', '--porcelain=v1', '-z', '-uall', '--', '.'], canonicalWorkspace, signal)
    statusOut = res.stdout
  } catch {
    return { ok: false, error: '读取 Git 工作区状态失败，请检查仓库权限或状态。' }
  }

  const parsed = parseGitPorcelainZ(statusOut)
  const entries: Array<PorcelainEntry & { workspacePath: string }> = []
  for (const entry of parsed) {
    if (entry.x === '!' && entry.y === '!') continue
    const rel = toWorkspaceRelativePath(entry.repoPath, subPrefix)
    if (!rel) continue
    entries.push({ ...entry, workspacePath: rel })
  }

  return {
    ok: true,
    ctx: {
      canonicalWorkspace,
      repoRoot,
      subPrefix,
      hasHead,
      entries,
    },
  }
}

function classifyEntries(entries: ReadonlyArray<PorcelainEntry & { workspacePath: string }>) {
  let uncommittedCount = 0
  let unstagedCount = 0
  let stagedCount = 0
  let untrackedCount = 0
  let deletedCount = 0

  for (const entry of entries) {
    const isUntracked = entry.x === '?' && entry.y === '?'
    const isStaged = !isUntracked && entry.x !== ' '
    const isUnstaged = isUntracked || entry.y !== ' '
    // A file added to index then removed from worktree (AD) has no net diff vs HEAD.
    const isNetUncommitted = !(entry.x === 'A' && entry.y === 'D')

    if (isNetUncommitted) uncommittedCount++
    if (isUnstaged) unstagedCount++
    if (isStaged) stagedCount++
    if (isUntracked) untrackedCount++
    if (entry.y === 'D' || (entry.x === 'D' && entry.y === ' ')) deletedCount++
  }

  return { uncommittedCount, unstagedCount, stagedCount, untrackedCount, deletedCount }
}

export async function inspectWorkspaceGitDiffStatus(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<WorkspaceDiffStatus> {
  const resolved = await resolveGitContext(workspacePath, signal)
  if (!resolved.ok) {
    return {
      isGitRepo: false,
      hasHead: false,
      uncommittedCount: 0,
      unstagedCount: 0,
      stagedCount: 0,
      untrackedCount: 0,
      deletedCount: 0,
      error: resolved.error,
    }
  }

  const counts = classifyEntries(resolved.ctx.entries)
  return {
    isGitRepo: true,
    hasHead: resolved.ctx.hasHead,
    ...counts,
  }
}

export interface WorkspaceGitChangesResult {
  status: WorkspaceDiffStatus
  scope: WorkspaceDiffScope
  changes: TurnChangeSummary
}

export async function extractWorkspaceGitChanges(
  workspacePath: string,
  scope: WorkspaceDiffScope = 'uncommitted',
  signal?: AbortSignal,
): Promise<WorkspaceGitChangesResult> {
  const resolved = await resolveGitContext(workspacePath, signal)
  if (!resolved.ok) {
    throw new WorkspaceGitDiffError(resolved.error)
  }

  const { ctx } = resolved
  const counts = classifyEntries(ctx.entries)
  const status: WorkspaceDiffStatus = {
    isGitRepo: true,
    hasHead: ctx.hasHead,
    ...counts,
  }

  const selectedEntries = ctx.entries.filter((entry) => {
    const isUntracked = entry.x === '?' && entry.y === '?'
    if (scope === 'unstaged') {
      return isUntracked || entry.y !== ' '
    }
    // uncommitted (vs HEAD)
    if (entry.x === 'A' && entry.y === 'D') return false
    return true
  })

  if (selectedEntries.length === 0) {
    if (scope === 'unstaged' && counts.stagedCount > 0) {
      throw new WorkspaceGitDiffError(
        `当前没有未暂存（未 git add）的改动，但检测到 ${counts.stagedCount} 个已暂存文件；可切换为「全部未提交」模式进行审查。`,
      )
    }
    throw new WorkspaceGitDiffError('当前 Git 工作区没有检测到未提交的代码改动。')
  }

  // Collect tracked diff via git diff (single batch for speed on Windows).
  const trackedNumstat = new Map<string, NumstatEntry>()
  const trackedDiffs = new Map<string, { diff: string; binary: boolean }>()

  const shouldRunTrackedDiff = scope === 'unstaged' || ctx.hasHead
  if (shouldRunTrackedDiff) {
    const diffBaseArgs = scope === 'uncommitted' ? ['diff', 'HEAD'] : ['diff']
    try {
      const [{ stdout: numstatOut }, { stdout: patchOut }] = await Promise.all([
        runGit([...diffBaseArgs, '--numstat', '-z', '--', '.'], ctx.canonicalWorkspace, signal),
        runGit([...diffBaseArgs, '--no-ext-diff', '--no-color', '--unified=3', '--', '.'], ctx.canonicalWorkspace, signal),
      ])
      for (const [k, v] of parseGitNumstatZ(numstatOut)) {
        trackedNumstat.set(k, v)
      }
      for (const [k, v] of splitGitUnifiedDiffByPath(patchOut)) {
        trackedDiffs.set(k, v)
      }
    } catch (error) {
      if (signal?.aborted) throw error
      throw new WorkspaceGitDiffError('读取 Git Diff 失败，请检查仓库状态后重试。')
    }
  }

  const files: TurnChangedFile[] = []

  for (const entry of selectedEntries) {
    signal?.throwIfAborted()
    const isUntracked = entry.x === '?' && entry.y === '?'
    const isStaged = !isUntracked && entry.x !== ' '
    const isUnstaged = isUntracked || entry.y !== ' '
    const isDeleted = scope === 'unstaged'
      ? entry.y === 'D'
      : entry.y === 'D' || (entry.x === 'D' && entry.y === ' ')
    const isCreated = isUntracked
      || (scope === 'uncommitted' && !isDeleted && (entry.x === 'A' || !ctx.hasHead))

    const wsRelPath = entry.workspacePath
    const noisy = isNoisyReviewFile(wsRelPath)

    if (isDeleted) {
      const stat = trackedNumstat.get(entry.repoPath)
      const diffEntry = trackedDiffs.get(entry.repoPath)
      const binary = Boolean(stat?.binary || diffEntry?.binary)
      const diffText = !noisy && !binary ? (diffEntry?.diff ?? '') : ''
      const changedLines = stat
        ? stat.added + stat.deleted
        : diffText
          ? extractChangedRangesFromDiff(diffText).changedLines
          : 0
      files.push({
        path: wsRelPath,
        created: false,
        deleted: true,
        ...(binary ? { binary: true, omittedReason: 'binary' as const } : {}),
        ...(!binary && noisy ? { omittedReason: 'lockfile' as const } : {}),
        staged: isStaged,
        unstaged: isUnstaged,
        edits: 1,
        changedLines,
        ranges: [],
        diff: diffText,
      })
      continue
    }

    if (isCreated) {
      const absPath = join(ctx.canonicalWorkspace, ...wsRelPath.split('/'))
      let fileSize = 0
      let isFile = false
      try {
        const info = await lstat(absPath)
        isFile = info.isFile()
        fileSize = info.size
      } catch {
        // File vanished concurrently; skip.
        continue
      }
      if (!isFile) continue

      if (noisy) {
        files.push({
          path: wsRelPath,
          created: true,
          omittedReason: 'lockfile',
          staged: isStaged,
          unstaged: isUnstaged,
          edits: 1,
          changedLines: 0,
          ranges: [],
          diff: '',
        })
        continue
      }

      const binary = await isLikelyBinaryFile(absPath)
      if (binary) {
        files.push({
          path: wsRelPath,
          created: true,
          binary: true,
          omittedReason: 'binary',
          staged: isStaged,
          unstaged: isUnstaged,
          edits: 1,
          changedLines: 0,
          ranges: [],
          diff: '',
        })
        continue
      }

      if (fileSize > maxNewFileInspectBytes) {
        files.push({
          path: wsRelPath,
          created: true,
          omittedReason: 'oversized',
          staged: isStaged,
          unstaged: isUnstaged,
          edits: 1,
          changedLines: 0,
          ranges: [],
          diff: '',
        })
        continue
      }

      let lineCount = 0
      try {
        const text = normalizeLf(await readUtf8File(absPath, maxNewFileInspectBytes))
        if (text !== '') {
          const splitLines = text.split('\n')
          lineCount = splitLines.at(-1) === '' ? splitLines.length - 1 : splitLines.length
        }
      } catch {
        lineCount = 0
      }

      files.push({
        path: wsRelPath,
        created: true,
        staged: isStaged,
        unstaged: isUnstaged,
        edits: 1,
        changedLines: Math.max(1, lineCount),
        ranges: lineCount > 0 ? [{ startLine: 1, endLine: lineCount }] : [],
        diff: '',
      })
      continue
    }

    // Tracked modified / renamed file
    const stat = trackedNumstat.get(entry.repoPath)
    const diffEntry = trackedDiffs.get(entry.repoPath)
    const binary = Boolean(stat?.binary || diffEntry?.binary)
    if (binary) {
      files.push({
        path: wsRelPath,
        created: false,
        binary: true,
        omittedReason: 'binary',
        staged: isStaged,
        unstaged: isUnstaged,
        edits: 1,
        changedLines: 0,
        ranges: [],
        diff: '',
      })
      continue
    }

    if (noisy) {
      const changedLines = stat ? stat.added + stat.deleted : 0
      files.push({
        path: wsRelPath,
        created: false,
        omittedReason: 'lockfile',
        staged: isStaged,
        unstaged: isUnstaged,
        edits: 1,
        changedLines,
        ranges: [],
        diff: '',
      })
      continue
    }

    const diffText = diffEntry?.diff ?? ''
    const parsedRanges = diffText ? extractChangedRangesFromDiff(diffText) : { changedLines: 0, ranges: [] }
    const changedLines = stat
      ? stat.added + stat.deleted
      : parsedRanges.changedLines

    files.push({
      path: wsRelPath,
      created: false,
      staged: isStaged,
      unstaged: isUnstaged,
      edits: 1,
      changedLines,
      ranges: parsedRanges.ranges,
      diff: diffText,
    })
  }

  if (files.length === 0) {
    throw new WorkspaceGitDiffError('当前 Git 工作区没有可供审查的文件改动。')
  }

  const changedLines = files.reduce((sum, file) => sum + file.changedLines, 0)

  return {
    status,
    scope,
    changes: {
      userMessageId: null,
      userText: '',
      assistantMessageId: null,
      assistantText: '',
      files,
      changedLines,
    },
  }
}
