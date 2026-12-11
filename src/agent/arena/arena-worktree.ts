import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import {
  computeDiffStats,
  countUnifiedDiffLines,
  type ArenaDiffStats,
  type ArenaFileDiff,
  type ArenaFileStatus,
  type ArenaSlotId,
  type ArenaWorkspaceCheckResult,
} from '../../shared/arena.ts'
import { normalizeLf, resolveWorkspacePath } from '../tools/workspace-fs.ts'

const maxGitBuffer = 32 * 1024 * 1024
const maxStoredDiffChars = 60_000
const maxNewFileBytes = 2 * 1024 * 1024

export const defaultArenaBaseDir = join(tmpdir(), 'ggbot-arena')

export class ArenaWorktreeError extends Error {}

function runGit(
  args: readonly string[],
  cwd: string,
  options: { signal?: AbortSignal; stdin?: Buffer | string; encoding?: 'utf8' | 'buffer' } = {},
): Promise<{ stdout: string; stderr: string; stdoutBuffer: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [...args],
      {
        cwd,
        windowsHide: true,
        signal: options.signal,
        maxBuffer: maxGitBuffer,
        encoding: 'buffer',
      },
      (error, stdoutBuf, stderrBuf) => {
        const outBuffer = Buffer.isBuffer(stdoutBuf) ? stdoutBuf : Buffer.from(stdoutBuf ?? '')
        const errBuffer = Buffer.isBuffer(stderrBuf) ? stderrBuf : Buffer.from(stderrBuf ?? '')
        if (error) {
          const err = error as Error & { stderr?: string; stdout?: string }
          err.stderr = errBuffer.toString('utf8')
          err.stdout = outBuffer.toString('utf8')
          reject(err)
          return
        }
        resolve({
          stdout: outBuffer.toString('utf8'),
          stderr: errBuffer.toString('utf8'),
          stdoutBuffer: outBuffer,
        })
      },
    )
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when git exits early (e.g. git apply --check failure).
      })
      child.stdin.end(options.stdin)
    }
  })
}

interface PorcelainEntry {
  x: string
  y: string
  path: string
  origPath?: string
}

function parsePorcelainZ(raw: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = []
  const parts = raw.split('\0')
  let i = 0
  while (i < parts.length) {
    const token = parts[i]
    i++
    if (!token || token.length < 4) continue
    const x = token[0]
    const y = token[1]
    const path = token.slice(3)
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = parts[i] ?? undefined
      i++
      entries.push({ x, y, path, origPath })
    } else {
      entries.push({ x, y, path })
    }
  }
  return entries
}

function isConflictCode(x: string, y: string): boolean {
  return x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
}

function clampDiffPreview(diff: string): { diff: string; truncated: boolean } {
  const chars = Array.from(diff)
  if (chars.length <= maxStoredDiffChars) return { diff, truncated: false }
  return {
    diff: chars.slice(0, maxStoredDiffChars).join('') + '\n... (diff 已截断，采纳时仍会应用完整补丁)',
    truncated: true,
  }
}

export async function inspectGitWorkspace(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<ArenaWorkspaceCheckResult> {
  try {
    const canonical = await realpath(workspacePath)
    if (!(await lstat(canonical)).isDirectory()) {
      return { valid: false, error: '当前工作区路径不是有效目录。' }
    }
    const { stdout: topOut } = await runGit(['rev-parse', '--path-format=absolute', '--show-toplevel'], canonical, { signal })
    const repoRoot = await realpath(topOut.trim())
    let headCommit = ''
    try {
      const { stdout: headOut } = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot, { signal })
      headCommit = headOut.trim()
    } catch {
      return { valid: false, repoRoot, error: '当前 Git 仓库还没有任何提交（HEAD 不存在），请先创建至少一个提交后再发起赛马。' }
    }

    const { stdout: statusOut } = await runGit(['status', '--porcelain=v1', '-z', '-uall'], repoRoot, { signal })
    const entries = parsePorcelainZ(statusOut)
    const hasConflicts = entries.some(({ x, y }) => isConflictCode(x, y))
    if (hasConflicts) {
      return {
        valid: false,
        repoRoot,
        headCommit,
        hasUncommittedChanges: true,
        uncommittedCount: entries.length,
        hasConflicts: true,
        error: '当前 Git 工作区存在未解决的合并冲突，请先处理冲突后再发起双模型赛马。',
      }
    }

    return {
      valid: true,
      repoRoot,
      headCommit,
      hasUncommittedChanges: entries.length > 0,
      uncommittedCount: entries.length,
      hasConflicts: false,
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return {
      valid: false,
      error: '当前会话工作区不是有效的 Git 仓库，双模型赛马仅支持在 Git 仓库中运行。',
    }
  }
}

export interface CreateArenaWorktreeParams {
  repoRoot: string
  baseRootDir?: string
  runId: string
  slot: ArenaSlotId
  baseCommit: string
  includeUncommitted: boolean
  signal?: AbortSignal
}

export interface CreatedArenaWorktree {
  worktreePath: string
  baselineCommit: string
}

async function listUntrackedFiles(cwd: string, signal?: AbortSignal): Promise<string[]> {
  const { stdout } = await runGit(['ls-files', '--others', '--exclude-standard', '-z'], cwd, { signal })
  return stdout.split('\0').filter((entry) => entry.length > 0)
}

export async function createArenaWorktree(params: CreateArenaWorktreeParams): Promise<CreatedArenaWorktree> {
  const baseDir = params.baseRootDir ?? defaultArenaBaseDir
  const runDir = join(baseDir, params.runId)
  const targetDir = join(runDir, params.slot)
  await mkdir(runDir, { recursive: true })
  await rm(targetDir, { recursive: true, force: true })

  await runGit(['worktree', 'add', '--detach', targetDir, params.baseCommit], params.repoRoot, { signal: params.signal })
  const canonicalWorktree = await realpath(targetDir)
  let baselineCommit = params.baseCommit

  if (params.includeUncommitted) {
    try {
      // Mirror tracked uncommitted changes (both staged & unstaged) relative to HEAD without touching repoRoot
      const { stdoutBuffer: trackedPatch } = await runGit(['diff', '--binary', 'HEAD'], params.repoRoot, { signal: params.signal })
      if (trackedPatch.length > 0) {
        await runGit(['apply', '--whitespace=nowarn'], canonicalWorktree, {
          signal: params.signal,
          stdin: trackedPatch,
        })
      }

      // Copy untracked non-ignored files from repoRoot into the isolated worktree
      const untracked = await listUntrackedFiles(params.repoRoot, params.signal)
      for (const relPath of untracked) {
        const src = await resolveWorkspacePath(params.repoRoot, relPath, { rejectSymlinkTarget: true })
        const srcStat = await lstat(src.targetPath)
        if (!srcStat.isFile()) continue
        const dst = await resolveWorkspacePath(canonicalWorktree, relPath, { allowMissing: true, rejectSymlinkTarget: true })
        await mkdir(dirname(dst.targetPath), { recursive: true })
        await copyFile(src.targetPath, dst.targetPath)
      }

      // Create a detached baseline commit inside the isolated worktree so later diffs only show competitor changes
      const { stdout: dirty } = await runGit(['status', '--porcelain=v1', '-z'], canonicalWorktree, { signal: params.signal })
      if (dirty.length > 0) {
        await runGit(['add', '-A'], canonicalWorktree, { signal: params.signal })
        await runGit([
          '-c', 'user.name=ggbot-arena',
          '-c', 'user.email=arena@ggbot.local',
          '-c', 'commit.gpgsign=false',
          'commit', '--no-verify', '-m', 'ggbot arena baseline snapshot',
        ], canonicalWorktree, { signal: params.signal })
        const { stdout: newHead } = await runGit(['rev-parse', '--verify', 'HEAD'], canonicalWorktree, { signal: params.signal })
        baselineCommit = newHead.trim()
      }
    } catch (error) {
      await removeArenaWorktree(params.repoRoot, canonicalWorktree).catch(() => {})
      throw error
    }
  }

  return { worktreePath: canonicalWorktree, baselineCommit }
}

export async function collectWorktreeDiff(
  worktreePath: string,
  baselineCommit: string,
  signal?: AbortSignal,
): Promise<{ files: ArenaFileDiff[]; stats: ArenaDiffStats }> {
  const { stdout: statusOut } = await runGit(['status', '--porcelain=v1', '-z', '-uall'], worktreePath, { signal })
  const entries = parsePorcelainZ(statusOut)
  const files: ArenaFileDiff[] = []

  for (const entry of entries) {
    signal?.throwIfAborted()
    const relPath = entry.path.replace(/\\/g, '/')

    if (entry.x === '?' && entry.y === '?') {
      // Untracked newly created file
      const resolved = await resolveWorkspacePath(worktreePath, relPath)
      const stat = await lstat(resolved.targetPath)
      if (!stat.isFile()) continue
      if (stat.size > maxNewFileBytes) {
        files.push({
          path: relPath,
          status: 'added',
          additions: 0,
          deletions: 0,
          diff: `Binary or oversized new file (${stat.size} bytes)`,
          binary: true,
        })
        continue
      }
      const rawBuf = await readFile(resolved.targetPath)
      if (rawBuf.includes(0)) {
        files.push({
          path: relPath,
          status: 'added',
          additions: 0,
          deletions: 0,
          diff: `Binary file (${rawBuf.length} bytes)`,
          binary: true,
        })
        continue
      }
      let content: string
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf)
      } catch {
        files.push({
          path: relPath,
          status: 'added',
          additions: 0,
          deletions: 0,
          diff: `Binary/non-UTF8 file (${rawBuf.length} bytes)`,
          binary: true,
        })
        continue
      }
      const normalized = normalizeLf(content)
      const fullDiff = createTwoFilesPatch('/dev/null', 'b/' + relPath, '', normalized, '', '', { context: 3 })
      const counts = countUnifiedDiffLines(fullDiff)
      const preview = clampDiffPreview(fullDiff)
      files.push({
        path: relPath,
        status: 'added',
        additions: counts.additions,
        deletions: counts.deletions,
        diff: preview.diff,
        ...(preview.truncated ? { truncated: true } : {}),
      })
      continue
    }

    let status: ArenaFileStatus = 'modified'
    if (entry.x === 'A' || entry.y === 'A') status = 'added'
    else if (entry.x === 'D' || entry.y === 'D') status = 'deleted'
    else if (entry.x === 'R' || entry.y === 'R') status = 'renamed'

    const { stdout: numstat } = await runGit(['diff', '--numstat', baselineCommit, '--', relPath], worktreePath, { signal })
    const numstatLine = numstat.trim().split(/\r?\n/)[0] ?? ''
    const isBinary = numstatLine.startsWith('-\t-\t')
    if (isBinary) {
      files.push({
        path: relPath,
        status,
        additions: 0,
        deletions: 0,
        diff: `Binary file changed (${relPath})`,
        binary: true,
      })
      continue
    }

    const { stdout: diffOut } = await runGit(['diff', '--no-color', baselineCommit, '--', relPath], worktreePath, { signal })
    const counts = countUnifiedDiffLines(diffOut)
    const preview = clampDiffPreview(diffOut)
    files.push({
      path: relPath,
      status,
      additions: counts.additions,
      deletions: counts.deletions,
      diff: preview.diff,
      ...(preview.truncated ? { truncated: true } : {}),
    })
  }

  files.sort((a, b) => a.path.localeCompare(b.path))
  return { files, stats: computeDiffStats(files) }
}

export interface AdoptWorktreeParams {
  mainWorkspace: string
  worktreePath: string
  baselineCommit: string
  expectedHeadCommit: string
  includeUncommitted: boolean
  signal?: AbortSignal
}

export async function adoptWorktreeToMain(params: AdoptWorktreeParams): Promise<{ appliedFiles: number }> {
  const { mainWorkspace, worktreePath, baselineCommit, expectedHeadCommit, includeUncommitted, signal } = params

  const mainCheck = await inspectGitWorkspace(mainWorkspace, signal)
  if (!mainCheck.valid || !mainCheck.repoRoot) {
    throw new ArenaWorktreeError(mainCheck.error ?? '主工作区不是有效的 Git 仓库，无法采纳方案。')
  }

  // Verify worktree still exists
  try {
    if (!(await lstat(worktreePath)).isDirectory()) {
      throw new ArenaWorktreeError('该方案的临时 Worktree 已不存在，无法采纳。')
    }
  } catch (error) {
    if (error instanceof ArenaWorktreeError) throw error
    throw new ArenaWorktreeError('该方案的临时 Worktree 已被清理，无法采纳。')
  }

  // Check HEAD drift & dirty state when running from clean HEAD baseline
  if (!includeUncommitted) {
    if (mainCheck.hasUncommittedChanges) {
      throw new ArenaWorktreeError(
        `主工作区当前有 ${mainCheck.uncommittedCount ?? 1} 项未提交改动，为避免覆盖或产生冲突已中止采纳。请先提交或暂存主工作区改动后再试。`,
      )
    }
    if (mainCheck.headCommit && expectedHeadCommit && mainCheck.headCommit !== expectedHeadCommit) {
      // Allow only if patch still applies cleanly; check below.
    }
  }

  // Collect tracked patch & untracked files from the winning worktree
  const { stdoutBuffer: trackedPatch } = await runGit(['diff', '--binary', baselineCommit], worktreePath, { signal })
  const untrackedFiles = await listUntrackedFiles(worktreePath, signal)

  if (trackedPatch.length === 0 && untrackedFiles.length === 0) {
    return { appliedFiles: 0 }
  }

  // Pre-flight 1: Verify every untracked new file path is safe and does not clobber an existing file in mainWorkspace
  const untrackedPairs: Array<{ srcPath: string; dstPath: string; relPath: string }> = []
  for (const relPath of untrackedFiles) {
    const src = await resolveWorkspacePath(worktreePath, relPath, { rejectSymlinkTarget: true })
    const srcStat = await lstat(src.targetPath)
    if (!srcStat.isFile()) continue
    const dst = await resolveWorkspacePath(mainCheck.repoRoot, relPath, { allowMissing: true, rejectSymlinkTarget: true })
    if (dst.exists) {
      throw new ArenaWorktreeError(`主工作区已存在文件「${relPath}」，为避免覆盖现有内容已中止采纳。`)
    }
    untrackedPairs.push({ srcPath: src.targetPath, dstPath: dst.targetPath, relPath })
  }

  // Pre-flight 2: Dry-run git apply --check on mainWorkspace before writing anything
  if (trackedPatch.length > 0) {
    try {
      await runGit(['apply', '--check', '--whitespace=nowarn'], mainCheck.repoRoot, {
        signal,
        stdin: trackedPatch,
      })
    } catch (error) {
      const detail = (error as { stderr?: string })?.stderr?.trim()
      throw new ArenaWorktreeError(
        detail
          ? `主工作区与胜出方案存在冲突，补丁预检未通过（未修改主工作区）：${detail.split(/\r?\n/)[0]}`
          : '主工作区自赛马起跑后已发生变化，补丁预检未通过，未对主工作区做任何写入。',
      )
    }
  }

  // Apply tracked patch cleanly (never commit!)
  if (trackedPatch.length > 0) {
    await runGit(['apply', '--whitespace=nowarn'], mainCheck.repoRoot, {
      signal,
      stdin: trackedPatch,
    })
  }

  // Copy newly created untracked files into mainWorkspace
  for (const { srcPath, dstPath } of untrackedPairs) {
    await mkdir(dirname(dstPath), { recursive: true })
    await copyFile(srcPath, dstPath)
  }

  const diffSummary = await collectWorktreeDiff(worktreePath, baselineCommit, signal)
  return { appliedFiles: diffSummary.files.length }
}

export async function removeArenaWorktree(repoRoot: string | null | undefined, worktreePath: string | null | undefined): Promise<void> {
  if (!worktreePath) return
  if (repoRoot) {
    try {
      await runGit(['worktree', 'remove', '--force', worktreePath], repoRoot)
    } catch {
      // Fallback to direct rm + prune below
    }
  }
  await rm(worktreePath, { recursive: true, force: true }).catch(() => {})
  if (repoRoot) {
    await runGit(['worktree', 'prune'], repoRoot).catch(() => {})
  }
  // Clean parent run directory if now empty
  try {
    const parent = dirname(worktreePath)
    const remaining = await readdir(parent)
    if (remaining.length === 0) {
      await rm(parent, { recursive: true, force: true })
    }
  } catch {
    // ignore
  }
}

export async function cleanupOrphanArenaWorktrees(
  baseRootDir = defaultArenaBaseDir,
  knownRepoRoots: readonly string[] = [],
  activeRunIds: ReadonlySet<string> = new Set(),
): Promise<void> {
  try {
    const entries = await readdir(baseRootDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || activeRunIds.has(entry.name)) continue
      const runDir = join(baseRootDir, entry.name)
      await rm(runDir, { recursive: true, force: true }).catch(() => {})
    }
  } catch {
    // Base dir may not exist yet
  }
  const uniqueRepos = new Set(knownRepoRoots.filter(Boolean))
  for (const repoRoot of uniqueRepos) {
    await runGit(['worktree', 'prune'], repoRoot).catch(() => {})
  }
}
