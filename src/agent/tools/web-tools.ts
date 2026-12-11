import { record } from '../http-response.ts'
import { ToolRunError, type ToolRegistry } from './tool-registry.ts'
import {
  decodeHtmlEntities,
  decodeTextBuffer,
  defaultWebUserAgent,
  extractContentType,
  extractHtmlContent,
  fetchPublicUrl,
  readBoundedResponseBody,
  stripHtmlTags,
  type WebNetworkOptions,
} from './web-network.ts'

export const webToolNames = ['web_search', 'web_fetch'] as const
export const webToolNameSet = new Set<string>(webToolNames)

export type WebSearchProvider = 'tavily' | 'brave' | 'searxng' | 'bing' | 'duckduckgo'
export type WebSearchRecency = 'day' | 'week' | 'month' | 'year'

export interface WebSearchResultItem {
  rank: number
  title: string
  url: string
  snippet: string
}

export interface WebToolsOptions extends WebNetworkOptions {
  searchProvider?: 'auto' | WebSearchProvider
  env?: Readonly<Record<string, string | undefined>>
  searchTimeoutMs?: number
}

const defaultSearchLimit = 5
const maxSearchLimit = 10
const defaultSearchTimeoutMs = 12_000
const maxSearchResponseBytes = 1024 * 1024

const defaultFetchMaxChars = 16_000
const minFetchMaxChars = 500
const maxFetchMaxChars = 40_000
const maxFetchResponseBytes = 2 * 1024 * 1024
const maxPrettyJsonBytes = 200 * 1024

const textField = (description: string, minLength = 1, enumValues?: readonly string[]) => ({
  type: 'string' as const,
  description,
  minLength,
  ...(enumValues ? { enum: enumValues } : {}),
})
const integerField = (description: string, bounds?: { minimum?: number; maximum?: number }) => ({
  type: 'integer' as const,
  description,
  ...(bounds?.minimum !== undefined ? { minimum: bounds.minimum } : {}),
  ...(bounds?.maximum !== undefined ? { maximum: bounds.maximum } : {}),
})
const booleanField = (description: string) => ({ type: 'boolean' as const, description })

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

function clampChars(text: string, limit: number): string {
  const chars = Array.from(text)
  return chars.length <= limit ? text : chars.slice(0, limit).join('') + '…'
}

function normalizeDomain(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  let candidate = raw.trim().toLowerCase()
  if (!candidate) return undefined
  if (/^https?:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname.toLowerCase()
    } catch {
      throw new ToolRunError('domain 格式无效，请提供域名（例如 docs.python.org）。')
    }
  } else {
    candidate = candidate.split('/')[0]!.split(':')[0]!.replace(/^\.+|\.+$/g, '')
  }
  if (!candidate || candidate.length > 253 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(candidate)) {
    throw new ToolRunError('domain 格式无效，请提供有效域名（例如 docs.python.org）。')
  }
  return candidate
}

function normalizeResultUrl(raw: string): string | null {
  let trimmed = decodeHtmlEntities(raw).trim()
  if (!trimmed) return null
  if (trimmed.startsWith('//')) trimmed = 'https:' + trimmed
  try {
    const parsed = new URL(trimmed)
    // Unwrap DuckDuckGo redirect links: //duckduckgo.com/l/?uddg=<encoded>
    if ((parsed.hostname === 'duckduckgo.com' || parsed.hostname.endsWith('.duckduckgo.com'))
      && parsed.pathname.startsWith('/l/')) {
      const target = parsed.searchParams.get('uddg')
      if (target) return normalizeResultUrl(target)
      return null
    }
    // Unwrap Bing click redirect links: https://www.bing.com/ck/a?...&u=a1<base64url>
    if ((parsed.hostname === 'bing.com' || parsed.hostname.endsWith('.bing.com'))
      && parsed.pathname.startsWith('/ck/a')) {
      const encoded = parsed.searchParams.get('u')
      if (encoded && encoded.startsWith('a1') && encoded.length > 2) {
        const b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/')
        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
        try {
          const decoded = Buffer.from(padded, 'base64').toString('utf8')
          if (/^https?:\/\//i.test(decoded)) return normalizeResultUrl(decoded)
        } catch {
          // Fall through to raw URL if decoding fails.
        }
      }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.href
  } catch {
    return null
  }
}

function isChallengeHtml(html: string): boolean {
  const lower = html.toLowerCase()
  return (
    lower.includes('anomaly-modal')
    || lower.includes('g-recaptcha')
    || lower.includes('cf-turnstile')
    || lower.includes('h-captcha')
    || (lower.includes('captcha') && !lower.includes('b_algo') && !lower.includes('result__a'))
  )
}

export function parseDuckDuckGoHtml(html: string, limit: number): WebSearchResultItem[] {
  if (isChallengeHtml(html)) {
    throw new Error('DuckDuckGo returned an anti-bot challenge page')
  }
  const results: WebSearchResultItem[] = []
  const seen = new Set<string>()

  const anchorPattern = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  const matches: Array<{ index: number; href: string; titleHtml: string }> = []
  let match: RegExpExecArray | null
  while ((match = anchorPattern.exec(html)) !== null) {
    matches.push({ index: match.index, href: match[1], titleHtml: match[2] })
  }

  for (let i = 0; i < matches.length && results.length < limit; i++) {
    const current = matches[i]
    const nextIndex = matches[i + 1]?.index ?? Math.min(html.length, current.index + 3500)
    const block = html.slice(current.index, nextIndex)
    const url = normalizeResultUrl(current.href)
    const title = clampChars(stripHtmlTags(current.titleHtml), 200)
    if (!url || !title || seen.has(url)) continue

    const snippetMatch = /<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(block)
    const snippet = snippetMatch ? clampChars(stripHtmlTags(snippetMatch[1]), 360) : ''

    seen.add(url)
    results.push({ rank: results.length + 1, title, url, snippet })
  }
  return results
}

export function parseBingHtml(html: string, limit: number): WebSearchResultItem[] {
  if (isChallengeHtml(html)) {
    throw new Error('Bing returned an anti-bot challenge page')
  }
  const results: WebSearchResultItem[] = []
  const seen = new Set<string>()

  const blockPattern = /<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi
  let blockMatch: RegExpExecArray | null
  while ((blockMatch = blockPattern.exec(html)) !== null && results.length < limit) {
    const block = blockMatch[1]
    const linkMatch = /<h2\b[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(block)
    if (!linkMatch) continue
    const url = normalizeResultUrl(linkMatch[1])
    const title = clampChars(stripHtmlTags(linkMatch[2]), 200)
    if (!url || !title || seen.has(url)) continue

    const snippetMatch =
      /<p\b[^>]*class="[^"]*\bb_lineclamp\d*\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block)
      ?? /<div\b[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>[\s\S]*?<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block)
      ?? /<div\b[^>]*class="[^"]*\bb_algoSlug\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)
    const snippet = snippetMatch ? clampChars(stripHtmlTags(snippetMatch[1]), 360) : ''

    seen.add(url)
    results.push({ rank: results.length + 1, title, url, snippet })
  }
  return results
}

function finalizeSearchResults(
  rawItems: ReadonlyArray<{ title: string; url: string; snippet: string }>,
  limit: number,
): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = []
  const seen = new Set<string>()
  for (const item of rawItems) {
    if (results.length >= limit) break
    const url = normalizeResultUrl(item.url)
    const title = clampChars(item.title.replace(/\s+/g, ' ').trim(), 200)
    if (!url || !title || seen.has(url)) continue
    seen.add(url)
    results.push({
      rank: results.length + 1,
      title,
      url,
      snippet: clampChars(item.snippet.replace(/\s+/g, ' ').trim(), 360),
    })
  }
  return results
}

function buildEffectiveQuery(query: string, domain?: string): string {
  const trimmed = query.trim()
  if (!domain) return trimmed
  if (/(?:^|\s)site:\S+/i.test(trimmed)) return trimmed
  return `${trimmed} site:${domain}`
}

async function fetchSearchRequest(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  options: WebToolsOptions,
): Promise<Response> {
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.searchTimeoutMs ?? defaultSearchTimeoutMs
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = AbortSignal.any([signal, timeout])
  try {
    return await fetchImpl(url, {
      ...init,
      signal: combined,
    })
  } catch (error) {
    signal.throwIfAborted()
    if (timeout.aborted) throw new Error('Search request timed out')
    throw error
  }
}

async function searchWithTavily(
  query: string,
  limit: number,
  domain: string | undefined,
  recency: WebSearchRecency | undefined,
  apiKey: string,
  signal: AbortSignal,
  options: WebToolsOptions,
): Promise<WebSearchResultItem[]> {
  const body: Record<string, unknown> = {
    api_key: apiKey,
    query: query.trim(),
    max_results: limit,
    search_depth: 'basic',
    ...(domain ? { include_domains: [domain] } : {}),
    ...(recency ? { time_range: recency } : {}),
  }
  const response = await fetchSearchRequest('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  }, signal, options)
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Tavily HTTP ${response.status}`)
  }
  const { buffer } = await readBoundedResponseBody(response, maxSearchResponseBytes, signal)
  const payload = record(JSON.parse(buffer.toString('utf8')))
  const rawList = Array.isArray(payload?.results) ? payload.results : []
  const items = rawList
    .map((entry) => record(entry))
    .filter((entry): entry is Record<string, unknown> => !!entry)
    .map((entry) => ({
      title: typeof entry.title === 'string' ? entry.title : '',
      url: typeof entry.url === 'string' ? entry.url : '',
      snippet: typeof entry.content === 'string' ? entry.content : '',
    }))
  return finalizeSearchResults(items, limit)
}

async function searchWithBrave(
  query: string,
  limit: number,
  domain: string | undefined,
  recency: WebSearchRecency | undefined,
  apiKey: string,
  signal: AbortSignal,
  options: WebToolsOptions,
): Promise<WebSearchResultItem[]> {
  const endpoint = new URL('https://api.search.brave.com/res/v1/web/search')
  endpoint.searchParams.set('q', buildEffectiveQuery(query, domain))
  endpoint.searchParams.set('count', String(limit))
  if (recency) {
    const freshnessMap: Record<WebSearchRecency, string> = { day: 'pd', week: 'pw', month: 'pm', year: 'py' }
    endpoint.searchParams.set('freshness', freshnessMap[recency])
  }
  const response = await fetchSearchRequest(endpoint.href, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'X-Subscription-Token': apiKey,
    },
  }, signal, options)
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Brave HTTP ${response.status}`)
  }
  const { buffer } = await readBoundedResponseBody(response, maxSearchResponseBytes, signal)
  const payload = record(JSON.parse(buffer.toString('utf8')))
  const web = record(payload?.web)
  const rawList = Array.isArray(web?.results) ? web.results : []
  const items = rawList
    .map((entry) => record(entry))
    .filter((entry): entry is Record<string, unknown> => !!entry)
    .map((entry) => ({
      title: typeof entry.title === 'string' ? entry.title : '',
      url: typeof entry.url === 'string' ? entry.url : '',
      snippet: typeof entry.description === 'string' ? entry.description : '',
    }))
  return finalizeSearchResults(items, limit)
}

function normalizeSearxngBaseUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw.trim())
    const loopback = parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
      || /^127\.\d+\.\d+\.\d+$/.test(parsed.hostname)
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) return null
    if (parsed.username || parsed.password || parsed.hash) return null
    return parsed
  } catch {
    return null
  }
}

async function searchWithSearxng(
  query: string,
  limit: number,
  domain: string | undefined,
  recency: WebSearchRecency | undefined,
  baseUrl: string,
  signal: AbortSignal,
  options: WebToolsOptions,
): Promise<WebSearchResultItem[]> {
  const base = normalizeSearxngBaseUrl(baseUrl)
  if (!base) throw new Error('Invalid SEARXNG_BASE_URL')
  const endpoint = new URL(base.href.replace(/\/+$/, '') + '/search')
  endpoint.searchParams.set('q', buildEffectiveQuery(query, domain))
  endpoint.searchParams.set('format', 'json')
  if (recency) endpoint.searchParams.set('time_range', recency)
  const response = await fetchSearchRequest(endpoint.href, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': options.userAgent ?? defaultWebUserAgent },
  }, signal, options)
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`SearXNG HTTP ${response.status}`)
  }
  const { buffer } = await readBoundedResponseBody(response, maxSearchResponseBytes, signal)
  const payload = record(JSON.parse(buffer.toString('utf8')))
  const rawList = Array.isArray(payload?.results) ? payload.results : []
  const items = rawList
    .map((entry) => record(entry))
    .filter((entry): entry is Record<string, unknown> => !!entry)
    .map((entry) => ({
      title: typeof entry.title === 'string' ? entry.title : '',
      url: typeof entry.url === 'string' ? entry.url : '',
      snippet: typeof entry.content === 'string' ? entry.content : '',
    }))
  return finalizeSearchResults(items, limit)
}

async function searchWithBing(
  query: string,
  limit: number,
  domain: string | undefined,
  recency: WebSearchRecency | undefined,
  signal: AbortSignal,
  options: WebToolsOptions,
): Promise<WebSearchResultItem[]> {
  const endpoint = new URL('https://www.bing.com/search')
  endpoint.searchParams.set('q', buildEffectiveQuery(query, domain))
  endpoint.searchParams.set('count', String(Math.min(20, limit + 5)))
  if (recency) {
    const ezMap: Record<WebSearchRecency, string> = {
      day: 'ex1:"ez1"',
      week: 'ex1:"ez2"',
      month: 'ex1:"ez3"',
      year: 'ex1:"ez5"',
    }
    endpoint.searchParams.set('filters', ezMap[recency])
  }
  const response = await fetchSearchRequest(endpoint.href, {
    method: 'GET',
    headers: {
      'User-Agent': options.userAgent ?? defaultWebUserAgent,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    redirect: 'follow',
  }, signal, options)
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Bing HTTP ${response.status}`)
  }
  const { buffer } = await readBoundedResponseBody(response, maxSearchResponseBytes, signal)
  const html = decodeTextBuffer(buffer, response.headers.get('content-type'))
  return parseBingHtml(html, limit)
}

async function searchWithDuckDuckGo(
  query: string,
  limit: number,
  domain: string | undefined,
  recency: WebSearchRecency | undefined,
  signal: AbortSignal,
  options: WebToolsOptions,
): Promise<WebSearchResultItem[]> {
  const endpoint = new URL('https://html.duckduckgo.com/html/')
  endpoint.searchParams.set('q', buildEffectiveQuery(query, domain))
  if (recency) {
    const dfMap: Record<WebSearchRecency, string> = { day: 'd', week: 'w', month: 'm', year: 'y' }
    endpoint.searchParams.set('df', dfMap[recency])
  }
  const response = await fetchSearchRequest(endpoint.href, {
    method: 'GET',
    headers: {
      'User-Agent': options.userAgent ?? defaultWebUserAgent,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    redirect: 'follow',
  }, signal, options)
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`DuckDuckGo HTTP ${response.status}`)
  }
  const { buffer } = await readBoundedResponseBody(response, maxSearchResponseBytes, signal)
  const html = decodeTextBuffer(buffer, response.headers.get('content-type'))
  return parseDuckDuckGoHtml(html, limit)
}

function resolveSearchChain(options: WebToolsOptions): WebSearchProvider[] {
  const env = options.env ?? process.env
  const requested = (options.searchProvider ?? env.GGBOT_WEB_SEARCH_PROVIDER ?? 'auto').trim().toLowerCase()
  const explicit: readonly WebSearchProvider[] = ['tavily', 'brave', 'searxng', 'bing', 'duckduckgo']
  if (explicit.includes(requested as WebSearchProvider)) {
    return [requested as WebSearchProvider]
  }
  const chain: WebSearchProvider[] = []
  if (env.TAVILY_API_KEY?.trim()) chain.push('tavily')
  if (env.BRAVE_API_KEY?.trim()) chain.push('brave')
  if (env.SEARXNG_BASE_URL?.trim()) chain.push('searxng')
  chain.push('bing', 'duckduckgo')
  return chain
}

const readableApplicationMimes = new Set([
  'application/xhtml+xml',
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/typescript',
  'application/x-typescript',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/x-toml',
  'application/graphql',
  'application/sql',
  'application/x-sh',
  'application/x-www-form-urlencoded',
])

function isReadableContentType(mime: string): boolean {
  if (!mime) return true
  if (mime.startsWith('text/')) return true
  if (readableApplicationMimes.has(mime)) return true
  if (mime.endsWith('+json') || mime.endsWith('+xml') || mime.endsWith('+yaml')) return true
  return false
}

function looksBinary(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 4096)
  for (let i = 0; i < sampleLength; i++) {
    if (buffer[i] === 0) return true
  }
  return false
}

export function registerWebTools(tools: ToolRegistry, options: WebToolsOptions = {}): void {
  tools.register({
    definition: {
      name: 'web_search',
      description: '联网搜索公开网页，返回标题、链接与摘要列表。',
      parameters: {
        type: 'object',
        properties: {
          query: textField('搜索关键词'),
          maxResults: integerField(`返回条数（1-${maxSearchLimit}，默认 ${defaultSearchLimit}）`, {
            minimum: 1,
            maximum: maxSearchLimit,
          }),
          domain: textField('限定域名，如 docs.python.org'),
          recency: textField('时效：day/week/month/year', 1, ['day', 'week', 'month', 'year']),
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    label: '联网搜索',
    permission: 'allow',
    async run(args, { signal }) {
      const query = args.query.trim()
      if (!query) throw new ToolRunError('搜索关键词不能为空。')
      const maxResults = parseIntInRange(args.maxResults, defaultSearchLimit, 1, maxSearchLimit, 'maxResults', { clampMax: true })
      const domain = normalizeDomain(args.domain)
      const recency = args.recency as WebSearchRecency | undefined

      const env = options.env ?? process.env
      const chain = resolveSearchChain(options)
      let succeededProvider: WebSearchProvider | null = null
      let lastError: string | null = null

      for (const provider of chain) {
        signal.throwIfAborted()
        try {
          let results: WebSearchResultItem[]
          if (provider === 'tavily') {
            const key = env.TAVILY_API_KEY?.trim()
            if (!key) throw new Error('未配置 TAVILY_API_KEY')
            results = await searchWithTavily(query, maxResults, domain, recency, key, signal, options)
          } else if (provider === 'brave') {
            const key = env.BRAVE_API_KEY?.trim()
            if (!key) throw new Error('未配置 BRAVE_API_KEY')
            results = await searchWithBrave(query, maxResults, domain, recency, key, signal, options)
          } else if (provider === 'searxng') {
            const baseUrl = env.SEARXNG_BASE_URL?.trim()
            if (!baseUrl) throw new Error('未配置 SEARXNG_BASE_URL')
            results = await searchWithSearxng(query, maxResults, domain, recency, baseUrl, signal, options)
          } else if (provider === 'bing') {
            results = await searchWithBing(query, maxResults, domain, recency, signal, options)
          } else {
            results = await searchWithDuckDuckGo(query, maxResults, domain, recency, signal, options)
          }

          succeededProvider = provider
          if (results.length > 0) {
            return {
              query,
              provider,
              count: results.length,
              results,
              ...(domain ? { domain } : {}),
              ...(recency ? { recency } : {}),
            }
          }
        } catch (error) {
          signal.throwIfAborted()
          lastError = error instanceof Error ? error.message : '搜索服务暂时不可用'
        }
      }

      if (succeededProvider) {
        return {
          query,
          provider: succeededProvider,
          count: 0,
          results: [],
          ...(domain ? { domain } : {}),
          ...(recency ? { recency } : {}),
        }
      }

      throw new ToolRunError(
        lastError
          ? `联网搜索暂时不可用（${lastError}）。请检查网络连接，或稍后重试。`
          : '联网搜索暂时不可用，请检查网络连接或稍后重试。',
      )
    },
  })

  tools.register({
    definition: {
      name: 'web_fetch',
      description: '抓取公开 http/https 网页并提取正文，支持 startChar 分页续读。',
      parameters: {
        type: 'object',
        properties: {
          url: textField('公开网页 URL'),
          startChar: integerField('起始字符偏移，默认 0', { minimum: 0 }),
          maxChars: integerField(`返回字符数（${minFetchMaxChars}-${maxFetchMaxChars}，默认 ${defaultFetchMaxChars}）`, {
            minimum: minFetchMaxChars,
            maximum: maxFetchMaxChars,
          }),
          raw: booleanField('是否返回原文，默认 false'),
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
    label: '读取网页内容',
    permission: 'allow',
    async run(args, { signal }) {
      const startChar = parseIntInRange(args.startChar, 0, 0, 10_000_000, 'startChar')
      const maxChars = parseIntInRange(args.maxChars, defaultFetchMaxChars, minFetchMaxChars, maxFetchMaxChars, 'maxChars', {
        clampMax: true,
      })
      const raw = args.raw === 'true'

      const { response, finalUrl } = await fetchPublicUrl(args.url, signal, options)
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new ToolRunError(`目标网页返回 HTTP ${response.status}，无法读取内容。`)
      }

      const contentTypeHeader = response.headers.get('content-type')
      const { mime } = extractContentType(contentTypeHeader)
      if (!isReadableContentType(mime)) {
        await response.body?.cancel().catch(() => {})
        throw new ToolRunError(`不支持读取该内容类型（${mime}），web_fetch 仅支持网页与文本内容。`)
      }

      const { buffer, truncated: sourceTruncated } = await readBoundedResponseBody(response, maxFetchResponseBytes, signal)
      signal.throwIfAborted()

      if (looksBinary(buffer)) {
        throw new ToolRunError('目标响应包含二进制数据，web_fetch 仅支持网页与文本内容。')
      }

      const decoded = decodeTextBuffer(buffer, contentTypeHeader)
      const isHtml = mime === 'text/html' || mime === 'application/xhtml+xml'
        || (!mime && /^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(decoded))
      const isJson = mime === 'application/json' || mime.endsWith('+json')

      let title: string | undefined
      let description: string | undefined
      let fullText: string

      if (isHtml && !raw) {
        const extracted = extractHtmlContent(decoded, finalUrl)
        title = extracted.title
        description = extracted.description
        fullText = extracted.content
      } else if (isJson && !raw && buffer.length <= maxPrettyJsonBytes) {
        try {
          fullText = JSON.stringify(JSON.parse(decoded), null, 2)
        } catch {
          fullText = decoded
        }
      } else {
        fullText = decoded.replace(/\r\n?/g, '\n')
      }

      const points = Array.from(fullText)
      const totalChars = points.length
      if (totalChars === 0) {
        return {
          url: args.url.trim(),
          finalUrl,
          status: response.status,
          contentType: mime || 'text/plain',
          ...(title ? { title } : {}),
          ...(description ? { description } : {}),
          startChar: 0,
          endChar: 0,
          totalChars: 0,
          content: '',
          hasMore: false,
          ...(sourceTruncated ? { sourceTruncated: true } : {}),
        }
      }

      if (startChar >= totalChars) {
        throw new ToolRunError(`起始位置 ${startChar} 超出网页正文总长度（共 ${totalChars} 字符）。`)
      }

      const endChar = Math.min(totalChars, startChar + maxChars)
      const content = points.slice(startChar, endChar).join('')
      const hasMore = endChar < totalChars

      return {
        url: args.url.trim(),
        finalUrl,
        status: response.status,
        contentType: mime || (isHtml ? 'text/html' : 'text/plain'),
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        startChar,
        endChar,
        totalChars,
        content,
        hasMore,
        ...(hasMore ? { nextStartChar: endChar } : {}),
        ...(sourceTruncated ? { sourceTruncated: true } : {}),
      }
    },
  })
}
