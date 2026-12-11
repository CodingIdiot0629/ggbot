import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BrowserWindow,
  ipcMain,
  session,
  WebContentsView,
  type WebContents,
} from 'electron'
import {
  appendConsoleError,
  isAllowedPreviewUrl,
  normalizePreviewUrl,
  truncateText,
  WEB_PREVIEW_MAX_COMMENT_LENGTH,
  WEB_PREVIEW_MAX_SELECTOR_LENGTH,
  WEB_PREVIEW_MAX_TEXT_LENGTH,
  WEB_PREVIEW_MAX_TITLE_LENGTH,
  WEB_PREVIEW_MAX_URL_LENGTH,
  type WebPreviewBounds,
  type WebPreviewComputedStyleSummary,
  type WebPreviewConsoleError,
  type WebPreviewElementSelection,
  type WebPreviewHoverInfo,
  type WebPreviewNavigateResult,
  type WebPreviewPopOutAnnotationPayload,
  type WebPreviewState,
} from '../../shared/web-preview.ts'
import { webPreviewChannels } from '../ipc-contracts.ts'

const previewPartition = 'persist:ggbot-web-preview'
const allowedStyleKeys = [
  'display',
  'position',
  'fontSize',
  'fontWeight',
  'color',
  'backgroundColor',
  'padding',
  'margin',
  'borderRadius',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampFiniteInt(value: unknown, min = -100000, max = 100000): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.round(Math.max(min, Math.min(max, value)))
}

function sanitizeBounds(value: unknown): WebPreviewBounds | null {
  if (!isRecord(value)) return null
  const x = clampFiniteInt(value.x, 0, 20000)
  const y = clampFiniteInt(value.y, 0, 20000)
  const width = clampFiniteInt(value.width, 0, 20000)
  const height = clampFiniteInt(value.height, 0, 20000)
  if (x === null || y === null || width === null || height === null) return null
  return { x, y, width, height }
}

function sanitizeStyles(value: unknown): WebPreviewComputedStyleSummary {
  const styles: WebPreviewComputedStyleSummary = {}
  if (!isRecord(value)) return styles
  for (const key of allowedStyleKeys) {
    const raw = value[key]
    if (typeof raw === 'string' && raw.trim()) {
      styles[key] = truncateText(raw, 80)
    }
  }
  return styles
}

function sanitizeSelection(value: unknown, fallbackUrl: string, fallbackTitle: string): WebPreviewElementSelection | null {
  if (!isRecord(value)) return null
  if (typeof value.selector !== 'string' || !value.selector.trim()) return null
  if (typeof value.tagName !== 'string' || !value.tagName.trim()) return null
  if (!isRecord(value.boundingRect) || !isRecord(value.viewport)) return null

  const x = clampFiniteInt(value.boundingRect.x)
  const y = clampFiniteInt(value.boundingRect.y)
  const width = clampFiniteInt(value.boundingRect.width, 0, 100000)
  const height = clampFiniteInt(value.boundingRect.height, 0, 100000)
  const vw = clampFiniteInt(value.viewport.width, 0, 20000)
  const vh = clampFiniteInt(value.viewport.height, 0, 20000)
  if (x === null || y === null || width === null || height === null || vw === null || vh === null) {
    return null
  }

  const rawUrl = typeof value.pageUrl === 'string' && isAllowedPreviewUrl(value.pageUrl)
    ? value.pageUrl.trim().slice(0, WEB_PREVIEW_MAX_URL_LENGTH)
    : fallbackUrl
  const pageTitle = typeof value.pageTitle === 'string'
    ? truncateText(value.pageTitle, WEB_PREVIEW_MAX_TITLE_LENGTH)
    : fallbackTitle
  const selector = value.selector.trim().slice(0, WEB_PREVIEW_MAX_SELECTOR_LENGTH)
  const tagName = value.tagName.trim().toLowerCase().replace(/[^a-z0-9:-]/g, '').slice(0, 40)
  if (!selector || !tagName) return null

  const id = typeof value.id === 'string' && value.id.trim()
    ? truncateText(value.id, 120)
    : undefined
  const classes = Array.isArray(value.classes)
    ? value.classes
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 8)
        .map((item) => truncateText(item, 64))
    : undefined
  const textSummary = typeof value.textSummary === 'string' && value.textSummary.trim()
    ? truncateText(value.textSummary, WEB_PREVIEW_MAX_TEXT_LENGTH)
    : undefined
  const componentName = typeof value.componentName === 'string' && value.componentName.trim()
    ? truncateText(value.componentName, 80)
    : undefined
  const framework = value.framework === 'react' || value.framework === 'vue'
    ? value.framework
    : undefined

  return {
    pageUrl: rawUrl,
    pageTitle,
    viewport: { width: vw, height: vh },
    selector,
    tagName,
    ...(id ? { id } : {}),
    ...(classes && classes.length > 0 ? { classes } : {}),
    ...(textSummary ? { textSummary } : {}),
    boundingRect: { x, y, width, height },
    styles: sanitizeStyles(value.styles),
    ...(componentName ? { componentName } : {}),
    ...(framework ? { framework } : {}),
  }
}

function sanitizeHoverInfo(value: unknown): WebPreviewHoverInfo | null {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) return null
  if (typeof value.selector !== 'string' || !value.selector.trim()) return null
  if (typeof value.tagName !== 'string' || !value.tagName.trim()) return null
  if (typeof value.label !== 'string' || !value.label.trim()) return null
  const width = clampFiniteInt(value.width, 0, 100000)
  const height = clampFiniteInt(value.height, 0, 100000)
  if (width === null || height === null) return null
  const componentName = typeof value.componentName === 'string' && value.componentName.trim()
    ? truncateText(value.componentName, 80)
    : undefined
  return {
    selector: value.selector.trim().slice(0, WEB_PREVIEW_MAX_SELECTOR_LENGTH),
    tagName: value.tagName.trim().toLowerCase().slice(0, 40),
    label: truncateText(value.label, 120),
    width,
    height,
    ...(componentName ? { componentName } : {}),
  }
}

function sanitizePopOutAnnotation(value: unknown, fallbackUrl: string, fallbackTitle: string): WebPreviewPopOutAnnotationPayload | null {
  if (!isRecord(value)) return null
  if (typeof value.comment !== 'string') return null
  const comment = value.comment.trim().slice(0, WEB_PREVIEW_MAX_COMMENT_LENGTH)
  if (!comment) return null
  const selection = sanitizeSelection(value.selection, fallbackUrl, fallbackTitle)
  if (!selection) return null
  return { selection, comment }
}

export interface WebPreviewController {
  registerHandlers(): void
  attachMainWindow(window: BrowserWindow): void
  dispose(): void
}

export function createWebPreviewController(): WebPreviewController {
  let mainWindow: BrowserWindow | null = null
  let popOutWindow: BrowserWindow | null = null
  let previewView: WebContentsView | null = null
  let currentHost: 'main' | 'popout' | null = null
  let lastMainBounds: WebPreviewBounds = { x: 0, y: 0, width: 0, height: 0 }
  let lastPopOutBounds: WebPreviewBounds = { x: 0, y: 0, width: 0, height: 0 }
  let inspectorScriptPromise: Promise<string> | null = null
  let webRequestHooked = false
  let dockingBack = false
  let disposing = false
  let annotationCount = 0

  const state: WebPreviewState = {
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

  function snapshotState(): WebPreviewState {
    return {
      ...state,
      consoleErrors: state.consoleErrors.map((err) => ({ ...err })),
    }
  }

  function sendToWindow(win: BrowserWindow | null, channel: string, ...args: unknown[]): void {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(channel, ...args)
  }

  function broadcastState(): void {
    const snap = snapshotState()
    sendToWindow(mainWindow, webPreviewChannels.stateChanged, snap)
    sendToWindow(popOutWindow, webPreviewChannels.stateChanged, snap)
  }

  function isAuthorizedControlSender(sender: WebContents): boolean {
    if (mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents) return true
    if (popOutWindow && !popOutWindow.isDestroyed() && sender === popOutWindow.webContents) return true
    return false
  }

  function isCurrentHostSender(sender: WebContents): boolean {
    if (state.poppedOut) {
      return Boolean(popOutWindow && !popOutWindow.isDestroyed() && sender === popOutWindow.webContents)
    }
    return Boolean(mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents)
  }

  function loadInspectorScript(): Promise<string> {
    if (!inspectorScriptPromise) {
      const scriptPath = join(import.meta.dirname, '../renderer/web-preview-inspector.js')
      inspectorScriptPromise = readFile(scriptPath, 'utf8')
    }
    return inspectorScriptPromise
  }

  async function ensureInspectorInjected(): Promise<boolean> {
    if (!previewView || previewView.webContents.isDestroyed()) return false
    const currentUrl = previewView.webContents.getURL()
    if (!isAllowedPreviewUrl(currentUrl)) return false
    try {
      const source = await loadInspectorScript()
      if (!previewView || previewView.webContents.isDestroyed()) return false
      await previewView.webContents.executeJavaScript(source, true)
      return true
    } catch {
      return false
    }
  }

  async function syncInspectorInPage(): Promise<void> {
    if (!previewView || previewView.webContents.isDestroyed()) return
    if (!isAllowedPreviewUrl(previewView.webContents.getURL())) return
    try {
      if (state.inspecting) {
        const injected = await ensureInspectorInjected()
        if (!injected || !previewView || previewView.webContents.isDestroyed()) return
      }
      await previewView.webContents.executeJavaScript(
        `globalThis.__ggbotPreviewInspector?.setActive(${state.inspecting ? 'true' : 'false'})`,
        true,
      )
    } catch {
      // Ignore errors when the guest page is navigating or destroyed.
    }
  }

  function recordConsoleError(entry: Omit<WebPreviewConsoleError, 'id' | 'timestamp'>): void {
    state.consoleErrors = appendConsoleError(state.consoleErrors, {
      id: randomUUID(),
      timestamp: Date.now(),
      ...entry,
    })
    broadcastState()
  }

  function ensureWebRequestHooks(): void {
    if (webRequestHooked) return
    webRequestHooked = true
    const previewSession = session.fromPartition(previewPartition)

    previewSession.webRequest.onCompleted((details) => {
      if (!previewView || previewView.webContents.isDestroyed()) return
      if (details.webContentsId !== previewView.webContents.id) return
      if (details.statusCode < 400) return
      recordConsoleError({
        kind: 'network',
        message: `${details.method} ${details.url} 返回 HTTP ${details.statusCode}`,
        source: details.url,
        statusCode: details.statusCode,
      })
    })

    previewSession.webRequest.onErrorOccurred((details) => {
      if (!previewView || previewView.webContents.isDestroyed()) return
      if (details.webContentsId !== previewView.webContents.id) return
      if (details.error === 'net::ERR_ABORTED') return
      recordConsoleError({
        kind: 'network',
        message: `${details.method} ${details.url} 请求失败 (${details.error})`,
        source: details.url,
      })
    })
  }

  function syncNavigationFlags(): void {
    if (!previewView || previewView.webContents.isDestroyed()) {
      state.canGoBack = false
      state.canGoForward = false
      return
    }
    const nav = previewView.webContents.navigationHistory
    state.canGoBack = nav.canGoBack()
    state.canGoForward = nav.canGoForward()
  }

  function attachViewToHost(host: 'main' | 'popout'): void {
    if (!previewView) return
    const targetWindow = host === 'popout' ? popOutWindow : mainWindow
    if (!targetWindow || targetWindow.isDestroyed()) return

    if (currentHost === host) return

    if (currentHost === 'main' && mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.contentView.removeChildView(previewView)
      } catch {
        // Ignore if already detached.
      }
    } else if (currentHost === 'popout' && popOutWindow && !popOutWindow.isDestroyed()) {
      try {
        popOutWindow.contentView.removeChildView(previewView)
      } catch {
        // Ignore if already detached.
      }
    }

    targetWindow.contentView.addChildView(previewView)
    currentHost = host
  }

  function detachViewFromCurrentHost(): void {
    if (!previewView || !currentHost) return
    const hostWin = currentHost === 'popout' ? popOutWindow : mainWindow
    if (hostWin && !hostWin.isDestroyed()) {
      try {
        hostWin.contentView.removeChildView(previewView)
      } catch {
        // Ignore if already detached.
      }
    }
    currentHost = null
  }

  function ensurePreviewView(): WebContentsView {
    if (previewView && !previewView.webContents.isDestroyed()) {
      return previewView
    }
    ensureWebRequestHooks()

    const view = new WebContentsView({
      webPreferences: {
        partition: previewPartition,
        preload: join(import.meta.dirname, '../preload/web-preview.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    view.setVisible(false)
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 })

    const wc = view.webContents
    wc.on('will-navigate', (event, url) => {
      if (!isAllowedPreviewUrl(url)) {
        event.preventDefault()
      }
    })
    wc.setWindowOpenHandler(({ url }) => {
      if (isAllowedPreviewUrl(url)) {
        void wc.loadURL(url).catch(() => {})
      }
      return { action: 'deny' }
    })

    wc.on('did-start-loading', () => {
      state.loading = true
      state.loadError = null
      syncNavigationFlags()
      broadcastState()
    })

    wc.on('did-stop-loading', () => {
      state.loading = false
      syncNavigationFlags()
      broadcastState()
    })

    wc.on('did-navigate', (_event, url) => {
      if (isAllowedPreviewUrl(url)) state.url = url
      state.loadError = null
      syncNavigationFlags()
      broadcastState()
    })

    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return
      if (isAllowedPreviewUrl(url)) state.url = url
      syncNavigationFlags()
      broadcastState()
      if (state.inspecting) void syncInspectorInPage()
    })

    wc.on('page-title-updated', (_event, title) => {
      state.title = truncateText(title, WEB_PREVIEW_MAX_TITLE_LENGTH)
      broadcastState()
    })

    wc.on('did-finish-load', () => {
      const loadedUrl = wc.getURL()
      if (isAllowedPreviewUrl(loadedUrl)) state.url = loadedUrl
      state.title = truncateText(wc.getTitle(), WEB_PREVIEW_MAX_TITLE_LENGTH)
      state.loading = false
      state.loadError = null
      syncNavigationFlags()
      broadcastState()
      if (state.inspecting) void syncInspectorInPage()
    })

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return
      state.loading = false
      state.loadError = `无法加载 ${validatedURL || state.url}（${errorDescription || `错误码 ${errorCode}`}）`
      syncNavigationFlags()
      broadcastState()
    })

    wc.on('console-message', (details) => {
      if (details.level !== 'error') return
      const isPageError = /^Uncaught\b/i.test(details.message)
      recordConsoleError({
        kind: isPageError ? 'pageerror' : 'console',
        message: details.message,
        ...(details.sourceId ? { source: details.sourceId } : {}),
        ...(details.lineNumber > 0 ? { lineNumber: details.lineNumber } : {}),
      })
    })

    previewView = view
    if (state.poppedOut && popOutWindow && !popOutWindow.isDestroyed()) {
      attachViewToHost('popout')
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      attachViewToHost('main')
    }
    return view
  }

  function dockBackToMain(fromWindowClose = false): void {
    if (dockingBack) return
    dockingBack = true
    try {
      const pop = popOutWindow
      if (previewView && !previewView.webContents.isDestroyed()) {
        if (currentHost === 'popout' && pop && !pop.isDestroyed()) {
          try {
            pop.contentView.removeChildView(previewView)
          } catch {
            // Ignore if already detached.
          }
          currentHost = null
        }
        previewView.setVisible(false)
        if (!disposing && mainWindow && !mainWindow.isDestroyed()) {
          attachViewToHost('main')
          if (lastMainBounds.width > 0 && lastMainBounds.height > 0) {
            previewView.setBounds(lastMainBounds)
          }
        }
      }
      state.poppedOut = false
      popOutWindow = null
      if (!fromWindowClose && pop && !pop.isDestroyed()) {
        pop.close()
      }
      if (!disposing) {
        broadcastState()
      }
    } finally {
      dockingBack = false
    }
  }

  async function openPopOut(): Promise<WebPreviewState> {
    if (popOutWindow && !popOutWindow.isDestroyed()) {
      if (popOutWindow.isMinimized()) popOutWindow.restore()
      popOutWindow.focus()
      return snapshotState()
    }

    const view = ensurePreviewView()
    const pop = new BrowserWindow({
      width: 1040,
      height: 760,
      minWidth: 420,
      minHeight: 360,
      backgroundColor: '#121316',
      title: state.title ? `${state.title} · 页面预览 · ggbot` : '页面预览 · ggbot',
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(import.meta.dirname, '../preload/web-preview-popout.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    popOutWindow = pop

    pop.webContents.on('will-navigate', (event) => event.preventDefault())
    pop.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

    // Detach the WebContentsView BEFORE the pop-out window finishes destroying,
    // so the webpage instance is preserved without reload.
    pop.on('close', () => {
      if (popOutWindow === pop) {
        dockBackToMain(true)
      }
    })
    pop.on('closed', () => {
      if (popOutWindow === pop) {
        popOutWindow = null
      }
    })

    await pop.loadFile(join(import.meta.dirname, '../renderer/web-preview-popout.html'))
    if (disposing || pop.isDestroyed()) {
      return snapshotState()
    }

    view.setVisible(false)
    attachViewToHost('popout')
    state.poppedOut = true
    broadcastState()
    sendToWindow(pop, webPreviewChannels.annotationCountChanged, annotationCount)
    return snapshotState()
  }

  function destroyPreviewView(): void {
    const view = previewView
    detachViewFromCurrentHost()
    previewView = null
    if (view && !view.webContents.isDestroyed()) {
      try {
        view.setVisible(false)
        view.webContents.close()
      } catch {
        // Ignore cleanup errors during shutdown.
      }
    }
    currentHost = null
    state.inspecting = false
    state.loading = false
  }

  function closePopOutForMainClose(): void {
    const pop = popOutWindow
    popOutWindow = null
    state.poppedOut = false
    if (pop && !pop.isDestroyed()) {
      try {
        if (previewView && currentHost === 'popout') {
          pop.contentView.removeChildView(previewView)
          currentHost = null
        }
        pop.destroy()
      } catch {
        // Ignore cleanup errors during window close.
      }
    }
  }

  return {
    attachMainWindow(window: BrowserWindow): void {
      mainWindow = window
      if (previewView && !previewView.webContents.isDestroyed() && !state.poppedOut) {
        attachViewToHost('main')
      }
      window.on('close', () => {
        if (mainWindow === window) {
          closePopOutForMainClose()
          destroyPreviewView()
          mainWindow = null
        }
      })
    },

    registerHandlers(): void {
      ipcMain.handle(webPreviewChannels.getState, (event): WebPreviewState => {
        if (!isAuthorizedControlSender(event.sender)) return snapshotState()
        return snapshotState()
      })

      ipcMain.handle(webPreviewChannels.navigate, async (event, rawUrl: unknown): Promise<WebPreviewNavigateResult> => {
        if (!isAuthorizedControlSender(event.sender)) {
          return { state: snapshotState(), error: '无权限操作页面预览。' }
        }
        const normalized = normalizePreviewUrl(typeof rawUrl === 'string' ? rawUrl : '')
        if (!normalized.url) {
          return { state: snapshotState(), error: normalized.error }
        }

        const view = ensurePreviewView()
        state.url = normalized.url
        state.loadError = null
        state.loading = true
        state.consoleErrors = []
        broadcastState()

        try {
          await view.webContents.loadURL(normalized.url)
        } catch {
          // did-fail-load handles user-facing load errors; avoid unhandled rejections here.
        }
        syncNavigationFlags()
        broadcastState()
        return { state: snapshotState(), error: null }
      })

      ipcMain.handle(webPreviewChannels.goBack, (event): WebPreviewState => {
        if (!isAuthorizedControlSender(event.sender)) return snapshotState()
        if (previewView && !previewView.webContents.isDestroyed() && previewView.webContents.navigationHistory.canGoBack()) {
          previewView.webContents.navigationHistory.goBack()
          syncNavigationFlags()
          broadcastState()
        }
        return snapshotState()
      })

      ipcMain.handle(webPreviewChannels.goForward, (event): WebPreviewState => {
        if (!isAuthorizedControlSender(event.sender)) return snapshotState()
        if (previewView && !previewView.webContents.isDestroyed() && previewView.webContents.navigationHistory.canGoForward()) {
          previewView.webContents.navigationHistory.goForward()
          syncNavigationFlags()
          broadcastState()
        }
        return snapshotState()
      })

      ipcMain.handle(webPreviewChannels.reload, (event): WebPreviewState => {
        if (!isAuthorizedControlSender(event.sender)) return snapshotState()
        if (previewView && !previewView.webContents.isDestroyed() && state.url) {
          state.loadError = null
          previewView.webContents.reload()
          broadcastState()
        }
        return snapshotState()
      })

      ipcMain.handle(webPreviewChannels.setBounds, (event, rawBounds: unknown): void => {
        if (!isAuthorizedControlSender(event.sender)) return
        const bounds = sanitizeBounds(rawBounds)
        if (!bounds) return
        if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
          lastMainBounds = bounds
        } else if (popOutWindow && !popOutWindow.isDestroyed() && event.sender === popOutWindow.webContents) {
          lastPopOutBounds = bounds
        }
        if (!isCurrentHostSender(event.sender)) return
        if (!previewView || previewView.webContents.isDestroyed()) return
        previewView.setBounds(bounds)
      })

      ipcMain.handle(webPreviewChannels.setVisible, (event, visible: unknown): void => {
        if (!isAuthorizedControlSender(event.sender) || typeof visible !== 'boolean') return
        if (!isCurrentHostSender(event.sender)) return
        if (!previewView || previewView.webContents.isDestroyed()) return
        if (visible) {
          const bounds = state.poppedOut ? lastPopOutBounds : lastMainBounds
          if (bounds.width > 0 && bounds.height > 0) {
            previewView.setBounds(bounds)
          }
        }
        previewView.setVisible(visible)
      })

      ipcMain.handle(webPreviewChannels.setInspecting, async (event, enabled: unknown): Promise<WebPreviewState> => {
        if (!isAuthorizedControlSender(event.sender) || typeof enabled !== 'boolean') return snapshotState()
        state.inspecting = enabled && Boolean(state.url) && !state.loadError
        await syncInspectorInPage()
        broadcastState()
        return snapshotState()
      })

      ipcMain.handle(webPreviewChannels.highlightElement, async (event, selector: unknown): Promise<boolean> => {
        if (!isAuthorizedControlSender(event.sender)) return false
        if (typeof selector !== 'string' || !selector.trim() || selector.length > WEB_PREVIEW_MAX_SELECTOR_LENGTH) {
          return false
        }
        if (!previewView || previewView.webContents.isDestroyed()) return false
        const injected = await ensureInspectorInjected()
        if (!injected || !previewView || previewView.webContents.isDestroyed()) return false
        try {
          const found = await previewView.webContents.executeJavaScript(
            `Boolean(globalThis.__ggbotPreviewInspector?.highlightSelector(${JSON.stringify(selector.trim())}))`,
            true,
          )
          return Boolean(found)
        } catch {
          return false
        }
      })

      ipcMain.handle(webPreviewChannels.clearHighlight, async (event): Promise<void> => {
        if (!isAuthorizedControlSender(event.sender)) return
        if (!previewView || previewView.webContents.isDestroyed()) return
        try {
          await previewView.webContents.executeJavaScript(
            'globalThis.__ggbotPreviewInspector?.clearHighlight()',
            true,
          )
        } catch {
          // Ignore if not injected or navigating.
        }
      })

      ipcMain.handle(webPreviewChannels.clearErrors, (event): WebPreviewState => {
        if (!isAuthorizedControlSender(event.sender)) return snapshotState()
        state.consoleErrors = []
        broadcastState()
        return snapshotState()
      })

      ipcMain.handle(webPreviewChannels.setPopOut, async (event, popOut: unknown): Promise<WebPreviewState> => {
        if (!isAuthorizedControlSender(event.sender) || typeof popOut !== 'boolean') return snapshotState()
        if (popOut) {
          return openPopOut()
        }
        dockBackToMain(false)
        return snapshotState()
      })

      ipcMain.handle(webPreviewChannels.focusPopOut, (event): void => {
        if (!isAuthorizedControlSender(event.sender)) return
        if (popOutWindow && !popOutWindow.isDestroyed()) {
          if (popOutWindow.isMinimized()) popOutWindow.restore()
          popOutWindow.focus()
        }
      })

      ipcMain.handle(webPreviewChannels.submitPopOutAnnotation, (event, payload: unknown): boolean => {
        if (!isAuthorizedControlSender(event.sender)) return false
        const sanitized = sanitizePopOutAnnotation(payload, state.url, state.title)
        if (!sanitized) return false
        sendToWindow(mainWindow, webPreviewChannels.popOutAnnotationSubmitted, sanitized)
        return true
      })

      ipcMain.handle(webPreviewChannels.syncAnnotationCount, (event, count: unknown): void => {
        if (!isAuthorizedControlSender(event.sender)) return
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return
        annotationCount = count
        sendToWindow(popOutWindow, webPreviewChannels.annotationCountChanged, annotationCount)
      })

      // Strictly sandboxed one-way guest reporting channels
      ipcMain.on(webPreviewChannels.guestReportSelect, (event, payload: unknown) => {
        if (!previewView || previewView.webContents.isDestroyed()) return
        if (event.sender !== previewView.webContents || !state.inspecting) return
        const selection = sanitizeSelection(payload, state.url, state.title)
        if (!selection) return
        if (state.poppedOut) {
          sendToWindow(popOutWindow, webPreviewChannels.elementSelected, selection)
          sendToWindow(mainWindow, webPreviewChannels.elementSelected, selection)
        } else {
          sendToWindow(mainWindow, webPreviewChannels.elementSelected, selection)
        }
      })

      ipcMain.on(webPreviewChannels.guestReportHover, (event, payload: unknown) => {
        if (!previewView || previewView.webContents.isDestroyed()) return
        if (event.sender !== previewView.webContents || !state.inspecting) return
        const hover = sanitizeHoverInfo(payload)
        sendToWindow(mainWindow, webPreviewChannels.hoverChanged, hover)
      })

      ipcMain.on(webPreviewChannels.guestReportExit, (event) => {
        if (!previewView || previewView.webContents.isDestroyed()) return
        if (event.sender !== previewView.webContents) return
        if (!state.inspecting) return
        state.inspecting = false
        broadcastState()
      })
    },

    dispose(): void {
      disposing = true
      closePopOutForMainClose()
      destroyPreviewView()
      mainWindow = null
    },
  }
}
