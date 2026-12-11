import { execFile } from 'node:child_process'
import { lstat, open, realpath, rm } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import type {
  GitActionResult,
  GitBranchInfo,
  GitChangeKind,
  GitCommitSummary,
  GitFileChange,
  GitFileDiffResult,
  GitFileSection,
  GitRepoStatus,
} from '../../shared/git.ts'
import { maxReadBytes, normalizeLf, readUtf8File } from '../tools/workspace-fs.ts'

const maxGitBuffer = 32 * 1024 * 1024
const defaultGitTimeoutMs = 15_000
const commitGitTimeoutMs = 30_000
const maxStoredDiffChars = 80_000
const maxRecentCommits = 12
const binarySniffBytes = 8192

export interface GitCommandResult {
  stdout: string
  stderr: string
  stdoutBuffer: Buffer
}

export interface GitCommandError extends Error {
  code?: string | number
  stderr?: string
  stdout?: string
  killed?: boolean
}

export interface GitPorcelainEntry {
  x: string
  y: string
  repoPath: string
  origRepoPath?: string
}

export function runGitCommand(
  args: readonly string[],
  cwd: string,
  options: {
    signal?: AbortSignal
    stdin?: string | Buffer
    timeoutMs?: number
  } = {},
): Promise<GitCommandResult> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd,
        windowsHide: true,
        signal: options.signal,
        timeout: options.timeoutMs ?? defaultGitTimeoutMs,
        maxBuffer: maxGitBuffer,
        encoding: 'buffer',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        },
      },
      (error, stdoutBuf, stderrBuf) => {
        const outBuffer = Buffer.isBuffer(stdoutBuf) ? stdoutBuf : Buffer.from(stdoutBuf ?? '')
        const errBuffer = Buffer.isBuffer(stderrBuf) ? stderrBuf : Buffer.from(stderrBuf ?? '')
        const stdout = outBuffer.toString('utf8')
        const stderr = errBuffer.toString('utf8')
        if (error) {
          const wrapped = error as GitCommandError
          wrapped.stdout = stdout
          wrapped.stderr = stderr
          reject(wrapped)
          return
        }
        resolvePromise({ stdout, stderr, stdoutBuffer: outBuffer })
      },
    )

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when git exits early.
      })
      child.stdin.end(options.stdin)
    }
  })
}

export function parseGitPorcelainZ(raw: string): GitPorcelainEntry[] {
  const entries: GitPorcelainEntry[] = []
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

function isConflictCode(x: string, y: string): boolean {
  return x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
}

function mapStatusCharToKind(code: string): GitChangeKind {
  switch (code) {
    case 'A': return 'added'
    case 'D': return 'deleted'
    case 'R': return 'renamed'
    case 'C': return 'copied'
    case '?': return 'untracked'
    case 'U': return 'conflicted'
    default: return 'modified'
  }
}

function isGitMissingError(error: unknown): boolean {
  const err = error as GitCommandError | null
  return Boolean(err && err.code === 'ENOENT')
}

function isNotGitRepoError(error: unknown): boolean {
  const err = error as GitCommandError | null
  const stderr = (err?.stderr ?? '').toLowerCase()
  return stderr.includes('not a git repository')
}

function formatGitUserError(error: unknown, fallback: string): string {
  if (isGitMissingError(error)) {
    return '未检测到 Git 命令，请先安装 Git 并将其加入系统 PATH。'
  }
  const err = error as GitCommandError | null
  const stderr = (err?.stderr ?? '').trim()
  const lower = stderr.toLowerCase()
  if (lower.includes('author identity unknown') || lower.includes('please tell me who you are')) {
    return '尚未配置 Git 提交身份，请先配置 user.name 和 user.email（例如 git config --global user.name "Your Name"）。'
  }
  if (lower.includes('would be overwritten by checkout') || lower.includes('local changes to the following files would be overwritten')) {
    return '切换分支会覆盖当前未提交修改，请先提交、暂存或丢弃相关改动后再切换。'
  }
  if (lower.includes('already exists')) {
    return '目标分支已存在，请更换其他分支名。'
  }
  if (lower.includes('pathspec') && lower.includes('did not match')) {
    return '找不到指定的文件或分支。'
  }
  if (stderr) {
    const firstLine = stderr.split(/\r?\n/).find((line) => line.trim())?.trim()
    if (firstLine) return firstLine
  }
  if (err?.message) return err.message
  return fallback
}

export function normalizeSafeRepoPath(input: string): string | null {
  if (typeof input !== 'string') return null
  const normalized = input.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!normalized || normalized.length > 4096 || normalized.includes('\0')) return null
  if (normalized.startsWith('/') || isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) return null
  const segments = normalized.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null
  if (segments[0] === '.git') return null
  return normalized
}

function toWorkspaceRelativePath(repoPath: string, subPrefix: string): string | null {
  const clean = repoPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!subPrefix) return clean
  if (clean === subPrefix) return ''
  if (clean.startsWith(`${subPrefix}/`)) return clean.slice(subPrefix.length + 1)
  return null
}

function emptyRepoStatus(
  state: GitRepoStatus['state'],
  extra: Partial<GitRepoStatus> = {},
): GitRepoStatus {
  return {
    state,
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
    ...extra,
  }
}

interface ResolvedRepoRoot {
  canonicalWorkspace: string
  repoRoot: string
  subPrefix: string
}

async function resolveRepoRoot(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<{ ok: true; repo: ResolvedRepoRoot } | { ok: false; status: GitRepoStatus }> {
  let canonicalWorkspace: string
  try {
    canonicalWorkspace = await realpath(workspacePath)
    if (!(await lstat(canonicalWorkspace)).isDirectory()) {
      return {
        ok: false,
        status: emptyRepoStatus('error', { workspacePath, error: '当前工作区路径不是有效目录。' }),
      }
    }
  } catch {
    return {
      ok: false,
      status: emptyRepoStatus('error', { workspacePath, error: '当前工作区目录不存在或无法访问。' }),
    }
  }

  try {
    const { stdout } = await runGitCommand(['rev-parse', '--path-format=absolute', '--show-toplevel'], canonicalWorkspace, { signal })
    const repoRoot = await realpath(stdout.trim())
    const rawRel = relative(repoRoot, canonicalWorkspace).replace(/\\/g, '/')
    const subPrefix = rawRel && rawRel !== '.' && !rawRel.startsWith('..') ? rawRel : ''
    return { ok: true, repo: { canonicalWorkspace, repoRoot, subPrefix } }
  } catch (error) {
    if (signal?.aborted) throw error
    if (isGitMissingError(error)) {
      return {
        ok: false,
        status: emptyRepoStatus('git_unavailable', {
          workspacePath: canonicalWorkspace,
          error: '未检测到 Git 命令，请先安装 Git 并将其加入系统 PATH。',
        }),
      }
    }
    if (isNotGitRepoError(error)) {
      return {
        ok: false,
        status: emptyRepoStatus('not_repo', { workspacePath: canonicalWorkspace }),
      }
    }
    return {
      ok: false,
      status: emptyRepoStatus('error', {
        workspacePath: canonicalWorkspace,
        error: formatGitUserError(error, '无法检测当前目录的 Git 仓库状态。'),
      }),
    }
  }
}

async function hasGitHead(repoRoot: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await runGitCommand(['rev-parse', '--verify', 'HEAD'], repoRoot, { signal })
    return true
  } catch (error) {
    if (signal?.aborted) throw error
    return false
  }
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

function clampDiffText(diff: string): { diff: string; truncated: boolean } {
  if (diff.length <= maxStoredDiffChars) return { diff, truncated: false }
  return {
    diff: diff.slice(0, maxStoredDiffChars) + '\n... (diff 内容较长，已截断显示)',
    truncated: true,
  }
}

export async function inspectGitStatus(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<GitRepoStatus> {
  const resolved = await resolveRepoRoot(workspacePath, signal)
  if (!resolved.ok) return resolved.status

  const { canonicalWorkspace, repoRoot, subPrefix } = resolved.repo

  try {
    const [headResult, branchResult, statusResult, branchesResult] = await Promise.all([
      runGitCommand(['show', '-s', '--format=%h%x00%s', 'HEAD'], repoRoot, { signal }).catch((err) => {
        if (signal?.aborted) throw err
        return null
      }),
      runGitCommand(['symbolic-ref', '--short', 'HEAD'], repoRoot, { signal }).catch((err) => {
        if (signal?.aborted) throw err
        return null
      }),
      runGitCommand(['status', '--porcelain=v1', '-z', '-uall'], repoRoot, { signal }),
      runGitCommand(['for-each-ref', '--sort=-committerdate', '--format=%(HEAD)%00%(refname:short)', 'refs/heads'], repoRoot, { signal }).catch((err) => {
        if (signal?.aborted) throw err
        return { stdout: '' }
      }),
    ])

    const hasHead = headResult !== null
    let headShortHash: string | null = null
    let headSubject: string | null = null
    if (headResult) {
      const [shortHash = '', subject = ''] = headResult.stdout.trimEnd().split('\0')
      headShortHash = shortHash || null
      headSubject = subject || null
    }

    const symbolicBranch = branchResult?.stdout.trim() || null
    const detached = hasHead && !symbolicBranch

    const entries = parseGitPorcelainZ(statusResult.stdout)
    const staged: GitFileChange[] = []
    const unstaged: GitFileChange[] = []
    const untracked: GitFileChange[] = []
    const conflicted: GitFileChange[] = []
    const uniquePaths = new Set<string>()

    const makeChange = (
      entry: GitPorcelainEntry,
      section: GitFileSection,
      kind: GitChangeKind,
      statusCode: string,
    ): GitFileChange => {
      const wsRel = toWorkspaceRelativePath(entry.repoPath, subPrefix)
      return {
        repoPath: entry.repoPath,
        workspacePath: wsRel,
        displayPath: wsRel !== null && wsRel !== '' ? wsRel : entry.repoPath,
        ...(entry.origRepoPath ? { origRepoPath: entry.origRepoPath } : {}),
        section,
        kind,
        statusCode,
      }
    }

    for (const entry of entries) {
      const { x, y } = entry
      if (x === '!' && y === '!') continue
      uniquePaths.add(entry.repoPath)

      if (isConflictCode(x, y)) {
        conflicted.push(makeChange(entry, 'conflicted', 'conflicted', `${x}${y}`.trim() || 'U'))
        continue
      }

      if (x === '?' && y === '?') {
        untracked.push(makeChange(entry, 'untracked', 'untracked', '?'))
        continue
      }

      if (x !== ' ' && x !== '?') {
        staged.push(makeChange(entry, 'staged', mapStatusCharToKind(x), x))
      }
      if (y !== ' ' && y !== '?') {
        unstaged.push(makeChange(entry, 'unstaged', mapStatusCharToKind(y), y))
      }
    }

    const sortByDisplay = (a: GitFileChange, b: GitFileChange) => a.displayPath.localeCompare(b.displayPath)
    conflicted.sort(sortByDisplay)
    staged.sort(sortByDisplay)
    unstaged.sort(sortByDisplay)
    untracked.sort(sortByDisplay)

    const branches: GitBranchInfo[] = branchesResult.stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .map((line) => {
        const [marker = '', name = ''] = line.split('\0')
        return { name, current: marker.trim() === '*' }
      })
      .filter((branch) => branch.name.length > 0)

    let recentCommits: GitCommitSummary[] = []
    if (hasHead) {
      const logResult = await runGitCommand(
        ['log', `-n`, String(maxRecentCommits), '--format=%H%x00%h%x00%s%x00%an%x00%ar'],
        repoRoot,
        { signal },
      ).catch((err) => {
        if (signal?.aborted) throw err
        return { stdout: '' }
      })
      recentCommits = logResult.stdout
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => {
          const [hash = '', shortHash = '', subject = '', author = '', relativeTime = ''] = line.split('\0')
          return { hash, shortHash, subject, author, relativeTime }
        })
        .filter((commit) => commit.hash.length > 0)
    }

    return {
      state: 'ready',
      workspacePath: canonicalWorkspace,
      repoRoot,
      branch: symbolicBranch,
      detached,
      hasHead,
      headShortHash,
      headSubject,
      staged,
      unstaged,
      untracked,
      conflicted,
      totalChanges: uniquePaths.size,
      branches,
      recentCommits,
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return emptyRepoStatus('error', {
      workspacePath: canonicalWorkspace,
      repoRoot,
      error: formatGitUserError(error, '读取 Git 仓库状态失败，请重试。'),
    })
  }
}

export async function readGitFileDiff(
  workspacePath: string,
  rawRepoPath: string,
  section: GitFileSection,
  signal?: AbortSignal,
): Promise<GitFileDiffResult> {
  const safePath = normalizeSafeRepoPath(rawRepoPath)
  if (!safePath) {
    return {
      path: rawRepoPath,
      repoPath: rawRepoPath,
      section,
      diff: '',
      binary: false,
      truncated: false,
      created: false,
      deleted: false,
      error: '无效的文件路径。',
    }
  }

  const resolved = await resolveRepoRoot(workspacePath, signal)
  if (!resolved.ok) {
    return {
      path: safePath,
      repoPath: safePath,
      section,
      diff: '',
      binary: false,
      truncated: false,
      created: false,
      deleted: false,
      error: resolved.status.error ?? '当前工作区不是有效的 Git 仓库。',
    }
  }

  const { repoRoot, subPrefix } = resolved.repo
  const wsRel = toWorkspaceRelativePath(safePath, subPrefix)
  const displayPath = wsRel !== null && wsRel !== '' ? wsRel : safePath

  if (section === 'untracked') {
    const fullPath = resolve(repoRoot, safePath)
    if (!fullPath.startsWith(repoRoot + sep) && fullPath !== repoRoot) {
      return {
        path: displayPath,
        repoPath: safePath,
        section,
        diff: '',
        binary: false,
        truncated: false,
        created: true,
        deleted: false,
        error: '文件路径超出仓库范围。',
      }
    }
    try {
      const stat = await lstat(fullPath)
      if (!stat.isFile()) {
        return {
          path: displayPath,
          repoPath: safePath,
          section,
          diff: '',
          binary: false,
          truncated: false,
          created: true,
          deleted: false,
          error: null,
        }
      }
      if (stat.size > maxReadBytes || await isLikelyBinaryFile(fullPath)) {
        return {
          path: displayPath,
          repoPath: safePath,
          section,
          diff: '',
          binary: true,
          truncated: false,
          created: true,
          deleted: false,
          error: null,
        }
      }
      const content = normalizeLf(await readUtf8File(fullPath, maxReadBytes))
      const patch = createTwoFilesPatch('/dev/null', `b/${safePath}`, '', content, '', '', { context: 3 })
      const lines = normalizeLf(patch).split('\n')
      const headerIdx = lines.findIndex((line) => line.startsWith('--- '))
      const trimmed = headerIdx >= 0 ? lines.slice(headerIdx).join('\n') : patch
      const { diff, truncated } = clampDiffText(trimmed)
      return {
        path: displayPath,
        repoPath: safePath,
        section,
        diff,
        binary: false,
        truncated,
        created: true,
        deleted: false,
        error: null,
      }
    } catch {
      return {
        path: displayPath,
        repoPath: safePath,
        section,
        diff: '',
        binary: false,
        truncated: false,
        created: true,
        deleted: false,
        error: '无法读取未跟踪文件内容。',
      }
    }
  }

  try {
    const args = section === 'staged'
      ? ['diff', '--cached', '--no-color', '--unified=3', '--', safePath]
      : ['diff', '--no-color', '--unified=3', '--', safePath]
    const { stdout } = await runGitCommand(args, repoRoot, { signal })
    const normalized = normalizeLf(stdout)
    const lines = normalized.split('\n')
    const isBinary = lines.some((line) => line.startsWith('Binary files ') || line === 'GIT binary patch')
    const created = lines.some((line) => line === '--- /dev/null')
    const deleted = lines.some((line) => line === '+++ /dev/null')
    if (isBinary) {
      return {
        path: displayPath,
        repoPath: safePath,
        section,
        diff: '',
        binary: true,
        truncated: false,
        created,
        deleted,
        error: null,
      }
    }
    const headerIdx = lines.findIndex((line) => line.startsWith('--- '))
    const trimmed = headerIdx >= 0 ? lines.slice(headerIdx).join('\n') : ''
    const { diff, truncated } = clampDiffText(trimmed)
    return {
      path: displayPath,
      repoPath: safePath,
      section,
      diff,
      binary: false,
      truncated,
      created,
      deleted,
      error: null,
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return {
      path: displayPath,
      repoPath: safePath,
      section,
      diff: '',
      binary: false,
      truncated: false,
      created: false,
      deleted: false,
      error: formatGitUserError(error, '读取文件差异失败。'),
    }
  }
}

export async function initGitRepo(
  workspacePath: string,
  createInitialCommit = false,
  signal?: AbortSignal,
): Promise<GitActionResult> {
  const existing = await resolveRepoRoot(workspacePath, signal)
  if (existing.ok) {
    const status = await inspectGitStatus(workspacePath, signal)
    return { ok: true, message: '当前目录已在 Git 仓库中。', status }
  }
  if (existing.status.state !== 'not_repo') {
    return { ok: false, error: existing.status.error ?? '无法初始化 Git 仓库。', status: existing.status }
  }

  const targetDir = existing.status.workspacePath ?? workspacePath
  try {
    await runGitCommand(['init'], targetDir, { signal, timeoutMs: commitGitTimeoutMs })
  } catch (error) {
    if (signal?.aborted) throw error
    return { ok: false, error: formatGitUserError(error, '初始化 Git 仓库失败。') }
  }

  if (createInitialCommit) {
    try {
      await runGitCommand(['add', '-A'], targetDir, { signal, timeoutMs: commitGitTimeoutMs })
      await runGitCommand(
        ['commit', '--allow-empty', '-F', '-'],
        targetDir,
        { signal, stdin: 'chore: initial commit\n', timeoutMs: commitGitTimeoutMs },
      )
      const status = await inspectGitStatus(targetDir, signal)
      return { ok: true, message: '已初始化 Git 仓库并创建初始提交。', status }
    } catch (error) {
      if (signal?.aborted) throw error
      const status = await inspectGitStatus(targetDir, signal)
      return {
        ok: false,
        error: `已初始化 Git 仓库，但创建初始提交失败：${formatGitUserError(error, '请检查 Git 配置。')}`,
        status,
      }
    }
  }

  const status = await inspectGitStatus(targetDir, signal)
  return { ok: true, message: '已初始化 Git 仓库。', status }
}

function validateRepoPaths(paths: readonly string[]): { ok: true; paths: string[] } | { ok: false; error: string } {
  const normalized: string[] = []
  for (const raw of paths) {
    const safe = normalizeSafeRepoPath(raw)
    if (!safe) {
      return { ok: false, error: `包含无效的文件路径：${String(raw)}` }
    }
    normalized.push(safe)
  }
  return { ok: true, paths: [...new Set(normalized)] }
}

export async function stageGitFiles(
  workspacePath: string,
  paths?: readonly string[],
  signal?: AbortSignal,
): Promise<GitActionResult> {
  const resolved = await resolveRepoRoot(workspacePath, signal)
  if (!resolved.ok) {
    return { ok: false, error: resolved.status.error ?? '当前工作区不是有效的 Git 仓库。', status: resolved.status }
  }

  const { repoRoot } = resolved.repo
  try {
    if (paths && paths.length > 0) {
      const checked = validateRepoPaths(paths)
      if (!checked.ok) return { ok: false, error: checked.error }
      await runGitCommand(['add', '-A', '--', ...checked.paths], repoRoot, { signal })
    } else {
      await runGitCommand(['add', '-A'], repoRoot, { signal })
    }
    const status = await inspectGitStatus(workspacePath, signal)
    return { ok: true, message: paths?.length ? '已暂存改动。' : '已暂存全部改动。', status }
  } catch (error) {
    if (signal?.aborted) throw error
    return { ok: false, error: formatGitUserError(error, '暂存文件失败。') }
  }
}

export async function unstageGitFiles(
  workspacePath: string,
  paths?: readonly string[],
  signal?: AbortSignal,
): Promise<GitActionResult> {
  const resolved = await resolveRepoRoot(workspacePath, signal)
  if (!resolved.ok) {
    return { ok: false, error: resolved.status.error ?? '当前工作区不是有效的 Git 仓库。', status: resolved.status }
  }

  const { repoRoot } = resolved.repo
  try {
    const hasHead = await hasGitHead(repoRoot, signal)
    if (paths && paths.length > 0) {
      const checked = validateRepoPaths(paths)
      if (!checked.ok) return { ok: false, error: checked.error }
      if (hasHead) {
        await runGitCommand(['reset', '-q', 'HEAD', '--', ...checked.paths], repoRoot, { signal })
      } else {
        await runGitCommand(['rm', '--cached', '-r', '-f', '--', ...checked.paths], repoRoot, { signal })
      }
    } else if (hasHead) {
      await runGitCommand(['reset', '-q', 'HEAD'], repoRoot, { signal })
    } else {
      await runGitCommand(['rm', '--cached', '-r', '-f', '--', '.'], repoRoot, { signal })
    }
    const status = await inspectGitStatus(workspacePath, signal)
    return { ok: true, message: paths?.length ? '已取消暂存。' : '已取消全部暂存。', status }
  } catch (error) {
    if (signal?.aborted) throw error
    return { ok: false, error: formatGitUserError(error, '取消暂存失败。') }
  }
}

export async function discardGitFiles(
  workspacePath: string,
  paths: readonly string[],
  untracked = false,
  signal?: AbortSignal,
): Promise<GitActionResult> {
  if (!paths.length) {
    return { ok: false, error: '请指定要丢弃改动的文件。' }
  }
  const checked = validateRepoPaths(paths)
  if (!checked.ok) return { ok: false, error: checked.error }

  const resolved = await resolveRepoRoot(workspacePath, signal)
  if (!resolved.ok) {
    return { ok: false, error: resolved.status.error ?? '当前工作区不是有效的 Git 仓库。', status: resolved.status }
  }

  const { repoRoot } = resolved.repo
  try {
    if (untracked) {
      for (const rel of checked.paths) {
        const target = resolve(repoRoot, rel)
        if (!target.startsWith(repoRoot + sep)) {
          return { ok: false, error: `拒绝删除仓库外路径：${rel}` }
        }
        await rm(target, { recursive: true, force: true })
      }
    } else {
      await runGitCommand(['checkout', '--', ...checked.paths], repoRoot, { signal })
    }
    const status = await inspectGitStatus(workspacePath, signal)
    return {
      ok: true,
      message: untracked ? '已删除未跟踪文件。' : '已丢弃工作区修改。',
      status,
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return { ok: false, error: formatGitUserError(error, untracked ? '删除未跟踪文件失败。' : '丢弃修改失败。') }
  }
}

export async function commitGitChanges(
  workspacePath: string,
  rawMessage: string,
  stageAllIfEmpty = false,
  signal?: AbortSignal,
): Promise<GitActionResult> {
  const message = rawMessage.trim()
  if (!message) {
    return { ok: false, error: '请输入提交信息。' }
  }
  if (message.length > 4000) {
    return { ok: false, error: '提交信息过长，请精简至 4000 字符以内。' }
  }

  const resolved = await resolveRepoRoot(workspacePath, signal)
  if (!resolved.ok) {
    return { ok: false, error: resolved.status.error ?? '当前工作区不是有效的 Git 仓库。', status: resolved.status }
  }

  const current = await inspectGitStatus(workspacePath, signal)
  if (current.state !== 'ready') {
    return { ok: false, error: current.error ?? '当前 Git 仓库不可用。', status: current }
  }
  if (current.conflicted.length > 0) {
    return { ok: false, error: '当前存在未解决的合并冲突，请先在外部编辑器解决后再提交。', status: current }
  }

  const { repoRoot } = resolved.repo
  try {
    if (current.staged.length === 0) {
      if (stageAllIfEmpty && (current.unstaged.length > 0 || current.untracked.length > 0)) {
        await runGitCommand(['add', '-A'], repoRoot, { signal, timeoutMs: commitGitTimeoutMs })
      } else if (current.hasHead) {
        return { ok: false, error: '当前暂存区为空，请先暂存文件后再提交。', status: current }
      } else if (current.unstaged.length > 0 || current.untracked.length > 0) {
        await runGitCommand(['add', '-A'], repoRoot, { signal, timeoutMs: commitGitTimeoutMs })
      } else {
        return { ok: false, error: '工作区没有可提交的改动。', status: current }
      }
    }

    await runGitCommand(['commit', '-F', '-'], repoRoot, {
      signal,
      stdin: `${message}\n`,
      timeoutMs: commitGitTimeoutMs,
    })
    const status = await inspectGitStatus(workspacePath, signal)
    const shortHash = status.headShortHash ? ` (${status.headShortHash})` : ''
    return { ok: true, message: `已创建提交${shortHash}。`, status }
  } catch (error) {
    if (signal?.aborted) throw error
    const status = await inspectGitStatus(workspacePath, signal)
    return { ok: false, error: formatGitUserError(error, '创建提交失败。'), status }
  }
}

export async function switchGitBranch(
  workspacePath: string,
  rawBranch: string,
  create = false,
  signal?: AbortSignal,
): Promise<GitActionResult> {
  const branch = rawBranch.trim()
  if (!branch || branch.length > 255 || branch.includes('\0') || branch.startsWith('-')) {
    return { ok: false, error: '分支名称无效。' }
  }

  const resolved = await resolveRepoRoot(workspacePath, signal)
  if (!resolved.ok) {
    return { ok: false, error: resolved.status.error ?? '当前工作区不是有效的 Git 仓库。', status: resolved.status }
  }

  const { repoRoot } = resolved.repo
  try {
    await runGitCommand(['check-ref-format', '--branch', branch], repoRoot, { signal })
  } catch (error) {
    if (signal?.aborted) throw error
    return { ok: false, error: '分支名称不符合 Git 命名规范（不能包含空格或特殊非法字符）。' }
  }

  const current = await inspectGitStatus(workspacePath, signal)
  if (current.state !== 'ready') {
    return { ok: false, error: current.error ?? '当前 Git 仓库不可用。', status: current }
  }
  if (current.conflicted.length > 0) {
    return { ok: false, error: '当前存在未解决的合并冲突，请先解决冲突后再切换分支。', status: current }
  }
  if (!create && current.branch === branch) {
    return { ok: true, message: `当前已在分支 ${branch}。`, status: current }
  }

  try {
    const args = create ? ['checkout', '-b', branch] : ['checkout', branch]
    await runGitCommand(args, repoRoot, { signal })
    const status = await inspectGitStatus(workspacePath, signal)
    return {
      ok: true,
      message: create ? `已新建并切换到分支 ${branch}。` : `已切换到分支 ${branch}。`,
      status,
    }
  } catch (error) {
    if (signal?.aborted) throw error
    const status = await inspectGitStatus(workspacePath, signal)
    return { ok: false, error: formatGitUserError(error, create ? '新建分支失败。' : '切换分支失败。'), status }
  }
}
