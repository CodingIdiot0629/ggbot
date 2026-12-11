import { getServers as getDnsServers } from 'node:dns'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { ToolRunError } from './tool-registry.ts'

export type LookupAddress = { address: string; family: number }
export type HostLookup = (hostname: string) => Promise<readonly LookupAddress[]>

export interface WebNetworkOptions {
  fetch?: typeof fetch
  lookup?: HostLookup
  allowPrivateHosts?: boolean
  localAddresses?: Iterable<string>
  timeoutMs?: number
  maxRedirects?: number
  userAgent?: string
}

export const defaultWebUserAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const maxUrlLength = 4096
const defaultTimeoutMs = 20_000
const defaultMaxRedirects = 5

const blockedHostSuffixes = ['.localhost', '.local', '.internal', '.home.arpa', '.localdomain']

const namedHtmlEntities: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  times: '×',
  divide: '÷',
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    value = (value << 8) | octet
  }
  return value >>> 0
}

function ipv4InCidr(ipNum: number, base: string, prefix: number): boolean {
  const baseNum = parseIpv4(base)
  if (baseNum === null) return false
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return (ipNum & mask) === (baseNum & mask)
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const num = parseIpv4(ip)
  if (num === null) return true
  return (
    ipv4InCidr(num, '0.0.0.0', 8)        // Current network / unspecified
    || ipv4InCidr(num, '10.0.0.0', 8)    // RFC1918 private
    || ipv4InCidr(num, '100.64.0.0', 10) // CGNAT / shared address space
    || ipv4InCidr(num, '127.0.0.0', 8)   // Loopback
    || ipv4InCidr(num, '169.254.0.0', 16)// Link-local & cloud metadata
    || ipv4InCidr(num, '172.16.0.0', 12) // RFC1918 private
    || ipv4InCidr(num, '192.0.0.0', 24)  // IETF protocol assignments
    || ipv4InCidr(num, '192.0.2.0', 24)  // TEST-NET-1
    || ipv4InCidr(num, '192.168.0.0', 16)// RFC1918 private
    || ipv4InCidr(num, '198.18.0.0', 15) // Benchmarking
    || ipv4InCidr(num, '198.51.100.0', 24)// TEST-NET-2
    || ipv4InCidr(num, '203.0.113.0', 24)// TEST-NET-3
    || ipv4InCidr(num, '224.0.0.0', 4)   // Multicast
    || ipv4InCidr(num, '240.0.0.0', 4)   // Reserved / broadcast
  )
}

function expandIpv6(ip: string): number[] | null {
  let raw = ip.trim().toLowerCase()
  const zoneIndex = raw.indexOf('%')
  if (zoneIndex >= 0) raw = raw.slice(0, zoneIndex)
  if (raw.startsWith('[') && raw.endsWith(']')) raw = raw.slice(1, -1)

  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups.
  const lastColon = raw.lastIndexOf(':')
  if (lastColon >= 0 && raw.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(raw.slice(lastColon + 1))
    if (v4 === null) return null
    const high = ((v4 >>> 16) & 0xffff).toString(16)
    const low = (v4 & 0xffff).toString(16)
    raw = raw.slice(0, lastColon + 1) + high + ':' + low
  }

  const halves = raw.split('::')
  if (halves.length > 2) return null

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return []
    const items = segment.split(':')
    const out: number[] = []
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null
      out.push(Number.parseInt(item, 16))
    }
    return out
  }

  const left = parseGroups(halves[0])
  const right = halves.length === 2 ? parseGroups(halves[1]) : []
  if (!left || !right) return null

  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '').split('%')[0]
  const family = isIP(cleaned)
  if (family === 4) return isPrivateOrReservedIpv4(cleaned)
  if (family !== 6) return true

  const groups = expandIpv6(cleaned)
  if (!groups) return true

  const isAllZeroPrefix = (count: number) => groups.slice(0, count).every((g) => g === 0)

  // :: (unspecified) and ::1 (loopback)
  if (isAllZeroPrefix(7) && (groups[7] === 0 || groups[7] === 1)) return true

  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (isAllZeroPrefix(5) && groups[5] === 0xffff) {
    const v4 = `${groups[6] >>> 8}.${groups[6] & 0xff}.${groups[7] >>> 8}.${groups[7] & 0xff}`
    return isPrivateOrReservedIpv4(v4)
  }

  // ::/96 deprecated IPv4-compatible IPv6
  if (isAllZeroPrefix(6)) {
    const v4 = `${groups[6] >>> 8}.${groups[6] & 0xff}.${groups[7] >>> 8}.${groups[7] & 0xff}`
    return isPrivateOrReservedIpv4(v4)
  }

  // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && (groups[2] === 0 || groups[2] === 1)) {
    const v4 = `${groups[6] >>> 8}.${groups[6] & 0xff}.${groups[7] >>> 8}.${groups[7] & 0xff}`
    if (groups[2] === 1 || isPrivateOrReservedIpv4(v4)) return true
  }

  // 100::/64 discard-only
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true

  // 2001:db8::/32 documentation
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true

  // fc00::/7 unique local addresses
  if ((groups[0] & 0xfe00) === 0xfc00) return true

  // fe80::/10 link-local, fec0::/10 deprecated site-local
  if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xffc0) === 0xfec0) return true

  // ff00::/8 multicast
  if ((groups[0] & 0xff00) === 0xff00) return true

  return false
}

function isFakeIpv4(ip: string): boolean {
  const num = parseIpv4(ip)
  if (num === null || !ipv4InCidr(num, '198.18.0.0', 15)) return false
  // Exclude subnet network base and /16 or /15 broadcast boundaries.
  if (num === 0xc6120000 || num === 0xc612ffff || num === 0xc613ffff) return false
  return true
}

/**
 * Checks whether an IP belongs to standard TUN / transparent-proxy Fake-IP pools:
 * - IPv4 `198.18.0.0/15` (Clash, Mihomo, sing-box, Surge, V2Ray/Xray Fake-IP, including `::ffff:198.18.0.0/111`)
 * - IPv6 `fc00::/18` (Mihomo `fake-ip-range6` and sing-box `inet6_range` default; distinct from RFC 4193 `fd00::/8` ULA)
 *
 * Fake-IPs are only permitted as DNS lookup results for non-blocked domain names (never as literal URL hosts),
 * and addresses assigned to local interfaces or system DNS servers are still rejected.
 */
export function isProxyFakeIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '').split('%')[0]
  const family = isIP(cleaned)
  if (family === 4) return isFakeIpv4(cleaned)
  if (family !== 6) return false

  const groups = expandIpv6(cleaned)
  if (!groups) return false

  // ::ffff:198.18.0.0/111 IPv4-mapped Fake-IP
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const v4 = `${groups[6] >>> 8}.${groups[6] & 0xff}.${groups[7] >>> 8}.${groups[7] & 0xff}`
    return isFakeIpv4(v4)
  }

  // fc00::/18 Fake-IPv6 pool (exclude fc00:: subnet base, fc00::1 gateway, and /18 broadcast)
  if (groups[0] === 0xfc00 && (groups[1] & 0xc000) === 0) {
    const midZero = groups[1] === 0 && groups[2] === 0 && groups[3] === 0
      && groups[4] === 0 && groups[5] === 0 && groups[6] === 0
    if (midZero && (groups[7] === 0 || groups[7] === 1)) return false
    if (groups[1] === 0x3fff && groups.slice(2).every((g) => g === 0xffff)) return false
    return true
  }

  return false
}

function canonicalizeIp(raw: string): string | null {
  let candidate = raw.trim().toLowerCase()
  if (!candidate) return null
  if (candidate.startsWith('[')) {
    const closeIdx = candidate.indexOf(']')
    if (closeIdx < 0) return null
    candidate = candidate.slice(1, closeIdx)
  } else {
    const firstColon = candidate.indexOf(':')
    if (firstColon >= 0 && firstColon === candidate.lastIndexOf(':')) {
      candidate = candidate.slice(0, firstColon)
    }
  }
  const zoneIdx = candidate.indexOf('%')
  if (zoneIdx >= 0) candidate = candidate.slice(0, zoneIdx)

  const family = isIP(candidate)
  if (family === 4) {
    const num = parseIpv4(candidate)
    if (num === null) return null
    return `${(num >>> 24) & 0xff}.${(num >>> 16) & 0xff}.${(num >>> 8) & 0xff}.${num & 0xff}`
  }
  if (family === 6) {
    const groups = expandIpv6(candidate)
    if (!groups) return null
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      return `${groups[6] >>> 8}.${groups[6] & 0xff}.${groups[7] >>> 8}.${groups[7] & 0xff}`
    }
    return groups.map((g) => g.toString(16)).join(':')
  }
  return null
}

const localIpCacheTtlMs = 5_000
let cachedSystemLocalIps: { expiresAt: number; ips: ReadonlySet<string> } | null = null

function getSystemLocalIps(): ReadonlySet<string> {
  const now = Date.now()
  if (cachedSystemLocalIps && now < cachedSystemLocalIps.expiresAt) {
    return cachedSystemLocalIps.ips
  }
  const ips = new Set<string>()
  try {
    for (const entries of Object.values(networkInterfaces())) {
      if (!entries) continue
      for (const entry of entries) {
        const canonical = canonicalizeIp(entry.address)
        if (canonical) ips.add(canonical)
      }
    }
  } catch {
    // Ignore OS interface enumeration errors in restricted environments.
  }
  try {
    for (const server of getDnsServers()) {
      const canonical = canonicalizeIp(server)
      if (canonical) ips.add(canonical)
    }
  } catch {
    // Ignore DNS server query errors.
  }
  cachedSystemLocalIps = { expiresAt: now + localIpCacheTtlMs, ips }
  return ips
}

function resolveLocalIpSet(override?: Iterable<string>): ReadonlySet<string> {
  if (!override) return getSystemLocalIps()
  const ips = new Set<string>()
  for (const item of override) {
    const canonical = canonicalizeIp(item)
    if (canonical) ips.add(canonical)
  }
  return ips
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, '')
  if (!normalized) return true
  if (normalized === 'localhost') return true
  if (blockedHostSuffixes.some((suffix) => normalized.endsWith(suffix))) return true
  // Bare integer or hex IPv4 aliases like http://2130706433 or http://0x7f000001 are already normalized by URL(),
  // but reject non-dotted single-label hostnames to avoid internal intranet shortnames.
  const bare = normalized.replace(/^\[|\]$/g, '')
  if (!isIP(bare) && !bare.includes('.')) return true
  return false
}

const defaultLookup: HostLookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true })

export async function validatePublicUrl(
  rawUrl: string,
  options: Pick<WebNetworkOptions, 'lookup' | 'allowPrivateHosts' | 'localAddresses'> = {},
): Promise<URL> {
  if (typeof rawUrl !== 'string') throw new ToolRunError('请输入有效的网页 URL。')
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > maxUrlLength || /[\r\n\0\t]/.test(trimmed)) {
    throw new ToolRunError('网页 URL 格式无效或长度超出限制。')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ToolRunError('无法解析该 URL，请提供完整的 http:// 或 https:// 地址。')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolRunError(`不支持的协议（${parsed.protocol}），仅允许访问 http:// 或 https:// 公开网页。`)
  }
  if (parsed.username || parsed.password) {
    throw new ToolRunError('URL 中不允许包含用户名或密码凭据。')
  }

  if (options.allowPrivateHosts) return parsed

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isBlockedHostname(hostname)) {
    throw new ToolRunError('出于安全限制，不允许访问本机或内网地址。')
  }

  if (isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new ToolRunError('出于安全限制，不允许访问本机或内网地址。')
    }
    return parsed
  }

  const lookup = options.lookup ?? defaultLookup
  let addresses: readonly LookupAddress[]
  try {
    addresses = await lookup(hostname)
  } catch {
    throw new ToolRunError(`无法解析域名 ${hostname}，请检查网址或网络连接。`)
  }
  if (!addresses.length) {
    throw new ToolRunError(`域名 ${hostname} 未返回可用 IP 地址。`)
  }
  let localIps: ReadonlySet<string> | null = null
  for (const entry of addresses) {
    if (!isPrivateOrReservedIp(entry.address)) continue
    if (isProxyFakeIp(entry.address)) {
      localIps ??= resolveLocalIpSet(options.localAddresses)
      const canonical = canonicalizeIp(entry.address)
      if (canonical && !localIps.has(canonical)) continue
    }
    throw new ToolRunError('出于安全限制，不允许访问解析到本机或内网的地址。')
  }
  return parsed
}

export interface SafeFetchResult {
  response: Response
  finalUrl: string
}

export async function fetchPublicUrl(
  rawUrl: string,
  signal: AbortSignal,
  options: WebNetworkOptions & { headers?: Record<string, string> } = {},
): Promise<SafeFetchResult> {
  const fetchImpl = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
  const maxRedirects = options.maxRedirects ?? defaultMaxRedirects
  const userAgent = options.userAgent ?? defaultWebUserAgent

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combinedSignal = AbortSignal.any([signal, timeoutSignal])

  let currentUrl = await validatePublicUrl(rawUrl, options)
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,application/json;q=0.8,*/*;q=0.5',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...options.headers,
  }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    signal.throwIfAborted()
    let response: Response
    try {
      response = await fetchImpl(currentUrl.href, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: combinedSignal,
      })
    } catch (error) {
      signal.throwIfAborted()
      if (timeoutSignal.aborted) {
        throw new ToolRunError(`请求超时（>${Math.round(timeoutMs / 1000)} 秒），目标站点响应过慢或无法连接。`)
      }
      const message = error instanceof Error ? error.message.trim() : ''
      throw new ToolRunError(message ? `网络请求失败：${message}` : '网络请求失败，请检查网络连接。')
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location) {
        throw new ToolRunError(`目标网页返回了重定向状态（HTTP ${response.status}），但未提供跳转地址。`)
      }
      if (hop === maxRedirects) {
        throw new ToolRunError(`网页重定向次数过多（超过 ${maxRedirects} 次）。`)
      }
      let nextHref: string
      try {
        nextHref = new URL(location, currentUrl).href
      } catch {
        throw new ToolRunError('网页返回了无效的重定向地址。')
      }
      currentUrl = await validatePublicUrl(nextHref, options)
      continue
    }

    return { response, finalUrl: currentUrl.href }
  }

  throw new ToolRunError('网页重定向次数过多。')
}

export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  if (!response.body) {
    return { buffer: Buffer.alloc(0), truncated: false }
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.length === 0) continue
      const remaining = maxBytes - total
      if (value.length > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining))
          total += remaining
        }
        truncated = true
        break
      }
      chunks.push(value)
      total += value.length
    }
    return { buffer: Buffer.concat(chunks, total), truncated }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export function extractContentType(header: string | null): { mime: string; charset: string | null } {
  if (!header) return { mime: '', charset: null }
  const parts = header.split(';').map((part) => part.trim())
  const mime = (parts[0] ?? '').toLowerCase()
  let charset: string | null = null
  for (const part of parts.slice(1)) {
    const match = /^charset\s*=\s*["']?([^"'\s;]+)["']?$/i.exec(part)
    if (match) {
      charset = match[1].toLowerCase()
      break
    }
  }
  return { mime, charset }
}

function sniffHtmlCharset(buffer: Buffer): string | null {
  const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1')
  const direct = /<meta\b[^>]*\bcharset\s*=\s*["']?\s*([a-z0-9._-]+)/i.exec(head)
  if (direct) return direct[1].toLowerCase()
  const equiv = /<meta\b[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([a-z0-9._-]+)/i.exec(head)
  if (equiv) return equiv[1].toLowerCase()
  return null
}

export function decodeTextBuffer(buffer: Buffer, contentTypeHeader: string | null): string {
  const { mime, charset: headerCharset } = extractContentType(contentTypeHeader)
  const charset = headerCharset ?? (mime.includes('html') ? sniffHtmlCharset(buffer) : null) ?? 'utf-8'
  try {
    return new TextDecoder(charset, { fatal: false }).decode(buffer)
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer)
  }
}

export function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16)
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code)
        } catch {
          return full
        }
      }
      return full
    }
    if (dec) {
      const code = Number.parseInt(dec, 10)
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code)
        } catch {
          return full
        }
      }
      return full
    }
    const mapped = namedHtmlEntities[named.toLowerCase()]
    return mapped ?? full
  })
}

export function stripHtmlTags(input: string): string {
  return decodeHtmlEntities(input.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

export interface ExtractedHtmlDocument {
  title?: string
  description?: string
  content: string
}

function extractTagInnerHtml(html: string, tag: string): string | null {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(html)
  return match ? match[1] : null
}

function extractMetaDescription(html: string): string | undefined {
  const patterns = [
    /<meta\b[^>]*\b(?:name|property)\s*=\s*["'](?:description|og:description)["'][^>]*\bcontent\s*=\s*["']([^"']*)["'][^>]*>/i,
    /<meta\b[^>]*\bcontent\s*=\s*["']([^"']*)["'][^>]*\b(?:name|property)\s*=\s*["'](?:description|og:description)["'][^>]*>/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(html)
    if (match?.[1]) {
      const cleaned = decodeHtmlEntities(match[1]).replace(/\s+/g, ' ').trim()
      if (cleaned) return cleaned.slice(0, 400)
    }
  }
  return undefined
}

function resolveLinkHref(rawHref: string, baseUrl?: string): string | null {
  const href = decodeHtmlEntities(rawHref).trim()
  if (!href || href.startsWith('#') || /^(?:javascript|mailto|tel|data):/i.test(href)) return null
  try {
    const resolved = baseUrl ? new URL(href, baseUrl) : new URL(href)
    return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.href : null
  } catch {
    return null
  }
}

export function extractHtmlContent(html: string, baseUrl?: string): ExtractedHtmlDocument {
  const rawTitle = extractTagInnerHtml(html, 'title')
  const title = rawTitle ? stripHtmlTags(rawTitle).slice(0, 240) || undefined : undefined
  const description = extractMetaDescription(html)

  // Strip non-content elements early.
  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')

  // Prefer <main> or <article> when it contains meaningful content.
  const mainCandidate = extractTagInnerHtml(cleaned, 'main') ?? extractTagInnerHtml(cleaned, 'article')
  if (mainCandidate && stripHtmlTags(mainCandidate).length >= 200) {
    cleaned = mainCandidate
  } else {
    const body = extractTagInnerHtml(cleaned, 'body')
    if (body) cleaned = body
    const withoutChrome = cleaned.replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    if (stripHtmlTags(withoutChrome).length >= 160) {
      cleaned = withoutChrome
    }
  }

  // Preserve <pre> blocks using placeholders so whitespace normalization won't flatten code blocks.
  const codeBlocks: string[] = []
  cleaned = cleaned.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_match, inner: string) => {
    const codeText = decodeHtmlEntities(inner.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
      .replace(/\r\n?/g, '\n')
      .replace(/^\n+|\n+$/g, '')
    const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`
    codeBlocks.push(codeText ? `\n\n\`\`\`\n${codeText}\n\`\`\`\n\n` : '')
    return token
  })

  // Inline code
  cleaned = cleaned.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_match, inner: string) => {
    const text = stripHtmlTags(inner)
    return text ? `\`${text.replace(/`/g, "'")}\`` : ''
  })

  // Anchor links -> [text](url)
  cleaned = cleaned.replace(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi,
    (_match, dq: string | undefined, sq: string | undefined, uq: string | undefined, inner: string) => {
      const label = stripHtmlTags(inner)
      if (!label) return ''
      const resolved = resolveLinkHref(dq ?? sq ?? uq ?? '', baseUrl)
      if (!resolved || resolved === label) return label
      return `[${label}](${resolved})`
    })

  // Headings
  cleaned = cleaned.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_match, level: string, inner: string) => {
    const text = stripHtmlTags(inner)
    if (!text) return ''
    return `\n\n${'#'.repeat(Number(level))} ${text}\n\n`
  })

  // Blockquotes
  cleaned = cleaned.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_match, inner: string) => {
    const text = stripHtmlTags(inner)
    if (!text) return ''
    return `\n\n> ${text}\n\n`
  })

  // List items & structural elements
  cleaned = cleaned
    .replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<\/(t[dh])>\s*<(t[dh])\b[^>]*>/gi, ' | ')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/(p|div|section|article|main|table|ul|ol|dl|dt|dd|figure|figcaption|header|footer|aside)>/gi, '\n\n')
    .replace(/<(p|div|section|article|main|table|ul|ol|dl|tr)\b[^>]*>/gi, '\n')

  // Remove remaining HTML tags and decode entities
  let text = decodeHtmlEntities(cleaned.replace(/<[^>]+>/g, ''))
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  // Restore preserved code blocks
  text = text.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_match, index: string) => codeBlocks[Number(index)] ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    content: text,
  }
}
