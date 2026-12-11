import {
  onlineSkillProviders, type LibrarySkill, type OnlineSkill, type OnlineSkillCategory, type OnlineSkillPage,
  type OnlineSkillProvider, type OnlineSkillSort,
} from '../../shared/skills.ts'

const categoryNames = new Map([
  ['integrations', '集成'], ['automation', '自动化'], ['research', '研究'], ['development', '开发'],
  ['productivity', '效率'], ['communication', '沟通'], ['creative', '创作'], ['knowledge', '知识管理'],
  ['agents', '智能体'], ['operations', '运维'], ['security', '安全'], ['finance', '金融'],
  ['lifestyle', '生活'], ['other', '其他'],
])
const formatDownloads = new Intl.NumberFormat('zh-CN')

export function setupOnlineSkills(onInstall: (skill: LibrarySkill) => void) {
  const dialog = document.querySelector<HTMLDialogElement>('#clawhub-dialog')!
  const form = document.querySelector<HTMLFormElement>('#clawhub-form')!
  const query = document.querySelector<HTMLInputElement>('#clawhub-query')!
  const providerSelect = document.querySelector<HTMLSelectElement>('#online-skill-provider')!
  const status = document.querySelector<HTMLParagraphElement>('#clawhub-status')!
  const results = document.querySelector<HTMLUListElement>('#clawhub-results')!
  const search = form.querySelector<HTMLButtonElement>('button[type="submit"]')!
  const sortButtons = [...dialog.querySelectorAll<HTMLButtonElement>('[data-sort]')]
  const categoryGroup = document.querySelector<HTMLElement>('#clawhub-categories')!
  const more = document.querySelector<HTMLButtonElement>('#clawhub-more')!
  const rendered = new Set<string>()
  const catalogCategories = new Map<string, OnlineSkillCategory>()
  let provider: OnlineSkillProvider = 'clawhub'
  let generation = 0
  let sort: OnlineSkillSort = 'recommended'
  let category: string | null = null
  let term = ''
  let nextCursor: string | null = null
  let loading = false
  let loaded = false
  let loadingCategories = false
  let loadedCategories = false

  function feedback(message: string) {
    status.textContent = message
    status.hidden = !message
  }

  function labelFor(slug: string): string {
    return (provider === 'clawhub' ? categoryNames.get(slug) : undefined) ?? catalogCategories.get(slug)?.label ?? slug
  }

  function labelCardTag(button: HTMLButtonElement, slug: string): void {
    button.textContent = labelFor(slug)
    button.setAttribute('aria-label', '按分类浏览 ' + button.textContent)
  }

  function syncControls(): void {
    search.disabled = more.disabled = loading
    for (const button of sortButtons) {
      button.disabled = loading
      button.hidden = button.dataset.sort === (provider === 'clawhub' ? 'updated' : 'trending')
      button.setAttribute('aria-pressed', String(!term && button.dataset.sort === sort))
    }
    for (const button of categoryGroup.querySelectorAll<HTMLButtonElement>('button')) {
      button.disabled = loading
      button.setAttribute('aria-pressed', String(button.dataset.category === (category ?? '')))
    }
  }

  function selectCategory(slug: string | null): void {
    if (loading || (category === slug && loaded)) return
    category = slug
    void load()
  }

  async function loadCategories(): Promise<void> {
    if (loadingCategories || loadedCategories) return
    loadingCategories = true
    const current = generation
    try {
      const response = await window.ggbot.listOnlineSkillCategories(provider)
      if (current !== generation || 'error' in response) return
      for (const item of response.value) {
        catalogCategories.set(item.slug, item)
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'secondary-button'
        button.dataset.category = item.slug
        button.textContent = labelFor(item.slug)
        categoryGroup.append(button)
      }
      loadedCategories = true
      for (const tag of results.querySelectorAll<HTMLButtonElement>('button[data-skill-category]')) {
        labelCardTag(tag, tag.dataset.skillCategory!)
      }
      syncControls()
    } catch {
      // Browsing all skills and filtering by tags on cards still work.
    } finally {
      if (current === generation) loadingCategories = false
    }
  }

  function render(skill: OnlineSkill): HTMLLIElement {
    const current = generation
    const sourceProvider = provider
    const providerName = onlineSkillProviders[sourceProvider]
    const report = (message: string) => { if (current === generation) feedback(message) }
    const row = document.createElement('li')
    row.className = 'clawhub-card'
    const name = document.createElement('strong')
    name.textContent = skill.name
    const source = document.createElement('small')
    source.className = 'clawhub-card-source'
    source.textContent = [skill.owner + '/' + skill.slug, skill.version,
      skill.downloads === null ? '' : formatDownloads.format(skill.downloads) + ' 次下载'].filter(Boolean).join(' · ')
    row.append(name, source)
    if (skill.summary) {
      const description = document.createElement('span')
      description.className = 'clawhub-card-summary'
      description.textContent = description.title = skill.summary
      row.append(description)
    }
    if (skill.categories.length) {
      const tags = document.createElement('div')
      tags.className = 'clawhub-card-tags'
      for (const slug of skill.categories) {
        const tag = document.createElement('button')
        tag.type = 'button'
        tag.dataset.skillCategory = slug
        labelCardTag(tag, slug)
        tag.addEventListener('click', () => selectCategory(slug))
        tags.append(tag)
      }
      row.append(tags)
    }
    const actions = document.createElement('div')
    actions.className = 'skill-actions clawhub-card-actions'
    const listing = document.createElement('button')
    listing.type = 'button'
    listing.className = 'secondary-button'
    listing.textContent = '来源'
    listing.setAttribute('aria-label', '在 ' + providerName + ' 查看 ' + skill.name)
    listing.addEventListener('click', async () => {
      try {
        const result = await window.ggbot.openOnlineSkill(sourceProvider, skill.owner, skill.slug)
        if ('error' in result) report(result.error)
      } catch {
        report('无法打开 Skill 来源页面。')
      }
    })
    const install = document.createElement('button')
    install.type = 'button'
    install.className = 'primary-button'
    install.disabled = skill.installed
    install.textContent = skill.installed ? '已下载' : '下载到库'
    install.addEventListener('click', async () => {
      install.disabled = true
      install.textContent = '下载中…'
      try {
        const result = await window.ggbot.installOnlineSkill(sourceProvider, skill.owner, skill.slug, skill.version)
        if ('error' in result) {
          report(result.error)
        } else {
          skill.installed = true
          onInstall(result.value)
          report('已加入系统 Skill 库。')
        }
      } catch {
        report('下载 Skill 失败，请重试。')
      } finally {
        install.disabled = skill.installed
        install.textContent = skill.installed ? '已下载' : '下载到库'
      }
    })
    actions.append(listing, install)
    row.append(actions)
    return row
  }

  async function load(cursor: string | null = null): Promise<void> {
    if (loading) return
    const current = generation
    loading = true
    syncControls()
    if (!cursor) {
      loaded = false
      nextCursor = null
      more.hidden = true
      results.replaceChildren()
      rendered.clear()
      dialog.scrollTop = 0
    }
    const providerName = onlineSkillProviders[provider]
    feedback(term ? '正在搜索 ' + providerName + '…' : '正在加载 ' + providerName + '…')
    try {
      let page: OnlineSkillPage
      if (term) {
        const response = await window.ggbot.searchOnlineSkills(provider, term, category)
        if (current !== generation) return
        if ('error' in response) return feedback(response.error)
        page = { items: response.value, nextCursor: null }
      } else {
        const response = await window.ggbot.browseOnlineSkills(provider, sort, cursor, category)
        if (current !== generation) return
        if ('error' in response) return feedback(response.error)
        page = response.value
      }
      for (const skill of page.items) {
        const key = skill.owner + '/' + skill.slug
        if (rendered.has(key)) continue
        rendered.add(key)
        results.append(render(skill))
      }
      loaded = true
      nextCursor = page.nextCursor
      more.hidden = nextCursor === null
      feedback(rendered.size ? '' : nextCursor ? '这一页暂无可显示的 Skill，可以继续加载。'
        : term ? '没有找到匹配的 Skill。' : '这个列表暂时没有可显示的 Skill。')
    } catch {
      if (current === generation) feedback('读取在线 Skill 库失败，请重试。')
    } finally {
      if (current === generation) {
        loading = false
        syncControls()
      }
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (loading) return
    term = query.value.trim()
    void load()
  })
  for (const control of sortButtons) {
    control.addEventListener('click', () => {
      sort = control.dataset.sort as OnlineSkillSort
      term = query.value = ''
      void load()
    })
  }
  categoryGroup.addEventListener('click', (event) => {
    if (!(event.target instanceof HTMLButtonElement)) return
    selectCategory(event.target.dataset.category || null)
  })
  more.addEventListener('click', () => {
    if (nextCursor) void load(nextCursor)
  })
  providerSelect.addEventListener('change', () => {
    const next = providerSelect.value
    if ((next !== 'clawhub' && next !== 'skillhub') || provider === next) return
    provider = next
    generation++
    loading = loadingCategories = loadedCategories = false
    category = null
    sort = 'recommended'
    term = query.value = ''
    catalogCategories.clear()
    for (const button of categoryGroup.querySelectorAll('button[data-category]:not([data-category=""])')) button.remove()
    void loadCategories()
    void load()
  })
  document.querySelector('#open-clawhub')!.addEventListener('click', () => {
    dialog.showModal()
    void loadCategories()
    if (!loaded) void load()
  })
  document.querySelector('#close-clawhub')!.addEventListener('click', () => dialog.close())
  return { close: () => { if (dialog.open) dialog.close() } }
}
