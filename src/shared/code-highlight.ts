export type HighlightTokenKind = 'plain' | 'comment' | 'string' | 'keyword' | 'number' | 'property'

export interface HighlightToken {
  kind: HighlightTokenKind
  text: string
}

type LanguageFamily = 'c-like' | 'hash' | 'json' | 'css' | 'markup' | 'markdown' | 'plain'

const cLikeKeywords = new Set([
  'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn',
  'for', 'from', 'func', 'function', 'if', 'impl', 'implements', 'import', 'in', 'instanceof',
  'interface', 'let', 'match', 'mut', 'namespace', 'new', 'null', 'of', 'package', 'private',
  'protected', 'pub', 'public', 'readonly', 'return', 'satisfies', 'static', 'struct', 'super',
  'switch', 'this', 'throw', 'trait', 'true', 'try', 'type', 'typeof', 'undefined', 'use',
  'var', 'void', 'while', 'yield',
])

const hashKeywords = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif',
  'else', 'except', 'export', 'false', 'False', 'fi', 'finally', 'for', 'from', 'global', 'if',
  'import', 'in', 'is', 'lambda', 'local', 'none', 'None', 'not', 'null', 'or', 'pass', 'raise',
  'return', 'then', 'true', 'True', 'try', 'while', 'with', 'yield',
])

function resolveLanguageFamily(extension: string): LanguageFamily {
  const ext = extension.trim().toLowerCase()
  switch (ext) {
    case 'ts': case 'tsx': case 'mts': case 'cts': case 'typescript':
    case 'js': case 'jsx': case 'mjs': case 'cjs': case 'javascript':
    case 'go': case 'golang': case 'rs': case 'rust': case 'java': case 'kt': case 'kts': case 'kotlin':
    case 'c': case 'cc': case 'cpp': case 'c++': case 'cxx': case 'h': case 'hpp':
    case 'cs': case 'csharp': case 'c#': case 'swift': case 'php': case 'scala': case 'sql':
      return 'c-like'
    case 'py': case 'pyi': case 'python': case 'rb': case 'ruby':
    case 'sh': case 'bash': case 'zsh': case 'shell':
    case 'ps1': case 'powershell': case 'pwsh':
    case 'yml': case 'yaml': case 'toml': case 'ini': case 'env':
      return 'hash'
    case 'json': case 'jsonc': case 'json5':
      return 'json'
    case 'css': case 'scss': case 'sass': case 'less':
      return 'css'
    case 'html': case 'htm': case 'xml': case 'svg': case 'vue': case 'svelte':
      return 'markup'
    case 'md': case 'mdx': case 'markdown':
      return 'markdown'
    default:
      return 'plain'
  }
}

function pushToken(tokens: HighlightToken[], kind: HighlightTokenKind, text: string): void {
  if (!text) return
  const last = tokens.at(-1)
  if (last?.kind === kind) last.text += text
  else tokens.push({ kind, text })
}

function tokenizeLineWithState(
  line: string,
  family: LanguageFamily,
  inBlockComment: boolean,
): { tokens: HighlightToken[]; inBlockComment: boolean } {
  const tokens: HighlightToken[] = []
  if (family === 'plain' || !line) {
    if (line) tokens.push({ kind: 'plain', text: line })
    return { tokens, inBlockComment }
  }

  if (family === 'markdown') {
    if (/^\s*#{1,6}\s/.test(line)) {
      return { tokens: [{ kind: 'keyword', text: line }], inBlockComment: false }
    }
    if (/^\s*```/.test(line)) {
      return { tokens: [{ kind: 'comment', text: line }], inBlockComment: false }
    }
    if (/^\s*>/.test(line)) {
      return { tokens: [{ kind: 'comment', text: line }], inBlockComment: false }
    }
    return { tokens: [{ kind: 'plain', text: line }], inBlockComment: false }
  }

  if (family === 'json') {
    const pattern = /("(?:\\.|[^"\\])*")(\s*:)?|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(\/\/.*$)/g
    let cursor = 0
    for (const match of line.matchAll(pattern)) {
      const idx = match.index ?? 0
      if (idx > cursor) pushToken(tokens, 'plain', line.slice(cursor, idx))
      const [full, str, colon, boolNull, num, comment] = match
      if (str !== undefined) {
        pushToken(tokens, colon ? 'property' : 'string', str)
        if (colon) pushToken(tokens, 'plain', colon)
      } else if (boolNull) {
        pushToken(tokens, 'keyword', full)
      } else if (num) {
        pushToken(tokens, 'number', full)
      } else if (comment) {
        pushToken(tokens, 'comment', full)
      }
      cursor = idx + full.length
    }
    if (cursor < line.length) pushToken(tokens, 'plain', line.slice(cursor))
    return { tokens, inBlockComment: false }
  }

  if (family === 'markup') {
    const pattern = /(<!--[\s\S]*?-->)|(<\/?[a-zA-Z][\w:-]*)|(\s[a-zA-Z_:][\w:.-]*(?==))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g
    let cursor = 0
    for (const match of line.matchAll(pattern)) {
      const idx = match.index ?? 0
      if (idx > cursor) pushToken(tokens, 'plain', line.slice(cursor, idx))
      const [full, comment, tag, attr, str] = match
      if (comment) pushToken(tokens, 'comment', full)
      else if (tag) pushToken(tokens, 'keyword', full)
      else if (attr) pushToken(tokens, 'property', full)
      else if (str) pushToken(tokens, 'string', full)
      cursor = idx + full.length
    }
    if (cursor < line.length) pushToken(tokens, 'plain', line.slice(cursor))
    return { tokens, inBlockComment: false }
  }

  // Stateful scan for c-like, css, hash languages
  let i = 0
  let block = inBlockComment
  const supportsSlashBlock = family === 'c-like' || family === 'css'
  const supportsSlashLine = family === 'c-like'
  const supportsHashLine = family === 'hash'
  const keywords = family === 'hash' ? hashKeywords : cLikeKeywords

  while (i < line.length) {
    if (block) {
      const end = line.indexOf('*/', i)
      if (end === -1) {
        pushToken(tokens, 'comment', line.slice(i))
        return { tokens, inBlockComment: true }
      }
      pushToken(tokens, 'comment', line.slice(i, end + 2))
      i = end + 2
      block = false
      continue
    }

    const ch = line[i]
    const next = line[i + 1]

    if (supportsSlashBlock && ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2)
      if (end === -1) {
        pushToken(tokens, 'comment', line.slice(i))
        return { tokens, inBlockComment: true }
      }
      pushToken(tokens, 'comment', line.slice(i, end + 2))
      i = end + 2
      continue
    }

    if (supportsSlashLine && ch === '/' && next === '/') {
      pushToken(tokens, 'comment', line.slice(i))
      break
    }

    if (supportsHashLine && ch === '#') {
      pushToken(tokens, 'comment', line.slice(i))
      break
    }

    if (ch === '"' || ch === "'" || (family === 'c-like' && ch === '`')) {
      let end = i + 1
      while (end < line.length) {
        if (line[end] === '\\') {
          end += 2
          continue
        }
        if (line[end] === ch) {
          end++
          break
        }
        end++
      }
      pushToken(tokens, 'string', line.slice(i, end))
      i = end
      continue
    }

    if (family === 'css') {
      const propMatch = line.slice(i).match(/^(--?[a-zA-Z][\w-]*|[a-zA-Z][\w-]*)(?=\s*:)/)
      if (propMatch && (i === 0 || /\s|\{/.test(line[i - 1]))) {
        pushToken(tokens, 'property', propMatch[0])
        i += propMatch[0].length
        continue
      }
      const colorMatch = line.slice(i).match(/^#[0-9a-fA-F]{3,8}\b/)
      if (colorMatch) {
        pushToken(tokens, 'number', colorMatch[0])
        i += colorMatch[0].length
        continue
      }
    }

    if (/[0-9]/.test(ch) && (i === 0 || !/[\w$]/.test(line[i - 1]))) {
      const numMatch = line.slice(i).match(/^(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)(?:px|rem|em|vh|vw|dvh|%|ms|s)?\b/)
      if (numMatch) {
        pushToken(tokens, 'number', numMatch[0])
        i += numMatch[0].length
        continue
      }
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      let end = i + 1
      while (end < line.length && /[\w$-]/.test(line[end]) && (family === 'css' || line[end] !== '-')) end++
      const word = line.slice(i, end)
      if (family !== 'css' && keywords.has(word)) {
        pushToken(tokens, 'keyword', word)
      } else if (family === 'css' && word.startsWith('@')) {
        pushToken(tokens, 'keyword', word)
      } else {
        pushToken(tokens, 'plain', word)
      }
      i = end
      continue
    }

    pushToken(tokens, 'plain', ch)
    i++
  }

  return { tokens, inBlockComment: block }
}

export function highlightCodeLines(lines: readonly string[], extension: string): HighlightToken[][] {
  const family = resolveLanguageFamily(extension)
  if (family === 'plain') {
    return lines.map((line) => (line ? [{ kind: 'plain', text: line }] : []))
  }
  const result: HighlightToken[][] = []
  let inBlockComment = false
  for (const line of lines) {
    const step = tokenizeLineWithState(line, family, inBlockComment)
    result.push(step.tokens)
    inBlockComment = step.inBlockComment
  }
  return result
}
