import {
  formatElementLabel,
  formatWebAnnotationsPrompt,
  WEB_PREVIEW_MAX_COMMENT_LENGTH,
  type WebPreviewAnnotation,
  type WebPreviewBounds,
  type WebPreviewElementSelection,
  type WebPreviewHoverInfo,
  type WebPreviewState,
} from '../../shared/web-preview.ts'
import type { PreviewPaneTab } from './file-preview.ts'

export interface WebPreviewUiController {
  setWorkspaceKey(key: string | null): void
  setPaneState(state: { open: boolean; tab: PreviewPaneTab }): void
  syncLayout(): void
  handleEscape(): boolean
  getAnnotationCount(): number
  focusUrlInput(): void
}

export interface WebPreviewUiCallbacks {
  onSendAnnotations(prompt: string, autoSend: boolean): void
  onPopOutChanged(poppedOut: boolean): void
  onAnnounce?(text: string): void
}

const urlStoragePrefix = 'ggbot.webPreviewUrl:'
const presetUrls = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:8080',
]

function loadSavedUrl(workspaceKey: string | null): string {
  try {
    const key = urlStoragePrefix + (workspaceKey || '__global__')
    return localStorage.getItem(key)?.trim() || ''
  } catch {
    return ''
  }
}

function saveUrl(workspaceKey: string | null, url: string): void {
  try {
    const key = urlStoragePrefix + (workspaceKey || '__global__')
    localStorage.setItem(key, url)
  } catch {
    // Ignore storage write errors.
  }
}

export function setupWebPreview(callbacks: WebPreviewUiCallbacks): WebPreviewUiController {
  const workspaceEl = document.querySelector<HTMLElement>('#workspace')!
  const settingsPage = document.querySelector<HTMLElement>('#settings-page')!
  const sidebarBackdrop = document.querySelector<HTMLElement>('#sidebar-backdrop')!
  const pageBadge = document.querySelector<HTMLElement>('#preview-page-badge')!

  const backBtn = document.querySelector<HTMLButtonElement>('#web-preview-back')!
  const forwardBtn = document.querySelector<HTMLButtonElement>('#web-preview-forward')!
  const reloadBtn = document.querySelector<HTMLButtonElement>('#web-preview-reload')!
  const urlForm = document.querySelector<HTMLFormElement>('#web-preview-url-form')!
  const urlInput = document.querySelector<HTMLInputElement>('#web-preview-url')!
  const urlError = document.querySelector<HTMLParagraphElement>('#web-preview-url-error')!
  const inspectBtn = document.querySelector<HTMLButtonElement>('#web-preview-inspect')!
  const popOutBtn = document.querySelector<HTMLButtonElement>('#web-preview-popout')!
  const popOutLabel = document.querySelector<HTMLElement>('#web-preview-popout-label')!
  const hoverStatusEl = document.querySelector<HTMLElement>('#web-preview-hover-status')!

  const viewportEl = document.querySelector<HTMLElement>('#web-preview-viewport')!
  const emptyView = document.querySelector<HTMLElement>('#web-preview-empty')!
  const presetsWrap = document.querySelector<HTMLElement>('#web-preview-presets')!
  const poppedView = document.querySelector<HTMLElement>('#web-preview-popped')!
  const poppedUrlEl = document.querySelector<HTMLElement>('#web-preview-popped-url')!
  const poppedDockBtn = document.querySelector<HTMLButtonElement>('#web-preview-popped-dock')!
  const poppedFocusBtn = document.querySelector<HTMLButtonElement>('#web-preview-popped-focus')!
  const loadErrorView = document.querySelector<HTMLElement>('#web-preview-load-error')!
  const loadErrorText = document.querySelector<HTMLElement>('#web-preview-load-error-text')!
  const retryBtn = document.querySelector<HTMLButtonElement>('#web-preview-retry')!

  const composerEl = document.querySelector<HTMLElement>('#web-preview-composer')!
  const composerTargetLabel = document.querySelector<HTMLElement>('#web-preview-target-label')!
  const composerTargetSelector = document.querySelector<HTMLElement>('#web-preview-target-selector')!
  const composerTargetMeta = document.querySelector<HTMLElement>('#web-preview-target-meta')!
  const composerCloseBtn = document.querySelector<HTMLButtonElement>('#web-preview-composer-close')!
  const composerForm = document.querySelector<HTMLFormElement>('#web-preview-composer-form')!
  const commentInput = document.querySelector<HTMLTextAreaElement>('#web-preview-comment-input')!
  const composerCancelBtn = document.querySelector<HTMLButtonElement>('#web-preview-composer-cancel')!

  const drawerEl = document.querySelector<HTMLElement>('#web-preview-drawer')!
  const drawerToggleBtn = document.querySelector<HTMLButtonElement>('#web-preview-drawer-toggle')!
  const drawerCountEl = document.querySelector<HTMLElement>('#web-preview-drawer-count')!
  const drawerErrorsPill = document.querySelector<HTMLElement>('#web-preview-drawer-errors-pill')!
  const clearAllBtn = document.querySelector<HTMLButtonElement>('#web-preview-clear-all')!
  const drawerBody = document.querySelector<HTMLElement>('#web-preview-drawer-body')!
  const annotationListEl = document.querySelector<HTMLUListElement>('#web-preview-annotation-list')!
  const annotationEmptyEl = document.querySelector<HTMLElement>('#web-preview-annotation-empty')!
  const errorsRowEl = document.querySelector<HTMLElement>('#web-preview-errors-row')!
  const includeErrorsCheckbox = document.querySelector<HTMLInputElement>('#web-preview-include-errors')!
  const includeErrorsLabel = document.querySelector<HTMLElement>('#web-preview-include-errors-label')!
  const toggleErrorsPreviewBtn = document.querySelector<HTMLButtonElement>('#web-preview-toggle-errors-preview')!
  const clearErrorsBtn = document.querySelector<HTMLButtonElement>('#web-preview-clear-errors')!
  const errorsListEl = document.querySelector<HTMLUListElement>('#web-preview-errors-list')!
  const fillPromptBtn = document.querySelector<HTMLButtonElement>('#web-preview-fill-prompt')!
  const sendPromptBtn = document.querySelector<HTMLButtonElement>('#web-preview-send-prompt')!

  let paneOpen = false
  let activeTab: PreviewPaneTab = 'file'
  let workspaceKey: string | null = null
  let state: WebPreviewState = {
    url: '',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    inspecting: false,
    poppedOut: false,
    loadError: null,
    consoleErrors: [],
  }
  let hoverInfo: WebPreviewHoverInfo | null = null
  let pendingSelection: WebPreviewElementSelection | null = null
  let annotations: WebPreviewAnnotation[] = []
  let editingAnnotationId: string | null = null
  let editingDraft = ''
  let drawerOpen = true
  let includeConsoleErrors = false
  let errorsPreviewOpen = false

  let lastSentVisible: boolean | null = null
  let lastSentBoundsKey = ''
  let syncScheduled = false

  function isOccludedByUi(): boolean {
    if (!paneOpen || activeTab !== 'page') return true
    if (state.poppedOut) return true
    if (!state.url || Boolean(state.loadError)) return true
    if (!settingsPage.hidden || workspaceEl.hidden) return true
    if (!sidebarBackdrop.hidden) return true
    if (document.querySelector('dialog[open]') !== null) return true
    if (document.querySelector('[popover]:popover-open') !== null) return true
    return false
  }

  function applyHostVisibilityAndBounds(forceHide = false): void {
    if (state.poppedOut) {
      lastSentVisible = false
      return
    }

    if (forceHide || isOccludedByUi()) {
      if (lastSentVisible !== false) {
        lastSentVisible = false
        void window.ggbot.webPreviewSetVisible(false)
      }
      return
    }

    const rect = viewportEl.getBoundingClientRect()
    const bounds: WebPreviewBounds = {
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height)),
    }

    if (bounds.width < 20 || bounds.height < 20) {
      if (lastSentVisible !== false) {
        lastSentVisible = false
        void window.ggbot.webPreviewSetVisible(false)
      }
      return
    }

    const boundsKey = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
    if (boundsKey !== lastSentBoundsKey || lastSentVisible !== true) {
      lastSentBoundsKey = boundsKey
      void window.ggbot.webPreviewSetBounds(bounds)
    }
    if (lastSentVisible !== true) {
      lastSentVisible = true
      void window.ggbot.webPreviewSetVisible(true)
    }
  }

  function scheduleSync(): void {
    if (syncScheduled) return
    syncScheduled = true
    requestAnimationFrame(() => {
      syncScheduled = false
      applyHostVisibilityAndBounds()
    })
  }

  function renderPresets(): void {
    presetsWrap.replaceChildren()
    const saved = loadSavedUrl(workspaceKey)
    const candidates: Array<{ label: string; url: string; recent?: boolean }> = []
    if (saved) {
      candidates.push({ label: `最近访问：${saved}`, url: saved, recent: true })
    }
    for (const url of presetUrls) {
      if (url !== saved) {
        candidates.push({ label: url.replace(/^https?:\/\//, ''), url })
      }
    }
    for (const item of candidates) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = item.recent ? 'web-preview-preset is-recent' : 'web-preview-preset'
      btn.textContent = item.label
      btn.title = item.url
      btn.addEventListener('click', () => {
        urlInput.value = item.url
        void navigateToUrl(item.url)
      })
      presetsWrap.append(btn)
    }
  }

  function syncBadges(): void {
    const count = annotations.length
    drawerCountEl.textContent = `批注列表 (${count})`
    clearAllBtn.hidden = count === 0
    if (count > 0) {
      pageBadge.textContent = String(count)
      pageBadge.hidden = false
      pageBadge.classList.remove('is-popout-dot')
    } else if (state.poppedOut) {
      pageBadge.textContent = '副窗'
      pageBadge.hidden = false
      pageBadge.classList.add('is-popout-dot')
    } else {
      pageBadge.textContent = ''
      pageBadge.hidden = true
      pageBadge.classList.remove('is-popout-dot')
    }
    void window.ggbot.webPreviewSyncAnnotationCount(count)
  }

  function buildPrompt(): string {
    return formatWebAnnotationsPrompt({
      pageUrl: state.url,
      pageTitle: state.title,
      annotations,
      consoleErrors: state.consoleErrors,
      includeConsoleErrors,
    })
  }

  function renderComposer(): void {
    composerEl.hidden = !pendingSelection
    if (!pendingSelection) return
    const { width, height } = pendingSelection.boundingRect
    composerTargetLabel.textContent = `${formatElementLabel(pendingSelection)} · ${width}×${height}`
    composerTargetSelector.textContent = pendingSelection.selector
    composerTargetSelector.title = pendingSelection.selector
    const metaParts: string[] = []
    if (pendingSelection.componentName) {
      metaParts.push(`${pendingSelection.framework === 'react' ? 'React' : 'Vue'} 组件 ${pendingSelection.componentName}`)
    }
    if (pendingSelection.textSummary) {
      metaParts.push(`“${pendingSelection.textSummary}”`)
    }
    composerTargetMeta.textContent = metaParts.join(' · ')
    composerTargetMeta.hidden = metaParts.length === 0
  }

  function renderAnnotationsDrawer(): void {
    syncBadges()
    const errorCount = state.consoleErrors.length
    drawerErrorsPill.textContent = `报错 ${errorCount}`
    drawerErrorsPill.hidden = errorCount === 0

    drawerEl.classList.toggle('is-collapsed', !drawerOpen)
    drawerToggleBtn.setAttribute('aria-expanded', String(drawerOpen))
    drawerBody.hidden = !drawerOpen

    annotationEmptyEl.hidden = annotations.length > 0
    annotationListEl.hidden = annotations.length === 0
    annotationListEl.replaceChildren()

    annotations.forEach((item, index) => {
      const li = document.createElement('li')
      li.className = 'web-annotation-item'
      const isEditing = editingAnnotationId === item.id

      const head = document.createElement('div')
      head.className = 'web-annotation-head'

      const locateBtn = document.createElement('button')
      locateBtn.type = 'button'
      locateBtn.className = 'web-annotation-locate'
      locateBtn.title = `点击在页面高亮元素：${item.selection.selector}`

      const idxBadge = document.createElement('span')
      idxBadge.className = 'web-annotation-index'
      idxBadge.textContent = `#${index + 1}`

      const titleSpan = document.createElement('span')
      titleSpan.className = 'web-annotation-target'
      const { width, height } = item.selection.boundingRect
      titleSpan.textContent = `${formatElementLabel(item.selection)} · ${width}×${height}`

      locateBtn.append(idxBadge, titleSpan)
      locateBtn.addEventListener('click', async () => {
        if (state.poppedOut) {
          void window.ggbot.webPreviewFocusPopOut()
        }
        const ok = await window.ggbot.webPreviewHighlightElement(item.selection.selector).catch(() => false)
        callbacks.onAnnounce?.(ok ? '已在页面高亮对应元素' : '当前页面未找到该元素（可能页面已跳转或 DOM 已变更）')
      })

      const actions = document.createElement('div')
      actions.className = 'web-annotation-actions'

      const editBtn = document.createElement('button')
      editBtn.type = 'button'
      editBtn.className = 'web-annotation-action'
      editBtn.textContent = isEditing ? '取消' : '编辑'
      editBtn.addEventListener('click', () => {
        if (isEditing) {
          editingAnnotationId = null
          editingDraft = ''
        } else {
          editingAnnotationId = item.id
          editingDraft = item.comment
        }
        renderAnnotationsDrawer()
        scheduleSync()
      })

      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'web-annotation-action is-danger'
      delBtn.textContent = '删除'
      delBtn.addEventListener('click', () => {
        annotations = annotations.filter((entry) => entry.id !== item.id)
        if (editingAnnotationId === item.id) {
          editingAnnotationId = null
          editingDraft = ''
        }
        renderAnnotationsDrawer()
        scheduleSync()
      })

      actions.append(editBtn, delBtn)
      head.append(locateBtn, actions)

      const selectorEl = document.createElement('code')
      selectorEl.className = 'web-annotation-selector'
      selectorEl.textContent = item.selection.selector
      selectorEl.title = item.selection.selector

      li.append(head, selectorEl)

      if (isEditing) {
        const editorWrap = document.createElement('div')
        editorWrap.className = 'web-annotation-edit-box'
        const textarea = document.createElement('textarea')
        textarea.rows = 2
        textarea.maxLength = WEB_PREVIEW_MAX_COMMENT_LENGTH
        textarea.value = editingDraft
        textarea.addEventListener('input', () => {
          editingDraft = textarea.value
        })
        const saveRow = document.createElement('div')
        saveRow.className = 'web-annotation-edit-actions'
        const saveBtn = document.createElement('button')
        saveBtn.type = 'button'
        saveBtn.className = 'primary-button'
        saveBtn.textContent = '保存'
        saveBtn.addEventListener('click', () => {
          const trimmed = editingDraft.trim()
          if (!trimmed) return
          annotations = annotations.map((entry) =>
            entry.id === item.id
              ? { ...entry, comment: trimmed, updatedAt: Date.now() }
              : entry,
          )
          editingAnnotationId = null
          editingDraft = ''
          renderAnnotationsDrawer()
          scheduleSync()
        })
        saveRow.append(saveBtn)
        editorWrap.append(textarea, saveRow)
        li.append(editorWrap)
      } else {
        const commentEl = document.createElement('p')
        commentEl.className = 'web-annotation-comment'
        commentEl.textContent = item.comment
        li.append(commentEl)
      }

      annotationListEl.append(li)
    })

    errorsRowEl.hidden = errorCount === 0
    if (errorCount === 0) {
      includeConsoleErrors = false
      errorsPreviewOpen = false
    }
    includeErrorsCheckbox.checked = includeConsoleErrors
    includeErrorsLabel.textContent = `附带近期报错 (${errorCount})`
    toggleErrorsPreviewBtn.textContent = errorsPreviewOpen ? '收起' : '查看'
    errorsListEl.hidden = !errorsPreviewOpen || errorCount === 0
    if (errorsPreviewOpen && errorCount > 0) {
      errorsListEl.replaceChildren(...state.consoleErrors.slice(-8).reverse().map((err) => {
        const li = document.createElement('li')
        li.className = 'web-preview-error-item'
        const tag = document.createElement('span')
        tag.className = 'web-preview-error-kind'
        tag.textContent = err.kind === 'network' ? '网络' : err.kind === 'pageerror' ? '异常' : 'Console'
        const msg = document.createElement('span')
        msg.className = 'web-preview-error-msg'
        msg.textContent = err.message
        msg.title = err.message
        li.append(tag, msg)
        return li
      }))
    } else {
      errorsListEl.replaceChildren()
    }

    const hasPrompt = buildPrompt().length > 0
    fillPromptBtn.disabled = !hasPrompt
    sendPromptBtn.disabled = !hasPrompt
  }

  function renderAll(): void {
    backBtn.disabled = !state.canGoBack
    forwardBtn.disabled = !state.canGoForward
    reloadBtn.disabled = !state.url
    reloadBtn.classList.toggle('is-loading', state.loading)

    if (document.activeElement !== urlInput && state.url) {
      urlInput.value = state.url
    }

    inspectBtn.setAttribute('aria-pressed', String(state.inspecting))
    inspectBtn.classList.toggle('is-active', state.inspecting)
    inspectBtn.disabled = !state.url || Boolean(state.loadError)

    popOutBtn.classList.toggle('is-active', state.poppedOut)
    popOutLabel.textContent = state.poppedOut ? '收回侧栏' : '独立窗口'
    popOutBtn.title = state.poppedOut ? '将页面从独立窗口收回右侧栏' : '拆出为独立窗口，方便对照代码'

    if (state.inspecting && hoverInfo) {
      hoverStatusEl.textContent = `${hoverInfo.label} · ${hoverInfo.width}×${hoverInfo.height}`
      hoverStatusEl.hidden = false
    } else if (state.inspecting) {
      hoverStatusEl.textContent = '移动鼠标悬停元素，点击标注，Esc 退出'
      hoverStatusEl.hidden = false
    } else {
      hoverStatusEl.textContent = ''
      hoverStatusEl.hidden = true
    }

    const showEmpty = !state.url && !state.poppedOut
    const showPopped = state.poppedOut
    const showLoadError = Boolean(state.loadError) && !state.poppedOut

    emptyView.hidden = !showEmpty
    poppedView.hidden = !showPopped
    loadErrorView.hidden = !showLoadError
    if (showPopped) {
      poppedUrlEl.textContent = state.url || '等待输入网址'
    }
    if (showLoadError && state.loadError) {
      loadErrorText.textContent = state.loadError
    }

    renderPresets()
    renderComposer()
    renderAnnotationsDrawer()
    scheduleSync()
  }

  async function navigateToUrl(raw: string): Promise<void> {
    urlError.hidden = true
    urlError.textContent = ''
    const result = await window.ggbot.webPreviewNavigate(raw).catch(() => ({
      state,
      error: '无法加载该网址，请稍后重试。',
    }))
    if (result.error) {
      urlError.textContent = result.error
      urlError.hidden = false
      scheduleSync()
      return
    }
    state = result.state
    if (state.url) {
      saveUrl(workspaceKey, state.url)
    }
    renderAll()
  }

  function addAnnotation(selection: WebPreviewElementSelection, comment: string): void {
    const trimmed = comment.trim().slice(0, WEB_PREVIEW_MAX_COMMENT_LENGTH)
    if (!trimmed) return
    const now = Date.now()
    annotations = [
      ...annotations,
      {
        id: crypto.randomUUID(),
        comment: trimmed,
        createdAt: now,
        updatedAt: now,
        selection,
      },
    ]
    drawerOpen = true
    renderAnnotationsDrawer()
    scheduleSync()
  }

  function closeComposer(): void {
    pendingSelection = null
    commentInput.value = ''
    renderComposer()
    scheduleSync()
  }

  urlForm.addEventListener('submit', (event) => {
    event.preventDefault()
    void navigateToUrl(urlInput.value)
  })

  urlInput.addEventListener('input', () => {
    if (!urlError.hidden) {
      urlError.hidden = true
      urlError.textContent = ''
      scheduleSync()
    }
  })

  backBtn.addEventListener('click', () => {
    void window.ggbot.webPreviewGoBack().then((next) => {
      state = next
      renderAll()
    })
  })

  forwardBtn.addEventListener('click', () => {
    void window.ggbot.webPreviewGoForward().then((next) => {
      state = next
      renderAll()
    })
  })

  reloadBtn.addEventListener('click', () => {
    void window.ggbot.webPreviewReload().then((next) => {
      state = next
      renderAll()
    })
  })

  retryBtn.addEventListener('click', () => {
    if (state.url) void navigateToUrl(state.url)
  })

  inspectBtn.addEventListener('click', () => {
    void window.ggbot.webPreviewSetInspecting(!state.inspecting).then((next) => {
      state = next
      if (!state.inspecting) hoverInfo = null
      renderAll()
    })
  })

  popOutBtn.addEventListener('click', () => {
    void window.ggbot.webPreviewSetPopOut(!state.poppedOut).then((next) => {
      applyIncomingState(next)
    })
  })

  poppedDockBtn.addEventListener('click', () => {
    void window.ggbot.webPreviewSetPopOut(false).then((next) => {
      applyIncomingState(next)
    })
  })

  poppedFocusBtn.addEventListener('click', () => {
    void window.ggbot.webPreviewFocusPopOut()
  })

  composerCloseBtn.addEventListener('click', closeComposer)
  composerCancelBtn.addEventListener('click', closeComposer)

  composerForm.addEventListener('submit', (event) => {
    event.preventDefault()
    if (!pendingSelection) return
    const text = commentInput.value.trim()
    if (!text) {
      commentInput.focus()
      return
    }
    addAnnotation(pendingSelection, text)
    closeComposer()
    callbacks.onAnnounce?.('已添加页面元素批注')
  })

  commentInput.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      composerForm.requestSubmit()
    }
  })

  drawerToggleBtn.addEventListener('click', () => {
    drawerOpen = !drawerOpen
    renderAnnotationsDrawer()
    scheduleSync()
  })

  clearAllBtn.addEventListener('click', () => {
    if (annotations.length === 0) return
    annotations = []
    editingAnnotationId = null
    editingDraft = ''
    void window.ggbot.webPreviewClearHighlight()
    renderAnnotationsDrawer()
    scheduleSync()
    callbacks.onAnnounce?.('已清空页面批注')
  })

  includeErrorsCheckbox.addEventListener('change', () => {
    includeConsoleErrors = includeErrorsCheckbox.checked
    renderAnnotationsDrawer()
  })

  toggleErrorsPreviewBtn.addEventListener('click', () => {
    errorsPreviewOpen = !errorsPreviewOpen
    renderAnnotationsDrawer()
    scheduleSync()
  })

  clearErrorsBtn.addEventListener('click', () => {
    void window.ggbot.webPreviewClearErrors().then((next) => {
      state = next
      includeConsoleErrors = false
      errorsPreviewOpen = false
      renderAnnotationsDrawer()
      scheduleSync()
    })
  })

  fillPromptBtn.addEventListener('click', () => {
    const prompt = buildPrompt()
    if (!prompt) return
    callbacks.onSendAnnotations(prompt, false)
  })

  sendPromptBtn.addEventListener('click', () => {
    const prompt = buildPrompt()
    if (!prompt) return
    callbacks.onSendAnnotations(prompt, true)
  })

  function applyIncomingState(next: WebPreviewState): void {
    const prevPopped = state.poppedOut
    state = next
    if (!state.inspecting) hoverInfo = null
    if (state.url) saveUrl(workspaceKey, state.url)
    if (prevPopped !== state.poppedOut) {
      callbacks.onPopOutChanged(state.poppedOut)
    }
    renderAll()
  }

  window.ggbot.onWebPreviewState((next) => {
    applyIncomingState(next)
  })

  window.ggbot.onWebPreviewElementSelected((selection) => {
    pendingSelection = selection
    if (!state.poppedOut) {
      drawerOpen = true
      renderComposer()
      renderAnnotationsDrawer()
      scheduleSync()
      requestAnimationFrame(() => commentInput.focus())
    }
  })

  window.ggbot.onWebPreviewHover((hover) => {
    hoverInfo = hover
    if (state.inspecting) {
      hoverStatusEl.textContent = hover
        ? `${hover.label} · ${hover.width}×${hover.height}`
        : '移动鼠标悬停元素，点击标注，Esc 退出'
      hoverStatusEl.hidden = false
    }
  })

  window.ggbot.onWebPreviewPopOutAnnotation((payload) => {
    addAnnotation(payload.selection, payload.comment)
    pendingSelection = null
    renderComposer()
    callbacks.onAnnounce?.(`已从独立窗口同步 1 条页面批注（共 ${annotations.length} 条）`)
  })

  // Centralized occlusion & layout observers so WebContentsView NEVER covers HTML overlays/menus/dialogs
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => scheduleSync())
    ro.observe(viewportEl)
  }
  window.addEventListener('resize', scheduleSync)

  document.addEventListener('beforetoggle', (event) => {
    const toggleEvent = event as ToggleEvent
    if (toggleEvent.newState === 'open') {
      applyHostVisibilityAndBounds(true)
    } else {
      scheduleSync()
    }
  }, true)

  document.addEventListener('toggle', () => {
    scheduleSync()
  }, true)

  if (typeof MutationObserver !== 'undefined') {
    const mo = new MutationObserver(() => {
      if (isOccludedByUi()) {
        applyHostVisibilityAndBounds(true)
      } else {
        scheduleSync()
      }
    })
    mo.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['open', 'hidden', 'class'],
    })
  }

  void window.ggbot.webPreviewGetState().then((initial) => {
    state = initial
    if (!state.url) {
      const saved = loadSavedUrl(workspaceKey)
      if (saved && !urlInput.value) urlInput.value = saved
    }
    renderAll()
  })

  return {
    setWorkspaceKey(nextKey: string | null): void {
      if (workspaceKey === nextKey) return
      workspaceKey = nextKey
      if (!state.url && document.activeElement !== urlInput) {
        urlInput.value = loadSavedUrl(workspaceKey)
      }
      renderPresets()
    },
    setPaneState(next): void {
      paneOpen = next.open
      activeTab = next.tab
      if (!paneOpen || activeTab !== 'page') {
        applyHostVisibilityAndBounds(true)
      } else {
        if (!state.url && !urlInput.value) {
          urlInput.value = loadSavedUrl(workspaceKey)
        }
        scheduleSync()
      }
    },
    syncLayout(): void {
      scheduleSync()
    },
    handleEscape(): boolean {
      if (activeTab !== 'page') return false
      if (pendingSelection) {
        closeComposer()
        return true
      }
      if (state.inspecting) {
        void window.ggbot.webPreviewSetInspecting(false).then((next) => {
          state = next
          hoverInfo = null
          renderAll()
        })
        return true
      }
      return false
    },
    getAnnotationCount(): number {
      return annotations.length
    },
    focusUrlInput(): void {
      urlInput.focus()
      urlInput.select()
    },
  }
}
