import {
  formatElementLabel,
  type WebPreviewBounds,
  type WebPreviewElementSelection,
  type WebPreviewState,
} from '../../shared/web-preview.ts'
import type { WebPreviewPopOutApi } from '../ipc-contracts.ts'

declare global {
  interface Window {
    ggbotWebPreviewPopOut: WebPreviewPopOutApi
  }
}

const backBtn = document.querySelector<HTMLButtonElement>('#popout-back')!
const forwardBtn = document.querySelector<HTMLButtonElement>('#popout-forward')!
const reloadBtn = document.querySelector<HTMLButtonElement>('#popout-reload')!
const urlForm = document.querySelector<HTMLFormElement>('#popout-url-form')!
const urlInput = document.querySelector<HTMLInputElement>('#popout-url-input')!
const urlError = document.querySelector<HTMLParagraphElement>('#popout-url-error')!
const inspectBtn = document.querySelector<HTMLButtonElement>('#popout-inspect')!
const syncBadge = document.querySelector<HTMLSpanElement>('#popout-sync-badge')!
const dockBackBtn = document.querySelector<HTMLButtonElement>('#popout-dock-back')!
const viewportEl = document.querySelector<HTMLElement>('#popout-viewport')!
const emptyOverlay = document.querySelector<HTMLElement>('#popout-empty')!
const loadErrorOverlay = document.querySelector<HTMLElement>('#popout-load-error')!
const loadErrorText = document.querySelector<HTMLElement>('#popout-load-error-text')!
const retryBtn = document.querySelector<HTMLButtonElement>('#popout-retry')!
const composerEl = document.querySelector<HTMLElement>('#popout-composer')!
const targetLabelEl = document.querySelector<HTMLElement>('#popout-target-label')!
const targetSelectorEl = document.querySelector<HTMLElement>('#popout-target-selector')!
const composerCloseBtn = document.querySelector<HTMLButtonElement>('#popout-composer-close')!
const composerCancelBtn = document.querySelector<HTMLButtonElement>('#popout-composer-cancel')!
const composerForm = document.querySelector<HTMLFormElement>('#popout-composer-form')!
const commentInput = document.querySelector<HTMLInputElement>('#popout-comment-input')!

const api = window.ggbotWebPreviewPopOut

let state: WebPreviewState = {
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  inspecting: false,
  poppedOut: true,
  loadError: null,
  consoleErrors: [],
}
let pendingSelection: WebPreviewElementSelection | null = null
let annotationCount = 0
let lastVisible: boolean | null = null
let lastBoundsKey = ''
let syncTimer: number | null = null

function updateSyncBadge(flashText?: string): void {
  if (flashText) {
    syncBadge.textContent = flashText
    syncBadge.classList.add('is-flashed')
    if (syncTimer !== null) window.clearTimeout(syncTimer)
    syncTimer = window.setTimeout(() => {
      syncTimer = null
      syncBadge.classList.remove('is-flashed')
      updateSyncBadge()
    }, 1800)
    return
  }
  syncBadge.textContent = annotationCount > 0 ? `主窗批注 ${annotationCount}` : '已同步主窗'
}

function syncViewportBounds(): void {
  const rect = viewportEl.getBoundingClientRect()
  const bounds: WebPreviewBounds = {
    x: Math.max(0, Math.round(rect.left)),
    y: Math.max(0, Math.round(rect.top)),
    width: Math.max(0, Math.round(rect.width)),
    height: Math.max(0, Math.round(rect.height)),
  }
  const shouldShow = Boolean(state.url) && !state.loadError && bounds.width >= 20 && bounds.height >= 20
  const boundsKey = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`

  if (!shouldShow) {
    if (lastVisible !== false) {
      lastVisible = false
      void api.setVisible(false)
    }
    return
  }

  if (boundsKey !== lastBoundsKey || lastVisible !== true) {
    lastBoundsKey = boundsKey
    void api.setBounds(bounds)
  }
  if (lastVisible !== true) {
    lastVisible = true
    void api.setVisible(true)
  }
}

function render(): void {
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

  document.title = state.title ? `${state.title} · 页面预览 · ggbot` : '页面预览 · ggbot'

  emptyOverlay.hidden = Boolean(state.url)
  loadErrorOverlay.hidden = !state.loadError
  if (state.loadError) {
    loadErrorText.textContent = state.loadError
  }

  composerEl.hidden = !pendingSelection
  if (pendingSelection) {
    const { width, height } = pendingSelection.boundingRect
    targetLabelEl.textContent = `${formatElementLabel(pendingSelection)} · ${width}×${height}`
    targetSelectorEl.textContent = pendingSelection.selector
    targetSelectorEl.title = pendingSelection.selector
  }

  requestAnimationFrame(syncViewportBounds)
}

function clearComposer(): void {
  pendingSelection = null
  commentInput.value = ''
  render()
}

urlForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  urlError.hidden = true
  urlError.textContent = ''
  const result = await api.navigate(urlInput.value)
  if (result.error) {
    urlError.textContent = result.error
    urlError.hidden = false
    requestAnimationFrame(syncViewportBounds)
    return
  }
  state = result.state
  render()
})

urlInput.addEventListener('input', () => {
  if (!urlError.hidden) {
    urlError.hidden = true
    urlError.textContent = ''
    requestAnimationFrame(syncViewportBounds)
  }
})

backBtn.addEventListener('click', () => {
  void api.goBack().then((next) => {
    state = next
    render()
  })
})

forwardBtn.addEventListener('click', () => {
  void api.goForward().then((next) => {
    state = next
    render()
  })
})

reloadBtn.addEventListener('click', () => {
  void api.reload().then((next) => {
    state = next
    render()
  })
})

retryBtn.addEventListener('click', () => {
  if (!state.url) return
  void api.navigate(state.url).then((result) => {
    state = result.state
    render()
  })
})

inspectBtn.addEventListener('click', () => {
  void api.setInspecting(!state.inspecting).then((next) => {
    state = next
    render()
  })
})

dockBackBtn.addEventListener('click', () => {
  void api.dockBack()
})

composerCloseBtn.addEventListener('click', clearComposer)
composerCancelBtn.addEventListener('click', clearComposer)

composerForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!pendingSelection) return
  const comment = commentInput.value.trim()
  if (!comment) {
    commentInput.focus()
    return
  }
  const ok = await api.submitAnnotation({
    selection: pendingSelection,
    comment,
  })
  if (ok) {
    clearComposer()
    updateSyncBadge('已添加到主窗批注')
  }
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (pendingSelection) {
      event.preventDefault()
      clearComposer()
    } else if (state.inspecting) {
      event.preventDefault()
      void api.setInspecting(false).then((next) => {
        state = next
        render()
      })
    }
  }
})

if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(() => syncViewportBounds())
  ro.observe(viewportEl)
}
window.addEventListener('resize', syncViewportBounds)

api.onState((next) => {
  state = next
  render()
})

api.onElementSelected((selection) => {
  pendingSelection = selection
  render()
  requestAnimationFrame(() => commentInput.focus())
})

api.onAnnotationCount((count) => {
  annotationCount = Math.max(0, count)
  updateSyncBadge()
})

void api.getState().then((initial) => {
  state = initial
  render()
})
