import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import fg from 'fast-glob'
import { ToolRunError, type ToolRegistry } from './tool-registry.ts'
import {
  detectLineEnding,
  fastGlobBaseIgnores,
  formatUnifiedDiff,
  maxReadBytes,
  maxSearchFileBytes,
  normalizeLf,
  readUtf8File,
  resolveWorkspacePath,
  restoreLineEnding,
  toPosixRelative,
  WorkspaceIgnore,
} from './workspace-fs.ts'

import {
  defaultPdfPageLimit,
  maxPdfOperations,
  maxPdfPageLimit,
  modifyPdfDocument,
  readPdfDocument,
  type PdfEditOperation,
} from './workspace-pdf.ts'

export const workspaceReadToolNames = [
  'project_tree',
  'find_files',
  'search_files',
  'read_file',
  'read_pdf',
] as const

export const workspaceWriteToolNames = [
  'edit_file',
  'write_file',
  'create_directory',
  'edit_pdf',
] as const

export const workspaceToolNames = new Set<string>([
  ...workspaceReadToolNames,
  ...workspaceWriteToolNames,
])

const textField = (description: string, minLength = 1) => ({ type: 'string' as const, description, minLength })
const integerField = (description: string, bounds?: { minimum?: number; maximum?: number }) => ({
  type: 'integer' as const,
  description,
  ...(bounds?.minimum !== undefined ? { minimum: bounds.minimum } : {}),
  ...(bounds?.maximum !== undefined ? { maximum: bounds.maximum } : {}),
})
const booleanField = (description: string) => ({ type: 'boolean' as const, description })

const maxReadOutputChars = 48_000
const maxMatchLineChars = 400
const maxSearchCandidateFiles = 5000
const maxSearchContextLines = 10

function parseIntInRange(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
  options: { clampMax?: boolean } = {},
): number {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min) {
    throw new ToolRunError(`${label}须为 ${min} 至 ${max} 之间的整数。`)
  }
  if (value > max) {
    if (options.clampMax) return max
    throw new ToolRunError(`${label}须为 ${min} 至 ${max} 之间的整数。`)
  }
  return value
}

function formatRegExpError(error: unknown): string {
  const raw = error instanceof Error ? error.message.trim() : ''
  const detail = raw.replace(/^Invalid regular expression:\s*\/.*\/[a-z]*:\s*/i, '').trim()
  return detail
    ? `正则表达式无效（${detail}），请检查语法或关闭 regex 改为普通文本搜索。`
    : '正则表达式无效，请检查语法。'
}

function truncateLine(line: string, limit: number): string {
  const chars = Array.from(line)
  return chars.length <= limit ? line : chars.slice(0, limit).join('') + '…'
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeFileGlob(pattern: string): string {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized) throw new ToolRunError('文件匹配模式不能为空。')
  return normalized
}

async function renderProjectTree(
  canonicalRoot: string,
  startDir: string,
  maxDepth: number,
  maxEntries: number,
  matcher: WorkspaceIgnore,
  signal: AbortSignal,
): Promise<{ tree: string; shownEntries: number; truncated: boolean }> {
  const rootLabel = toPosixRelative(canonicalRoot, startDir)
  const lines: string[] = [rootLabel === '.' ? './' : rootLabel + '/']
  let shownEntries = 0
  let truncated = false

  async function listVisibleChildren(dirPath: string) {
    signal.throwIfAborted()
    const entries = await readdir(dirPath, { withFileTypes: true })
    const visible: { name: string; fullPath: string; isDirectory: boolean }[] = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const isDirectory = entry.isDirectory()
      if (!isDirectory && !entry.isFile()) continue
      const fullPath = join(dirPath, entry.name)
      const relPosix = toPosixRelative(canonicalRoot, fullPath)
      if (await matcher.isIgnored(relPosix, isDirectory)) continue
      visible.push({ name: entry.name, fullPath, isDirectory })
    }
    visible.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return visible
  }

  async function walk(dirPath: string, prefix: string, depth: number): Promise<void> {
    if (truncated) return
    const children = await listVisibleChildren(dirPath)
    for (let index = 0; index < children.length; index++) {
      signal.throwIfAborted()
      if (shownEntries >= maxEntries) {
        truncated = true
        lines.push(prefix + '└── ... (已达条目上限)')
        return
      }
      const child = children[index]
      const isLast = index === children.length - 1
      const branch = isLast ? '└── ' : '├── '
      const nextPrefix = prefix + (isLast ? '    ' : '│   ')
      shownEntries++
      if (child.isDirectory) {
        if (depth >= maxDepth) {
          let hasChildren = false
          try {
            hasChildren = (await listVisibleChildren(child.fullPath)).length > 0
          } catch {
            hasChildren = false
          }
          lines.push(prefix + branch + child.name + '/' + (hasChildren ? ' (...)' : ''))
        } else {
          lines.push(prefix + branch + child.name + '/')
          await walk(child.fullPath, nextPrefix, depth + 1)
          if (truncated) return
        }
      } else {
        lines.push(prefix + branch + child.name)
      }
    }
  }

  await walk(startDir, '', 1)
  return { tree: lines.join('\n'), shownEntries, truncated }
}

async function listFilteredFiles(
  canonicalRoot: string,
  baseDir: string,
  pattern: string,
  options: { includeHidden: boolean; respectGitignore: boolean; limit: number },
  signal: AbortSignal,
): Promise<{ files: string[]; truncated: boolean }> {
  signal.throwIfAborted()
  const matcher = new WorkspaceIgnore(canonicalRoot, {
    respectGitignore: options.respectGitignore,
    includeHidden: options.includeHidden,
  })
  const raw = await fg(pattern, {
    cwd: baseDir,
    onlyFiles: true,
    followSymbolicLinks: false,
    dot: options.includeHidden,
    ignore: fastGlobBaseIgnores(options.respectGitignore),
    suppressErrors: true,
    unique: true,
  })
  signal.throwIfAborted()
  raw.sort((a, b) => a.localeCompare(b))
  const files: string[] = []
  let truncated = false
  for (const entry of raw) {
    signal.throwIfAborted()
    const abs = join(baseDir, entry)
    const relPosix = toPosixRelative(canonicalRoot, abs)
    if (await matcher.isIgnored(relPosix, false)) continue
    if (files.length >= options.limit) {
      truncated = true
      break
    }
    files.push(relPosix)
  }
  return { files, truncated }
}

export function registerWorkspaceTools(tools: ToolRegistry): void {
  tools.register({
    definition: {
      name: 'project_tree',
      description: '梳理当前工作区或子目录的文件树结构，默认遵循 .gitignore 并过滤常见构建与依赖目录。',
      parameters: {
        type: 'object',
        properties: {
          path: textField('相对工作区的子目录路径，默认根目录'),
          maxDepth: integerField('最大展开深度，范围 1 至 8，默认 3', { minimum: 1, maximum: 8 }),
          maxEntries: integerField('最多返回的条目数，范围 1 至 1000，默认 200', { minimum: 1, maximum: 1000 }),
          includeHidden: booleanField('是否包含隐藏文件与目录（.git 始终忽略），默认 false'),
          respectGitignore: booleanField('是否遵循 .gitignore 与默认忽略目录，默认 true'),
        },
        required: [],
        additionalProperties: false,
      },
    },
    label: '梳理项目目录结构',
    permission: 'allow',
    async run(args, { workspacePath, signal }) {
      const maxDepth = parseIntInRange(args.maxDepth, 3, 1, 8, 'maxDepth', { clampMax: true })
      const maxEntries = parseIntInRange(args.maxEntries, 200, 1, 1000, 'maxEntries', { clampMax: true })
      const includeHidden = args.includeHidden === 'true'
      const respectGitignore = args.respectGitignore !== 'false'
      const resolved = await resolveWorkspacePath(workspacePath, args.path ?? '.')
      if (!(await lstat(resolved.targetPath)).isDirectory()) {
        throw new ToolRunError('指定路径不是目录，请传入目录路径。')
      }
      const matcher = new WorkspaceIgnore(resolved.canonicalRoot, { respectGitignore, includeHidden })
      const rendered = await renderProjectTree(
        resolved.canonicalRoot,
        resolved.targetPath,
        maxDepth,
        maxEntries,
        matcher,
        signal,
      )
      return {
        root: resolved.relativePath,
        maxDepth,
        maxEntries,
        ...rendered,
      }
    },
  })

  tools.register({
    definition: {
      name: 'find_files',
      description: '按 glob 模式搜索工作区文件路径（如 **/*.ts、src/**/*.test.ts），默认遵循 .gitignore。',
      parameters: {
        type: 'object',
        properties: {
          pattern: textField('glob 匹配模式，如 **/*.ts、**/package.json'),
          path: textField('搜索起点子目录，默认工作区根目录'),
          includeHidden: booleanField('是否包含隐藏文件，默认 false'),
          respectGitignore: booleanField('是否遵循 .gitignore 与默认忽略目录，默认 true'),
          maxResults: integerField('最多返回路径数，范围 1 至 500，默认 100', { minimum: 1, maximum: 500 }),
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
    label: '搜索工作区文件',
    permission: 'allow',
    async run(args, { workspacePath, signal }) {
      const pattern = normalizeFileGlob(args.pattern)
      const maxResults = parseIntInRange(args.maxResults, 100, 1, 500, 'maxResults', { clampMax: true })
      const includeHidden = args.includeHidden === 'true'
      const respectGitignore = args.respectGitignore !== 'false'
      const resolved = await resolveWorkspacePath(workspacePath, args.path ?? '.')
      if (!(await lstat(resolved.targetPath)).isDirectory()) {
        throw new ToolRunError('搜索起点必须是目录。')
      }
      const { files, truncated } = await listFilteredFiles(
        resolved.canonicalRoot,
        resolved.targetPath,
        pattern,
        { includeHidden, respectGitignore, limit: maxResults },
        signal,
      )
      return {
        basePath: resolved.relativePath,
        pattern,
        files,
        count: files.length,
        truncated,
      }
    },
  })

  tools.register({
    definition: {
      name: 'search_files',
      description: '在工作区文本文件中搜索关键词或正则表达式，返回文件路径、行号与匹配内容。',
      parameters: {
        type: 'object',
        properties: {
          query: textField('搜索文本或正则表达式'),
          path: textField('限定搜索的子目录或单个文件，默认工作区根目录'),
          filePattern: textField('限定文件名的 glob 模式，如 *.ts、src/**/*.md'),
          regex: booleanField('是否按正则表达式匹配 query，默认 false'),
          caseSensitive: booleanField('是否区分大小写，默认 false'),
          contextLines: integerField(`每处匹配前后附带的上下文行数，范围 0 至 ${maxSearchContextLines}，默认 0`, { minimum: 0, maximum: maxSearchContextLines }),
          includeHidden: booleanField('是否搜索隐藏文件，默认 false'),
          respectGitignore: booleanField('是否遵循 .gitignore 与默认忽略目录，默认 true'),
          maxMatches: integerField('最多返回匹配条数，范围 1 至 200，默认 50', { minimum: 1, maximum: 200 }),
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    label: '搜索工作区文件内容',
    permission: 'allow',
    async run(args, { workspacePath, signal }) {
      const isRegex = args.regex === 'true'
      const caseSensitive = args.caseSensitive === 'true'
      const contextLines = parseIntInRange(args.contextLines, 0, 0, maxSearchContextLines, 'contextLines', { clampMax: true })
      const maxMatches = parseIntInRange(args.maxMatches, 50, 1, 200, 'maxMatches', { clampMax: true })
      const includeHidden = args.includeHidden === 'true'
      const respectGitignore = args.respectGitignore !== 'false'

      let matcher: RegExp
      try {
        matcher = new RegExp(isRegex ? args.query : escapeRegExp(args.query), caseSensitive ? 'u' : 'iu')
      } catch (error) {
        throw new ToolRunError(formatRegExpError(error))
      }

      const resolved = await resolveWorkspacePath(workspacePath, args.path ?? '.')
      const stat = await lstat(resolved.targetPath)
      let candidateFiles: string[]
      let truncatedByScan = false

      if (stat.isFile()) {
        candidateFiles = [resolved.relativePath]
      } else if (stat.isDirectory()) {
        const rawGlob = args.filePattern ? normalizeFileGlob(args.filePattern) : '**/*'
        const globPattern = args.filePattern && !rawGlob.includes('/') ? '**/' + rawGlob : rawGlob
        const listed = await listFilteredFiles(
          resolved.canonicalRoot,
          resolved.targetPath,
          globPattern,
          { includeHidden, respectGitignore, limit: maxSearchCandidateFiles },
          signal,
        )
        candidateFiles = listed.files
        truncatedByScan = listed.truncated
      } else {
        throw new ToolRunError('搜索目标必须是文件或目录。')
      }

      const matches: {
        file: string
        line: number
        text: string
        before?: string[]
        after?: string[]
      }[] = []
      let searchedFiles = 0
      let truncated = false

      for (const relPath of candidateFiles) {
        signal.throwIfAborted()
        let content: string
        try {
          content = await readUtf8File(join(resolved.canonicalRoot, ...relPath.split('/')), maxSearchFileBytes)
        } catch {
          continue
        }
        searchedFiles++
        const lines = normalizeLf(content).split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (!matcher.test(lines[i])) continue
          if (matches.length >= maxMatches) {
            truncated = true
            break
          }
          const entry: (typeof matches)[number] = {
            file: relPath,
            line: i + 1,
            text: truncateLine(lines[i], maxMatchLineChars),
          }
          if (contextLines > 0) {
            const beforeStart = Math.max(0, i - contextLines)
            const afterEnd = Math.min(lines.length, i + 1 + contextLines)
            if (beforeStart < i) entry.before = lines.slice(beforeStart, i).map((line) => truncateLine(line, maxMatchLineChars))
            if (i + 1 < afterEnd) entry.after = lines.slice(i + 1, afterEnd).map((line) => truncateLine(line, maxMatchLineChars))
          }
          matches.push(entry)
        }
        if (truncated) break
      }

      return {
        query: args.query,
        basePath: resolved.relativePath,
        ...(contextLines > 0 ? { contextLines } : {}),
        matches,
        matchCount: matches.length,
        searchedFiles,
        truncated: truncated || truncatedByScan,
      }
    },
  })

  tools.register({
    definition: {
      name: 'read_file',
      description: '按行范围读取工作区内的文本文件，附带行号，超出范围时可用 nextStartLine 续读。',
      parameters: {
        type: 'object',
        properties: {
          path: textField('相对工作区或工作区内的文件路径'),
          startLine: integerField('起始行号（从 1 开始），默认 1', { minimum: 1 }),
          limit: integerField('最多读取行数，范围 1 至 1000，默认 200', { minimum: 1, maximum: 1000 }),
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    label: '读取工作区文件',
    permission: 'allow',
    async run(args, { workspacePath, signal }) {
      const startLine = parseIntInRange(args.startLine, 1, 1, 10_000_000, 'startLine')
      const limit = parseIntInRange(args.limit, 200, 1, 1000, 'limit', { clampMax: true })
      const resolved = await resolveWorkspacePath(workspacePath, args.path)
      if (resolved.targetPath.toLowerCase().endsWith('.pdf')) {
        throw new ToolRunError('该文件是 PDF 文档，请使用 read_pdf 工具读取其文本内容、元数据与表单字段。')
      }
      const raw = await readUtf8File(resolved.targetPath, maxReadBytes)
      signal.throwIfAborted()

      const normalized = normalizeLf(raw)
      const lines = normalized === '' ? [] : normalized.split('\n')
      const totalLines = lines.length
      if (totalLines === 0) {
        return { path: resolved.relativePath, startLine: 1, endLine: 0, totalLines: 0, content: '', hasMore: false }
      }
      if (startLine > totalLines) {
        throw new ToolRunError(`起始行号 ${startLine} 超出文件总行数 ${totalLines}。`)
      }

      const selected: string[] = []
      let usedChars = 0
      let endLine = startLine - 1
      const maxIndex = Math.min(totalLines, startLine - 1 + limit)

      for (let i = startLine - 1; i < maxIndex; i++) {
        const formatted = `${i + 1}: ${lines[i]}`
        if (selected.length > 0 && usedChars + formatted.length + 1 > maxReadOutputChars) break
        if (selected.length === 0 && formatted.length > maxReadOutputChars) {
          selected.push(Array.from(formatted).slice(0, maxReadOutputChars).join('') + '… (单行过长已截断)')
          endLine = i + 1
          break
        }
        selected.push(formatted)
        usedChars += formatted.length + 1
        endLine = i + 1
      }

      const hasMore = endLine < totalLines
      return {
        path: resolved.relativePath,
        startLine,
        endLine,
        totalLines,
        content: selected.join('\n'),
        hasMore,
        ...(hasMore ? { nextStartLine: endLine + 1 } : {}),
      }
    },
  })

  tools.register({
    definition: {
      name: 'edit_file',
      description: '通过精确文本替换修改已有工作区文件，保留原文件换行风格并返回 unified diff。默认要求 oldText 唯一匹配。',
      parameters: {
        type: 'object',
        properties: {
          path: textField('要修改的文件路径'),
          oldText: textField('文件中待替换的原始文本片段', 0),
          newText: textField('替换后的新文本，可为空字符串表示删除', 0),
          replaceAll: booleanField('是否替换所有匹配处，默认 false'),
        },
        required: ['path', 'oldText', 'newText'],
        additionalProperties: false,
      },
    },
    label: '修改工作区文件',
    permission: 'ask',
    async run(args, { workspacePath, signal }) {
      const oldRaw = args.oldText
      const newRaw = args.newText
      const replaceAll = args.replaceAll === 'true'
      if (!oldRaw.length) throw new ToolRunError('oldText 不能为空。')

      const resolved = await resolveWorkspacePath(workspacePath, args.path, { rejectSymlinkTarget: true })
      const original = await readUtf8File(resolved.targetPath, maxReadBytes)
      signal.throwIfAborted()

      const eol = detectLineEnding(original)
      const before = normalizeLf(original)
      const needle = normalizeLf(oldRaw)
      const replacement = normalizeLf(newRaw)
      if (needle === replacement) throw new ToolRunError('oldText 与 newText 相同，未产生任何改动。')

      let occurrences = 0
      let cursor = 0
      for (;;) {
        const idx = before.indexOf(needle, cursor)
        if (idx < 0) break
        occurrences++
        cursor = idx + needle.length
      }

      if (occurrences === 0) {
        throw new ToolRunError('文件中找不到与 oldText 完全匹配的片段，请先用 read_file 核对内容。')
      }
      if (!replaceAll && occurrences > 1) {
        throw new ToolRunError(`oldText 在文件中匹配了 ${occurrences} 次，请补充更多上下文使其唯一，或设置 replaceAll 为 true。`)
      }

      const after = replaceAll
        ? before.split(needle).join(replacement)
        : (() => {
          const idx = before.indexOf(needle)
          return before.slice(0, idx) + replacement + before.slice(idx + needle.length)
        })()

      signal.throwIfAborted()
      await writeFile(resolved.targetPath, restoreLineEnding(after, eol), 'utf8')
      const { diff, truncated } = formatUnifiedDiff(resolved.relativePath, before, after)
      return {
        path: resolved.relativePath,
        replacements: replaceAll ? occurrences : 1,
        diff,
        ...(truncated ? { diffTruncated: true } : {}),
      }
    },
  })

  tools.register({
    definition: {
      name: 'write_file',
      description: '在工作区内创建新文件或覆写已有文本文件，默认自动创建缺失的父目录。',
      parameters: {
        type: 'object',
        properties: {
          path: textField('目标文件路径'),
          content: textField('要写入的完整文本内容', 0),
          createDirs: booleanField('父目录不存在时是否自动创建，默认 true'),
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
    label: '写入工作区文件',
    permission: 'ask',
    async run(args, { workspacePath, signal }) {
      const createDirs = args.createDirs !== 'false'
      const resolved = await resolveWorkspacePath(workspacePath, args.path, {
        allowMissing: true,
        rejectSymlinkTarget: true,
      })
      signal.throwIfAborted()

      let previous: string | null = null
      if (resolved.exists) {
        const stat = await lstat(resolved.targetPath)
        if (stat.isDirectory()) throw new ToolRunError('目标路径是目录，无法作为文件写入。')
        try {
          previous = await readUtf8File(resolved.targetPath, maxReadBytes)
        } catch {
          previous = null
        }
      } else {
        const parent = dirname(resolved.targetPath)
        if (createDirs) {
          await mkdir(parent, { recursive: true })
        } else {
          try {
            if (!(await lstat(parent)).isDirectory()) throw new ToolRunError('父目录不存在。')
          } catch (error) {
            if (error instanceof ToolRunError) throw error
            throw new ToolRunError('父目录不存在，请先创建或允许 createDirs。')
          }
        }
      }

      signal.throwIfAborted()
      await writeFile(resolved.targetPath, args.content, 'utf8')
      const bytes = Buffer.byteLength(args.content, 'utf8')
      const lines = args.content === '' ? 0 : normalizeLf(args.content).split('\n').length
      const diffResult = previous !== null ? formatUnifiedDiff(resolved.relativePath, previous, args.content) : null
      return {
        path: resolved.relativePath,
        created: !resolved.exists,
        bytes,
        lines,
        ...(diffResult ? { diff: diffResult.diff, ...(diffResult.truncated ? { diffTruncated: true } : {}) } : {}),
      }
    },
  })

  tools.register({
    definition: {
      name: 'create_directory',
      description: '在工作区内创建文件夹，默认递归创建父目录。',
      parameters: {
        type: 'object',
        properties: {
          path: textField('文件夹路径'),
          recursive: booleanField('是否递归创建父目录，默认 true'),
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    label: '创建工作区文件夹',
    permission: 'ask',
    async run(args, { workspacePath, signal }) {
      const recursive = args.recursive !== 'false'
      const resolved = await resolveWorkspacePath(workspacePath, args.path, {
        allowMissing: true,
        rejectSymlinkTarget: true,
      })
      signal.throwIfAborted()

      if (resolved.exists) {
        const stat = await lstat(resolved.targetPath)
        if (!stat.isDirectory()) {
          throw new ToolRunError('目标路径已存在且是文件，无法创建同名文件夹。')
        }
        return {
          path: resolved.relativePath,
          created: false,
          alreadyExists: true,
        }
      }

      const parent = dirname(resolved.targetPath)
      if (!recursive) {
        try {
          if (!(await lstat(parent)).isDirectory()) {
            throw new ToolRunError('父目录不存在，请先创建或开启 recursive。')
          }
        } catch (error) {
          if (error instanceof ToolRunError) throw error
          throw new ToolRunError('父目录不存在，请先创建或开启 recursive。')
        }
      }

      signal.throwIfAborted()
      await mkdir(resolved.targetPath, { recursive })
      return {
        path: resolved.relativePath,
        created: true,
        alreadyExists: false,
      }
    },
  })

  tools.register({
    definition: {
      name: 'read_pdf',
      description: '按页读取工作区 PDF 文本、元数据与表单字段，支持 nextStartPage 续读。',
      parameters: {
        type: 'object',
        properties: {
          path: textField('PDF 路径'),
          startPage: integerField('起始页码（从 1 开始），默认 1', { minimum: 1 }),
          endPage: integerField('结束页码（含，可选）', { minimum: 1 }),
          limit: integerField(`最多读取页数（1-${maxPdfPageLimit}），默认 ${defaultPdfPageLimit}`, {
            minimum: 1,
            maximum: maxPdfPageLimit,
          }),
          includeFormFields: booleanField('是否读取表单字段，默认 true'),
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    label: '读取工作区 PDF',
    permission: 'allow',
    async run(args, { workspacePath, signal }) {
      const startPage = parseIntInRange(args.startPage, 1, 1, 100_000, 'startPage')
      const endPage = args.endPage !== undefined
        ? parseIntInRange(args.endPage, startPage, 1, 100_000, 'endPage')
        : undefined
      if (endPage !== undefined && endPage < startPage) {
        throw new ToolRunError(`结束页码 ${endPage} 不能小于起始页码 ${startPage}。`)
      }
      const limit = parseIntInRange(args.limit, defaultPdfPageLimit, 1, maxPdfPageLimit, 'limit', { clampMax: true })
      const includeFormFields = args.includeFormFields !== 'false'

      const resolved = await resolveWorkspacePath(workspacePath, args.path)
      const result = await readPdfDocument(resolved.targetPath, {
        startPage,
        endPage,
        limit,
        includeFormFields,
        signal,
      })
      return {
        path: resolved.relativePath,
        pageCount: result.pageCount,
        startPage: result.startPage,
        endPage: result.endPage,
        size: result.size,
        metadata: result.metadata,
        pages: result.pages,
        ...(result.formFields ? { formFields: result.formFields } : {}),
        hasMore: result.hasMore,
        ...(result.nextStartPage !== undefined ? { nextStartPage: result.nextStartPage } : {}),
      }
    },
  })

  tools.register({
    definition: {
      name: 'edit_pdf',
      description: '修改或新建工作区 PDF（自动支持中文字体）。',
      parameters: {
        type: 'object',
        properties: {
          path: textField('源 PDF 路径'),
          outputPath: textField('另存路径，省略则覆写 path'),
          createIfMissing: booleanField('不存在时是否新建空白 PDF，默认 false'),
          createDirs: booleanField('是否自动创建父目录，默认 true'),
          fontPath: textField('可选工作区 .ttf/.otf 字体路径'),
          operations: {
            type: 'array',
            description: '操作数组，每项含 type：set_metadata/add_text/replace_text/add_watermark/draw_rect/add_page/delete_pages/reorder_pages/rotate_pages/merge_pdf/fill_form',
            minItems: 1,
            maxItems: maxPdfOperations,
            items: {
              type: 'object',
              properties: {
                type: { type: 'string' },
              },
              required: ['type'],
              additionalProperties: true,
            },
          },
        },
        required: ['path', 'operations'],
        additionalProperties: false,
      },
    },
    label: '修改工作区 PDF',
    permission: 'ask',
    async run(args, { workspacePath, signal }) {
      let operations: PdfEditOperation[]
      try {
        const parsed: unknown = JSON.parse(args.operations)
        if (!Array.isArray(parsed)) throw new Error('not array')
        operations = parsed as PdfEditOperation[]
      } catch {
        throw new ToolRunError('operations 参数必须是有效的操作数组。')
      }
      return modifyPdfDocument({
        workspacePath,
        path: args.path,
        outputPath: args.outputPath,
        createIfMissing: args.createIfMissing === 'true',
        createDirs: args.createDirs !== 'false',
        fontPath: args.fontPath,
        operations,
        signal,
      })
    },
  })
}
