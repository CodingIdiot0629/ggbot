import type { LibrarySkill, OnlineSkill, OnlineSkillCategory, OnlineSkillOrigin, OnlineSkillPage } from '../../shared/skills.ts'
import { isVersion, OnlineSkillError, record, responseBytes, responseObject, retryAfter } from './online-skill-http.ts'
import { archiveDownloadLimit, importSkillArchive } from './skill-archive.ts'
import type { Skills } from './skills.ts'

const registry = 'https://api.skillhub.cn'
const pageSize = 20
const maxPage = 100_000
const sortFields = { recommended: 'score', downloads: 'downloads', updated: 'updated_at' } as const

function isKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d][a-z\d_.-]{0,159}$/i.test(value)
}

function originFor(owner: string, slug: string, version: string): OnlineSkillOrigin {
  return { provider: 'skillhub', owner, slug, version, revision: 'version:' + version }
}

function parseSkill(value: unknown): Omit<OnlineSkill, 'installed'> | undefined {
  const item = record(value)
  if (!item || !isKey(item.slug) || !isKey(item.ownerName)) return
  const summary = typeof item.description_zh === 'string' && item.description_zh.trim() ? item.description_zh : item.description
  return {
    slug: item.slug,
    owner: item.ownerName,
    name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 200) : item.slug,
    summary: typeof summary === 'string' ? summary.trim().slice(0, 1000) : '',
    version: isVersion(item.version) ? item.version : null,
    categories: isKey(item.category) ? [item.category] : [],
    downloads: typeof item.downloads === 'number' && Number.isSafeInteger(item.downloads) && item.downloads >= 0 ? item.downloads : null,
  }
}

async function responseData(response: Response): Promise<Record<string, unknown>> {
  const body = await responseObject(response)
  if (body.code === undefined) return body
  const data = record(body.data)
  if (body.code === 0 && data) return data
  throw new OnlineSkillError('腾讯 SkillHub 暂时无法提供数据，请稍后重试。')
}

export function skillHubListing(_owner: unknown, slug: unknown): string {
  if (!isKey(slug)) throw new OnlineSkillError('无法识别腾讯 SkillHub 条目。')
  return 'https://skillhub.cn/skills/' + encodeURIComponent(slug)
}

export class SkillHub {
  readonly #skills: Skills
  readonly #fetch: typeof fetch
  readonly #installing = new Map<string, Promise<LibrarySkill>>()
  readonly #pages = new Map<string, { expires: number; items: Array<Omit<OnlineSkill, 'installed'>>; nextCursor: string | null }>()
  #categories?: { expires: number; items: OnlineSkillCategory[] }
  #retryAt = 0

  constructor(skills: Skills, request = fetch) {
    this.#skills = skills
    this.#fetch = request
  }

  async categories(): Promise<OnlineSkillCategory[]> {
    if (this.#categories && this.#categories.expires > Date.now()) return this.#categories.items
    const { items } = await responseData(await this.#request(new URL('/api/v1/categories', registry)))
    if (!Array.isArray(items)) throw new OnlineSkillError('腾讯 SkillHub 返回了无法识别的分类列表。')
    const categories = new Map<string, OnlineSkillCategory>()
    for (const item of items.slice(0, 100)) {
      const { key, name, active } = record(item) ?? {}
      if (active !== false && isKey(key) && typeof name === 'string' && name.trim()) {
        categories.set(key, { slug: key, label: name.trim().slice(0, 120) })
      }
    }
    const result = [...categories.values()]
    this.#categories = { items: result, expires: Date.now() + 5 * 60_000 }
    return result
  }

  async search(query: unknown, category: unknown = null): Promise<OnlineSkill[]> {
    if (typeof query !== 'string' || !query.trim() || query.length > 160) throw new OnlineSkillError('请输入 1 到 160 个字符的搜索词。')
    return (await this.#list('score', 1, category, query.trim())).items
  }

  async browse(sort: unknown, cursor: unknown, category: unknown = null): Promise<OnlineSkillPage> {
    if ((sort !== 'recommended' && sort !== 'downloads' && sort !== 'updated')
      || (cursor !== null && (typeof cursor !== 'string' || !/^[1-9]\d{0,5}$/.test(cursor) || Number(cursor) > maxPage))) {
      throw new OnlineSkillError('无法识别腾讯 SkillHub 浏览请求。')
    }
    return this.#list(sortFields[sort], cursor === null ? 1 : Number(cursor), category)
  }

  async #list(sort: string, pageNumber: number, category: unknown, keyword?: string): Promise<OnlineSkillPage> {
    if (category !== null && !isKey(category)) throw new OnlineSkillError('无法识别腾讯 SkillHub 分类。')
    const url = new URL('/api/skills', registry)
    url.search = new URLSearchParams({ sortBy: sort, order: 'desc', page: String(pageNumber), pageSize: String(pageSize) }).toString()
    if (category) url.searchParams.set('category', category)
    if (keyword) url.searchParams.set('keyword', keyword)
    const key = url.href
    let cached = this.#pages.get(key)
    if (!cached || cached.expires <= Date.now()) {
      const { skills, total } = await responseData(await this.#request(url))
      if (!Array.isArray(skills) || typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
        throw new OnlineSkillError('腾讯 SkillHub 返回了无法识别的 Skill 列表。')
      }
      const items = skills.slice(0, pageSize).flatMap((value) => {
        const item = parseSkill(value)
        return item ? [item] : []
      })
      const nextCursor = pageNumber * pageSize < total && pageNumber < maxPage ? String(pageNumber + 1) : null
      cached = { expires: Date.now() + 30_000, items, nextCursor }
      this.#pages.delete(key)
      if (this.#pages.size >= 64) this.#pages.delete(this.#pages.keys().next().value!)
      this.#pages.set(key, cached)
    }
    return {
      nextCursor: cached.nextCursor,
      items: cached.items.map((item) => ({
        ...item, installed: !!item.version && !!this.#skills.findByOrigin(originFor(item.owner, item.slug, item.version)),
      })),
    }
  }

  async install(owner: unknown, slug: unknown, version: unknown): Promise<LibrarySkill> {
    if (!isKey(owner) || !isKey(slug) || (version !== null && !isVersion(version))) {
      throw new OnlineSkillError('无法识别腾讯 SkillHub 条目或版本。')
    }
    const key = owner + '/' + slug + '@' + (version ?? '')
    const pending = this.#installing.get(key)
    if (pending) return pending
    const installing = this.#install(owner, slug, version)
    this.#installing.set(key, installing)
    try {
      return await installing
    } finally {
      this.#installing.delete(key)
    }
  }

  async #install(owner: string, slug: string, version: string | null): Promise<LibrarySkill> {
    if (version === null) {
      const url = new URL('/api/v1/skills/' + encodeURIComponent(slug), registry)
      const { skill, owner: publisher, latestVersion } = await responseData(await this.#request(url))
      if (record(skill)?.slug !== slug || record(publisher)?.handle !== owner) {
        throw new OnlineSkillError('腾讯 SkillHub 返回的作者或 Skill 与所选条目不符。')
      }
      const latest = record(latestVersion)?.version
      if (!isVersion(latest)) throw new OnlineSkillError('腾讯 SkillHub 没有返回可识别的下载版本。')
      version = latest
    }
    const origin = originFor(owner, slug, version)
    const existing = this.#skills.findByOrigin(origin)
    if (existing) return existing

    const url = new URL('/api/v1/download', registry)
    url.search = new URLSearchParams({ slug, version }).toString()
    let response = await this.#request(url, true)
    if (response.status === 302) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      const target = location && URL.parse(location, url.href)
      if (!target || target.protocol !== 'https:' || target.username || target.password || target.port
        || !/^skillhub-1388575217\.cos\.[a-z\d-]+\.myqcloud\.com$/.test(target.hostname)) {
        throw new OnlineSkillError('腾讯 SkillHub 返回了无法识别的下载地址。')
      }
      response = await this.#request(target)
    }
    return importSkillArchive(this.#skills, await responseBytes(response, archiveDownloadLimit), origin)
  }

  async #request(url: URL, allowRedirect = false): Promise<Response> {
    if (url.origin === registry && Date.now() < this.#retryAt) throw new OnlineSkillError('腾讯 SkillHub 请求过于频繁，请稍后重试。')
    let response
    try {
      response = await this.#fetch(url, { redirect: allowRedirect ? 'manual' : 'error', signal: AbortSignal.timeout(25_000) })
    } catch {
      throw new OnlineSkillError('无法连接腾讯 SkillHub，请检查网络后重试。')
    }
    if (response.ok || (allowRedirect && response.status === 302)) return response
    await response.body?.cancel()
    if (response.status === 429) {
      if (url.origin === registry) this.#retryAt = retryAfter(response)
      throw new OnlineSkillError('腾讯 SkillHub 请求过于频繁，请稍后重试。')
    }
    if ([403, 404, 410].includes(response.status)) throw new OnlineSkillError('腾讯 SkillHub 上的这个 Skill 或版本当前不可用。')
    throw new OnlineSkillError('腾讯 SkillHub 暂时无法提供数据，请稍后重试。')
  }
}
