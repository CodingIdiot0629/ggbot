import type { ProjectRecord } from '../../shared/chat.ts'
import type { McpAssociations, McpConnection, McpService, McpServiceInput } from '../../shared/mcp.ts'
import type { Conversation } from './conversation.ts'

function button(label: string): HTMLButtonElement {
  const element = document.createElement('button')
  element.className = 'secondary-button'
  element.type = 'button'
  element.textContent = label
  return element
}

function serviceRow(service: McpService): { row: HTMLDivElement; description: HTMLSpanElement } {
  const row = document.createElement('div')
  row.className = 'skill-row'
  const description = document.createElement('span')
  const name = document.createElement('strong')
  name.textContent = service.name
  const info = document.createElement('small')
  info.textContent = [service.connection.transport === 'stdio' ? '本地 stdio' : 'Streamable HTTP',
    service.enabled ? '已启用' : '已停用'].join(' · ')
  description.append(name, info)
  return { row, description }
}

function setupServiceList(root: HTMLElement) {
  const search = root.querySelector<HTMLInputElement>('input[type="search"]')!
  const rows = root.querySelector<HTMLElement>('.skill-rows')!
  const status = root.querySelector<HTMLElement>('[role="status"]')!
  let revision = 0
  let services: McpService[] = []
  let renderRow: (service: McpService) => HTMLElement
  let ready = false

  function render(): void {
    const query = search.value.trim().toLocaleLowerCase()
    const matches = services.filter(({ name }) => name.toLocaleLowerCase().includes(query))
    rows.replaceChildren(...matches.map(renderRow))
    status.textContent = matches.length ? '' : services.length ? '没有匹配的 MCP 服务。'
      : '还没有 MCP 服务。可在「设置 → MCP 服务」中添加。'
    status.hidden = !!matches.length
  }
  search.addEventListener('input', render)

  return {
    upsert(service: McpService): boolean {
      if (!ready) return false
      const index = services.findIndex(({ id }) => id === service.id)
      if (index < 0) services.push(service)
      else services[index] = service
      services.sort((left, right) => left.name.localeCompare(right.name))
      render()
      return true
    },
    async load(renderService: typeof renderRow, prepare?: Promise<void>): Promise<boolean> {
      const current = ++revision
      ready = false
      search.value = ''
      search.disabled = true
      rows.replaceChildren()
      status.hidden = false
      status.textContent = '正在读取 MCP 服务…'
      try {
        const [records] = await Promise.all([window.ggbot.listMcpServices(), prepare])
        if (current !== revision) return false
        services = records
        renderRow = renderService
        ready = true
        search.disabled = false
        render()
        return true
      } catch {
        if (current === revision) status.textContent = '无法读取 MCP 服务，请重新打开后重试。'
        return false
      }
    },
  }
}

const library = setupServiceList(document.querySelector('#mcp-service-library')!)
const libraryFeedback = document.querySelector<HTMLElement>('#mcp-library-feedback')!
const newService = document.querySelector<HTMLButtonElement>('#new-mcp-service')!

export function loadMcpLibrary(): Promise<boolean> {
  libraryFeedback.textContent = ''
  return library.load((service) => {
    const { row, description } = serviceRow(service)
    const controls = document.createElement('div')
    controls.className = 'skill-actions'
    const edit = button('编辑')
    edit.setAttribute('aria-label', '编辑 ' + service.name)
    edit.addEventListener('click', () => openMcpServiceEditor(service))
    const toggle = button(service.enabled ? '停用' : '启用')
    toggle.setAttribute('aria-label', (service.enabled ? '停用 ' : '启用 ') + service.name)
    toggle.addEventListener('click', async () => {
      toggle.disabled = true
      libraryFeedback.textContent = ''
      try {
        const result = await window.ggbot.enableMcpService(service.id, !service.enabled)
        if ('error' in result) throw new Error(result.error)
        // Replace only this row so focus and the search filter survive the toggle.
        service.enabled = !service.enabled
        const { description: updated } = serviceRow(service)
        description.replaceChildren(...updated.childNodes)
        toggle.textContent = service.enabled ? '停用' : '启用'
        toggle.setAttribute('aria-label', toggle.textContent + ' ' + service.name)
        libraryFeedback.textContent = service.name + (service.enabled ? '已启用。' : '已停用。')
      } catch (error) {
        libraryFeedback.textContent = error instanceof Error ? error.message : '无法更新服务状态。'
      } finally {
        toggle.disabled = false
      }
    })
    controls.append(edit, toggle)
    row.append(description, controls)
    return row
  })
}

export function recordImportedMcpService(service: McpService): void {
  if (!library.upsert(service)) void loadMcpLibrary()
}

const editor = document.querySelector<HTMLDialogElement>('#mcp-editor')!
const form = editor.querySelector('form')!
const fields = form.querySelector('fieldset')!
const heading = form.querySelector('h2')!
const name = form.querySelector<HTMLInputElement>('#mcp-name')!
const transport = form.querySelector<HTMLSelectElement>('#mcp-transport')!
const local = form.querySelector<HTMLElement>('[data-local]')!
const remote = form.querySelector<HTMLElement>('[data-remote]')!
const command = form.querySelector<HTMLInputElement>('#mcp-command')!
const args = form.querySelector<HTMLTextAreaElement>('#mcp-args')!
const cwd = form.querySelector<HTMLInputElement>('#mcp-cwd')!
const url = form.querySelector<HTMLInputElement>('#mcp-url')!
const credential = form.querySelector<HTMLInputElement>('#mcp-credential')!
const credentialLabel = form.querySelector<HTMLElement>('#mcp-credential-label')!
const credentialStatus = form.querySelector<HTMLElement>('#mcp-credential-status')!
const clearCredential = form.querySelector<HTMLInputElement>('#mcp-clear-credential')!
const clearLabel = form.querySelector<HTMLElement>('[data-clear-credential]')!
const test = form.querySelector<HTMLButtonElement>('[data-test]')!
const feedback = form.querySelector<HTMLElement>('[role="status"]')!
const toolList = form.querySelector<HTMLUListElement>('#mcp-tools-found')!
let editing: McpService | undefined

function syncTransport(): void {
  const isLocal = transport.value === 'stdio'
  local.hidden = !isLocal
  remote.hidden = isLocal
  command.disabled = args.disabled = cwd.disabled = !isLocal
  url.disabled = isLocal
  command.required = isLocal
  url.required = !isLocal
  credentialLabel.textContent = isLocal ? '环境变量（JSON 对象）' : 'Bearer Token'
  credential.placeholder = isLocal ? '{"API_KEY":"…"}' : ''
}

export function openMcpServiceEditor(service?: McpService): void {
  editing = service
  const connection = service?.connection
  heading.textContent = service ? '编辑 MCP 服务' : '新增 MCP 服务'
  name.value = service?.name ?? ''
  transport.value = connection?.transport ?? 'stdio'
  command.value = connection?.transport === 'stdio' ? connection.command : ''
  args.value = connection?.transport === 'stdio' && connection.args.length ? JSON.stringify(connection.args) : ''
  cwd.value = connection?.transport === 'stdio' ? connection.cwd ?? '' : ''
  url.value = connection?.transport === 'http' ? connection.url : ''
  credential.value = ''
  credential.disabled = false
  clearCredential.checked = false
  clearLabel.hidden = !service?.hasCredential
  credentialStatus.textContent = service?.hasCredential ? '已保存凭据。留空将保留原值。' : '未配置凭据。'
  feedback.textContent = ''
  toolList.replaceChildren()
  syncTransport()
  editor.showModal()
  name.focus()
}

function readInput(): McpServiceInput {
  const isLocal = transport.value === 'stdio'
  let connection: McpConnection
  if (isLocal) {
    let parsed: unknown
    try { parsed = JSON.parse(args.value.trim() || '[]') } catch { throw new Error('启动参数须为 JSON 字符串数组。') }
    if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === 'string')) {
      throw new Error('启动参数须为 JSON 字符串数组。')
    }
    connection = { transport: 'stdio', command: command.value.trim(), args: parsed, cwd: cwd.value.trim() || null }
  } else {
    connection = { transport: 'http', url: url.value.trim() }
  }
  let value: McpServiceInput['credential']
  if (clearCredential.checked) value = null
  else if (credential.value.trim()) {
    if (isLocal) {
      try { value = JSON.parse(credential.value) } catch { throw new Error('环境变量须为 JSON 对象。') }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('环境变量须为 JSON 对象。')
    } else {
      value = credential.value.trim()
    }
  }
  return { id: editing?.id ?? null, name: name.value.trim(), enabled: editing?.enabled ?? true, connection, credential: value }
}

async function submit(testOnly: boolean): Promise<void> {
  if (fields.disabled || !form.reportValidity()) return
  feedback.textContent = ''
  toolList.replaceChildren()
  try {
    const input = readInput()
    fields.disabled = true
    feedback.textContent = testOnly ? '正在测试连接…' : '正在保存…'
    if (testOnly) {
      const result = await window.ggbot.testMcpService(input)
      if ('error' in result) throw new Error(result.error)
      feedback.textContent = result.value.length ? '连接成功，发现 ' + result.value.length + ' 个工具。' : '连接成功，服务未声明工具。'
      toolList.replaceChildren(...result.value.map((tool) => {
        const item = document.createElement('li')
        item.textContent = tool
        return item
      }))
    } else {
      const result = await window.ggbot.saveMcpService(input)
      if ('error' in result) throw new Error(result.error)
      editor.close()
      await loadMcpLibrary()
      libraryFeedback.textContent = '已保存 MCP 服务。'
    }
  } catch (error) {
    feedback.textContent = error instanceof Error ? error.message : '无法完成 MCP 操作。'
  } finally {
    fields.disabled = false
  }
}

newService.addEventListener('click', () => openMcpServiceEditor())
transport.addEventListener('change', syncTransport)
clearCredential.addEventListener('change', () => {
  if (clearCredential.checked) credential.value = ''
  credential.disabled = clearCredential.checked
})
test.addEventListener('click', () => void submit(true))
form.addEventListener('submit', (event) => {
  event.preventDefault()
  void submit(false)
})
for (const close of form.querySelectorAll('[data-close]')) {
  close.addEventListener('click', () => { if (!fields.disabled) editor.close() })
}
editor.addEventListener('cancel', (event) => { if (fields.disabled) event.preventDefault() })
editor.addEventListener('close', () => { credential.value = '' })

const picker = document.querySelector<HTMLDialogElement>('#config-dialog')!
const selectionForm = picker.querySelector('form')!
const selectionTitle = selectionForm.querySelector('h2')!
const selectionName = selectionForm.querySelector<HTMLElement>('#config-name')!
const selectionFeedback = selectionForm.querySelector<HTMLElement>('[role="alert"]')!
const selectionSubmit = selectionForm.querySelector<HTMLButtonElement>('[type="submit"]')!
const list = setupServiceList(selectionForm.querySelector('.skill-picker')!)
let loading = 0
let saving = false
let saveSelection: ((ids: string[]) => Promise<void>) | undefined
let selected = new Set<string>()

async function openPicker(
  title: string, label: string, preferences: Promise<McpAssociations | null>, save: (ids: string[]) => Promise<void>,
): Promise<void> {
  if (picker.open) return
  const request = ++loading
  selectionTitle.textContent = title
  selectionName.textContent = label
  selectionFeedback.textContent = ''
  selectionSubmit.disabled = true
  saveSelection = undefined
  picker.showModal()
  const inheritedIds = new Set<string>()
  let missing = false
  const prepare = preferences.then((saved) => {
    if (!saved) throw new Error()
    if (request !== loading || !picker.open) return
    selected = new Set(saved.serviceIds)
    for (const id of saved.inheritedServiceIds) inheritedIds.add(id)
  }).catch(() => { missing = true; throw new Error('无法读取 MCP 关联。') })
  const ready = await list.load((service) => {
    const { row, description } = serviceRow(service)
    const label = document.createElement('label')
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.checked = selected.has(service.id)
    const inherited = inheritedIds.has(service.id)
    const action = inherited ? '本会话也关联' : title.startsWith('会话') ? '本会话新增' : '关联到项目'
    check.setAttribute('aria-label', action + ' ' + service.name)
    const scope = document.createElement('small')
    scope.textContent = inherited ? '继承自项目 · ' + action : action
    description.append(scope)
    check.addEventListener('change', () => {
      if (check.checked) selected.add(service.id)
      else selected.delete(service.id)
    })
    label.append(check, description)
    row.append(label)
    return row
  }, prepare)
  if (request !== loading || !picker.open) return
  if (missing) selectionFeedback.textContent = '无法读取项目或会话的 MCP 关联。'
  if (!ready) return
  saveSelection = save
  selectionSubmit.disabled = false
}

export function openProjectMcp(project: ProjectRecord): Promise<void> {
  return openPicker('项目 MCP 服务', project.name, window.ggbot.getMcpAssociations('project', project.id),
    async (ids) => {
      const result = await window.ggbot.saveMcpAssociations('project', project.id, ids)
      if ('error' in result) throw new Error(result.error)
    })
}

export function openSessionMcp(chat: Conversation, project?: ProjectRecord): Promise<void> {
  const prefs = chat.id ? window.ggbot.getMcpAssociations('session', chat.id)
    : (project ? window.ggbot.getMcpAssociations('project', project.id) : Promise.resolve(null)).then((base) => ({
      serviceIds: chat.draftMcpServiceIds ?? [], inheritedServiceIds: base?.serviceIds ?? [],
    }))
  return openPicker('会话 MCP 服务', chat.title, prefs, async (ids) => {
    if (chat.id === null) chat.draftMcpServiceIds = ids
    else {
      const result = await window.ggbot.saveMcpAssociations('session', chat.id, ids)
      if ('error' in result) throw new Error(result.error)
    }
  })
}

for (const close of selectionForm.querySelectorAll('[data-close]')) {
  close.addEventListener('click', () => { if (!saving) picker.close() })
}
picker.addEventListener('cancel', (event) => { if (saving) event.preventDefault() })
picker.addEventListener('close', () => { if (!picker.open) loading++ })
selectionForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!saveSelection || saving) return
  saving = true
  selectionSubmit.disabled = true
  selectionFeedback.textContent = ''
  try {
    await saveSelection([...selected])
    picker.close()
  } catch (error) {
    selectionFeedback.textContent = error instanceof Error ? error.message : '无法保存 MCP 关联。'
  } finally {
    saving = false
    selectionSubmit.disabled = false
  }
})

