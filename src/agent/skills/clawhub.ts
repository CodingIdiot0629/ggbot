import type { LibrarySkill, OnlineSkill, OnlineSkillCategory, OnlineSkillOrigin, OnlineSkillPage } from '../../shared/skills.ts'
import { isVersion, OnlineSkillError, record, responseBytes, responseObject, retryAfter } from './online-skill-http.ts'
import { archiveDownloadLimit, importSkillArchive } from './skill-archive.ts'
import type { Skills } from './skills.ts'

const registry = 'https://clawhub.ai'
const maxResults = 20
const slugPattern = /^[a-z0-9][a-z0-9-]{0,127}$/
const ownerPattern = /^[a-z\d][a-z\d-]{0,127}$/i

interface CatalogResponse {
  items: Array<Omit<OnlineSkill, 'installed'>>
  nextCursor: string | null
}

function isSlug(value: unknown): value is string {
  return typeof value === 'string' && slugPattern.test(value)
}

function isOwner(value: unknown): value is string {
  return typeof value === 'string' && ownerPattern.test(value)
}

function parseResult(value: unknown): Omit<OnlineSkill, 'installed'> | undefined {
  const item = record(value)
  if (!item || !isSlug(item.slug)) return
  const owner = item.ownerHandle ?? record(item.owner)?.handle
  const version = item.version ?? record(item.latestVersion)?.version
  const downloads = record(item.stats)?.downloads
  if (!isOwner(owner)) return
  return {
    slug: item.slug,
    name: typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.slice(0, 200) : item.slug,
    summary: typeof item.summary === 'string' ? item.summary.slice(0, 1000) : '',
    owner: owner.toLowerCase(),
    version: isVersion(version) ? version : null,
    categories: Array.isArray(item.categories) ? [...new Set(item.categories.filter(isSlug))].slice(0, 16) : [],
    downloads: typeof downloads === 'number' && Number.isSafeInteger(downloads) && downloads >= 0 ? downloads : null,
  }
}

function setCategory(url: URL, category: unknown): void {
  if (category === null) return
  if (!isSlug(category)) throw new OnlineSkillError('无法识别 ClawHub 分类。')
  url.searchParams.set('category', category)
}

function hostedOrigin(owner: string, slug: string, version: string): OnlineSkillOrigin {
  return { provider: 'clawhub', owner, slug, version, revision: 'version:' + version }
}

function githubSource(value: Record<string, unknown>) {
  const { repo, commit, path } = value
  if (value.sourceRef !== 'public-github' || typeof repo !== 'string' || typeof commit !== 'string'
    || !/^[\da-f]{40}$/i.test(commit) || typeof path !== 'string' || path.length > 1024) {
    throw new OnlineSkillError('ClawHub 返回了无法识别的下载来源。')
  }
  const [owner, name, extra] = repo.split('/')
  if (!isOwner(owner) || !name || name === '.' || name === '..' || !/^[a-z\d_.-]{1,100}$/i.test(name) || extra !== undefined) {
    throw new OnlineSkillError('ClawHub 返回了无效的 GitHub 仓库。')
  }
  const repositoryPath = path === '.' ? '' : path.replace(/\/$/, '')
  if (repositoryPath && repositoryPath.split('/').some((part) => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))) {
    throw new OnlineSkillError('ClawHub 返回了无效的 Skill 目录。')
  }
  return { zipUrl: new URL(`https://codeload.github.com/${owner}/${name}/zip/${commit}`), repositoryPath, commit }
}

export function clawHubListing(owner: unknown, slug: unknown): string {
  if (!isOwner(owner) || !isSlug(slug)) throw new OnlineSkillError('无法识别 ClawHub 条目。')
  return `${registry}/${owner}/skills/${slug}`
}

export class ClawHub {
  readonly #skills: Skills
  readonly #fetch: typeof fetch
  readonly #cache = new Map<string, { expires: number; page: CatalogResponse }>()
  readonly #installing = new Map<string, Promise<LibrarySkill>>()
  #categories?: { expires: number; items: OnlineSkillCategory[] }
  #retryAt = 0

  constructor(skills: Skills, request = fetch) {
    this.#skills = skills
    this.#fetch = request
  }

  async categories(): Promise<OnlineSkillCategory[]> {
    if (this.#categories && this.#categories.expires > Date.now()) return this.#categories.items
    const url = new URL('/api/v1/skills/-/categories', registry)
    const { categories } = await responseObject(await this.#request(url))
    if (!Array.isArray(categories)) throw new OnlineSkillError('ClawHub 返回了无法识别的分类列表。')
    const items = new Map<string, OnlineSkillCategory>()
    for (const item of categories.slice(0, 100)) {
      const { slug, label } = record(item) ?? {}
      if (isSlug(slug) && typeof label === 'string' && label.trim()) {
        items.set(slug, { slug, label: label.trim().slice(0, 120) })
      }
    }
    const result = [...items.values()]
    this.#categories = { expires: Date.now() + 5 * 60_000, items: result }
    return result
  }

  async search(query: unknown, category: unknown = null): Promise<OnlineSkill[]> {
    if (typeof query !== 'string' || !query.trim() || query.length > 160) throw new OnlineSkillError('请输入 1 到 160 个字符的搜索词。')
    const url = new URL('/api/v1/search', registry)
    url.searchParams.set('q', query.trim())
    setCategory(url, category)
    return (await this.#catalog(url, 'results')).items
  }

  async browse(sort: unknown, cursor: unknown, category: unknown = null): Promise<OnlineSkillPage> {
    if ((sort !== 'recommended' && sort !== 'trending' && sort !== 'downloads')
      || (cursor !== null && (typeof cursor !== 'string' || !cursor || cursor.length > 4096))) {
      throw new OnlineSkillError('无法识别 ClawHub 浏览请求。')
    }
    const url = new URL('/api/v1/skills', registry)
    url.searchParams.set('sort', sort)
    setCategory(url, category)
    if (cursor) url.searchParams.set('cursor', cursor)
    return this.#catalog(url, 'items')
  }

  async #catalog(url: URL, field: 'results' | 'items'): Promise<OnlineSkillPage> {
    url.searchParams.set('limit', String(maxResults))
    url.searchParams.set('nonSuspiciousOnly', 'true')
    const key = url.href
    let cached = this.#cache.get(key)
    if (!cached || cached.expires <= Date.now()) {
      const data = await responseObject(await this.#request(url))
      const results = data[field]
      if (!Array.isArray(results)) throw new OnlineSkillError('ClawHub 返回了无法识别的 Skill 列表。')
      const items = results.slice(0, maxResults).flatMap((item) => {
        const skill = parseResult(item)
        return skill ? [skill] : []
      })
      const cursor = data.nextCursor
      const nextCursor = typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 4096
        && cursor !== url.searchParams.get('cursor') ? cursor : null
      cached = { expires: Date.now() + 30_000, page: { items, nextCursor } }
      this.#cache.delete(key)
      if (this.#cache.size >= 64) this.#cache.delete(this.#cache.keys().next().value!)
      this.#cache.set(key, cached)
    }
    return {
      nextCursor: cached.page.nextCursor,
      items: cached.page.items.map((skill) => ({
        ...skill, installed: !!skill.version && !!this.#skills.findByOrigin(hostedOrigin(skill.owner, skill.slug, skill.version)),
      })),
    }
  }

  async install(owner: unknown, slug: unknown, version: unknown): Promise<LibrarySkill> {
    if (!isOwner(owner) || !isSlug(slug) || (version !== null && !isVersion(version))) {
      throw new OnlineSkillError('无法识别 ClawHub 条目或版本。')
    }
    const publisher = owner.toLowerCase()
    const key = publisher + '/' + slug + '@' + (version ?? '')
    const pending = this.#installing.get(key)
    if (pending) return pending
    const install = this.#install(publisher, slug, version)
    this.#installing.set(key, install)
    try {
      return await install
    } finally {
      this.#installing.delete(key)
    }
  }

  async #install(owner: string, slug: string, version: string | null): Promise<LibrarySkill> {
    if (!version) {
      const detail = new URL('/api/v1/skills/' + slug, registry)
      detail.searchParams.set('ownerHandle', owner)
      const { owner: publisher, skill, latestVersion } = await responseObject(await this.#request(detail))
      const handle = record(publisher)?.handle
      if (!isOwner(handle) || handle.toLowerCase() !== owner || record(skill)?.slug !== slug) {
        throw new OnlineSkillError('ClawHub 返回的作者或 Skill 与所选条目不符。')
      }
      const latest = record(latestVersion)?.version
      if (isVersion(latest)) version = latest
    }
    const existing = version && this.#skills.findByOrigin(hostedOrigin(owner, slug, version))
    if (existing) return existing
    const url = new URL('/api/v1/download', registry)
    url.searchParams.set('slug', slug)
    url.searchParams.set('ownerHandle', owner)
    if (version) url.searchParams.set('version', version)
    let response = await this.#request(url)
    let origin: OnlineSkillOrigin
    let repositoryPath: string | undefined
    if (response.headers.get('content-type')?.includes('json')) {
      const source = githubSource(await responseObject(response))
      origin = { provider: 'clawhub', owner, slug, version, revision: 'git:' + source.commit }
      const installed = this.#skills.findByOrigin(origin)
      if (installed) return installed
      response = await this.#request(source.zipUrl)
      repositoryPath = source.repositoryPath
    } else {
      const filename = response.headers.get('content-disposition')?.match(/filename="?([^";]+)\.zip/i)?.[1]
      const resolved = version ?? (filename?.startsWith(slug + '-') ? filename.slice(slug.length + 1) : null)
      if (!isVersion(resolved)) {
        await response.body?.cancel()
        throw new OnlineSkillError('ClawHub 没有返回可识别的下载版本。')
      }
      origin = hostedOrigin(owner, slug, resolved)
    }
    const bytes = await responseBytes(response, archiveDownloadLimit)
    return importSkillArchive(this.#skills, bytes, origin, repositoryPath)
  }

  async #request(url: URL): Promise<Response> {
    if (url.origin === registry && Date.now() < this.#retryAt) {
      throw new OnlineSkillError('ClawHub 请求过于频繁，请稍后重试。')
    }
    let response
    try {
      response = await this.#fetch(url, { redirect: 'error', signal: AbortSignal.timeout(25_000) })
    } catch {
      throw new OnlineSkillError('无法连接 Skill 下载来源，请检查网络后重试。')
    }
    if (response.ok) return response
    await response.body?.cancel()
    if (response.status === 429) {
      if (url.origin === registry) this.#retryAt = retryAfter(response)
      throw new OnlineSkillError('ClawHub 请求过于频繁，请稍后重试。')
    }
    if ([403, 404, 410].includes(response.status)) throw new OnlineSkillError('这个 Skill 或版本当前不可下载。')
    throw new OnlineSkillError('Skill 下载来源暂时无法提供数据，请稍后重试。')
  }
}
