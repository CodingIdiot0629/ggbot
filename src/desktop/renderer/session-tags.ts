import { sessionTagDescriptionLimit, type SessionTag } from '../../shared/chat.ts'

export function setupSessionTags(locateMessage: (id: string) => boolean) {
  const panel = document.querySelector<HTMLElement>('#session-tags')!
  const addButton = document.querySelector<HTMLButtonElement>('#add-session-tag')!
  const cancelButton = document.querySelector<HTMLButtonElement>('#cancel-session-tag')!
  const list = document.querySelector<HTMLUListElement>('#session-tag-list')!
  const empty = document.querySelector<HTMLParagraphElement>('#session-tags-empty')!
  const form = document.querySelector<HTMLFormElement>('#session-tag-form')!
  const fields = document.querySelector<HTMLFieldSetElement>('#session-tag-fields')!
  const description = document.querySelector<HTMLInputElement>('#session-tag-description')!
  const messageId = document.querySelector<HTMLInputElement>('#session-tag-message')!
  const status = document.querySelector<HTMLParagraphElement>('#session-tags-status')!
  description.maxLength = sessionTagDescriptionLimit

  let sessionId: string | null = null
  let tags: SessionTag[] | null = null
  let busy = false
  let version = 0

  function close(): void {
    if (panel.matches(':popover-open')) panel.hidePopover()
  }

  function setSession(id: string | null): void {
    if (sessionId === id) return
    close()
    sessionId = id
  }

  function setStatus(text = '', error = false): void {
    status.textContent = text
    status.toggleAttribute('data-error', error)
  }

  function setEditorOpen(open: boolean): void {
    form.hidden = !open
    addButton.setAttribute('aria-expanded', String(open))
    if (!open) form.reset()
  }

  function setBusy(value: boolean): void {
    busy = value
    addButton.disabled = value || sessionId === null || tags === null
    fields.disabled = value
    list.querySelectorAll<HTMLButtonElement>('[data-remove-tag]').forEach((button) => { button.disabled = value })
  }

  function renderTags(): void {
    list.replaceChildren(...(tags ?? []).map((tag) => {
      const item = document.createElement('li')
      const link = document.createElement('button')
      link.type = 'button'
      link.className = 'session-tag-link'
      const label = document.createElement('span')
      label.textContent = tag.description
      const id = document.createElement('span')
      id.textContent = tag.messageId
      link.append(label, id)
      link.addEventListener('click', () => {
        if (locateMessage(tag.messageId)) close()
        else setStatus('当前会话中暂时无法定位这条消息。', true)
      })

      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'icon-button'
      remove.setAttribute('data-remove-tag', '')
      remove.setAttribute('aria-label', '删除标签「' + tag.description + '」')
      remove.title = '删除标签'
      remove.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg>'
      remove.addEventListener('click', () => {
        void update((id) => window.ggbot.deleteSessionTag(id, tag.description),
          (tags) => tags.filter(({ description }) => description !== tag.description), '无法删除标签，请重试。')
      })
      item.append(link, remove)
      return item
    }))
    empty.hidden = tags?.length !== 0
    empty.textContent = sessionId === null ? '会话有消息后即可添加标签。' : '还没有标签。'
  }

  async function update(
    save: (id: string) => Promise<string | null>,
    change: (tags: SessionTag[]) => SessionTag[],
    errorMessage: string,
    closeEditor = false,
  ): Promise<void> {
    if (!sessionId || !tags || busy) return
    const editing = !form.hidden
    const previous = tags
    const request = version
    setBusy(true)
    setStatus()
    try {
      const error = await save(sessionId)
      if (request !== version) return
      if (error) {
        setStatus(error, true)
        return
      }
      tags = change(previous)
      renderTags()
      if (closeEditor) setEditorOpen(false)
    } catch {
      if (request === version) setStatus(errorMessage, true)
    } finally {
      if (request === version) {
        setBusy(false)
        if (editing && !form.hidden) description.focus()
        else addButton.focus()
      }
    }
  }

  panel.addEventListener('beforetoggle', (event) => {
    version++
    if (event.newState === 'closed') return
    setEditorOpen(false)
    tags = sessionId === null ? [] : null
    renderTags()
    setBusy(sessionId !== null)
    setStatus(busy ? '正在读取标签…' : '')
  })

  panel.addEventListener('toggle', async (event) => {
    if (event.newState !== 'open' || !sessionId) return
    const request = version
    try {
      const result = await window.ggbot.listSessionTags(sessionId)
      if (request !== version) return
      tags = result
      renderTags()
      setStatus()
    } catch {
      if (request === version) setStatus('无法读取标签，请收起后重试。', true)
    } finally {
      if (request === version) setBusy(false)
    }
  })

  addButton.addEventListener('click', () => {
    setEditorOpen(true)
    setStatus()
    description.focus()
  })
  cancelButton.addEventListener('click', () => {
    setEditorOpen(false)
    setStatus()
    addButton.focus()
  })
  form.addEventListener('input', () => setStatus())
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const tag = { description: description.value.trim(), messageId: messageId.value.trim() }
    if (!tag.description || !tag.messageId) {
      setStatus('请输入描述和消息 ID。', true)
      return
    }
    void update((id) => window.ggbot.addSessionTag(id, tag), (tags) => [...tags, tag], '无法添加标签，请重试。', true)
  })

  return { close, setSession }
}
