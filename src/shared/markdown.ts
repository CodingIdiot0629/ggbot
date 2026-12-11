import MarkdownIt, { type Token } from 'markdown-it'
import {
  parseFileReference,
  tokenizeBareFiles,
  type FilePreviewTarget,
} from './file-preview.ts'

export type TableAlign = 'left' | 'center' | 'right'

export type MarkdownInline =
  | { type: 'text'; text: string }
  | { type: 'code_inline'; code: string }
  | { type: 'file_link'; label: string; inlineCode?: boolean; target: FilePreviewTarget }
  | { type: 'link'; href: string; title?: string; children: MarkdownInline[] }
  | { type: 'strong'; children: MarkdownInline[] }
  | { type: 'em'; children: MarkdownInline[] }
  | { type: 'del'; children: MarkdownInline[] }
  | { type: 'break' }
  | { type: 'image'; src: string; alt: string; title?: string; safeDataUrl: boolean; safeHref?: string }

export interface MarkdownTableCell {
  align?: TableAlign
  children: MarkdownInline[]
}

export interface MarkdownListItem {
  checked?: boolean
  children: MarkdownBlock[]
}

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: MarkdownInline[] }
  | { type: 'paragraph'; children: MarkdownInline[] }
  | { type: 'blockquote'; children: MarkdownBlock[] }
  | { type: 'list'; ordered: boolean; start?: number; tight: boolean; items: MarkdownListItem[] }
  | { type: 'code_block'; language: string; code: string }
  | { type: 'table'; headers: MarkdownTableCell[]; rows: MarkdownTableCell[][] }
  | { type: 'hr' }

export interface ParseMarkdownOptions {
  /** Detect clickable workspace file paths in prose, inline code, and markdown links. Defaults to true. */
  detectFiles?: boolean
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
})

// Only auto-link explicit http(s) URLs so file names like README.md, app.rs, index.ts
// are not misclassified as domain names by linkify-it.
md.linkify.set({
  fuzzyLink: false,
  fuzzyIP: false,
  fuzzyEmail: false,
})

const safeRasterDataUrlPattern = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[a-zA-Z0-9+/=\s]+$/i

export function sanitizeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4096) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return parsed.toString()
    }
    return null
  } catch {
    return null
  }
}

function getStringAttr(token: Token, name: string): string {
  const value = token.attrGet(name)
  return value === null ? '' : String(value)
}

function parseHeadingLevel(tag: string): 1 | 2 | 3 | 4 | 5 | 6 {
  const level = Number(tag.slice(1))
  if (level >= 1 && level <= 6) return level as 1 | 2 | 3 | 4 | 5 | 6
  return 2
}

function parseCellAlign(token: Token): TableAlign | undefined {
  const style = getStringAttr(token, 'style')
  const match = style.match(/text-align\s*:\s*(left|center|right)/i)
  if (!match) return undefined
  return match[1].toLowerCase() as TableAlign
}

function extractInlinePlainText(tokens: readonly Token[]): string {
  let result = ''
  for (const token of tokens) {
    if (token.type === 'text' || token.type === 'code_inline' || token.type === 'html_inline') {
      result += token.content
    } else if (token.type === 'image') {
      result += token.children?.length ? extractInlinePlainText(token.children) : token.content
    } else if (token.type === 'softbreak' || token.type === 'hardbreak') {
      result += ' '
    }
  }
  return result
}

function pushTextNode(out: MarkdownInline[], text: string): void {
  if (!text) return
  const prev = out.at(-1)
  if (prev?.type === 'text') prev.text += text
  else out.push({ type: 'text', text })
}

function appendPlainWithFiles(out: MarkdownInline[], text: string, detectFiles: boolean): void {
  if (!text) return
  if (!detectFiles) {
    pushTextNode(out, text)
    return
  }
  const segments = tokenizeBareFiles(text)
  for (const segment of segments) {
    if (segment.kind === 'text') {
      pushTextNode(out, segment.text)
    } else {
      out.push({ type: 'file_link', label: segment.label, target: segment.target })
    }
  }
}

function findMatchingClose(tokens: readonly Token[], openIndex: number, openType: string, closeType: string): number {
  let depth = 0
  for (let i = openIndex; i < tokens.length; i++) {
    if (tokens[i].type === openType) depth++
    else if (tokens[i].type === closeType) {
      depth--
      if (depth === 0) return i
    }
  }
  return tokens.length
}

function parseInlineTokens(
  tokens: readonly Token[],
  detectFiles: boolean,
  insideLink = false,
): MarkdownInline[] {
  const out: MarkdownInline[] = []

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]

    switch (token.type) {
      case 'text':
      case 'html_inline': {
        appendPlainWithFiles(out, token.content, detectFiles && !insideLink)
        break
      }

      case 'code_inline': {
        if (detectFiles && !insideLink) {
          const target = parseFileReference(token.content, { strict: true, requirePathOrKnown: false })
          if (target) {
            out.push({ type: 'file_link', label: token.content, inlineCode: true, target })
            break
          }
        }
        out.push({ type: 'code_inline', code: token.content })
        break
      }

      case 'softbreak':
      case 'hardbreak': {
        out.push({ type: 'break' })
        break
      }

      case 'strong_open': {
        const closeIndex = findMatchingClose(tokens, i, 'strong_open', 'strong_close')
        const children = parseInlineTokens(tokens.slice(i + 1, closeIndex), detectFiles, insideLink)
        out.push({ type: 'strong', children })
        i = closeIndex
        break
      }

      case 'em_open': {
        const closeIndex = findMatchingClose(tokens, i, 'em_open', 'em_close')
        const children = parseInlineTokens(tokens.slice(i + 1, closeIndex), detectFiles, insideLink)
        out.push({ type: 'em', children })
        i = closeIndex
        break
      }

      case 's_open': {
        const closeIndex = findMatchingClose(tokens, i, 's_open', 's_close')
        const children = parseInlineTokens(tokens.slice(i + 1, closeIndex), detectFiles, insideLink)
        out.push({ type: 'del', children })
        i = closeIndex
        break
      }

      case 'link_open': {
        const closeIndex = findMatchingClose(tokens, i, 'link_open', 'link_close')
        const innerTokens = tokens.slice(i + 1, closeIndex)
        const href = getStringAttr(token, 'href')
        const title = getStringAttr(token, 'title') || undefined

        if (detectFiles && !insideLink) {
          const fileTarget = parseFileReference(href, { strict: true, requirePathOrKnown: false })
          if (fileTarget) {
            const label = extractInlinePlainText(innerTokens).trim() || fileTarget.path
            out.push({ type: 'file_link', label, target: fileTarget })
            i = closeIndex
            break
          }
        }

        const safeUrl = sanitizeExternalUrl(href)
        if (safeUrl) {
          const children = parseInlineTokens(innerTokens, false, true)
          out.push({ type: 'link', href: safeUrl, ...(title ? { title } : {}), children })
        } else {
          const children = parseInlineTokens(innerTokens, detectFiles, insideLink)
          out.push(...children)
        }
        i = closeIndex
        break
      }

      case 'image': {
        const src = getStringAttr(token, 'src').trim()
        const alt = (token.children?.length ? extractInlinePlainText(token.children) : token.content).trim()
        const title = getStringAttr(token, 'title') || undefined
        const safeDataUrl = safeRasterDataUrlPattern.test(src)
        const safeHref = safeDataUrl ? undefined : (sanitizeExternalUrl(src) ?? undefined)
        out.push({
          type: 'image',
          src,
          alt,
          ...(title ? { title } : {}),
          safeDataUrl,
          ...(safeHref ? { safeHref } : {}),
        })
        break
      }

      default:
        break
    }
  }

  return out
}

function parseTableTokens(
  tokens: readonly Token[],
  startIndex: number,
  detectFiles: boolean,
): { block: Extract<MarkdownBlock, { type: 'table' }>; nextIndex: number } {
  const closeIndex = findMatchingClose(tokens, startIndex, 'table_open', 'table_close')
  const headers: MarkdownTableCell[] = []
  const rows: MarkdownTableCell[][] = []
  let inHead = false
  let currentRow: MarkdownTableCell[] | null = null

  for (let i = startIndex + 1; i < closeIndex; i++) {
    const token = tokens[i]
    if (token.type === 'thead_open') {
      inHead = true
    } else if (token.type === 'thead_close') {
      inHead = false
    } else if (token.type === 'tr_open') {
      currentRow = []
    } else if (token.type === 'tr_close') {
      if (currentRow) {
        if (inHead && headers.length === 0) headers.push(...currentRow)
        else rows.push(currentRow)
      }
      currentRow = null
    } else if (token.type === 'th_open' || token.type === 'td_open') {
      const cellClose = findMatchingClose(
        tokens,
        i,
        token.type,
        token.type === 'th_open' ? 'th_close' : 'td_close',
      )
      const align = parseCellAlign(token)
      const inlineToken = tokens.slice(i + 1, cellClose).find((child) => child.type === 'inline')
      const children = inlineToken?.children
        ? parseInlineTokens(inlineToken.children, detectFiles)
        : []
      currentRow?.push({ ...(align ? { align } : {}), children })
      i = cellClose
    }
  }

  return {
    block: { type: 'table', headers, rows },
    nextIndex: closeIndex,
  }
}

function extractTaskCheckbox(blocks: MarkdownBlock[]): boolean | undefined {
  const first = blocks[0]
  if (first?.type !== 'paragraph') return undefined
  const firstInline = first.children[0]
  if (firstInline?.type !== 'text') return undefined
  const match = firstInline.text.match(/^\[([ xX])\]\s+/)
  if (!match) return undefined
  const checked = match[1].toLowerCase() === 'x'
  const rest = firstInline.text.slice(match[0].length)
  if (rest) {
    first.children[0] = { type: 'text', text: rest }
  } else {
    first.children.shift()
  }
  return checked
}

function parseListTokens(
  tokens: readonly Token[],
  startIndex: number,
  ordered: boolean,
  detectFiles: boolean,
): { block: Extract<MarkdownBlock, { type: 'list' }>; nextIndex: number } {
  const openType = ordered ? 'ordered_list_open' : 'bullet_list_open'
  const closeType = ordered ? 'ordered_list_close' : 'bullet_list_close'
  const closeIndex = findMatchingClose(tokens, startIndex, openType, closeType)
  const startAttr = ordered ? tokens[startIndex].attrGet('start') : null
  const startNum = startAttr ? Number(startAttr) : undefined
  const items: MarkdownListItem[] = []
  let tight = true

  for (let i = startIndex + 1; i < closeIndex; i++) {
    const token = tokens[i]
    if (token.type !== 'list_item_open') continue
    const itemClose = findMatchingClose(tokens, i, 'list_item_open', 'list_item_close')
    const inner = tokens.slice(i + 1, itemClose)
    if (inner.some((child) => child.type === 'paragraph_open' && !child.hidden)) {
      tight = false
    }
    const children = parseBlockTokens(inner, detectFiles)
    const checked = extractTaskCheckbox(children)
    items.push({ ...(checked !== undefined ? { checked } : {}), children })
    i = itemClose
  }

  return {
    block: {
      type: 'list',
      ordered,
      ...(startNum !== undefined && Number.isSafeInteger(startNum) && startNum !== 1 ? { start: startNum } : {}),
      tight,
      items,
    },
    nextIndex: closeIndex,
  }
}

function parseBlockTokens(tokens: readonly Token[], detectFiles: boolean): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]

    switch (token.type) {
      case 'heading_open': {
        const closeIndex = findMatchingClose(tokens, i, 'heading_open', 'heading_close')
        const inlineToken = tokens.slice(i + 1, closeIndex).find((child) => child.type === 'inline')
        const children = inlineToken?.children
          ? parseInlineTokens(inlineToken.children, detectFiles)
          : []
        blocks.push({ type: 'heading', level: parseHeadingLevel(token.tag), children })
        i = closeIndex
        break
      }

      case 'paragraph_open': {
        const closeIndex = findMatchingClose(tokens, i, 'paragraph_open', 'paragraph_close')
        const inlineToken = tokens.slice(i + 1, closeIndex).find((child) => child.type === 'inline')
        const children = inlineToken?.children
          ? parseInlineTokens(inlineToken.children, detectFiles)
          : []
        blocks.push({ type: 'paragraph', children })
        i = closeIndex
        break
      }

      case 'blockquote_open': {
        const closeIndex = findMatchingClose(tokens, i, 'blockquote_open', 'blockquote_close')
        const children = parseBlockTokens(tokens.slice(i + 1, closeIndex), detectFiles)
        blocks.push({ type: 'blockquote', children })
        i = closeIndex
        break
      }

      case 'bullet_list_open':
      case 'ordered_list_open': {
        const { block, nextIndex } = parseListTokens(tokens, i, token.type === 'ordered_list_open', detectFiles)
        blocks.push(block)
        i = nextIndex
        break
      }

      case 'fence': {
        const language = token.info.trim().split(/\s+/)[0] ?? ''
        const code = token.content.replace(/\r?\n$/, '')
        blocks.push({ type: 'code_block', language, code })
        break
      }

      case 'code_block': {
        const code = token.content.replace(/\r?\n$/, '')
        blocks.push({ type: 'code_block', language: '', code })
        break
      }

      case 'table_open': {
        const { block, nextIndex } = parseTableTokens(tokens, i, detectFiles)
        blocks.push(block)
        i = nextIndex
        break
      }

      case 'hr': {
        blocks.push({ type: 'hr' })
        break
      }

      case 'html_block': {
        const text = token.content.replace(/\r?\n$/, '')
        if (text) {
          blocks.push({ type: 'paragraph', children: [{ type: 'text', text }] })
        }
        break
      }

      case 'inline': {
        const children = token.children ? parseInlineTokens(token.children, detectFiles) : []
        if (children.length) blocks.push({ type: 'paragraph', children })
        break
      }

      default:
        break
    }
  }

  return blocks
}

/**
 * Parses Markdown text using markdown-it (GFM tables, strikethrough, fenced code,
 * task lists, safe links, and optional workspace file-reference detection) into
 * a safe structured AST with raw HTML disabled.
 */
export function parseMarkdown(source: string, options: ParseMarkdownOptions = {}): MarkdownBlock[] {
  if (!source) return []
  const detectFiles = options.detectFiles ?? true
  const tokens = md.parse(source, {})
  return parseBlockTokens(tokens, detectFiles)
}
