export interface WorkspaceTreeEntry {
  name: string
  /** Workspace-relative POSIX path, e.g. 'src/desktop/renderer/index.ts' */
  path: string
  kind: 'file' | 'directory'
}

export interface WorkspaceDirectoryResult {
  rootPath: string
  dirPath: string
  entries: WorkspaceTreeEntry[]
  truncated: boolean
  error: string | null
}

export interface WorkspaceFilesScope {
  sessionId: string | null
  projectId: string | null
  workspacePath?: string | null
}

export interface ListWorkspaceFilesRequest extends WorkspaceFilesScope {
  dirPath?: string
  showAll?: boolean
}

export interface ReadWorkspaceFileRequest extends WorkspaceFilesScope {
  filePath: string
}

export interface CreateWorkspaceDirectoryRequest extends WorkspaceFilesScope {
  dirPath: string
  recursive?: boolean
}

export interface CreateWorkspaceDirectoryResult {
  path: string | null
  created: boolean
  alreadyExists: boolean
  error: string | null
}

export interface PdfPreviewMetadata {
  title?: string
  author?: string
  subject?: string
  keywords?: string
  creator?: string
  producer?: string
  creationDate?: string
  modificationDate?: string
}

export interface PdfPreviewFormField {
  name: string
  type: 'text' | 'checkbox' | 'dropdown' | 'radio' | 'option_list' | 'other'
  value?: string | boolean | string[] | null
  options?: string[]
  readOnly: boolean
}

export interface PdfPreviewPage {
  pageNumber: number
  width: number
  height: number
  rotation: number
  text: string
  truncated?: boolean
}

export interface FilePreviewTarget {
  /** Workspace-relative POSIX path (or absolute path inside workspace) */
  path: string
  /** Optional 1-based start line (also used by future walkthrough/review nodes) */
  startLine?: number
  /** Optional 1-based inclusive end line */
  endLine?: number
}

export type FilePreviewContent =
  | {
      kind: 'text'
      path: string
      name: string
      extension: string
      size: number
      mtimeMs: number
      totalLines: number
      content: string
      truncated: boolean
    }
  | {
      kind: 'image'
      path: string
      name: string
      extension: string
      size: number
      mtimeMs: number
      mimeType: string
      dataUrl: string
    }
  | {
      kind: 'pdf'
      path: string
      name: string
      extension: string
      size: number
      mtimeMs: number
      pageCount: number
      metadata: PdfPreviewMetadata
      pages: PdfPreviewPage[]
      formFields?: PdfPreviewFormField[]
      truncated: boolean
    }
  | {
      kind: 'binary'
      path: string
      name: string
      extension: string
      size: number
      mtimeMs: number
      reason: string
    }

export interface FilePreviewResult {
  file: FilePreviewContent | null
  error: string | null
}

export type MessageSegment =
  | { kind: 'text'; text: string }
  | { kind: 'file'; label: string; inlineCode?: boolean; target: FilePreviewTarget }

const fileStepLabels = new Set(['读取文件', '修改文件', '写入文件', '创建文件', '读取 PDF', '修改 PDF', '创建 PDF'])

const knownFileExtensions = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env',
  'md', 'mdx', 'txt', 'rst', 'csv', 'tsv', 'log', 'pdf',
  'html', 'htm', 'xml', 'svg', 'css', 'scss', 'sass', 'less',
  'py', 'pyi', 'rb', 'php', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift',
  'c', 'cc', 'cpp', 'cxx', 'h', 'hh', 'hpp', 'cs', 'fs',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd',
  'sql', 'graphql', 'gql', 'prisma', 'proto', 'dockerfile', 'makefile',
  'vue', 'svelte', 'astro', 'lock', 'gitignore', 'gitattributes', 'editorconfig',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif',
])

const knownStandaloneNames = new Set([
  'dockerfile',
  'makefile',
  'license',
  'readme',
  'readme.md',
  'skill.md',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'cargo.toml',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'requirements.txt',
  '.gitignore',
  '.gitattributes',
  '.env',
  '.env.example',
  '.editorconfig',
  '.npmrc',
])

const excludedBareNames = new Set([
  'node.js',
  'next.js',
  'nuxt.js',
  'vue.js',
  'react.js',
  'three.js',
  'express.js',
  'electron.js',
  'd3.js',
  'chart.js',
])

const urlSchemePattern = /^[a-z][a-z0-9+.-]*:\/\//i
const disallowedSchemePattern = /^(?:https?|mailto|ftp|data|javascript|blob|about):/i

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function getExtension(filePath: string): string {
  const base = filePath.split('/').at(-1) ?? ''
  if (!base || base === '.' || base === '..') return ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

function normalizePathText(rawPath: string): string | null {
  let path = rawPath.trim()
  if (!path || /[\r\n\0]/.test(path)) return null

  if (/^file:\/\//i.test(path)) {
    try {
      const url = new URL(path)
      let pathname = decodeURIComponent(url.pathname)
      if (/^\/[a-zA-Z]:\//.test(pathname)) pathname = pathname.slice(1)
      path = pathname
    } catch {
      return null
    }
  } else if (disallowedSchemePattern.test(path) || urlSchemePattern.test(path)) {
    return null
  }

  path = path.replace(/\\/g, '/')
  if (path.startsWith('./') && path.length > 2) path = path.slice(2)
  if (path.endsWith('/') || path === '.' || path === '..') return null
  if (path.startsWith('#') || path.startsWith('?')) return null
  if (path.includes('://')) return null

  const segments = path.split('/').filter(Boolean)
  if (!segments.length) return null
  if (segments.some((part) => part === '..')) return null

  return path
}

export function isPlausibleFilePath(path: string, options: { requirePathOrKnown?: boolean; hasLineSuffix?: boolean } = {}): boolean {
  const base = path.split('/').at(-1) ?? ''
  if (!base || base.length > 255) return false
  if (/^[vV]?\d+(?:\.\d+)+$/.test(base)) return false

  const lowerBase = base.toLowerCase()
  const ext = getExtension(path)
  const hasSlash = path.includes('/')

  if (!hasSlash && excludedBareNames.has(lowerBase) && !options.hasLineSuffix) return false

  if (hasSlash) {
    if (ext && knownFileExtensions.has(ext)) return true
    if (knownStandaloneNames.has(lowerBase)) return true
    // Allow paths like src/foo/bar.custom if extension is short alphanumeric and not purely numeric
    if (ext && /^[a-z][a-z0-9]{0,7}$/.test(ext)) return true
    return false
  }

  if (knownStandaloneNames.has(lowerBase)) return true
  if (options.hasLineSuffix && ext && knownFileExtensions.has(ext)) return true
  if (!options.requirePathOrKnown && ext && knownFileExtensions.has(ext)) return true
  return false
}

export function parseFileReference(
  raw: string,
  options: { strict?: boolean; requirePathOrKnown?: boolean } = {},
): FilePreviewTarget | null {
  let text = raw.trim()
  if (!text || text.length > 1024 || /[\r\n\0]/.test(text)) return null

  let startLine: number | undefined
  let endLine: number | undefined
  let hasLineSuffix = false

  // 1) Tool step format: "src/foo.ts (L100+)" or "src/foo.ts (L10-L20)" or "src/foo.ts (L10-20)" or "docs/a.pdf (P5+)"
  const parenLineMatch = text.match(/^(.*?)\s+\(L(\d+)(?:\+|(?:-L?(\d+)))?\)$/)
  if (parenLineMatch) {
    text = parenLineMatch[1].trim()
    startLine = parsePositiveInt(parenLineMatch[2])
    endLine = parsePositiveInt(parenLineMatch[3])
    hasLineSuffix = startLine !== undefined
  } else {
    const parenPageMatch = text.match(/^(.*?)\s+\(P\d+\+\)$/)
    if (parenPageMatch) {
      text = parenPageMatch[1].trim()
    }
  }

  // 2) Hash line anchor: "src/foo.ts#L10-L20" or "src/foo.ts#L10"
  if (!hasLineSuffix) {
    const hashMatch = text.match(/^(.*?)#L(\d+)(?:-L?(\d+))?$/i)
    if (hashMatch) {
      text = hashMatch[1]
      startLine = parsePositiveInt(hashMatch[2])
      endLine = parsePositiveInt(hashMatch[3])
      hasLineSuffix = startLine !== undefined
    }
  }

  // 3) Colon line suffix: "src/foo.ts:10-20", "src/foo.ts:10:5", "src/foo.ts:10"
  // Careful not to strip Windows drive letter "E:"
  if (!hasLineSuffix) {
    const colonRangeMatch = text.match(/^((?:[a-zA-Z]:)?[^:]+):(\d+)(?:-(\d+)|:(\d+))?$/)
    if (colonRangeMatch) {
      text = colonRangeMatch[1]
      startLine = parsePositiveInt(colonRangeMatch[2])
      endLine = parsePositiveInt(colonRangeMatch[3])
      hasLineSuffix = startLine !== undefined
    }
  }

  const normalized = normalizePathText(text)
  if (!normalized) return null

  if (options.strict && !isPlausibleFilePath(normalized, {
    requirePathOrKnown: options.requirePathOrKnown,
    hasLineSuffix,
  })) {
    return null
  }

  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    const tmp = startLine
    startLine = endLine
    endLine = tmp
  }

  return {
    path: normalized,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  }
}

function parseStepLineRangeNote(note: string | undefined): { startLine: number; endLine?: number } | null {
  if (!note) return null
  const match = note.match(/^第\s*(\d+)(?:\s*-\s*(\d+))?\s*行$/)
  if (!match) return null
  const startLine = parsePositiveInt(match[1])
  if (startLine === undefined) return null
  const endLine = parsePositiveInt(match[2])
  return {
    startLine,
    ...(endLine !== undefined && endLine >= startLine ? { endLine } : {}),
  }
}

export function extractStepFileTarget(step: {
  label: string
  detail?: string
  note?: string
  fileTarget?: FilePreviewTarget
}): FilePreviewTarget | null {
  const noteRange = parseStepLineRangeNote(step.note)
  if (step.fileTarget) {
    const startLine = step.fileTarget.startLine ?? noteRange?.startLine
    const endLine = step.fileTarget.endLine ?? noteRange?.endLine
    return {
      path: step.fileTarget.path,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    }
  }
  if (!fileStepLabels.has(step.label) || !step.detail || step.detail.endsWith('…')) return null
  const parsed = parseFileReference(step.detail)
  if (!parsed) return null
  const startLine = noteRange?.startLine ?? parsed.startLine
  const endLine = noteRange?.endLine ?? parsed.endLine
  return {
    path: parsed.path,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  }
}

const trailingPunctuation = /[.,;:!?)\]}>。，、；：！？）】》"'”’]+$/

function pushText(segments: MessageSegment[], text: string): void {
  if (!text) return
  const prev = segments.at(-1)
  if (prev?.kind === 'text') prev.text += text
  else segments.push({ kind: 'text', text })
}

function tokenizeProse(text: string, segments: MessageSegment[]): void {
  // Match, in priority order:
  // 1) URLs (kept as plain text so file regex doesn't match path pieces inside URLs)
  // 2) Markdown links: [label](target)
  // 3) Inline code spans: `code`
  // 4) Bare file paths (containing / or \ or known root files or name.ext:line)
  const tokenPattern = /(https?:\/\/[^\s<>()]+)|(\[([^\]\r\n]+)\]\(([^)\r\n]+)\))|(`([^`\r\n]+)`)|((?<![\w@:/\\])(?:\.\/)?(?:[\p{L}\p{N}._-]+[\\/])+[\p{L}\p{N}._-]+(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?)?|(?<![\w@:/\\.])[\p{L}\p{N}_-]+\.[a-zA-Z0-9]{1,8}(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?)?)/gu

  let cursor = 0
  for (const match of text.matchAll(tokenPattern)) {
    const index = match.index ?? 0
    if (index > cursor) pushText(segments, text.slice(cursor, index))

    const [full, url, mdLink, mdLabel, mdTarget, inlineCode, codeInner, bare] = match

    if (url) {
      pushText(segments, full)
    } else if (mdLink) {
      const target = parseFileReference(mdTarget, { strict: true, requirePathOrKnown: false })
      if (target) {
        segments.push({ kind: 'file', label: mdLabel.trim() || target.path, target })
      } else {
        pushText(segments, full)
      }
    } else if (inlineCode) {
      const target = parseFileReference(codeInner, { strict: true, requirePathOrKnown: false })
      if (target) {
        segments.push({ kind: 'file', label: codeInner, inlineCode: true, target })
      } else {
        pushText(segments, full)
      }
    } else if (bare) {
      const trimmed = bare.replace(trailingPunctuation, '')
      const suffix = bare.slice(trimmed.length)
      const target = trimmed
        ? parseFileReference(trimmed, { strict: true, requirePathOrKnown: true })
        : null
      if (target) {
        segments.push({ kind: 'file', label: trimmed, target })
        if (suffix) pushText(segments, suffix)
      } else {
        pushText(segments, full)
      }
    } else {
      pushText(segments, full)
    }

    cursor = index + full.length
  }

  if (cursor < text.length) pushText(segments, text.slice(cursor))
}

/**
 * Splits a plain text segment (with Markdown links/code already parsed) into text
 * and clickable bare file-reference segments while skipping URLs.
 */
export function tokenizeBareFiles(text: string): MessageSegment[] {
  if (!text) return []
  const segments: MessageSegment[] = []
  const pattern = /(https?:\/\/[^\s<>()]+)|((?<![\w@:/\\])(?:\.\/)?(?:[\p{L}\p{N}._-]+[\\/])+[\p{L}\p{N}._-]+(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?)?|(?<![\w@:/\\.])[\p{L}\p{N}_-]+\.[a-zA-Z0-9]{1,8}(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?)?)/gu

  let cursor = 0
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > cursor) pushText(segments, text.slice(cursor, index))

    const [full, url, bare] = match
    if (url) {
      pushText(segments, full)
    } else if (bare) {
      const trimmed = bare.replace(trailingPunctuation, '')
      const suffix = bare.slice(trimmed.length)
      const target = trimmed
        ? parseFileReference(trimmed, { strict: true, requirePathOrKnown: true })
        : null
      if (target) {
        segments.push({ kind: 'file', label: trimmed, target })
        if (suffix) pushText(segments, suffix)
      } else {
        pushText(segments, full)
      }
    } else {
      pushText(segments, full)
    }

    cursor = index + full.length
  }

  if (cursor < text.length) pushText(segments, text.slice(cursor))
  return segments
}

/**
 * Splits a chat message into plain text and clickable file-reference segments.
 * Preserves fenced code blocks (```...```) untouched as plain text.
 */
export function tokenizeMessageWithFiles(text: string): MessageSegment[] {
  if (!text) return []
  const segments: MessageSegment[] = []
  const fencePattern = /```[\s\S]*?(?:```|$)/g
  let cursor = 0

  for (const match of text.matchAll(fencePattern)) {
    const index = match.index ?? 0
    if (index > cursor) tokenizeProse(text.slice(cursor, index), segments)
    pushText(segments, match[0])
    cursor = index + match[0].length
  }

  if (cursor < text.length) tokenizeProse(text.slice(cursor), segments)
  return segments
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatLineRange(startLine?: number, endLine?: number): string {
  if (startLine === undefined) return ''
  if (endLine !== undefined && endLine > startLine) return `L${startLine}–L${endLine}`
  return `L${startLine}`
}
