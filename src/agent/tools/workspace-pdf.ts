import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import fontkit from '@pdf-lib/fontkit'
import {
  degrees,
  PageSizes,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFFont,
  PDFOptionList,
  PDFPage,
  PDFRadioGroup,
  PDFTextField,
  rgb,
  StandardFonts,
} from 'pdf-lib'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { ToolRunError } from './tool-registry.ts'
import { resolveWorkspacePath } from './workspace-fs.ts'

export const maxPdfBytes = 25 * 1024 * 1024
export const defaultPdfPageLimit = 10
export const maxPdfPageLimit = 50
export const maxPdfReadOutputChars = 48_000
export const maxPdfOperations = 100

export interface PdfMetadataInfo {
  title?: string
  author?: string
  subject?: string
  keywords?: string
  creator?: string
  producer?: string
  creationDate?: string
  modificationDate?: string
}

export interface PdfFormFieldInfo {
  name: string
  type: 'text' | 'checkbox' | 'dropdown' | 'radio' | 'option_list' | 'other'
  value?: string | boolean | string[] | null
  options?: string[]
  readOnly: boolean
}

export interface PdfPageContent {
  pageNumber: number
  width: number
  height: number
  rotation: number
  text: string
  truncated?: boolean
}

export interface ReadPdfResult {
  pageCount: number
  startPage: number
  endPage: number
  size: number
  mtimeMs: number
  metadata: PdfMetadataInfo
  pages: PdfPageContent[]
  formFields?: PdfFormFieldInfo[]
  hasMore: boolean
  nextStartPage?: number
}

export interface ReadPdfOptions {
  startPage?: number
  endPage?: number
  limit?: number
  includeFormFields?: boolean
  maxOutputChars?: number
  signal?: AbortSignal
}

export type PdfEditOperation =
  | {
      type: 'set_metadata'
      title?: string
      author?: string
      subject?: string
      keywords?: string | string[]
      creator?: string
      producer?: string
    }
  | {
      type: 'add_text'
      page: number
      text: string
      x: number
      y: number
      fontSize?: number
      color?: string
      maxWidth?: number
      lineHeight?: number
      opacity?: number
      rotate?: number
    }
  | {
      type: 'replace_text'
      oldText: string
      newText: string
      page?: number
      replaceAll?: boolean
      caseSensitive?: boolean
      fontSize?: number
      color?: string
      backgroundColor?: string
    }
  | {
      type: 'add_watermark'
      text: string
      pages?: number[]
      fontSize?: number
      opacity?: number
      rotate?: number
      color?: string
    }
  | {
      type: 'draw_rect'
      page: number
      x: number
      y: number
      width: number
      height: number
      color?: string
      borderColor?: string
      borderWidth?: number
      opacity?: number
    }
  | {
      type: 'add_page'
      index?: number
      size?: 'A4' | 'Letter' | 'Legal'
      width?: number
      height?: number
      text?: string
      fontSize?: number
      color?: string
    }
  | {
      type: 'delete_pages'
      pages: number[]
    }
  | {
      type: 'reorder_pages'
      order: number[]
    }
  | {
      type: 'rotate_pages'
      angle: number
      pages?: number[]
      relative?: boolean
    }
  | {
      type: 'merge_pdf'
      sourcePath: string
      pages?: number[]
      insertAt?: number
    }
  | {
      type: 'fill_form'
      fields: Record<string, string | boolean | string[]>
      flatten?: boolean
    }

export interface ModifyPdfInput {
  workspacePath: string | undefined
  path: string
  outputPath?: string
  createIfMissing?: boolean
  createDirs?: boolean
  fontPath?: string
  operations: PdfEditOperation[]
  signal?: AbortSignal
}

export interface ModifyPdfResult {
  path: string
  sourcePath: string
  created: boolean
  bytes: number
  pageCount: number
  appliedOperations: string[]
}

interface TextItemLike {
  str: string
  transform: number[]
  width: number
  height: number
  hasEOL?: boolean
}

interface PdfAssetsUrls {
  cMapUrl?: string
  standardFontDataUrl?: string
}

let cachedPdfAssets: PdfAssetsUrls | null = null
let cachedSystemFontBytes: Buffer | null | undefined

function getPdfJsAssetUrls(): PdfAssetsUrls {
  if (cachedPdfAssets) return cachedPdfAssets
  try {
    const require = createRequire(import.meta.url)
    const pkgPath = require.resolve('pdfjs-dist/package.json')
    const root = dirname(pkgPath)
    const toDirUrl = (sub: string) => {
      const url = pathToFileURL(join(root, sub)).href
      return url.endsWith('/') ? url : url + '/'
    }
    cachedPdfAssets = {
      cMapUrl: toDirUrl('cmaps'),
      standardFontDataUrl: toDirUrl('standard_fonts'),
    }
  } catch {
    cachedPdfAssets = {}
  }
  return cachedPdfAssets
}

function getSystemUnicodeFontCandidates(): string[] {
  if (process.platform === 'win32') {
    const winDir = process.env.SystemRoot || 'C:\\Windows'
    const fontsDir = join(winDir, 'Fonts')
    return [
      join(fontsDir, 'simhei.ttf'),
      join(fontsDir, 'Deng.ttf'),
      join(fontsDir, 'simkai.ttf'),
      join(fontsDir, 'simfang.ttf'),
      join(fontsDir, 'STXIHEI.TTF'),
      join(fontsDir, 'STSONG.TTF'),
      join(fontsDir, 'ARIALUNI.TTF'),
      join(fontsDir, 'malgun.ttf'),
      join(fontsDir, 'NotoSansSC-VF.ttf'),
      join(fontsDir, 'arial.ttf'),
    ]
  }
  if (process.platform === 'darwin') {
    return [
      '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
      '/Library/Fonts/Arial Unicode.ttf',
      '/System/Library/Fonts/Supplemental/Songti.ttf',
      '/System/Library/Fonts/Supplemental/STHeiti Light.ttc',
    ]
  }
  return [
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.otf',
    '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.otf',
    '/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf',
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttf',
    '/usr/share/fonts/truetype/wqy/wqy-microhei.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  ]
}

async function loadUnicodeFontForDocument(
  pdfDoc: PDFDocument,
  workspacePath: string | undefined,
  fontPath?: string,
): Promise<PDFFont> {
  if (fontPath) {
    const resolved = await resolveWorkspacePath(workspacePath, fontPath)
    const stat = await lstat(resolved.targetPath)
    if (!stat.isFile()) throw new ToolRunError('指定的字体路径不是文件。')
    if (stat.size > 40 * 1024 * 1024) throw new ToolRunError('字体文件体积过大。')
    const bytes = await readFile(resolved.targetPath)
    try {
      return await pdfDoc.embedFont(bytes, { subset: true })
    } catch {
      throw new ToolRunError('无法加载指定的字体文件，请提供有效的 .ttf 或 .otf 字体。')
    }
  }

  if (cachedSystemFontBytes !== undefined) {
    if (cachedSystemFontBytes) {
      try {
        return await pdfDoc.embedFont(cachedSystemFontBytes, { subset: true })
      } catch {
        cachedSystemFontBytes = undefined
      }
    } else {
      throw new ToolRunError('当前文本包含非拉丁字符，但系统未找到可用的 TrueType/OpenType 字体，请通过 fontPath 指定工作区内的 .ttf/.otf 字体文件。')
    }
  }

  for (const candidate of getSystemUnicodeFontCandidates()) {
    try {
      const stat = await lstat(candidate)
      if (!stat.isFile() || stat.size > 40 * 1024 * 1024) continue
      const bytes = await readFile(candidate)
      const embedded = await pdfDoc.embedFont(bytes, { subset: true })
      cachedSystemFontBytes = bytes
      return embedded
    } catch {
      // Try next system font candidate.
    }
  }

  cachedSystemFontBytes = null
  throw new ToolRunError('当前文本包含非拉丁字符，但系统未找到可用的 TrueType/OpenType 字体，请通过 fontPath 指定工作区内的 .ttf/.otf 字体文件。')
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1024)
  const prefix = new TextDecoder('latin1').decode(bytes.subarray(0, limit))
  return prefix.includes('%PDF-')
}

export async function readPdfBytes(
  filePath: string,
  maxBytes = maxPdfBytes,
): Promise<{ bytes: Uint8Array; size: number; mtimeMs: number }> {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new ToolRunError('目标路径不是普通文件。')
    if (stat.size === 0) throw new ToolRunError('PDF 文件为空。')
    if (stat.size > maxBytes) {
      throw new ToolRunError(`PDF 文件体积超过上限（${Math.round(maxBytes / (1024 * 1024))} MB）。`)
    }
    const buffer = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, offset, stat.size - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const slice = buffer.subarray(0, offset)
    if (!hasPdfHeader(slice)) {
      throw new ToolRunError('该文件不是有效的 PDF 文档。')
    }
    return {
      bytes: new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    }
  } finally {
    await handle.close()
  }
}

function isTextItem(item: unknown): item is TextItemLike {
  if (!item || typeof item !== 'object') return false
  const candidate = item as Record<string, unknown>
  return typeof candidate.str === 'string' && Array.isArray(candidate.transform) && candidate.transform.length >= 6
}

function isCjkChar(char: string): boolean {
  if (!char) return false
  const code = char.codePointAt(0) ?? 0
  return (code >= 0x4E00 && code <= 0x9FFF)
    || (code >= 0x3400 && code <= 0x4DBF)
    || (code >= 0x3000 && code <= 0x303F)
    || (code >= 0xFF00 && code <= 0xFFEF)
    || (code >= 0x3040 && code <= 0x30FF)
    || (code >= 0xAC00 && code <= 0xD7AF)
}

function reconstructPageText(rawItems: readonly unknown[]): string {
  const items = rawItems.filter(isTextItem)
  if (!items.length) return ''

  const lines: string[] = []
  let currentLine = ''
  let lastY: number | null = null
  let lastEndX: number | null = null
  let lastFontSize = 12

  const flushLine = () => {
    lines.push(currentLine.trimEnd())
    currentLine = ''
    lastEndX = null
  }

  for (const item of items) {
    const text = item.str
    const x = Number(item.transform[4]) || 0
    const y = Number(item.transform[5]) || 0
    const fontSize = Math.max(
      1,
      Math.hypot(Number(item.transform[0]) || 0, Number(item.transform[1]) || 0)
        || Math.hypot(Number(item.transform[2]) || 0, Number(item.transform[3]) || 0)
        || Math.abs(Number(item.height) || 0)
        || 12,
    )
    const width = Number(item.width) || 0

    if (lastY !== null && Math.abs(y - lastY) > Math.max(2, Math.min(fontSize, lastFontSize) * 0.45)) {
      flushLine()
    }

    if (text.length > 0) {
      if (currentLine.length > 0 && lastEndX !== null) {
        const gap = x - lastEndX
        const lastChar = currentLine.at(-1) ?? ''
        const nextChar = text[0] ?? ''
        const needsSpace = gap > Math.max(1.5, fontSize * 0.2)
          && !/\s/.test(lastChar)
          && !/\s/.test(nextChar)
          && !(isCjkChar(lastChar) && isCjkChar(nextChar) && gap < fontSize * 0.6)
        if (needsSpace) currentLine += ' '
      }
      currentLine += text
      lastY = y
      lastEndX = x + width
      lastFontSize = fontSize
    }

    if (item.hasEOL) {
      flushLine()
      lastY = null
    }
  }

  if (currentLine.length > 0) flushLine()

  // Remove excessive trailing blank lines while preserving internal paragraph breaks.
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

function cleanMetadataString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

async function extractFormFields(bytes: Uint8Array): Promise<PdfFormFieldInfo[]> {
  try {
    const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true })
    const form = pdfDoc.getForm()
    const fields = form.getFields()
    if (!fields.length) return []
    return fields.map((field): PdfFormFieldInfo => {
      const name = field.getName()
      const readOnly = field.isReadOnly()
      if (field instanceof PDFTextField) {
        return { name, type: 'text', value: field.getText() ?? '', readOnly }
      }
      if (field instanceof PDFCheckBox) {
        return { name, type: 'checkbox', value: field.isChecked(), readOnly }
      }
      if (field instanceof PDFDropdown) {
        return { name, type: 'dropdown', value: field.getSelected(), options: field.getOptions(), readOnly }
      }
      if (field instanceof PDFRadioGroup) {
        return { name, type: 'radio', value: field.getSelected() ?? null, options: field.getOptions(), readOnly }
      }
      if (field instanceof PDFOptionList) {
        return { name, type: 'option_list', value: field.getSelected(), options: field.getOptions(), readOnly }
      }
      return { name, type: 'other', readOnly }
    })
  } catch {
    return []
  }
}

async function openPdfJsDocument(bytes: Uint8Array) {
  const assets = getPdfJsAssetUrls()
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
    ...(assets.cMapUrl ? { cMapUrl: assets.cMapUrl, cMapPacked: true } : {}),
    ...(assets.standardFontDataUrl ? { standardFontDataUrl: assets.standardFontDataUrl } : {}),
  })
  try {
    const doc = await loadingTask.promise
    return { doc, destroy: () => loadingTask.destroy() }
  } catch (error) {
    await loadingTask.destroy().catch(() => {})
    throw error
  }
}

export async function readPdfDocument(filePath: string, options: ReadPdfOptions = {}): Promise<ReadPdfResult> {
  const { signal } = options
  signal?.throwIfAborted()
  const { bytes, size, mtimeMs } = await readPdfBytes(filePath)
  signal?.throwIfAborted()

  const maxOutputChars = options.maxOutputChars ?? maxPdfReadOutputChars
  const startPage = options.startPage ?? 1
  const limit = Math.max(1, Math.min(maxPdfPageLimit, options.limit ?? defaultPdfPageLimit))

  let opened: Awaited<ReturnType<typeof openPdfJsDocument>>
  try {
    opened = await openPdfJsDocument(bytes)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (/password/i.test(message)) {
      throw new ToolRunError('该 PDF 文档受密码保护，暂不支持直接读取。')
    }
    throw new ToolRunError('无法解析该 PDF 文档，文件可能已损坏或格式不受支持。')
  }

  const { doc, destroy } = opened
  try {
    signal?.throwIfAborted()
    const pageCount = doc.numPages
    if (pageCount <= 0) {
      return {
        pageCount: 0,
        startPage: 1,
        endPage: 0,
        size,
        mtimeMs,
        metadata: {},
        pages: [],
        hasMore: false,
      }
    }
    if (startPage < 1 || startPage > pageCount) {
      throw new ToolRunError(`起始页码 ${startPage} 超出 PDF 总页数 ${pageCount}。`)
    }

    const requestedEnd = options.endPage !== undefined
      ? Math.min(pageCount, Math.max(startPage, Math.min(options.endPage, startPage + maxPdfPageLimit - 1)))
      : Math.min(pageCount, startPage + limit - 1)

    const rawMeta = await doc.getMetadata().catch(() => null)
    const info = (rawMeta?.info && typeof rawMeta.info === 'object' ? rawMeta.info : {}) as Record<string, unknown>
    const metadata: PdfMetadataInfo = {
      ...(cleanMetadataString(info.Title) ? { title: cleanMetadataString(info.Title) } : {}),
      ...(cleanMetadataString(info.Author) ? { author: cleanMetadataString(info.Author) } : {}),
      ...(cleanMetadataString(info.Subject) ? { subject: cleanMetadataString(info.Subject) } : {}),
      ...(cleanMetadataString(info.Keywords) ? { keywords: cleanMetadataString(info.Keywords) } : {}),
      ...(cleanMetadataString(info.Creator) ? { creator: cleanMetadataString(info.Creator) } : {}),
      ...(cleanMetadataString(info.Producer) ? { producer: cleanMetadataString(info.Producer) } : {}),
      ...(cleanMetadataString(info.CreationDate) ? { creationDate: cleanMetadataString(info.CreationDate) } : {}),
      ...(cleanMetadataString(info.ModDate) ? { modificationDate: cleanMetadataString(info.ModDate) } : {}),
    }

    const pages: PdfPageContent[] = []
    let usedChars = 0
    let endPage = startPage - 1

    for (let pageNumber = startPage; pageNumber <= requestedEnd; pageNumber++) {
      signal?.throwIfAborted()
      const page = await doc.getPage(pageNumber)
      const viewport = page.getViewport({ scale: 1 })
      const textContent = await page.getTextContent()
      let text = reconstructPageText(textContent.items)
      let truncated = false

      if (pages.length > 0 && usedChars + text.length > maxOutputChars) {
        break
      }
      if (pages.length === 0 && text.length > maxOutputChars) {
        text = Array.from(text).slice(0, maxOutputChars).join('') + '\n… (单页文本过长已截断)'
        truncated = true
      }

      pages.push({
        pageNumber,
        width: Math.round(viewport.width * 100) / 100,
        height: Math.round(viewport.height * 100) / 100,
        rotation: viewport.rotation,
        text,
        ...(truncated ? { truncated: true } : {}),
      })
      usedChars += text.length
      endPage = pageNumber
      if (truncated) break
    }

    const formFields = options.includeFormFields === false
      ? undefined
      : await extractFormFields(bytes)

    const hasMore = endPage < pageCount
    return {
      pageCount,
      startPage,
      endPage,
      size,
      mtimeMs,
      metadata,
      pages,
      ...(formFields && formFields.length > 0 ? { formFields } : {}),
      hasMore,
      ...(hasMore ? { nextStartPage: endPage + 1 } : {}),
    }
  } finally {
    await destroy().catch(() => {})
  }
}

interface TextMatchBox {
  page: number
  x: number
  y: number
  width: number
  height: number
  fontSize: number
}

interface PositionedRun {
  str: string
  x: number
  y: number
  width: number
  height: number
  fontSize: number
}

async function findTextMatchesInPdf(
  bytes: Uint8Array,
  options: { oldText: string; pageNumber?: number; caseSensitive?: boolean; signal?: AbortSignal },
): Promise<TextMatchBox[]> {
  const { doc, destroy } = await openPdfJsDocument(bytes)
  try {
    const start = options.pageNumber ?? 1
    const end = options.pageNumber ?? doc.numPages
    if (start < 1 || end > doc.numPages) {
      throw new ToolRunError(`页码超出范围（总页数 ${doc.numPages}）。`)
    }

    const needle = options.caseSensitive ? options.oldText : options.oldText.toLowerCase()
    const matches: TextMatchBox[] = []

    for (let pageNum = start; pageNum <= end; pageNum++) {
      options.signal?.throwIfAborted()
      const page = await doc.getPage(pageNum)
      const content = await page.getTextContent()
      const runs: PositionedRun[] = []

      for (const raw of content.items) {
        if (!isTextItem(raw) || !raw.str) continue
        const x = Number(raw.transform[4]) || 0
        const y = Number(raw.transform[5]) || 0
        const fontSize = Math.max(
          1,
          Math.hypot(Number(raw.transform[0]) || 0, Number(raw.transform[1]) || 0)
            || Math.hypot(Number(raw.transform[2]) || 0, Number(raw.transform[3]) || 0)
            || Math.abs(Number(raw.height) || 0)
            || 12,
        )
        const height = Math.max(fontSize, Math.abs(Number(raw.height) || 0))
        const width = Math.max(0, Number(raw.width) || 0)
        runs.push({ str: raw.str, x, y, width, height, fontSize })
      }

      // Group runs by visual baseline Y
      const lineGroups: { y: number; fontSize: number; runs: PositionedRun[] }[] = []
      for (const run of runs) {
        const group = lineGroups.find((g) => Math.abs(g.y - run.y) <= Math.max(2, Math.min(g.fontSize, run.fontSize) * 0.45))
        if (group) {
          group.runs.push(run)
        } else {
          lineGroups.push({ y: run.y, fontSize: run.fontSize, runs: [run] })
        }
      }
      lineGroups.sort((a, b) => b.y - a.y)

      for (const group of lineGroups) {
        group.runs.sort((a, b) => a.x - b.x)
        let lineText = ''
        const segments: { start: number; end: number; run: PositionedRun }[] = []

        for (let i = 0; i < group.runs.length; i++) {
          const run = group.runs[i]
          if (i > 0) {
            const prev = group.runs[i - 1]
            const gap = run.x - (prev.x + prev.width)
            const prevLast = prev.str.at(-1) ?? ''
            const nextFirst = run.str[0] ?? ''
            if (gap > Math.max(1.5, run.fontSize * 0.2) && !/\s/.test(prevLast) && !/\s/.test(nextFirst)
              && !(isCjkChar(prevLast) && isCjkChar(nextFirst) && gap < run.fontSize * 0.6)) {
              lineText += ' '
            }
          }
          const startIdx = lineText.length
          lineText += run.str
          segments.push({ start: startIdx, end: lineText.length, run })
        }

        const haystack = options.caseSensitive ? lineText : lineText.toLowerCase()
        let cursor = 0
        for (;;) {
          const idx = haystack.indexOf(needle, cursor)
          if (idx < 0) break
          const matchEnd = idx + needle.length

          const overlapping = segments.filter((seg) => seg.end > idx && seg.start < matchEnd)
          if (overlapping.length > 0) {
            const firstSeg = overlapping[0]
            const lastSeg = overlapping[overlapping.length - 1]
            const firstLen = Math.max(1, firstSeg.run.str.length)
            const lastLen = Math.max(1, lastSeg.run.str.length)
            const startRatio = Math.max(0, Math.min(1, (idx - firstSeg.start) / firstLen))
            const endRatio = Math.max(0, Math.min(1, (matchEnd - lastSeg.start) / lastLen))

            const minX = firstSeg.run.x + firstSeg.run.width * startRatio
            const maxX = lastSeg.run.x + lastSeg.run.width * endRatio
            const baseY = Math.min(...overlapping.map((seg) => seg.run.y))
            const maxFont = Math.max(...overlapping.map((seg) => seg.run.fontSize))
            const maxHeight = Math.max(...overlapping.map((seg) => seg.run.height))

            matches.push({
              page: pageNum,
              x: minX,
              y: baseY,
              width: Math.max(maxFont * 0.5, maxX - minX),
              height: maxHeight,
              fontSize: maxFont,
            })
          }
          cursor = matchEnd
        }
      }
    }

    return matches
  } finally {
    await destroy().catch(() => {})
  }
}

const namedColors: Record<string, [number, number, number]> = {
  black: [0, 0, 0],
  white: [1, 1, 1],
  red: [0.85, 0.15, 0.15],
  green: [0.1, 0.55, 0.2],
  blue: [0.12, 0.35, 0.85],
  gray: [0.45, 0.45, 0.45],
  grey: [0.45, 0.45, 0.45],
  yellow: [0.95, 0.82, 0.15],
  orange: [0.92, 0.48, 0.08],
}

function parseColor(raw: string | undefined, fallback: [number, number, number] = [0, 0, 0]) {
  if (!raw) return rgb(fallback[0], fallback[1], fallback[2])
  const trimmed = raw.trim().toLowerCase()
  if (namedColors[trimmed]) {
    const [r, g, b] = namedColors[trimmed]
    return rgb(r, g, b)
  }
  const hex = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
  if (/^[0-9a-f]{3}$/.test(hex)) {
    const r = parseInt(hex[0] + hex[0], 16) / 255
    const g = parseInt(hex[1] + hex[1], 16) / 255
    const b = parseInt(hex[2] + hex[2], 16) / 255
    return rgb(r, g, b)
  }
  if (/^[0-9a-f]{6}$/.test(hex)) {
    const r = parseInt(hex.slice(0, 2), 16) / 255
    const g = parseInt(hex.slice(2, 4), 16) / 255
    const b = parseInt(hex.slice(4, 6), 16) / 255
    return rgb(r, g, b)
  }
  throw new ToolRunError(`无效的颜色格式：${raw}，请使用 #RRGGBB 或常见颜色名（如 black、red、blue）。`)
}

function resolvePageSize(size?: string, width?: number, height?: number): [number, number] {
  if (width !== undefined || height !== undefined) {
    if (typeof width !== 'number' || typeof height !== 'number' || !Number.isFinite(width) || !Number.isFinite(height) || width < 36 || height < 36 || width > 14400 || height > 14400) {
      throw new ToolRunError('自定义页面宽高须为 36 至 14400 之间的有效数值（单位 pt）。')
    }
    return [width, height]
  }
  switch (size) {
    case 'Letter':
      return PageSizes.Letter
    case 'Legal':
      return PageSizes.Legal
    case 'A4':
    case undefined:
      return PageSizes.A4
    default:
      throw new ToolRunError(`不支持的页面尺寸：${size}，可选 A4、Letter、Legal 或自定义 width/height。`)
  }
}

function resolvePageIndices(pages: number[] | undefined, pageCount: number, label: string): number[] {
  if (!pages || pages.length === 0) {
    return Array.from({ length: pageCount }, (_, i) => i)
  }
  const indices: number[] = []
  for (const pageNum of pages) {
    if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > pageCount) {
      throw new ToolRunError(`${label}包含无效页码 ${pageNum}（当前共 ${pageCount} 页）。`)
    }
    indices.push(pageNum - 1)
  }
  return indices
}

function getPageByNumber(pdfDoc: PDFDocument, pageNum: number, label: string): PDFPage {
  const count = pdfDoc.getPageCount()
  if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > count) {
    throw new ToolRunError(`${label}指定了无效页码 ${pageNum}（当前共 ${count} 页）。`)
  }
  return pdfDoc.getPage(pageNum - 1)
}

function wrapTextLines(text: string, font: PDFFont, fontSize: number, maxWidth?: number): string[] {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n')
  if (!maxWidth || maxWidth <= 0) return rawLines

  const wrapped: string[] = []
  for (const paragraph of rawLines) {
    if (!paragraph) {
      wrapped.push('')
      continue
    }
    let current = ''
    for (const char of Array.from(paragraph)) {
      const candidate = current + char
      if (current && font.widthOfTextAtSize(candidate, fontSize) > maxWidth) {
        wrapped.push(current)
        current = char === ' ' ? '' : char
      } else {
        current = candidate
      }
    }
    if (current || !paragraph) wrapped.push(current)
  }
  return wrapped
}

function needsUnicodeFont(text: string): boolean {
  return /[^\x20-\x7E\r\n\t]/.test(text)
}

export async function modifyPdfDocument(input: ModifyPdfInput): Promise<ModifyPdfResult> {
  const { workspacePath, signal } = input
  signal?.throwIfAborted()

  if (!Array.isArray(input.operations) || input.operations.length === 0) {
    throw new ToolRunError('operations 不能为空，请提供至少一项 PDF 修改操作。')
  }
  if (input.operations.length > maxPdfOperations) {
    throw new ToolRunError(`单次最多执行 ${maxPdfOperations} 项 PDF 操作。`)
  }

  const createIfMissing = input.createIfMissing === true
  const createDirs = input.createDirs !== false

  const sourceResolved = await resolveWorkspacePath(workspacePath, input.path, {
    allowMissing: createIfMissing,
    rejectSymlinkTarget: true,
  })
  const targetResolved = input.outputPath
    ? await resolveWorkspacePath(workspacePath, input.outputPath, {
        allowMissing: true,
        rejectSymlinkTarget: true,
      })
    : sourceResolved

  if (targetResolved.exists) {
    const targetStat = await lstat(targetResolved.targetPath)
    if (targetStat.isDirectory()) {
      throw new ToolRunError('输出路径是目录，无法作为 PDF 文件写入。')
    }
  } else {
    const parent = dirname(targetResolved.targetPath)
    if (createDirs) {
      await mkdir(parent, { recursive: true })
    } else {
      try {
        if (!(await lstat(parent)).isDirectory()) throw new ToolRunError('输出路径的父目录不存在。')
      } catch (error) {
        if (error instanceof ToolRunError) throw error
        throw new ToolRunError('输出路径的父目录不存在，请先创建或开启 createDirs。')
      }
    }
  }

  signal?.throwIfAborted()

  let pdfDoc: PDFDocument
  let initialBytes: Uint8Array | null = null
  let docMutatedSinceInitialBytes = false

  if (sourceResolved.exists) {
    const loaded = await readPdfBytes(sourceResolved.targetPath)
    initialBytes = loaded.bytes
    try {
      pdfDoc = await PDFDocument.load(loaded.bytes)
    } catch (error) {
      const msg = error instanceof Error ? error.message : ''
      if (/encrypted/i.test(msg)) {
        throw new ToolRunError('该 PDF 文档已加密，无法直接修改。')
      }
      throw new ToolRunError('无法加载该 PDF 文档进行修改，文件可能已损坏或格式不受支持。')
    }
  } else {
    pdfDoc = await PDFDocument.create()
    docMutatedSinceInitialBytes = true
  }

  pdfDoc.registerFontkit(fontkit)

  let standardFont: PDFFont | null = null
  let unicodeFont: PDFFont | null = null

  const getFontForText = async (text: string): Promise<PDFFont> => {
    if (input.fontPath || needsUnicodeFont(text)) {
      if (!unicodeFont) {
        unicodeFont = await loadUnicodeFontForDocument(pdfDoc, workspacePath, input.fontPath)
      }
      return unicodeFont
    }
    if (!standardFont) {
      standardFont = await pdfDoc.embedFont(StandardFonts.Helvetica)
    }
    return standardFont
  }

  const appliedOperations: string[] = []

  for (const op of input.operations) {
    signal?.throwIfAborted()
    if (!op || typeof op !== 'object' || typeof op.type !== 'string') {
      throw new ToolRunError('operations 中存在无效的操作项。')
    }

    switch (op.type) {
      case 'set_metadata': {
        const updated: string[] = []
        if (typeof op.title === 'string') { pdfDoc.setTitle(op.title); updated.push('title') }
        if (typeof op.author === 'string') { pdfDoc.setAuthor(op.author); updated.push('author') }
        if (typeof op.subject === 'string') { pdfDoc.setSubject(op.subject); updated.push('subject') }
        if (typeof op.keywords === 'string') {
          pdfDoc.setKeywords(op.keywords.split(/[,，;；]/).map((k) => k.trim()).filter(Boolean))
          updated.push('keywords')
        } else if (Array.isArray(op.keywords)) {
          pdfDoc.setKeywords(op.keywords.map((k) => String(k).trim()).filter(Boolean))
          updated.push('keywords')
        }
        if (typeof op.creator === 'string') { pdfDoc.setCreator(op.creator); updated.push('creator') }
        if (typeof op.producer === 'string') { pdfDoc.setProducer(op.producer); updated.push('producer') }
        if (!updated.length) {
          throw new ToolRunError('set_metadata 至少需要提供一个元数据字段。')
        }
        pdfDoc.setModificationDate(new Date())
        appliedOperations.push(`更新元数据(${updated.join(', ')})`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'add_page': {
        const [width, height] = resolvePageSize(op.size, op.width, op.height)
        const count = pdfDoc.getPageCount()
        let page: PDFPage
        let insertedAt: number
        if (op.index !== undefined) {
          if (!Number.isSafeInteger(op.index) || op.index < 1 || op.index > count + 1) {
            throw new ToolRunError(`add_page 的 index 须在 1 至 ${count + 1} 之间。`)
          }
          page = pdfDoc.insertPage(op.index - 1, [width, height])
          insertedAt = op.index
        } else {
          page = pdfDoc.addPage([width, height])
          insertedAt = count + 1
        }
        if (typeof op.text === 'string' && op.text.length > 0) {
          const fontSize = typeof op.fontSize === 'number' && Number.isFinite(op.fontSize) && op.fontSize > 0
            ? Math.min(200, op.fontSize)
            : 12
          const font = await getFontForText(op.text)
          const margin = 50
          const maxWidth = Math.max(40, width - margin * 2)
          const lineHeight = fontSize * 1.4
          const lines = wrapTextLines(op.text, font, fontSize, maxWidth)
          const color = parseColor(op.color)
          let y = height - margin - fontSize
          for (const line of lines) {
            if (y < margin) break
            if (line) {
              page.drawText(line, { x: margin, y, size: fontSize, font, color })
            }
            y -= lineHeight
          }
        }
        appliedOperations.push(`新增第 ${insertedAt} 页`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'add_text': {
        if (typeof op.text !== 'string' || !op.text.length) {
          throw new ToolRunError('add_text 的 text 不能为空。')
        }
        if (typeof op.x !== 'number' || typeof op.y !== 'number' || !Number.isFinite(op.x) || !Number.isFinite(op.y)) {
          throw new ToolRunError('add_text 需要有效的数值坐标 x 和 y。')
        }
        const page = getPageByNumber(pdfDoc, op.page, 'add_text')
        const fontSize = typeof op.fontSize === 'number' && Number.isFinite(op.fontSize) && op.fontSize > 0
          ? Math.min(300, op.fontSize)
          : 12
        const font = await getFontForText(op.text)
        const color = parseColor(op.color)
        const opacity = typeof op.opacity === 'number' && Number.isFinite(op.opacity)
          ? Math.max(0, Math.min(1, op.opacity))
          : 1
        const lineHeight = typeof op.lineHeight === 'number' && Number.isFinite(op.lineHeight) && op.lineHeight > 0
          ? op.lineHeight
          : fontSize * 1.35
        const lines = wrapTextLines(op.text, font, fontSize, op.maxWidth)
        const rotateOption = typeof op.rotate === 'number' && Number.isFinite(op.rotate) && op.rotate !== 0
          ? { rotate: degrees(op.rotate) }
          : {}
        let currentY = op.y
        for (const line of lines) {
          if (line) {
            page.drawText(line, {
              x: op.x,
              y: currentY,
              size: fontSize,
              font,
              color,
              opacity,
              ...rotateOption,
            })
          }
          currentY -= lineHeight
        }
        appliedOperations.push(`第 ${op.page} 页添加文本`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'replace_text': {
        if (typeof op.oldText !== 'string' || !op.oldText.length) {
          throw new ToolRunError('replace_text 的 oldText 不能为空。')
        }
        if (typeof op.newText !== 'string') {
          throw new ToolRunError('replace_text 必须提供字符串 newText。')
        }
        const pageCount = pdfDoc.getPageCount()
        if (pageCount === 0) {
          throw new ToolRunError('当前 PDF 没有页面，无法执行文本替换。')
        }
        if (op.page !== undefined && (!Number.isSafeInteger(op.page) || op.page < 1 || op.page > pageCount)) {
          throw new ToolRunError(`replace_text 指定了无效页码 ${op.page}（当前共 ${pageCount} 页）。`)
        }
        const scanBytes = !docMutatedSinceInitialBytes && initialBytes ? initialBytes : await pdfDoc.save()
        const boxes = await findTextMatchesInPdf(scanBytes, {
          oldText: op.oldText,
          pageNumber: op.page,
          caseSensitive: op.caseSensitive !== false,
          signal,
        })
        if (boxes.length === 0) {
          throw new ToolRunError(`PDF 中未找到匹配文本“${op.oldText}”。`)
        }
        const targets = op.replaceAll === true ? boxes : [boxes[0]]
        const bgColor = parseColor(op.backgroundColor, [1, 1, 1])
        const textColor = parseColor(op.color, [0, 0, 0])
        const font = op.newText.length > 0 ? await getFontForText(op.newText) : null

        for (const box of targets) {
          const page = pdfDoc.getPage(box.page - 1)
          const padX = 1.5
          const padBottom = Math.max(2, box.fontSize * 0.25)
          const padTop = Math.max(2, box.fontSize * 0.2)
          page.drawRectangle({
            x: Math.max(0, box.x - padX),
            y: Math.max(0, box.y - padBottom),
            width: box.width + padX * 2,
            height: box.height + padBottom + padTop,
            color: bgColor,
          })
          if (font && op.newText.length > 0) {
            const fontSize = typeof op.fontSize === 'number' && Number.isFinite(op.fontSize) && op.fontSize > 0
              ? op.fontSize
              : box.fontSize
            page.drawText(op.newText, {
              x: box.x,
              y: box.y,
              size: fontSize,
              font,
              color: textColor,
            })
          }
        }
        appliedOperations.push(`替换文本 ${targets.length} 处`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'add_watermark': {
        if (typeof op.text !== 'string' || !op.text.trim()) {
          throw new ToolRunError('add_watermark 的 text 不能为空。')
        }
        const pageCount = pdfDoc.getPageCount()
        if (pageCount === 0) throw new ToolRunError('当前 PDF 没有页面，无法添加水印。')
        const indices = resolvePageIndices(op.pages, pageCount, 'add_watermark')
        const fontSize = typeof op.fontSize === 'number' && Number.isFinite(op.fontSize) && op.fontSize > 0
          ? Math.min(200, op.fontSize)
          : 44
        const opacity = typeof op.opacity === 'number' && Number.isFinite(op.opacity)
          ? Math.max(0.02, Math.min(1, op.opacity))
          : 0.22
        const rotateAngle = typeof op.rotate === 'number' && Number.isFinite(op.rotate) ? op.rotate : 35
        const color = parseColor(op.color, [0.55, 0.55, 0.55])
        const font = await getFontForText(op.text)
        const textWidth = font.widthOfTextAtSize(op.text, fontSize)
        const rad = (rotateAngle * Math.PI) / 180

        for (const index of indices) {
          const page = pdfDoc.getPage(index)
          const { width, height } = page.getSize()
          const cx = width / 2
          const cy = height / 2
          const x = cx - (textWidth / 2) * Math.cos(rad) + (fontSize / 3) * Math.sin(rad)
          const y = cy - (textWidth / 2) * Math.sin(rad) - (fontSize / 3) * Math.cos(rad)
          page.drawText(op.text, {
            x,
            y,
            size: fontSize,
            font,
            color,
            opacity,
            rotate: degrees(rotateAngle),
          })
        }
        appliedOperations.push(`为 ${indices.length} 页添加水印`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'draw_rect': {
        const page = getPageByNumber(pdfDoc, op.page, 'draw_rect')
        if (![op.x, op.y, op.width, op.height].every((v) => typeof v === 'number' && Number.isFinite(v))) {
          throw new ToolRunError('draw_rect 需要有效的数值坐标与宽高（x, y, width, height）。')
        }
        if (op.width <= 0 || op.height <= 0) {
          throw new ToolRunError('draw_rect 的 width 和 height 必须大于 0。')
        }
        const opacity = typeof op.opacity === 'number' && Number.isFinite(op.opacity)
          ? Math.max(0, Math.min(1, op.opacity))
          : 1
        page.drawRectangle({
          x: op.x,
          y: op.y,
          width: op.width,
          height: op.height,
          ...(op.color ? { color: parseColor(op.color) } : (!op.borderColor ? { color: rgb(1, 1, 1) } : {})),
          ...(op.borderColor ? { borderColor: parseColor(op.borderColor), borderWidth: op.borderWidth ?? 1 } : {}),
          opacity,
        })
        appliedOperations.push(`第 ${op.page} 页绘制矩形`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'delete_pages': {
        const pageCount = pdfDoc.getPageCount()
        if (!Array.isArray(op.pages) || op.pages.length === 0) {
          throw new ToolRunError('delete_pages 的 pages 不能为空。')
        }
        const uniqueIndices = [...new Set(resolvePageIndices(op.pages, pageCount, 'delete_pages'))]
        if (uniqueIndices.length >= pageCount) {
          throw new ToolRunError('不能删除 PDF 的全部页面，至少保留 1 页。')
        }
        uniqueIndices.sort((a, b) => b - a)
        for (const index of uniqueIndices) {
          pdfDoc.removePage(index)
        }
        appliedOperations.push(`删除 ${uniqueIndices.length} 页`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'reorder_pages': {
        const pageCount = pdfDoc.getPageCount()
        if (!Array.isArray(op.order) || op.order.length === 0) {
          throw new ToolRunError('reorder_pages 的 order 不能为空。')
        }
        const targetIndices = resolvePageIndices(op.order, pageCount, 'reorder_pages')
        const reordered = await PDFDocument.create()
        const copied = await reordered.copyPages(pdfDoc, targetIndices)
        for (const page of copied) reordered.addPage(page)

        // Preserve metadata when rebuilding document order
        const title = pdfDoc.getTitle()
        const author = pdfDoc.getAuthor()
        const subject = pdfDoc.getSubject()
        const creator = pdfDoc.getCreator()
        const producer = pdfDoc.getProducer()
        const keywords = pdfDoc.getKeywords()
        if (title) reordered.setTitle(title)
        if (author) reordered.setAuthor(author)
        if (subject) reordered.setSubject(subject)
        if (creator) reordered.setCreator(creator)
        if (producer) reordered.setProducer(producer)
        if (keywords) reordered.setKeywords([keywords])

        reordered.registerFontkit(fontkit)
        pdfDoc = reordered
        standardFont = null
        unicodeFont = null
        appliedOperations.push(`重排为 ${targetIndices.length} 页`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'rotate_pages': {
        if (!Number.isSafeInteger(op.angle) || op.angle % 90 !== 0) {
          throw new ToolRunError('rotate_pages 的 angle 必须是 90 的整数倍（如 90、180、270、-90）。')
        }
        const pageCount = pdfDoc.getPageCount()
        if (pageCount === 0) throw new ToolRunError('当前 PDF 没有页面，无法旋转。')
        const indices = resolvePageIndices(op.pages, pageCount, 'rotate_pages')
        const relative = op.relative !== false
        for (const index of indices) {
          const page = pdfDoc.getPage(index)
          const current = page.getRotation().angle
          const next = relative ? current + op.angle : op.angle
          const normalized = ((next % 360) + 360) % 360
          page.setRotation(degrees(normalized))
        }
        appliedOperations.push(`旋转 ${indices.length} 页(${op.angle}°)`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'merge_pdf': {
        if (typeof op.sourcePath !== 'string' || !op.sourcePath.trim()) {
          throw new ToolRunError('merge_pdf 必须提供工作区内的 sourcePath。')
        }
        const mergeResolved = await resolveWorkspacePath(workspacePath, op.sourcePath)
        const mergeBytes = await readPdfBytes(mergeResolved.targetPath)
        let mergeDoc: PDFDocument
        try {
          mergeDoc = await PDFDocument.load(mergeBytes.bytes)
        } catch {
          throw new ToolRunError(`无法加载待合并的 PDF：${mergeResolved.relativePath}。`)
        }
        const mergeCount = mergeDoc.getPageCount()
        if (mergeCount === 0) {
          throw new ToolRunError(`待合并的 PDF 没有页面：${mergeResolved.relativePath}。`)
        }
        const copyIndices = resolvePageIndices(op.pages, mergeCount, 'merge_pdf')
        const copied = await pdfDoc.copyPages(mergeDoc, copyIndices)
        const currentCount = pdfDoc.getPageCount()
        if (op.insertAt !== undefined) {
          if (!Number.isSafeInteger(op.insertAt) || op.insertAt < 1 || op.insertAt > currentCount + 1) {
            throw new ToolRunError(`merge_pdf 的 insertAt 须在 1 至 ${currentCount + 1} 之间。`)
          }
          let cursor = op.insertAt - 1
          for (const page of copied) {
            pdfDoc.insertPage(cursor++, page)
          }
        } else {
          for (const page of copied) {
            pdfDoc.addPage(page)
          }
        }
        appliedOperations.push(`合并 ${mergeResolved.relativePath}（${copied.length} 页）`)
        docMutatedSinceInitialBytes = true
        break
      }

      case 'fill_form': {
        if (!op.fields || typeof op.fields !== 'object' || Array.isArray(op.fields)) {
          throw new ToolRunError('fill_form 必须提供字段键值对象 fields。')
        }
        const entries = Object.entries(op.fields)
        if (!entries.length) throw new ToolRunError('fill_form 的 fields 不能为空。')
        const form = pdfDoc.getForm()
        let filledCount = 0
        let needsUnicodeAppearance = false

        for (const [fieldName, value] of entries) {
          let field
          try {
            field = form.getField(fieldName)
          } catch {
            throw new ToolRunError(`PDF 表单中找不到字段：${fieldName}。请先用 read_pdf 查看可用表单字段。`)
          }
          if (field instanceof PDFTextField) {
            const text = String(value)
            field.setText(text)
            if (needsUnicodeFont(text)) needsUnicodeAppearance = true
          } else if (field instanceof PDFCheckBox) {
            const checked = value === true || value === 'true'
            if (checked) field.check()
            else field.uncheck()
          } else if (field instanceof PDFDropdown) {
            if (Array.isArray(value)) field.select(value.map(String))
            else field.select(String(value))
            if (needsUnicodeFont(String(value))) needsUnicodeAppearance = true
          } else if (field instanceof PDFRadioGroup) {
            field.select(String(value))
          } else if (field instanceof PDFOptionList) {
            if (Array.isArray(value)) field.select(value.map(String))
            else field.select(String(value))
          } else {
            throw new ToolRunError(`字段 ${fieldName} 的类型不支持自动填充。`)
          }
          filledCount++
        }

        if (needsUnicodeAppearance) {
          const font = await getFontForText('中')
          form.updateFieldAppearances(font)
        }
        if (op.flatten === true) {
          form.flatten()
        }
        appliedOperations.push(`填充表单 ${filledCount} 项${op.flatten ? '并扁平化' : ''}`)
        docMutatedSinceInitialBytes = true
        break
      }

      default:
        throw new ToolRunError(`不支持的 PDF 操作类型：${String((op as { type?: unknown }).type)}。`)
    }
  }

  if (pdfDoc.getPageCount() === 0) {
    throw new ToolRunError('生成的 PDF 至少需要包含 1 个页面（请添加 add_page 或 merge_pdf 操作）。')
  }

  signal?.throwIfAborted()
  const savedBytes = await pdfDoc.save()
  await writeFile(targetResolved.targetPath, savedBytes)

  return {
    path: targetResolved.relativePath,
    sourcePath: sourceResolved.relativePath,
    created: !targetResolved.exists,
    bytes: savedBytes.byteLength,
    pageCount: pdfDoc.getPageCount(),
    appliedOperations,
  }
}
