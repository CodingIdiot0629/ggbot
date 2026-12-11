import {
  formatElementLabel,
  truncateText,
  WEB_PREVIEW_MAX_SELECTOR_LENGTH,
  WEB_PREVIEW_MAX_TEXT_LENGTH,
  type WebPreviewComputedStyleSummary,
  type WebPreviewElementSelection,
  type WebPreviewHoverInfo,
} from '../../shared/web-preview.ts'

interface PreviewGuestBridge {
  reportSelect(payload: WebPreviewElementSelection): void
  reportHover(payload: WebPreviewHoverInfo | null): void
  reportExit(): void
}

interface PreviewInspectorApi {
  setActive(enabled: boolean): void
  highlightSelector(selector: string): boolean
  clearHighlight(): void
  isActive(): boolean
}

interface InspectorGlobal {
  __ggbotPreviewBridge?: PreviewGuestBridge
  __ggbotPreviewInspector?: PreviewInspectorApi
}

const hostAttr = 'data-ggbot-preview-inspector'

function getGlobal(): InspectorGlobal {
  return globalThis as unknown as InspectorGlobal
}

function safeCssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/([^a-zA-Z0-9_-])/g, '\\$1')
}

function isUniqueSelector(selector: string, element: Element): boolean {
  try {
    const list = document.querySelectorAll(selector)
    return list.length === 1 && list[0] === element
  } catch {
    return false
  }
}

function pickSemanticClasses(element: Element): string[] {
  const raw = Array.from(element.classList).filter((cls) => cls.length > 0 && cls.length <= 64)
  if (!raw.length) return []
  const semantic = raw.filter((cls) =>
    !/^[a-z]{1,2}_[a-zA-Z0-9_-]{5,}$/.test(cls)
    && !/^css-[a-z0-9]+$/i.test(cls)
    && !/^sc-[a-zA-Z0-9]+$/.test(cls)
    && !/^_?[a-f0-9]{6,}$/i.test(cls)
    && !cls.includes('[')
    && !cls.includes(':'),
  )
  return (semantic.length > 0 ? semantic : raw).slice(0, 2)
}

function getTestIdSelector(element: Element): string | null {
  for (const attr of ['data-testid', 'data-test-id', 'data-cy']) {
    const val = element.getAttribute(attr)?.trim()
    if (!val || val.length > 120) continue
    const candidate = `[${attr}="${safeCssEscape(val)}"]`
    if (isUniqueSelector(candidate, element)) return candidate
  }
  return null
}

function getIdSelector(element: Element): string | null {
  const id = element.id?.trim()
  if (!id || id.length > 120) return null
  const candidate = '#' + safeCssEscape(id)
  return isUniqueSelector(candidate, element) ? candidate : null
}

function buildSegment(element: Element, forceNth: boolean): string {
  const tag = element.tagName.toLowerCase()
  const testId = getTestIdSelector(element)
  if (testId) return testId
  const idSel = getIdSelector(element)
  if (idSel) return idSel

  const classes = pickSemanticClasses(element)
  let segment = tag
  if (classes.length > 0) {
    segment += classes.map((cls) => '.' + safeCssEscape(cls)).join('')
  }

  const parent = element.parentElement
  if (parent) {
    const sameTagSiblings = Array.from(parent.children).filter((child) => child.tagName === element.tagName)
    if (sameTagSiblings.length > 1) {
      let needsNth = forceNth
      if (!needsNth && classes.length > 0) {
        const sameSelectorSiblings = sameTagSiblings.filter((child) =>
          classes.every((cls) => child.classList.contains(cls)),
        )
        needsNth = sameSelectorSiblings.length > 1
      } else if (!needsNth) {
        needsNth = true
      }
      if (needsNth) {
        const index = sameTagSiblings.indexOf(element) + 1
        if (index > 0) segment += `:nth-of-type(${index})`
      }
    }
  }
  return segment
}

function buildStableSelector(element: Element): string {
  const directTestId = getTestIdSelector(element)
  if (directTestId) return directTestId.slice(0, WEB_PREVIEW_MAX_SELECTOR_LENGTH)

  const directId = getIdSelector(element)
  if (directId) return directId.slice(0, WEB_PREVIEW_MAX_SELECTOR_LENGTH)

  const parts: string[] = []
  let current: Element | null = element
  let depth = 0

  while (current && current !== document.documentElement && depth < 6) {
    const seg = buildSegment(current, false)
    parts.unshift(seg)
    const candidate = parts.join(' > ')
    if (isUniqueSelector(candidate, element)) {
      return candidate.slice(0, WEB_PREVIEW_MAX_SELECTOR_LENGTH)
    }
    if (seg.startsWith('#') || seg.startsWith('[')) {
      break
    }
    current = current.parentElement
    depth++
  }

  // Fallback with explicit nth-of-type chain for unambiguous matching
  const strictParts: string[] = []
  let node: Element | null = element
  let strictDepth = 0
  while (node && node !== document.documentElement && strictDepth < 8) {
    strictParts.unshift(buildSegment(node, true))
    const candidate = strictParts.join(' > ')
    if (isUniqueSelector(candidate, element)) {
      return candidate.slice(0, WEB_PREVIEW_MAX_SELECTOR_LENGTH)
    }
    node = node.parentElement
    strictDepth++
  }

  return (strictParts.join(' > ') || element.tagName.toLowerCase()).slice(0, WEB_PREVIEW_MAX_SELECTOR_LENGTH)
}

function extractReactComponentName(element: Element): string | undefined {
  try {
    const record = element as unknown as Record<string, unknown>
    const key = Object.keys(record).find((k) =>
      k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
    )
    if (!key) return undefined
    let fiber = record[key] as Record<string, unknown> | null | undefined
    let fallback: string | undefined

    for (let steps = 0; fiber && steps < 24; steps++) {
      const type = fiber.type as Record<string, unknown> | ((...args: unknown[]) => unknown) | string | null | undefined
      let name: string | undefined
      if (typeof type === 'function') {
        const fn = type as unknown as Record<string, unknown>
        if (typeof fn.displayName === 'string' && fn.displayName.trim()) name = fn.displayName.trim()
        else if (typeof type.name === 'string' && type.name.trim()) name = type.name.trim()
      } else if (type && typeof type === 'object') {
        if (typeof type.displayName === 'string' && type.displayName.trim()) {
          name = type.displayName.trim()
        } else if (typeof type.name === 'string' && type.name.trim()) {
          name = type.name.trim()
        } else if (type.render && typeof type.render === 'function') {
          const render = type.render as unknown as Record<string, unknown>
          if (typeof render.displayName === 'string' && render.displayName.trim()) name = render.displayName.trim()
          else if (typeof type.render.name === 'string' && type.render.name.trim()) name = type.render.name.trim()
        } else if (type.type && typeof type.type === 'function') {
          const inner = type.type as unknown as Record<string, unknown>
          if (typeof inner.displayName === 'string' && inner.displayName.trim()) name = inner.displayName.trim()
          else if (typeof type.type.name === 'string' && type.type.name.trim()) name = type.type.name.trim()
        }
      }
      if (name && name !== 'Anonymous' && name !== 'Component') {
        if (name.length > 2) return name.slice(0, 80)
        if (!fallback) fallback = name.slice(0, 80)
      }
      fiber = fiber.return as Record<string, unknown> | null | undefined
    }
    return fallback
  } catch {
    return undefined
  }
}

function extractVueComponentName(element: Element): string | undefined {
  try {
    const record = element as unknown as Record<string, unknown>
    let comp = record.__vueParentComponent as Record<string, unknown> | null | undefined
    for (let steps = 0; comp && steps < 20; steps++) {
      const type = comp.type as Record<string, unknown> | null | undefined
      if (type && typeof type === 'object') {
        const explicit = (typeof type.name === 'string' && type.name.trim())
          || (typeof type.__name === 'string' && type.__name.trim())
        if (explicit) return explicit.slice(0, 80)
        if (typeof type.__file === 'string' && type.__file.trim()) {
          const base = type.__file.split(/[\\/]/).at(-1)?.replace(/\.vue$/i, '').trim()
          if (base) return base.slice(0, 80)
        }
      }
      comp = comp.parent as Record<string, unknown> | null | undefined
    }
    const vue2 = record.__vue__ as Record<string, unknown> | null | undefined
    const opts = vue2?.$options as Record<string, unknown> | null | undefined
    if (opts && typeof opts === 'object') {
      const v2Name = (typeof opts.name === 'string' && opts.name.trim())
        || (typeof opts._componentTag === 'string' && opts._componentTag.trim())
      if (v2Name) return v2Name.slice(0, 80)
    }
    return undefined
  } catch {
    return undefined
  }
}

function detectFrameworkComponent(element: Element): { componentName?: string; framework?: 'react' | 'vue' } {
  const reactName = extractReactComponentName(element)
  if (reactName) return { componentName: reactName, framework: 'react' }
  const vueName = extractVueComponentName(element)
  if (vueName) return { componentName: vueName, framework: 'vue' }
  return {}
}

function extractVisibleText(element: Element): string | undefined {
  const htmlEl = element as HTMLElement
  const raw = (typeof htmlEl.innerText === 'string' && htmlEl.innerText.trim())
    || element.textContent?.trim()
    || element.getAttribute('aria-label')?.trim()
    || element.getAttribute('placeholder')?.trim()
    || element.getAttribute('alt')?.trim()
    || element.getAttribute('title')?.trim()
    || ''
  const clean = truncateText(raw, WEB_PREVIEW_MAX_TEXT_LENGTH)
  return clean || undefined
}

function extractComputedStyles(element: Element): WebPreviewComputedStyleSummary {
  try {
    const cs = window.getComputedStyle(element)
    const styles: WebPreviewComputedStyleSummary = {}
    if (cs.display) styles.display = cs.display
    if (cs.position && cs.position !== 'static') styles.position = cs.position
    if (cs.fontSize) styles.fontSize = cs.fontSize
    if (cs.fontWeight && cs.fontWeight !== '400') styles.fontWeight = cs.fontWeight
    if (cs.color) styles.color = cs.color
    if (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') {
      styles.backgroundColor = cs.backgroundColor
    }
    if (cs.padding && cs.padding !== '0px') styles.padding = cs.padding
    if (cs.margin && cs.margin !== '0px') styles.margin = cs.margin
    if (cs.borderRadius && cs.borderRadius !== '0px') styles.borderRadius = cs.borderRadius
    return styles
  } catch {
    return {}
  }
}

function captureElementSelection(element: Element): WebPreviewElementSelection {
  const rect = element.getBoundingClientRect()
  const { componentName, framework } = detectFrameworkComponent(element)
  const classes = Array.from(element.classList).filter(Boolean).slice(0, 8)
  const textSummary = extractVisibleText(element)

  return {
    pageUrl: window.location.href,
    pageTitle: document.title || '',
    viewport: {
      width: Math.round(window.innerWidth),
      height: Math.round(window.innerHeight),
    },
    selector: buildStableSelector(element),
    tagName: element.tagName.toLowerCase(),
    ...(element.id ? { id: element.id.slice(0, 120) } : {}),
    ...(classes.length > 0 ? { classes } : {}),
    ...(textSummary ? { textSummary } : {}),
    boundingRect: {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
    styles: extractComputedStyles(element),
    ...(componentName ? { componentName } : {}),
    ...(framework ? { framework } : {}),
  }
}

function initInspector(): PreviewInspectorApi {
  const globalObj = getGlobal()
  if (globalObj.__ggbotPreviewInspector) {
    return globalObj.__ggbotPreviewInspector
  }

  let active = false
  let hoveredEl: Element | null = null
  let hoverFrame: number | null = null
  let locateTimer: number | null = null
  let hostEl: HTMLDivElement | null = null
  let hoverBox: HTMLDivElement | null = null
  let tooltipEl: HTMLDivElement | null = null
  let locateBox: HTMLDivElement | null = null
  let bannerEl: HTMLDivElement | null = null

  function ensureOverlay(): void {
    if (hostEl && hostEl.isConnected) return
    hostEl = document.createElement('div')
    hostEl.setAttribute(hostAttr, 'true')
    hostEl.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;border:0;'

    const shadow = hostEl.attachShadow({ mode: 'closed' })
    const style = document.createElement('style')
    style.textContent = `
      :host { all: initial; }
      .ggbot-box {
        position: fixed;
        top: 0;
        left: 0;
        box-sizing: border-box;
        border: 2px solid #55cef7;
        border-radius: 3px;
        background: rgba(85, 206, 247, 0.14);
        box-shadow: 0 0 0 1px rgba(10, 18, 28, 0.72);
        pointer-events: none;
        display: none;
      }
      .ggbot-locate {
        position: fixed;
        top: 0;
        left: 0;
        box-sizing: border-box;
        border: 2px solid #f3cc8a;
        border-radius: 4px;
        background: rgba(243, 204, 138, 0.16);
        box-shadow: 0 0 0 3px rgba(243, 204, 138, 0.28);
        pointer-events: none;
        display: none;
      }
      .ggbot-tip {
        position: fixed;
        top: 0;
        left: 0;
        max-width: 340px;
        padding: 3px 8px;
        border: 1px solid #3c6980;
        border-radius: 6px;
        background: rgba(16, 20, 26, 0.94);
        color: #e4f5ff;
        font: 600 11.5px/1.4 ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
        pointer-events: none;
        display: none;
      }
      .ggbot-banner {
        position: fixed;
        top: 10px;
        right: 10px;
        padding: 4px 10px;
        border: 1px solid #3c6980;
        border-radius: 999px;
        background: rgba(16, 22, 30, 0.9);
        color: #a8e3fb;
        font: 600 11.5px/1.4 system-ui, "Segoe UI", "Microsoft YaHei UI", sans-serif;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
        pointer-events: none;
        display: none;
      }
    `

    hoverBox = document.createElement('div')
    hoverBox.className = 'ggbot-box'
    locateBox = document.createElement('div')
    locateBox.className = 'ggbot-locate'
    tooltipEl = document.createElement('div')
    tooltipEl.className = 'ggbot-tip'
    bannerEl = document.createElement('div')
    bannerEl.className = 'ggbot-banner'
    bannerEl.textContent = '点选批注 · 点击元素标注 · Esc 退出'

    shadow.append(style, hoverBox, locateBox, tooltipEl, bannerEl)
    ;(document.documentElement || document.body)?.append(hostEl)
  }

  function hideHoverVisuals(): void {
    if (hoverBox) hoverBox.style.display = 'none'
    if (tooltipEl) tooltipEl.style.display = 'none'
  }

  function positionBox(box: HTMLDivElement, rect: DOMRect): void {
    box.style.display = 'block'
    box.style.left = `${Math.round(rect.left)}px`
    box.style.top = `${Math.round(rect.top)}px`
    box.style.width = `${Math.max(1, Math.round(rect.width))}px`
    box.style.height = `${Math.max(1, Math.round(rect.height))}px`
  }

  function renderHoverForElement(el: Element | null): void {
    if (!active || !el || el === document.documentElement || el === document.body) {
      hideHoverVisuals()
      getGlobal().__ggbotPreviewBridge?.reportHover(null)
      return
    }
    ensureOverlay()
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 && rect.height <= 0) {
      hideHoverVisuals()
      return
    }

    if (hoverBox) positionBox(hoverBox, rect)
    const { componentName } = detectFrameworkComponent(el)
    const classes = Array.from(el.classList).filter(Boolean).slice(0, 2)
    const label = formatElementLabel({
      tagName: el.tagName.toLowerCase(),
      id: el.id || undefined,
      classes,
      componentName,
    })
    const width = Math.round(rect.width)
    const height = Math.round(rect.height)

    if (tooltipEl) {
      tooltipEl.textContent = `${label} · ${width}×${height}`
      tooltipEl.style.display = 'block'
      const tipRect = tooltipEl.getBoundingClientRect()
      const gap = 6
      let top = rect.top - tipRect.height - gap
      if (top < 6) top = rect.bottom + gap
      if (top + tipRect.height > window.innerHeight - 6) {
        top = Math.max(6, window.innerHeight - tipRect.height - 6)
      }
      let left = rect.left
      if (left + tipRect.width > window.innerWidth - 6) {
        left = Math.max(6, window.innerWidth - tipRect.width - 6)
      }
      if (left < 6) left = 6
      tooltipEl.style.left = `${Math.round(left)}px`
      tooltipEl.style.top = `${Math.round(top)}px`
    }

    getGlobal().__ggbotPreviewBridge?.reportHover({
      selector: buildStableSelector(el),
      tagName: el.tagName.toLowerCase(),
      label,
      width,
      height,
      ...(componentName ? { componentName } : {}),
    })
  }

  function pickElementAt(clientX: number, clientY: number): Element | null {
    const el = document.elementFromPoint(clientX, clientY)
    if (!el || el === hostEl || el.hasAttribute(hostAttr)) return null
    return el
  }

  function onMouseMove(event: MouseEvent): void {
    if (!active) return
    const target = pickElementAt(event.clientX, event.clientY)
    if (target === hoveredEl) return
    hoveredEl = target
    if (hoverFrame !== null) window.cancelAnimationFrame(hoverFrame)
    hoverFrame = window.requestAnimationFrame(() => {
      hoverFrame = null
      renderHoverForElement(hoveredEl)
    })
  }

  function onPointerBlock(event: Event): void {
    if (!active) return
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
  }

  function onClick(event: MouseEvent): void {
    if (!active) return
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
    if (event.button !== 0) return

    const target = pickElementAt(event.clientX, event.clientY) ?? hoveredEl
    if (!target || target === document.documentElement || target === document.body) return

    const selection = captureElementSelection(target)
    flashLocateBox(target)
    getGlobal().__ggbotPreviewBridge?.reportSelect(selection)
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!active) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      setActive(false)
      getGlobal().__ggbotPreviewBridge?.reportExit()
    }
  }

  function onScrollOrResize(): void {
    if (!active) return
    if (hoveredEl && hoveredEl.isConnected) {
      renderHoverForElement(hoveredEl)
    } else {
      hideHoverVisuals()
    }
  }

  function flashLocateBox(element: Element): void {
    ensureOverlay()
    if (!locateBox) return
    const rect = element.getBoundingClientRect()
    positionBox(locateBox, rect)
    if (locateTimer !== null) window.clearTimeout(locateTimer)
    locateTimer = window.setTimeout(() => {
      locateTimer = null
      if (locateBox) locateBox.style.display = 'none'
    }, 2200)
  }

  function clearHighlight(): void {
    if (locateTimer !== null) {
      window.clearTimeout(locateTimer)
      locateTimer = null
    }
    if (locateBox) locateBox.style.display = 'none'
  }

  function highlightSelector(selector: string): boolean {
    try {
      const target = document.querySelector(selector)
      if (!target) return false
      target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
      // Position immediately and once more after smooth scroll settles
      flashLocateBox(target)
      window.setTimeout(() => {
        if (target.isConnected && locateBox && locateBox.style.display !== 'none') {
          positionBox(locateBox, target.getBoundingClientRect())
        }
      }, 280)
      return true
    } catch {
      return false
    }
  }

  function setActive(enabled: boolean): void {
    const next = Boolean(enabled)
    if (active === next) {
      if (active) {
        ensureOverlay()
        if (bannerEl) bannerEl.style.display = 'block'
      }
      return
    }
    active = next
    if (active) {
      ensureOverlay()
      if (bannerEl) bannerEl.style.display = 'block'
      document.documentElement.style.cursor = 'crosshair'
      window.addEventListener('mousemove', onMouseMove, true)
      window.addEventListener('click', onClick, true)
      window.addEventListener('mousedown', onPointerBlock, true)
      window.addEventListener('mouseup', onPointerBlock, true)
      window.addEventListener('pointerdown', onPointerBlock, true)
      window.addEventListener('pointerup', onPointerBlock, true)
      window.addEventListener('auxclick', onPointerBlock, true)
      window.addEventListener('dblclick', onPointerBlock, true)
      window.addEventListener('submit', onPointerBlock, true)
      window.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('scroll', onScrollOrResize, true)
      window.addEventListener('resize', onScrollOrResize, true)
    } else {
      hoveredEl = null
      if (hoverFrame !== null) {
        window.cancelAnimationFrame(hoverFrame)
        hoverFrame = null
      }
      hideHoverVisuals()
      if (bannerEl) bannerEl.style.display = 'none'
      document.documentElement.style.removeProperty('cursor')
      window.removeEventListener('mousemove', onMouseMove, true)
      window.removeEventListener('click', onClick, true)
      window.removeEventListener('mousedown', onPointerBlock, true)
      window.removeEventListener('mouseup', onPointerBlock, true)
      window.removeEventListener('pointerdown', onPointerBlock, true)
      window.removeEventListener('pointerup', onPointerBlock, true)
      window.removeEventListener('auxclick', onPointerBlock, true)
      window.removeEventListener('dblclick', onPointerBlock, true)
      window.removeEventListener('submit', onPointerBlock, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize, true)
      getGlobal().__ggbotPreviewBridge?.reportHover(null)
    }
  }

  const api: PreviewInspectorApi = {
    setActive,
    highlightSelector,
    clearHighlight,
    isActive: () => active,
  }

  Object.defineProperty(globalThis, '__ggbotPreviewInspector', {
    value: api,
    configurable: false,
    enumerable: false,
    writable: false,
  })

  return api
}

initInspector()
