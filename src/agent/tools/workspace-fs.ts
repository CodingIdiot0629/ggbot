import { constants } from 'node:fs'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import ignore, { type Ignore } from 'ignore'
import { ToolRunError } from './tool-registry.ts'

export const defaultIgnoredDirs = new Set([
  '.git',
  'node_modules',
  '.hg',
  '.svn',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'dist',
  'build',
  'out',
  'coverage',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
])

export const maxReadBytes = 2 * 1024 * 1024
export const maxSearchFileBytes = 1024 * 1024
const maxGitignoreBytes = 256 * 1024
const maxDiffChars = 8000

const caseInsensitive = process.platform === 'win32'

function normalizeForComparison(value: string): string {
  return caseInsensitive ? value.toLowerCase() : value
}

export function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(normalizeForComparison(root), normalizeForComparison(candidate))
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

export function toPosixPath(value: string): string {
  return value.split(sep).join('/')
}

export function toPosixRelative(root: string, target: string): string {
  const rel = relative(root, target)
  return rel ? toPosixPath(rel) : '.'
}

export async function resolveWorkspaceRoot(workspacePath: string | undefined): Promise<string> {
  if (!workspacePath || workspacePath.includes('\0')) {
    throw new ToolRunError('当前会话未绑定有效的工作区目录。')
  }
  try {
    const canonical = await realpath(workspacePath)
    if (!(await lstat(canonical)).isDirectory()) {
      throw new ToolRunError('当前工作区路径不是有效目录。')
    }
    return canonical
  } catch (error) {
    if (error instanceof ToolRunError) throw error
    throw new ToolRunError('无法访问当前工作区目录，请检查工作区路径。')
  }
}

export interface ResolvedWorkspacePath {
  canonicalRoot: string
  targetPath: string
  relativePath: string
  exists: boolean
}

export async function resolveWorkspacePath(
  workspacePath: string | undefined,
  inputPath = '.',
  options: { allowMissing?: boolean; rejectSymlinkTarget?: boolean } = {},
): Promise<ResolvedWorkspacePath> {
  const canonicalRoot = await resolveWorkspaceRoot(workspacePath)
  if (inputPath.includes('\0')) throw new ToolRunError('路径包含非法字符。')
  const candidate = inputPath === '' || inputPath === '.'
    ? canonicalRoot
    : isAbsolute(inputPath) ? resolve(inputPath) : resolve(canonicalRoot, inputPath)
  if (!isWithinRoot(canonicalRoot, candidate)) {
    throw new ToolRunError('路径超出当前工作区目录范围。')
  }

  try {
    const stat = await lstat(candidate)
    if (options.rejectSymlinkTarget && stat.isSymbolicLink()) {
      throw new ToolRunError('不允许直接修改或覆盖符号链接。')
    }
    const canonicalTarget = await realpath(candidate)
    if (!isWithinRoot(canonicalRoot, canonicalTarget)) {
      throw new ToolRunError('目标路径通过符号链接指向工作区之外。')
    }
    return {
      canonicalRoot,
      targetPath: canonicalTarget,
      relativePath: toPosixRelative(canonicalRoot, canonicalTarget),
      exists: true,
    }
  } catch (error) {
    if (error instanceof ToolRunError) throw error
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT') throw new ToolRunError('无法访问指定路径。')
    if (!options.allowMissing) throw new ToolRunError('工作区中找不到指定路径。')
  }

  // Target does not exist yet: walk up to the nearest existing ancestor and verify it stays inside the workspace.
  const trailing: string[] = []
  let current = candidate
  for (;;) {
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink() && options.rejectSymlinkTarget) {
        throw new ToolRunError('目标路径经过符号链接，无法安全写入。')
      }
      const canonicalAncestor = await realpath(current)
      if (!isWithinRoot(canonicalRoot, canonicalAncestor)) {
        throw new ToolRunError('父目录通过符号链接指向工作区之外。')
      }
      const targetPath = trailing.length ? join(canonicalAncestor, ...trailing) : canonicalAncestor
      if (!isWithinRoot(canonicalRoot, targetPath)) {
        throw new ToolRunError('路径超出当前工作区目录范围。')
      }
      return {
        canonicalRoot,
        targetPath,
        relativePath: toPosixRelative(canonicalRoot, targetPath),
        exists: false,
      }
    } catch (error) {
      if (error instanceof ToolRunError) throw error
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') throw new ToolRunError('无法验证目标路径的父目录。')
      const parent = dirname(current)
      if (parent === current) throw new ToolRunError('无法解析目标路径。')
      trailing.unshift(relative(parent, current))
      current = parent
    }
  }
}

export class WorkspaceIgnore {
  readonly #root: string
  readonly #respectGitignore: boolean
  readonly #includeHidden: boolean
  readonly #layers = new Map<string, Ignore | null>()

  constructor(canonicalRoot: string, options: { respectGitignore: boolean; includeHidden: boolean }) {
    this.#root = canonicalRoot
    this.#respectGitignore = options.respectGitignore
    this.#includeHidden = options.includeHidden
  }

  async #loadLayer(dirRelPosix: string): Promise<Ignore | null> {
    if (!this.#respectGitignore) return null
    if (this.#layers.has(dirRelPosix)) return this.#layers.get(dirRelPosix) ?? null
    const file = dirRelPosix ? join(this.#root, ...dirRelPosix.split('/'), '.gitignore') : join(this.#root, '.gitignore')
    let matcher: Ignore | null = null
    try {
      const stat = await lstat(file)
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= maxGitignoreBytes) {
        const text = await readFile(file, 'utf8')
        const instance = ignore({ ignorecase: caseInsensitive })
        instance.add(text)
        matcher = instance
      }
    } catch {
      // Directory has no readable .gitignore file.
    }
    this.#layers.set(dirRelPosix, matcher)
    return matcher
  }

  /**
   * Checks whether a workspace-relative POSIX path (file or directory) should be ignored.
   * Mirrors Git's nested .gitignore inheritance while pruning default noise directories.
   */
  async isIgnored(relPosix: string, isDirectory: boolean): Promise<boolean> {
    const clean = relPosix.replace(/^\/+|\/+$/g, '')
    if (!clean || clean === '.') return false
    const segments = clean.split('/')
    const name = segments[segments.length - 1]

    if (name === '.git') return true
    if (!this.#includeHidden && segments.some((part) => part.startsWith('.') && part !== '.')) {
      return true
    }
    if (this.#respectGitignore) {
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i]
        const segmentIsDir = isDirectory || i < segments.length - 1
        if (segmentIsDir && defaultIgnoredDirs.has(segment)) return true
      }
    }

    if (!this.#respectGitignore) return false

    // Check ancestor directories first; once an ancestor directory is ignored, descendants stay ignored.
    for (let i = 0; i < segments.length - 1; i++) {
      const ancestorPath = segments.slice(0, i + 1).join('/')
      if (await this.#matchesGitignore(ancestorPath, true)) return true
    }
    return this.#matchesGitignore(clean, isDirectory)
  }

  async #matchesGitignore(relPosix: string, isDirectory: boolean): Promise<boolean> {
    const segments = relPosix.split('/')
    let ignored = false
    for (let depth = 0; depth < segments.length; depth++) {
      const dirRel = segments.slice(0, depth).join('/')
      const matcher = await this.#loadLayer(dirRel)
      if (!matcher) continue
      const subPath = segments.slice(depth).join('/')
      const probe = isDirectory ? subPath + '/' : subPath
      const outcome = matcher.test(probe)
      if (outcome.ignored) ignored = true
      else if (outcome.unignored) ignored = false
    }
    return ignored
  }
}

export function fastGlobBaseIgnores(respectGitignore: boolean): string[] {
  const dirs = respectGitignore ? [...defaultIgnoredDirs] : ['.git']
  return dirs.map((dir) => '**/' + dir + '/**')
}

export async function readUtf8File(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new ToolRunError('目标路径不是普通文件。')
    if (stat.size > maxBytes) {
      throw new ToolRunError(`文件体积超过上限（${Math.round(maxBytes / 1024)} KB），请缩小读取范围或使用其他方式处理。`)
    }
    const buffer = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, offset, stat.size - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const slice = buffer.subarray(0, offset)
    if (slice.includes(0)) throw new ToolRunError('该文件似乎是二进制文件，无法按文本读取。')
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(slice)
    } catch {
      throw new ToolRunError('该文件不是有效的 UTF-8 文本文件。')
    }
  } finally {
    await handle.close()
  }
}

export function detectLineEnding(text: string): '\r\n' | '\n' {
  const crlf = text.indexOf('\r\n')
  if (crlf < 0) return '\n'
  const lf = text.indexOf('\n')
  return lf === crlf + 1 ? '\r\n' : '\n'
}

export function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

export function restoreLineEnding(text: string, eol: '\r\n' | '\n'): string {
  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text
}

export function formatUnifiedDiff(relativePath: string, before: string, after: string): { diff: string; truncated: boolean } {
  const patch = createTwoFilesPatch(
    'a/' + relativePath,
    'b/' + relativePath,
    normalizeLf(before),
    normalizeLf(after),
    '',
    '',
    { context: 3 },
  )
  const chars = Array.from(patch)
  if (chars.length <= maxDiffChars) return { diff: patch, truncated: false }
  return {
    diff: chars.slice(0, maxDiffChars).join('') + '\n... (diff truncated)',
    truncated: true,
  }
}
