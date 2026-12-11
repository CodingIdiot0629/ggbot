export interface WebPreviewBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface WebPreviewRect {
  x: number
  y: number
  width: number
  height: number
}

export interface WebPreviewComputedStyleSummary {
  display?: string
  position?: string
  fontSize?: string
  fontWeight?: string
  color?: string
  backgroundColor?: string
  padding?: string
  margin?: string
  borderRadius?: string
}

export interface WebPreviewElementSelection {
  pageUrl: string
  pageTitle: string
  viewport: { width: number; height: number }
  selector: string
  tagName: string
  id?: string
  classes?: string[]
  textSummary?: string
  boundingRect: WebPreviewRect
  styles: WebPreviewComputedStyleSummary
  componentName?: string
  framework?: 'react' | 'vue'
}

export interface WebPreviewAnnotation {
  id: string
  comment: string
  createdAt: number
  updatedAt: number
  selection: WebPreviewElementSelection
}

export type WebPreviewErrorKind = 'console' | 'pageerror' | 'network'

export interface WebPreviewConsoleError {
  id: string
  kind: WebPreviewErrorKind
  message: string
  source?: string
  lineNumber?: number
  statusCode?: number
  timestamp: number
}

export interface WebPreviewHoverInfo {
  selector: string
  tagName: string
  label: string
  width: number
  height: number
  componentName?: string
}

export interface WebPreviewState {
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  inspecting: boolean
  poppedOut: boolean
  loadError: string | null
  consoleErrors: WebPreviewConsoleError[]
}

export interface WebPreviewNavigateResult {
  state: WebPreviewState
  error: string | null
}

export interface WebPreviewPopOutAnnotationPayload {
  selection: WebPreviewElementSelection
  comment: string
}

export const WEB_PREVIEW_MAX_ERRORS = 20
export const WEB_PREVIEW_MAX_ERROR_LENGTH = 400
export const WEB_PREVIEW_MAX_URL_LENGTH = 2048
export const WEB_PREVIEW_MAX_TITLE_LENGTH = 256
export const WEB_PREVIEW_MAX_TEXT_LENGTH = 240
export const WEB_PREVIEW_MAX_SELECTOR_LENGTH = 512
export const WEB_PREVIEW_MAX_COMMENT_LENGTH = 4000

const explicitSchemeWithSlashes = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//
const explicitSchemePrefix = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/
const hostPortStart = /^(?:\d{1,5})(?:[/?#]|$)/

export type NormalizePreviewUrlResult =
  | { url: string; error: null }
  | { url: null; error: string }

/**
 * Normalizes user-entered URLs for the built-in web preview.
 * - Auto-prepends `http://` for bare hosts / `localhost:3000` / `127.0.0.1:5173` / `[::1]:5173`.
 * - Strictly allows only `http:` and `https:` protocols.
 * - Rejects `file:`, `javascript:`, `data:`, `chrome:`, `blob:`, `about:`, etc.
 */
export function normalizePreviewUrl(raw: string): NormalizePreviewUrlResult {
  if (typeof raw !== 'string') {
    return { url: null, error: '请输入有效的网页地址。' }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { url: null, error: '请输入要预览的网页地址。' }
  }
  if (trimmed.length > WEB_PREVIEW_MAX_URL_LENGTH) {
    return { url: null, error: '输入的网址过长，请精简后再试。' }
  }
  if (/[\r\n\0\t]/.test(trimmed)) {
    return { url: null, error: '网址包含无效字符，请检查后重试。' }
  }
  if (trimmed.startsWith('//')) {
    return { url: null, error: '请输入完整的 http:// 或 https:// 网址。' }
  }

  let candidate = trimmed
  const slashMatch = trimmed.match(explicitSchemeWithSlashes)
  if (slashMatch) {
    const scheme = slashMatch[1].toLowerCase()
    if (scheme !== 'http' && scheme !== 'https') {
      return {
        url: null,
        error: `出于安全限制，仅支持 http:// 和 https:// 协议（已拒绝 ${scheme}:）。`,
      }
    }
  } else {
    const colonMatch = trimmed.match(explicitSchemePrefix)
    if (colonMatch) {
      const prefix = colonMatch[1].toLowerCase()
      const rest = colonMatch[2]
      // Distinguish `localhost:3000/app` from `javascript:alert(1)`, `file:/etc/passwd`, `data:text/html,...`
      if (hostPortStart.test(rest) && prefix !== 'http' && prefix !== 'https') {
        candidate = 'http://' + trimmed
      } else {
        return {
          url: null,
          error: `出于安全限制，仅支持 http:// 和 https:// 协议（已拒绝 ${prefix}:）。`,
        }
      }
    } else {
      if (/\s/.test(trimmed)) {
        return { url: null, error: '网址格式无效，请检查是否包含多余空格。' }
      }
      candidate = 'http://' + trimmed
    }
  }

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return { url: null, error: '无法解析该网址，请检查地址格式是否正确。' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      url: null,
      error: `出于安全限制，仅支持 http:// 和 https:// 协议（已拒绝 ${parsed.protocol}）。`,
    }
  }

  const host = parsed.hostname
  if (!host || host === '.' || host === '..' || host.startsWith('.') || host.endsWith('..')) {
    return { url: null, error: '请输入有效的主机名或本地服务地址（如 localhost:5173）。' }
  }

  return { url: parsed.toString(), error: null }
}

export function isAllowedPreviewUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > WEB_PREVIEW_MAX_URL_LENGTH) return false
  try {
    const parsed = new URL(raw.trim())
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

export function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (maxChars <= 0) return ''
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return clean
  return chars.slice(0, Math.max(1, maxChars - 1)).join('') + '…'
}

export function trimConsoleErrorMessage(
  message: string,
  maxLength = WEB_PREVIEW_MAX_ERROR_LENGTH,
): string {
  return truncateText(message, maxLength)
}

export function appendConsoleError(
  errors: readonly WebPreviewConsoleError[],
  entry: WebPreviewConsoleError,
  limit = WEB_PREVIEW_MAX_ERRORS,
): WebPreviewConsoleError[] {
  const trimmed: WebPreviewConsoleError = {
    ...entry,
    message: trimConsoleErrorMessage(entry.message, WEB_PREVIEW_MAX_ERROR_LENGTH),
    ...(entry.source ? { source: truncateText(entry.source, 240) } : {}),
  }
  if (!trimmed.message) return [...errors]
  const next = [...errors, trimmed]
  if (next.length <= limit) return next
  return next.slice(next.length - limit)
}

export function formatElementLabel(selection: Pick<
  WebPreviewElementSelection,
  'tagName' | 'id' | 'classes' | 'componentName'
>): string {
  const tag = selection.tagName.toLowerCase()
  const idPart = selection.id ? `#${selection.id}` : ''
  const classPart = !idPart && selection.classes?.length
    ? '.' + selection.classes.slice(0, 2).join('.')
    : ''
  const domLabel = `${tag}${idPart}${classPart}`
  return selection.componentName ? `<${selection.componentName}> ${domLabel}` : domLabel
}

export function formatComputedStylesSummary(styles: WebPreviewComputedStyleSummary): string {
  const entries: Array<[string, string | undefined]> = [
    ['display', styles.display],
    ['position', styles.position],
    ['font-size', styles.fontSize],
    ['font-weight', styles.fontWeight],
    ['color', styles.color],
    ['background', styles.backgroundColor],
    ['padding', styles.padding],
    ['margin', styles.margin],
    ['border-radius', styles.borderRadius],
  ]
  return entries
    .filter((pair): pair is [string, string] => Boolean(pair[1] && pair[1].trim()))
    .map(([key, value]) => `${key}: ${value.trim()}`)
    .join('; ')
}

export function formatWebAnnotationsPrompt(options: {
  pageUrl?: string
  pageTitle?: string
  annotations: readonly WebPreviewAnnotation[]
  consoleErrors?: readonly WebPreviewConsoleError[]
  includeConsoleErrors?: boolean
}): string {
  const activeAnnotations = options.annotations.filter((item) => item.comment.trim().length > 0)
  const errors = options.includeConsoleErrors ? (options.consoleErrors ?? []) : []

  if (activeAnnotations.length === 0 && errors.length === 0) {
    return ''
  }

  const firstSelection = activeAnnotations[0]?.selection
  const pageUrl = options.pageUrl?.trim() || firstSelection?.pageUrl || ''
  const pageTitle = options.pageTitle?.trim() || firstSelection?.pageTitle || ''
  const viewport = firstSelection?.viewport

  const lines: string[] = []
  if (activeAnnotations.length > 0) {
    lines.push('以下是我在页面预览中点选标注的修改意见，请定位对应前端代码并进行修改：')
  } else {
    lines.push('以下是我在页面预览中捕获到的近期页面报错，请帮忙排查并修复：')
  }

  lines.push('')
  lines.push('### 页面信息')
  if (pageUrl) lines.push(`- 页面地址：${pageUrl}`)
  if (pageTitle) lines.push(`- 页面标题：${pageTitle}`)
  if (viewport && viewport.width > 0 && viewport.height > 0) {
    lines.push(`- 视口尺寸：${viewport.width}×${viewport.height}`)
  }

  if (activeAnnotations.length > 0) {
    lines.push('')
    lines.push(`### 元素批注（共 ${activeAnnotations.length} 项）`)

    activeAnnotations.forEach((item, index) => {
      const sel = item.selection
      const label = formatElementLabel(sel)
      const rect = sel.boundingRect
      const styleSummary = formatComputedStylesSummary(sel.styles)

      lines.push('')
      lines.push(`${index + 1}. **${label}**`)
      lines.push(`   - 选择器：\`${sel.selector}\``)
      if (sel.componentName) {
        const fw = sel.framework === 'react' ? 'React' : sel.framework === 'vue' ? 'Vue' : ''
        lines.push(`   - 组件：${sel.componentName}${fw ? ` (${fw})` : ''}`)
      }
      if (sel.textSummary) {
        lines.push(`   - 可见文本：${sel.textSummary}`)
      }
      lines.push(`   - 位置与尺寸：x=${rect.x}, y=${rect.y}, ${rect.width}×${rect.height}`)
      if (styleSummary) {
        lines.push(`   - 关键样式：\`${styleSummary}\``)
      }
      if (sel.pageUrl && pageUrl && sel.pageUrl !== pageUrl) {
        lines.push(`   - 所在页面：${sel.pageUrl}`)
      }
      lines.push(`   - **修改意见**：${item.comment.trim()}`)
    })
  }

  if (errors.length > 0) {
    lines.push('')
    lines.push(`### 近期页面报错（最近 ${errors.length} 条）`)
    const kindLabels: Record<WebPreviewErrorKind, string> = {
      console: 'console.error',
      pageerror: '异常',
      network: '请求失败',
    }
    for (const err of errors) {
      const location = err.source
        ? `${err.source}${err.lineNumber ? `:${err.lineNumber}` : ''}`
        : ''
      const suffix = [
        err.statusCode ? `HTTP ${err.statusCode}` : '',
        location,
      ].filter(Boolean).join(' · ')
      lines.push(`- [${kindLabels[err.kind]}] ${err.message}${suffix ? ` (${suffix})` : ''}`)
    }
  }

  return lines.join('\n')
}
