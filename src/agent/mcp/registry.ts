import type { McpCatalogEndpoint, McpCatalogEntry, McpCatalogPage } from '../../shared/mcp.ts'
import { McpError } from '../../storage/mcp-store.ts'
import { readResponseObject, record, ResponseBodyError } from '../http-response.ts'
import { normalizeMcpUrl } from './config.ts'

const registry = 'https://registry.modelcontextprotocol.io'
const serversPath = '/v0.1/servers'
const registryMeta = 'io.modelcontextprotocol.registry/official'
const pageSize = 24
const responseLimit = 1024 * 1024

function serverName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && /^[a-z0-9.-]+\/[a-z0-9._-]+$/i.test(value)
}

function serverVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && !!value.trim()
    && !/[\x00-\x1f\x7f/\\]/u.test(value) && value !== '.' && value !== '..' && value !== 'latest'
}

function registryEndpoint(value: unknown): string | null {
  if (typeof value !== 'string' || /[{}\s]/u.test(value)) return null
  const url = normalizeMcpUrl(value)
  return url?.startsWith('https://') ? url : null
}

function readEndpoint(remote: Record<string, unknown>): McpCatalogEndpoint | string {
  const url = registryEndpoint(remote.url)
  if (!url) return typeof remote.url === 'string' && /[{}]/.test(remote.url)
    ? '需要先填写端点变量。' : '该条目需要有效的 HTTPS 端点。'

  let bearer: McpCatalogEndpoint['bearer'] = null
  const headers = Array.isArray(remote.headers) ? remote.headers : []
  for (const value of headers) {
    const header = record(value)
    if (!header || typeof header.name !== 'string') continue
    const authorization = header.name.toLowerCase() === 'authorization'
      && (header.value === undefined || (typeof header.value === 'string' && /^Bearer\s+/i.test(header.value)))
    if (authorization) {
      if (header.isRequired === true) bearer = 'required'
      else bearer ??= 'optional'
    } else if (header.isRequired === true) {
      return '需要配置自定义 HTTP 请求头。'
    }
  }
  return { url, bearer }
}

function readServer(value: unknown): McpCatalogEntry | undefined {
  const entry = record(value)
  const server = record(entry?.server)
  const metadata = record(record(entry?._meta)?.[registryMeta])
  if (!server || !serverName(server.name) || !serverVersion(server.version) || metadata?.status !== 'active') {
    return undefined
  }

  const endpoints = new Map<string, McpCatalogEndpoint>()
  const reasons = new Set<string>()
  for (const value of Array.isArray(server.remotes) ? server.remotes : []) {
    const remote = record(value)
    if (remote?.type !== 'streamable-http') continue
    const endpoint = readEndpoint(remote)
    if (typeof endpoint === 'string') reasons.add(endpoint)
    else if (!endpoints.has(endpoint.url)) endpoints.set(endpoint.url, endpoint)
  }
  const title = typeof server.title === 'string' ? server.title.replace(/\s+/gu, ' ').replace(/\0/g, '').trim() : ''
  return {
    name: server.name,
    title: (title || server.name).slice(0, 120),
    version: server.version,
    description: typeof server.description === 'string' ? server.description.slice(0, 2000).trim() : '',
    endpoints: [...endpoints.values()],
    unavailable: endpoints.size ? null : [...reasons].join(' ') || (Array.isArray(server.packages) && server.packages.length
      ? '该条目提供安装包，需要手动配置。' : '该条目未提供 Streamable HTTP 端点。'),
  }
}

export class McpRegistry {
  readonly #fetch: typeof fetch

  constructor(fetcher = fetch) {
    this.#fetch = fetcher
  }

  async browse(query: unknown, cursor: unknown): Promise<McpCatalogPage> {
    if (typeof query !== 'string' || query.length > 200 || /[\x00-\x1f\x7f]/u.test(query)
      || (cursor !== null && (typeof cursor !== 'string' || !cursor || cursor.length > 2048))) {
      throw new McpError('无法识别 MCP 目录搜索条件。')
    }
    const term = query.trim()
    if (term && [...term].length < 3) throw new McpError('搜索词至少需要 3 个字符。')

    const url = new URL(serversPath, registry)
    url.searchParams.set('version', 'latest')
    url.searchParams.set('limit', String(pageSize))
    if (term) url.searchParams.set('search', term)
    if (cursor) url.searchParams.set('cursor', cursor)
    const data = await this.#request(url)
    if (!Array.isArray(data.servers)) throw new McpError('官方 MCP 目录返回了无法识别的服务列表。')
    const next = record(data.metadata)?.nextCursor
    return {
      entries: data.servers.map(readServer).filter((entry) => entry !== undefined),
      nextCursor: typeof next === 'string' && next && next !== cursor && next.length <= 2048 ? next : null,
    }
  }

  async resolve(selection: unknown): Promise<{ title: string; endpoint: McpCatalogEndpoint }> {
    const item = record(selection)
    const url = registryEndpoint(item?.url)
    if (!serverName(item?.name) || !serverVersion(item?.version) || !url) {
      throw new McpError('无法识别所选的 MCP 服务或端点。')
    }
    const detail = new URL(serversPath + '/' + encodeURIComponent(item.name)
      + '/versions/' + encodeURIComponent(item.version), registry)
    const entry = readServer(await this.#request(detail))
    if (entry?.name !== item.name || entry.version !== item.version) {
      throw new McpError('该版本已下架或不可用，请刷新目录后重试。')
    }
    const endpoint = entry.endpoints.find((candidate) => candidate.url === url)
    if (!endpoint) throw new McpError('该端点已变更或需要手动配置，请刷新目录。')
    return { title: entry.title, endpoint }
  }

  async #request(url: URL): Promise<Record<string, unknown>> {
    try {
      const response = await this.#fetch(url, {
        headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(12_000),
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        if (response.status === 404) throw new McpError('官方 MCP 目录已找不到该服务，请刷新目录。')
        if (response.status === 429) throw new McpError('官方 MCP 目录请求过于频繁，请稍后重试。')
        throw new McpError('官方 MCP 目录返回 HTTP ' + response.status + '，请稍后重试。')
      }
      return await readResponseObject(response, responseLimit)
    } catch (error) {
      if (error instanceof McpError) throw error
      if (error instanceof ResponseBodyError) throw new McpError(error.message)
      throw new McpError('无法访问官方 MCP 目录，请检查网络后重试。')
    }
  }
}
