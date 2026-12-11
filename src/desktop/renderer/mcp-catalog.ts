import type { McpCatalogEntry, McpService } from '../../shared/mcp.ts'

export function setupMcpCatalog(onImport: (service: McpService) => void, onConfigure: (service: McpService) => void) {
  const dialog = document.querySelector<HTMLDialogElement>('#mcp-catalog-dialog')!
  const form = dialog.querySelector('form')!
  const search = form.querySelector<HTMLButtonElement>('[type="submit"]')!
  const query = form.querySelector<HTMLInputElement>('[type="search"]')!
  const status = dialog.querySelector<HTMLElement>('[role="status"]')!
  const results = dialog.querySelector('ul')!
  const more = dialog.querySelector<HTMLButtonElement>('[data-more]')!
  const imported = new Map<string, McpService>()
  const pending = new Set<string>()
  const seen = new Set<string>()
  const updateCards = new Set<() => void>()
  let term = ''
  let nextCursor: string | null = null
  let loading = false
  let generation = 0

  function feedback(message: string): void {
    status.textContent = message
    status.hidden = !message
  }

  function remember(service: McpService): void {
    if (service.connection.transport === 'http') imported.set(service.connection.url, service)
  }

  function render(entry: McpCatalogEntry): HTMLLIElement {
    const card = document.createElement('li')
    card.className = 'clawhub-card'
    const name = document.createElement('strong')
    name.textContent = entry.title
    const version = document.createElement('small')
    version.className = 'clawhub-card-source'
    version.textContent = entry.name + ' · ' + entry.version
    card.append(name, version)

    if (entry.description) {
      const description = document.createElement('p')
      description.className = 'mcp-catalog-description'
      description.textContent = entry.description
      card.append(description)
    }

    const actions = document.createElement('div')
    actions.className = 'skill-actions clawhub-card-actions'
    const info = document.createElement('small')
    info.className = 'clawhub-card-source'
    if (!entry.endpoints.length) {
      info.textContent = entry.unavailable
      actions.append(info)
      card.append(actions)
      return card
    }

    const select = document.createElement('select')
    select.className = 'mcp-catalog-endpoints'
    select.setAttribute('aria-label', entry.title + ' 的远程端点')
    select.replaceChildren(...entry.endpoints.map(({ url }, index) => {
      const option = document.createElement('option')
      option.value = String(index)
      option.textContent = url
      return option
    }))

    const address = document.createElement('small')
    address.className = 'clawhub-card-source mcp-catalog-address'
    if (entry.endpoints.length > 1) card.append(select)
    card.append(address, info)

    const connect = document.createElement('button')
    connect.type = 'button'
    connect.className = 'primary-button'
    connect.setAttribute('aria-label', '接入 ' + entry.title)
    const configure = document.createElement('button')
    configure.type = 'button'
    configure.className = 'secondary-button'
    configure.textContent = '配置 / 测试'
    configure.setAttribute('aria-label', '配置或测试 ' + entry.title)

    const endpoint = () => entry.endpoints[select.selectedIndex] ?? entry.endpoints[0]
    function sync(): void {
      const target = endpoint()
      const saved = imported.get(target.url)
      address.textContent = target.url
      info.textContent = [
        'Streamable HTTP',
        target.bearer === 'required' ? '需要 Bearer Token' : target.bearer === 'optional' ? '可配置 Bearer Token' : '',
        saved && (saved.enabled ? '已接入' : '已接入 · 已停用'),
      ].filter(Boolean).join(' · ')
      connect.hidden = !!saved
      connect.disabled = pending.has(target.url)
      connect.textContent = connect.disabled ? '正在接入…' : '接入系统'
      configure.hidden = !saved
    }

    connect.addEventListener('click', async () => {
      const target = endpoint()
      if (pending.has(target.url) || imported.has(target.url)) return
      const current = generation
      const report = (message: string) => { if (current === generation && dialog.open) feedback(message) }
      pending.add(target.url)
      updateCards.forEach((update) => update())
      report('')
      try {
        const result = await window.ggbot.importMcpCatalogService({
          name: entry.name, version: entry.version, url: target.url,
        })
        if ('error' in result) {
          report(result.error)
          return
        }
        const { service, added } = result.value
        remember(service)
        onImport(service)
        report(!added ? '该端点已经在本地 MCP 服务库中。'
          : target.bearer === 'required' ? '已接入。请在「配置 / 测试」中填写 Bearer Token。'
            : '已加入本地 MCP 服务库。')
      } catch {
        report('无法接入此 MCP 服务，请重试。')
      } finally {
        pending.delete(target.url)
        updateCards.forEach((update) => update())
        if (current === generation && dialog.open && endpoint().url === target.url && !configure.hidden) configure.focus()
      }
    })

    configure.addEventListener('click', () => {
      const service = imported.get(endpoint().url)
      if (service) {
        dialog.close()
        onConfigure(service)
      }
    })
    select.addEventListener('change', sync)
    updateCards.add(sync)
    sync()
    actions.append(connect, configure)
    card.append(actions)
    return card
  }

  async function load(cursor: string | null = null, initial = false): Promise<void> {
    if (loading) return
    const current = generation
    loading = search.disabled = more.disabled = true
    if (!cursor) {
      nextCursor = null
      more.hidden = true
      seen.clear()
      updateCards.clear()
      results.replaceChildren()
      dialog.scrollTop = 0
    }
    feedback(term ? '正在搜索官方 MCP Registry…' : '正在加载官方 MCP Registry…')
    try {
      const [result, services] = await Promise.all([
        window.ggbot.browseMcpCatalog(term, cursor),
        initial ? window.ggbot.listMcpServices().catch(() => []) : [],
      ])
      if (current !== generation || !dialog.open) return
      services.forEach(remember)
      if ('error' in result) {
        feedback(result.error)
        return
      }
      for (const entry of result.value.entries) {
        if (seen.has(entry.name)) continue
        seen.add(entry.name)
        results.append(render(entry))
      }
      nextCursor = result.value.nextCursor
      more.hidden = nextCursor === null
      feedback(seen.size ? '' : nextCursor ? '这一页暂无可显示的服务，可以继续加载。'
        : term ? '没有找到匹配的 MCP 服务。' : '官方 MCP 目录暂无可显示的服务。')
    } catch {
      if (current === generation && dialog.open) feedback('无法读取在线 MCP 库，请重试。')
    } finally {
      if (current === generation) loading = search.disabled = more.disabled = false
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (loading) return
    term = query.value.trim()
    void load()
  })
  more.addEventListener('click', () => { if (nextCursor) void load(nextCursor) })
  dialog.querySelector('[data-close]')!.addEventListener('click', () => dialog.close())
  document.querySelector('#open-mcp-catalog')!.addEventListener('click', () => {
    generation++
    loading = false
    imported.clear()
    query.value = term = ''
    dialog.showModal()
    void load(null, true)
  })
  return { close: () => { if (dialog.open) dialog.close() } }
}
