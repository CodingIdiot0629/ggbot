import { formatLineRange } from '../../shared/file-preview.ts'
import {
  buildRouteGraphLayout,
  formatNodeFollowUpDraft,
  formatNodeRangeRef,
  formatReviewCommentsPrompt,
  isDiffReviewMode,
  reviewModeLabels,
  reviewNodeKindLabels,
  toFilePreviewTarget,
  workspaceDiffScopeLabels,
  type AnchorRelocationStatus,
  type ReviewNodeComment,
  type ReviewRoute,
  type ReviewRouteJob,
  type ReviewRouteNode,
} from '../../shared/review-route.ts'
import type { FilePreviewController } from './file-preview.ts'

export interface ReviewGuideController {
  openRoute(route: ReviewRoute, startIndex?: number): Promise<void>
  syncRoute(route: ReviewRoute): void
  markDetached(filePath: string): void
  clearRoute(keepPreviewOpen?: boolean): void
  getActiveRouteId(): string | null
  getActiveNodeIndex(): number
  isActive(): boolean
}

export interface ReviewGuideCallbacks {
  filePreview: FilePreviewController
  onRouteUpdated(route: ReviewRoute): void
  onActiveNodeChange?(routeId: string | null, index: number): void
  onFollowUp(draftText: string): void
  onSendReviewComments(prompt: string, autoSend: boolean): void
  onAnnounce?(text: string): void
}

const svgNs = 'http://www.w3.org/2000/svg'

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '')
}

function basenameOf(path: string): string {
  return normalizePath(path).split('/').at(-1) || path
}

function shortCaption(text: string, maxChars = 9): string {
  const clean = text.replace(/^\d+[\.、:\s-]+/, '').trim()
  const chars = Array.from(clean)
  return chars.length <= maxChars ? clean : chars.slice(0, maxChars).join('') + '…'
}

function formatRouteModeBadge(route: Pick<ReviewRoute, 'mode' | 'diffScope'>): string {
  if (route.mode === 'workspace_diff' && route.diffScope) {
    return `${reviewModeLabels[route.mode]} · ${workspaceDiffScopeLabels[route.diffScope]}`
  }
  return reviewModeLabels[route.mode]
}

function createSvgElement<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(svgNs, tag)
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, String(value))
  }
  return el
}

interface RouteVisualGraphOptions {
  activeIndex: number
  maxColumns?: number
  compact?: boolean
  onSelectNode(index: number): void
  onCollapse?(): void
}

/**
 * Renders an interactive, inline visual serpentine route map (SVG curved edges + clickable node stations).
 * Collapsed by default by callers; expands inline without using any modal or dialog.
 */
function renderRouteVisualGraph(
  route: ReviewRoute,
  options: RouteVisualGraphOptions,
): HTMLElement {
  const container = document.createElement('div')
  container.className = options.compact ? 'route-map-panel is-compact' : 'route-map-panel'

  const checkedSet = new Set(route.checkedNodeIds)
  const commentSet = new Set(route.comments.filter((c) => c.text.trim()).map((c) => c.nodeId))
  const layout = buildRouteGraphLayout(route.nodes, {
    maxColumns: options.maxColumns ?? (options.compact ? 5 : 4),
  })

  // Top bar inside inline visual map: hover preview + legend + collapse button
  const head = document.createElement('div')
  head.className = 'route-map-head'

  const previewText = document.createElement('span')
  previewText.className = 'route-map-preview'
  const defaultPreview = options.activeIndex >= 0 && route.nodes[options.activeIndex]
    ? `当前第 ${options.activeIndex + 1} 步 · 点击任意节点直接跳转`
    : '点击任意节点直接打开对应代码位置'
  previewText.textContent = defaultPreview
  previewText.title = defaultPreview

  const headRight = document.createElement('div')
  headRight.className = 'route-map-head-right'

  const legend = document.createElement('div')
  legend.className = 'route-map-legend'
  legend.setAttribute('aria-hidden', 'true')
  legend.innerHTML = [
    '<span class="route-legend-item"><i class="route-legend-dot is-current"></i>当前</span>',
    '<span class="route-legend-item"><i class="route-legend-dot is-checked"></i>已阅</span>',
    isDiffReviewMode(route.mode)
      ? '<span class="route-legend-item"><i class="route-legend-dot is-changed"></i>改动</span>'
      : '',
  ].filter(Boolean).join('')
  headRight.append(legend)

  if (options.onCollapse) {
    const collapseBtn = document.createElement('button')
    collapseBtn.type = 'button'
    collapseBtn.className = 'review-nav-btn'
    collapseBtn.textContent = '收起路线图'
    collapseBtn.addEventListener('click', options.onCollapse)
    headRight.append(collapseBtn)
  }

  head.append(previewText, headRight)
  container.append(head)

  // Responsive SVG + HTML node overlay canvas
  const stageWrap = document.createElement('div')
  stageWrap.className = 'route-map-canvas-wrap'

  const canvas = document.createElement('div')
  canvas.className = 'route-map-canvas'
  canvas.style.aspectRatio = `${layout.width} / ${layout.height}`

  const svg = createSvgElement('svg', {
    class: 'route-map-svg',
    viewBox: `0 0 ${layout.width} ${layout.height}`,
    preserveAspectRatio: 'xMidYMid meet',
    'aria-hidden': 'true',
  })

  for (const edge of layout.edges) {
    const fromChecked = checkedSet.has(route.nodes[edge.fromIndex].id)
    const leadingToActive = options.activeIndex >= 0 && edge.toIndex === options.activeIndex
    const edgeState = fromChecked ? 'is-passed' : leadingToActive ? 'is-active-edge' : 'is-upcoming'
    const path = createSvgElement('path', {
      d: edge.d,
      class: `route-graph-edge ${edgeState}`,
      fill: 'none',
    })
    svg.append(path)

    const arrow = createSvgElement('path', {
      d: 'M -4 -3.2 L 2.5 0 L -4 3.2',
      class: `route-graph-arrow ${edgeState}`,
      fill: 'none',
      transform: `translate(${edge.arrowX} ${edge.arrowY}) rotate(${edge.arrowAngle})`,
    })
    svg.append(arrow)
  }

  canvas.append(svg)

  const nodeButtons: HTMLButtonElement[] = []

  const setHoveredFile = (fileKey: string | null, hoveredIndex: number | null) => {
    nodeButtons.forEach((btn, idx) => {
      const nodeLayout = layout.nodes[idx]
      const sameFile = fileKey !== null && nodeLayout.fileKey === fileKey && nodeLayout.revisitedFile
      btn.classList.toggle('is-same-file', sameFile)
    })
    if (hoveredIndex !== null && route.nodes[hoveredIndex]) {
      const node = route.nodes[hoveredIndex]
      const nodeLayout = layout.nodes[hoveredIndex]
      const range = formatLineRange(node.target.startLine, node.target.endLine)
      const revisitHint = nodeLayout.revisitedFile
        ? ` · 同文件第 ${nodeLayout.sameFileIndices.map((i) => i + 1).join('/')} 步`
        : ''
      const text = `第 ${hoveredIndex + 1} 步 · ${node.title} (${basenameOf(node.target.path)} ${range})${revisitHint}`
      previewText.textContent = text
      previewText.title = text
    } else {
      previewText.textContent = defaultPreview
      previewText.title = defaultPreview
    }
  }

  layout.nodes.forEach((nodeLayout, idx) => {
    const node = route.nodes[idx]
    const isActive = idx === options.activeIndex
    const isChecked = checkedSet.has(node.id)
    const hasComment = commentSet.has(node.id)

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'route-graph-node'
    btn.dataset.fileColor = String(nodeLayout.fileColorIndex)
    btn.dataset.nodeIndex = String(idx)
    if (isActive) btn.classList.add('is-active')
    if (isChecked) btn.classList.add('is-checked')
    if (isDiffReviewMode(route.mode) && node.changeKind === 'changed') btn.classList.add('is-changed')
    if (nodeLayout.revisitedFile) btn.classList.add('is-revisited-file')
    if (route.groups.length > 0 && nodeLayout.isGroupStart) btn.classList.add('is-group-start')

    btn.style.left = `${(nodeLayout.x / layout.width) * 100}%`
    btn.style.top = `${(nodeLayout.y / layout.height) * 100}%`

    const range = formatLineRange(node.target.startLine, node.target.endLine)
    btn.title = `第 ${idx + 1} 步：${node.title}\n${node.target.path} ${range}${nodeLayout.revisitedFile ? '\n（同一文件在路线中多次出现）' : ''}`
    btn.setAttribute('aria-label', `跳转到第 ${idx + 1} 步：${node.title}`)
    if (isActive) btn.setAttribute('aria-current', 'step')

    const circle = document.createElement('span')
    circle.className = 'route-graph-node-circle'
    circle.textContent = String(idx + 1)

    if (isChecked) {
      const checkMark = document.createElement('span')
      checkMark.className = 'route-graph-badge-check'
      checkMark.setAttribute('aria-hidden', 'true')
      checkMark.textContent = '✓'
      circle.append(checkMark)
    }

    if (hasComment) {
      const commentMark = document.createElement('span')
      commentMark.className = 'route-graph-badge-comment'
      commentMark.setAttribute('aria-hidden', 'true')
      commentMark.title = '已有审查意见'
      circle.append(commentMark)
    }

    const label = document.createElement('span')
    label.className = 'route-graph-node-label'
    const fileDot = document.createElement('span')
    fileDot.className = 'route-file-dot'
    fileDot.setAttribute('aria-hidden', 'true')
    const labelText = document.createElement('span')
    labelText.className = 'route-graph-node-label-text'
    labelText.textContent = shortCaption(node.title, options.compact ? 7 : 8)
    label.append(fileDot, labelText)

    btn.append(circle, label)

    btn.addEventListener('mouseenter', () => setHoveredFile(nodeLayout.fileKey, idx))
    btn.addEventListener('focus', () => setHoveredFile(nodeLayout.fileKey, idx))
    btn.addEventListener('mouseleave', () => setHoveredFile(null, null))
    btn.addEventListener('blur', () => setHoveredFile(null, null))
    btn.addEventListener('click', () => options.onSelectNode(idx))

    nodeButtons.push(btn)
    canvas.append(btn)
  })

  stageWrap.append(canvas)
  container.append(stageWrap)

  // In full (dock) mode, also show a compact grouped visual flow list beneath the SVG graph
  if (!options.compact) {
    const flowList = document.createElement('div')
    flowList.className = 'route-map-flow-list'

    const renderGroupNodes = (items: Array<{ node: ReviewRouteNode; globalIndex: number }>) => {
      const list = document.createElement('ol')
      list.className = 'review-guide-outline-list'
      for (const { node, globalIndex } of items) {
        const nodeLayout = layout.nodes[globalIndex]
        const li = document.createElement('li')
        li.className = 'review-flow-step'

        const rowBtn = document.createElement('button')
        rowBtn.type = 'button'
        rowBtn.className = 'review-outline-item'
        rowBtn.dataset.fileColor = String(nodeLayout.fileColorIndex)
        if (globalIndex === options.activeIndex) rowBtn.classList.add('is-active')
        if (checkedSet.has(node.id)) rowBtn.classList.add('is-checked')

        const stepNum = document.createElement('span')
        stepNum.className = 'review-outline-num'
        stepNum.textContent = String(globalIndex + 1)

        const main = document.createElement('span')
        main.className = 'review-outline-main'
        const title = document.createElement('span')
        title.className = 'review-outline-title'
        title.textContent = node.title

        const meta = document.createElement('span')
        meta.className = 'review-outline-meta'
        const rangeText = formatLineRange(node.target.startLine, node.target.endLine)
        meta.textContent = `${basenameOf(node.target.path)} ${rangeText}`
        main.append(title, meta)

        const tags = document.createElement('span')
        tags.className = 'review-outline-tags'
        const kindPill = document.createElement('span')
        kindPill.className = 'review-pill review-pill-kind-' + node.kind
        kindPill.textContent = reviewNodeKindLabels[node.kind]
        tags.append(kindPill)

        if (isDiffReviewMode(route.mode)) {
          const changePill = document.createElement('span')
          changePill.className = 'review-pill review-pill-' + node.changeKind
          changePill.textContent = node.changeKind === 'changed' ? '改动' : '上下文'
          tags.append(changePill)
        }
        if (commentSet.has(node.id)) {
          const dot = document.createElement('span')
          dot.className = 'review-comment-dot'
          dot.title = '已有审查意见'
          dot.textContent = '评'
          tags.append(dot)
        }

        rowBtn.append(stepNum, main, tags)
        rowBtn.addEventListener('mouseenter', () => setHoveredFile(nodeLayout.fileKey, globalIndex))
        rowBtn.addEventListener('mouseleave', () => setHoveredFile(null, null))
        rowBtn.addEventListener('click', () => options.onSelectNode(globalIndex))
        li.append(rowBtn)

        if (node.transition && globalIndex < route.nodes.length - 1) {
          const edgeCaption = document.createElement('div')
          edgeCaption.className = 'review-flow-transition'
          edgeCaption.textContent = `↓ ${node.transition}`
          li.append(edgeCaption)
        }
        list.append(li)
      }
      return list
    }

    if (route.groups.length > 0) {
      const groupById = new Map(route.groups.map((g) => [g.id, g]))
      const runs: Array<{ group: (typeof route.groups)[number] | null; items: Array<{ node: ReviewRouteNode; globalIndex: number }> }> = []
      route.nodes.forEach((node, globalIndex) => {
        const group = node.groupId ? (groupById.get(node.groupId) ?? null) : null
        const prev = runs.at(-1)
        if (prev && prev.group?.id === group?.id) {
          prev.items.push({ node, globalIndex })
        } else {
          runs.push({ group, items: [{ node, globalIndex }] })
        }
      })

      for (const run of runs) {
        if (!run.group) {
          flowList.append(renderGroupNodes(run.items))
          continue
        }
        const section = document.createElement('div')
        section.className = 'review-outline-group'
        const heading = document.createElement('div')
        heading.className = 'review-outline-group-title'
        heading.textContent = run.group.title
        section.append(heading)
        if (run.group.summary) {
          const desc = document.createElement('p')
          desc.className = 'review-outline-group-summary'
          desc.textContent = run.group.summary
          section.append(desc)
        }
        section.append(renderGroupNodes(run.items))
        flowList.append(section)
      }
    } else {
      flowList.append(renderGroupNodes(route.nodes.map((node, globalIndex) => ({ node, globalIndex }))))
    }

    container.append(flowList)
  }

  return container
}

const dockMapHeightStorageKey = 'ggbot.reviewDockMapHeight'
const dockCardHeightStorageKey = 'ggbot.reviewDockCardHeight'
const minDockHeight = 120
const minPreviewBottomHeight = 160

function loadSavedDockHeight(key: string): number | null {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed >= minDockHeight ? Math.round(parsed) : null
  } catch {
    return null
  }
}

function saveDockHeight(key: string, height: number | null): void {
  try {
    if (height === null) localStorage.removeItem(key)
    else localStorage.setItem(key, String(Math.round(height)))
  } catch {
    // Ignore storage write errors.
  }
}

export function setupReviewGuide(callbacks: ReviewGuideCallbacks): ReviewGuideController {
  const pane = document.querySelector<HTMLElement>('#file-preview-pane')!
  const filePanel = document.querySelector<HTMLElement>('#preview-file-panel') ?? pane
  const previewHeader = pane.querySelector<HTMLElement>('.file-preview-header')!
  const dock = document.querySelector<HTMLElement>('#review-guide-dock')!
  const resizer = document.querySelector<HTMLElement>('#review-guide-resizer')!

  let activeRoute: ReviewRoute | null = null
  let activeIndex = 0
  let routeMapOpen = false
  let cardCollapsed = false
  let overviewOpen = false
  let detachedPath: string | null = null
  let commentEditorOpen = false
  let commentDraft = ''
  let summaryOpen = false
  let savingProgress = false
  let relocationStatus: AnchorRelocationStatus = 'exact'
  let effectiveRange: { startLine: number; endLine: number } | null = null
  const relocatedRanges = new Map<string, { startLine: number; endLine: number }>()
  let savedMapHeight = loadSavedDockHeight(dockMapHeightStorageKey)
  let savedCardHeight = loadSavedDockHeight(dockCardHeightStorageKey)

  function getDockHeightBounds(): { min: number; max: number; ready: boolean } {
    const available = Math.max(0, filePanel.clientHeight - previewHeader.offsetHeight)
    if (available <= 0) {
      return { min: minDockHeight, max: minDockHeight, ready: false }
    }
    const max = Math.max(Math.min(minDockHeight, available), available - minPreviewBottomHeight)
    const min = Math.min(minDockHeight, max)
    return { min, max, ready: true }
  }

  function clampDockHeight(height: number): number {
    const bounds = getDockHeightBounds()
    if (!bounds.ready) return Math.round(Math.max(minDockHeight, height))
    return Math.round(Math.max(bounds.min, Math.min(bounds.max, height)))
  }

  function isDockResizable(): boolean {
    return Boolean(activeRoute && currentNode() && (routeMapOpen || !cardCollapsed))
  }

  function syncDockHeight(): void {
    if (!isDockResizable()) {
      resizer.hidden = true
      dock.style.removeProperty('height')
      dock.classList.remove('is-resized')
      return
    }

    resizer.hidden = false
    const bounds = getDockHeightBounds()
    const saved = routeMapOpen ? savedMapHeight : savedCardHeight
    if (saved !== null) {
      const clamped = clampDockHeight(saved)
      dock.style.height = `${clamped}px`
      dock.classList.add('is-resized')
      resizer.setAttribute('aria-valuenow', String(clamped))
    } else {
      dock.style.removeProperty('height')
      dock.classList.remove('is-resized')
      if (bounds.ready) {
        resizer.setAttribute('aria-valuenow', String(Math.round(dock.getBoundingClientRect().height)))
      }
    }
    if (bounds.ready) {
      resizer.setAttribute('aria-valuemin', String(Math.round(bounds.min)))
      resizer.setAttribute('aria-valuemax', String(Math.round(bounds.max)))
    }
  }

  function applyDockHeight(height: number, persist = false): void {
    const clamped = clampDockHeight(height)
    if (routeMapOpen) savedMapHeight = clamped
    else savedCardHeight = clamped
    if (persist) {
      saveDockHeight(routeMapOpen ? dockMapHeightStorageKey : dockCardHeightStorageKey, clamped)
    }
    syncDockHeight()
  }

  function resetDockHeight(): void {
    if (routeMapOpen) {
      savedMapHeight = null
      saveDockHeight(dockMapHeightStorageKey, null)
    } else {
      savedCardHeight = null
      saveDockHeight(dockCardHeightStorageKey, null)
    }
    syncDockHeight()
  }

  function currentNode(): ReviewRouteNode | null {
    if (!activeRoute || !activeRoute.nodes.length) return null
    return activeRoute.nodes[Math.max(0, Math.min(activeRoute.nodes.length - 1, activeIndex))] ?? null
  }

  function findComment(route: ReviewRoute, nodeId: string): string {
    return route.comments.find((item) => item.nodeId === nodeId)?.text ?? ''
  }

  function findDiffForPath(route: ReviewRoute, path: string) {
    const normalized = normalizePath(path)
    return route.fileDiffs?.find((entry) => normalizePath(entry.path) === normalized)
  }

  async function persistProgress(nextChecked: string[], nextComments: ReviewNodeComment[]): Promise<void> {
    if (!activeRoute) return
    const routeId = activeRoute.id
    savingProgress = true
    activeRoute = {
      ...activeRoute,
      checkedNodeIds: nextChecked,
      comments: nextComments,
      updatedAt: Date.now(),
    }
    callbacks.onRouteUpdated(activeRoute)
    renderDock()
    try {
      const updated = await window.ggbot.updateReviewRouteProgress(routeId, nextChecked, nextComments)
      if (updated && activeRoute?.id === routeId) {
        activeRoute = updated
        callbacks.onRouteUpdated(updated)
      }
    } catch {
      callbacks.onAnnounce?.('保存审查进度失败，请重试。')
    } finally {
      savingProgress = false
      if (activeRoute?.id === routeId) renderDock()
    }
  }

  function flushDirtyCommentDraft(): void {
    if (!activeRoute || !commentEditorOpen) return
    const prevNode = currentNode()
    if (!prevNode) return
    const trimmed = commentDraft.trim()
    const saved = findComment(activeRoute, prevNode.id).trim()
    if (trimmed === saved) return
    const others = activeRoute.comments.filter((c) => c.nodeId !== prevNode.id)
    const nextComments = trimmed
      ? [...others, { nodeId: prevNode.id, text: trimmed, updatedAt: Date.now() }]
      : others
    void persistProgress(activeRoute.checkedNodeIds, nextComments)
  }

  async function navigateTo(index: number, smooth = true): Promise<void> {
    if (!activeRoute || !activeRoute.nodes.length) return
    const clamped = Math.max(0, Math.min(activeRoute.nodes.length - 1, index))
    if (clamped !== activeIndex) {
      flushDirtyCommentDraft()
    }
    activeIndex = clamped
    detachedPath = null
    relocationStatus = 'exact'
    effectiveRange = null
    const node = activeRoute.nodes[clamped]
    commentDraft = findComment(activeRoute, node.id)
    commentEditorOpen = Boolean(commentDraft)
    summaryOpen = false
    callbacks.onActiveNodeChange?.(activeRoute.id, activeIndex)
    renderDock()

    const diff = findDiffForPath(activeRoute, node.target.path)
    const expectedRouteId = activeRoute.id
    const expectedNodeId = node.id

    await callbacks.filePreview.open(toFilePreviewTarget(node.target), {
      anchor: node.anchor,
      diff,
      smoothScroll: smooth,
      onRelocate(result) {
        if (activeRoute?.id !== expectedRouteId) return
        relocatedRanges.set(expectedNodeId, { startLine: result.startLine, endLine: result.endLine })
        const liveNode = currentNode()
        if (!liveNode || liveNode.id !== expectedNodeId) return
        relocationStatus = result.status
        effectiveRange = { startLine: result.startLine, endLine: result.endLine }
        renderDock()
      },
    })
  }

  function markDetached(filePath: string): void {
    if (!activeRoute) return
    detachedPath = normalizePath(filePath)
    renderDock()
  }

  function clearRoute(keepPreviewOpen = true): void {
    const hadRoute = activeRoute !== null
    activeRoute = null
    activeIndex = 0
    routeMapOpen = false
    cardCollapsed = false
    overviewOpen = false
    detachedPath = null
    commentEditorOpen = false
    commentDraft = ''
    summaryOpen = false
    relocationStatus = 'exact'
    effectiveRange = null
    relocatedRanges.clear()
    if (hadRoute) callbacks.onActiveNodeChange?.(null, 0)
    callbacks.filePreview.clearReviewOverlays()
    if (!keepPreviewOpen) callbacks.filePreview.close()
    renderDock()
  }

  function renderSummaryPanel(route: ReviewRoute): HTMLElement {
    const panel = document.createElement('div')
    panel.className = 'review-summary-panel'

    const prompt = formatReviewCommentsPrompt(route, relocatedRanges)
    const commentMap = new Map(route.comments.filter((c) => c.text.trim()).map((c) => [c.nodeId, c.text.trim()]))
    const commentedNodes = route.nodes.filter((n) => commentMap.has(n.id))

    const header = document.createElement('div')
    header.className = 'review-summary-header'
    const title = document.createElement('strong')
    title.textContent = `已收集 ${commentedNodes.length} 条审查意见`
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'review-inline-btn'
    closeBtn.textContent = '收起'
    closeBtn.addEventListener('click', () => {
      summaryOpen = false
      renderDock()
    })
    header.append(title, closeBtn)
    panel.append(header)

    const list = document.createElement('ul')
    list.className = 'review-summary-list'
    for (const node of commentedNodes) {
      const li = document.createElement('li')
      const loc = document.createElement('button')
      loc.type = 'button'
      loc.className = 'review-summary-jump'
      const relocated = relocatedRanges.get(node.id)
      const displayTarget = relocated ? { ...node.target, ...relocated } : node.target
      loc.textContent = `${node.title} (${formatNodeRangeRef(displayTarget)})`
      const idx = route.nodes.findIndex((n) => n.id === node.id)
      loc.addEventListener('click', () => {
        if (idx >= 0) void navigateTo(idx, true)
      })
      const text = document.createElement('p')
      text.textContent = commentMap.get(node.id) ?? ''
      li.append(loc, text)
      list.append(li)
    }
    panel.append(list)

    const actions = document.createElement('div')
    actions.className = 'review-summary-actions'
    const fillBtn = document.createElement('button')
    fillBtn.type = 'button'
    fillBtn.className = 'secondary-button'
    fillBtn.textContent = '填入输入框编辑'
    fillBtn.disabled = !prompt
    fillBtn.addEventListener('click', () => {
      if (!prompt) return
      callbacks.onSendReviewComments(prompt, false)
      summaryOpen = false
      renderDock()
    })
    const sendBtn = document.createElement('button')
    sendBtn.type = 'button'
    sendBtn.className = 'primary-button'
    sendBtn.textContent = '立即发送给 Agent 修改'
    sendBtn.disabled = !prompt
    sendBtn.addEventListener('click', () => {
      if (!prompt) return
      callbacks.onSendReviewComments(prompt, true)
      summaryOpen = false
      renderDock()
    })
    actions.append(fillBtn, sendBtn)
    panel.append(actions)
    return panel
  }

  function renderDock(): void {
    const route = activeRoute
    const node = currentNode()
    if (!route || !node) {
      dock.hidden = true
      dock.replaceChildren()
      syncDockHeight()
      return
    }

    dock.hidden = false
    const total = route.nodes.length
    const checkedSet = new Set(route.checkedNodeIds)
    const isChecked = checkedSet.has(node.id)
    const activeComments = route.comments.filter((c) => c.text.trim())
    const commentCount = activeComments.length
    const hasNodeComment = Boolean(findComment(route, node.id).trim())

    const topBar = document.createElement('div')
    topBar.className = 'review-guide-topbar'

    const titleWrap = document.createElement('div')
    titleWrap.className = 'review-guide-title-wrap'
    const modePill = document.createElement('span')
    modePill.className = 'review-pill review-pill-mode-' + route.mode
    modePill.textContent = formatRouteModeBadge(route)
    const routeTitle = document.createElement('strong')
    routeTitle.className = 'review-guide-route-title'
    routeTitle.textContent = route.title
    routeTitle.title = route.overview || route.title
    titleWrap.append(modePill, routeTitle)

    const topControls = document.createElement('div')
    topControls.className = 'review-guide-nav'

    const prevBtn = document.createElement('button')
    prevBtn.type = 'button'
    prevBtn.className = 'review-nav-btn'
    prevBtn.textContent = '上一站'
    prevBtn.title = '上一站 (Alt + ←)'
    prevBtn.disabled = activeIndex <= 0
    prevBtn.addEventListener('click', () => void navigateTo(activeIndex - 1, true))

    const mapToggleBtn = document.createElement('button')
    mapToggleBtn.type = 'button'
    mapToggleBtn.className = 'review-nav-btn review-nav-progress'
    mapToggleBtn.textContent = `路线图 ${activeIndex + 1}/${total} ${routeMapOpen ? '▴' : '▾'}`
    mapToggleBtn.setAttribute('aria-expanded', String(routeMapOpen))
    mapToggleBtn.title = routeMapOpen ? '收起可视化路线图' : '展开可视化路线图，点击任意节点直接跳转'
    mapToggleBtn.classList.toggle('is-active', routeMapOpen)
    mapToggleBtn.addEventListener('click', () => {
      routeMapOpen = !routeMapOpen
      renderDock()
    })

    const nextBtn = document.createElement('button')
    nextBtn.type = 'button'
    nextBtn.className = 'review-nav-btn'
    nextBtn.textContent = '下一站'
    nextBtn.title = '下一站 (Alt + →)'
    nextBtn.disabled = activeIndex >= total - 1
    nextBtn.addEventListener('click', () => void navigateTo(activeIndex + 1, true))

    if (route.overview.trim()) {
      const overviewBtn = document.createElement('button')
      overviewBtn.type = 'button'
      overviewBtn.className = 'review-nav-btn'
      overviewBtn.classList.toggle('is-active', overviewOpen)
      overviewBtn.setAttribute('aria-expanded', String(overviewOpen))
      overviewBtn.textContent = '总览'
      overviewBtn.title = overviewOpen ? '收起全局鸟瞰说明' : '查看本路线全局鸟瞰说明'
      overviewBtn.addEventListener('click', () => {
        overviewOpen = !overviewOpen
        renderDock()
      })
      topControls.append(overviewBtn)
    }

    const collapseBtn = document.createElement('button')
    collapseBtn.type = 'button'
    collapseBtn.className = 'review-nav-btn'
    collapseBtn.textContent = cardCollapsed ? '展开导读' : '收起'
    collapseBtn.setAttribute('aria-expanded', String(!cardCollapsed))
    collapseBtn.hidden = routeMapOpen
    collapseBtn.addEventListener('click', () => {
      cardCollapsed = !cardCollapsed
      renderDock()
    })

    const exitBtn = document.createElement('button')
    exitBtn.type = 'button'
    exitBtn.className = 'review-nav-btn review-nav-exit'
    exitBtn.textContent = '退出'
    exitBtn.title = '退出路线导览'
    exitBtn.addEventListener('click', () => clearRoute(true))

    topControls.append(prevBtn, mapToggleBtn, nextBtn, collapseBtn, exitBtn)
    topBar.append(titleWrap, topControls)

    const fragment = document.createDocumentFragment()
    fragment.append(topBar)

    if (overviewOpen && route.overview.trim()) {
      const overviewBox = document.createElement('div')
      overviewBox.className = 'review-overview-banner'
      overviewBox.textContent = route.overview
      fragment.append(overviewBox)
    }

    if (detachedPath) {
      const detachedBar = document.createElement('div')
      detachedBar.className = 'review-detached-banner'
      const detachedText = document.createElement('span')
      detachedText.textContent = `当前正在查看站外文件 ${basenameOf(detachedPath)}`
      detachedText.title = detachedPath
      const returnBtn = document.createElement('button')
      returnBtn.type = 'button'
      returnBtn.className = 'review-inline-btn is-active'
      returnBtn.textContent = `回到第 ${activeIndex + 1} 站`
      returnBtn.addEventListener('click', () => void navigateTo(activeIndex, false))
      detachedBar.append(detachedText, returnBtn)
      fragment.append(detachedBar)
    }

    if (routeMapOpen) {
      fragment.append(renderRouteVisualGraph(route, {
        activeIndex,
        maxColumns: 4,
        onSelectNode: (targetIndex) => {
          void navigateTo(targetIndex, true)
        },
        onCollapse: () => {
          routeMapOpen = false
          renderDock()
        },
      }))
    } else if (!cardCollapsed) {
      const card = document.createElement('div')
      card.className = 'review-node-card'

      const metaRow = document.createElement('div')
      metaRow.className = 'review-node-meta'

      const badges = document.createElement('div')
      badges.className = 'review-node-badges'

      const kindPill = document.createElement('span')
      kindPill.className = 'review-pill review-pill-kind-' + node.kind
      kindPill.textContent = reviewNodeKindLabels[node.kind]
      badges.append(kindPill)

      if (isDiffReviewMode(route.mode)) {
        const changePill = document.createElement('span')
        changePill.className = 'review-pill review-pill-' + node.changeKind
        changePill.textContent = node.changeKind === 'changed'
          ? (route.mode === 'workspace_diff' ? '工作区改动' : '本轮改动')
          : '关联上下文'
        badges.append(changePill)
      }

      if (relocationStatus === 'relocated') {
        const relocPill = document.createElement('span')
        relocPill.className = 'review-pill review-pill-relocated'
        relocPill.textContent = '已自动重定位'
        if (effectiveRange) {
          relocPill.title = `当前定位到 ${formatLineRange(effectiveRange.startLine, effectiveRange.endLine)}`
        }
        badges.append(relocPill)
      } else if (relocationStatus === 'stale') {
        const stalePill = document.createElement('span')
        stalePill.className = 'review-pill review-pill-stale'
        stalePill.textContent = '代码已变更'
        stalePill.title = '文件内容已变化，未找到原锚点，已尽量定位到原行号附近'
        badges.append(stalePill)
      }

      const checkLabel = document.createElement('label')
      checkLabel.className = 'review-check-toggle'
      const checkInput = document.createElement('input')
      checkInput.type = 'checkbox'
      checkInput.checked = isChecked
      checkInput.disabled = savingProgress
      checkInput.addEventListener('change', () => {
        const nextChecked = checkInput.checked
          ? [...new Set([...route.checkedNodeIds, node.id])]
          : route.checkedNodeIds.filter((id) => id !== node.id)
        void persistProgress(nextChecked, route.comments)
      })
      const checkText = document.createElement('span')
      checkText.textContent = isChecked ? '已阅' : '标记已阅'
      checkLabel.append(checkInput, checkText)

      metaRow.append(badges, checkLabel)

      const nodeTitle = document.createElement('h3')
      nodeTitle.className = 'review-node-title'
      nodeTitle.textContent = `${activeIndex + 1}. ${node.title}`

      const activeGroupIdx = node.groupId
        ? route.groups.findIndex((g) => g.id === node.groupId)
        : -1
      const activeGroup = activeGroupIdx >= 0 ? route.groups[activeGroupIdx] : null

      const explanation = document.createElement('p')
      explanation.className = 'review-node-explanation'
      explanation.textContent = node.explanation

      card.append(metaRow)
      if (activeGroup) {
        const stage = document.createElement('div')
        stage.className = 'review-node-stage'
        stage.textContent = `阶段 ${activeGroupIdx + 1}/${route.groups.length} · ${activeGroup.title}`
        if (activeGroup.summary) stage.title = activeGroup.summary
        card.append(stage)
      }
      card.append(nodeTitle, explanation)

      if (node.reviewChecklist?.length) {
        const checklist = document.createElement('ul')
        checklist.className = 'review-node-checklist'
        for (const item of node.reviewChecklist) {
          const li = document.createElement('li')
          li.textContent = item
          checklist.append(li)
        }
        card.append(checklist)
      }

      if (node.transition && activeIndex < total - 1) {
        const transition = document.createElement('p')
        transition.className = 'review-node-transition'
        transition.textContent = `下一步 → ${node.transition}`
        card.append(transition)
      }

      const actionRow = document.createElement('div')
      actionRow.className = 'review-node-actions'

      if (activeIndex < total - 1) {
        const checkAndNextBtn = document.createElement('button')
        checkAndNextBtn.type = 'button'
        checkAndNextBtn.className = 'review-inline-btn review-inline-btn-primary'
        checkAndNextBtn.disabled = savingProgress
        checkAndNextBtn.textContent = isChecked ? '下一站 →' : '已阅并下一站 →'
        checkAndNextBtn.addEventListener('click', () => {
          if (!isChecked) {
            const nextChecked = [...new Set([...route.checkedNodeIds, node.id])]
            void persistProgress(nextChecked, route.comments)
          }
          void navigateTo(activeIndex + 1, true)
        })
        actionRow.append(checkAndNextBtn)
      } else if (!isChecked) {
        const finishBtn = document.createElement('button')
        finishBtn.type = 'button'
        finishBtn.className = 'review-inline-btn review-inline-btn-primary'
        finishBtn.disabled = savingProgress
        finishBtn.textContent = '完成并标记已阅'
        finishBtn.addEventListener('click', () => {
          const nextChecked = [...new Set([...route.checkedNodeIds, node.id])]
          void persistProgress(nextChecked, route.comments)
          callbacks.onAnnounce?.(`已完成路线「${route.title}」的全部导览`)
        })
        actionRow.append(finishBtn)
      }

      const followUpBtn = document.createElement('button')
      followUpBtn.type = 'button'
      followUpBtn.className = 'review-inline-btn'
      followUpBtn.textContent = '追问此段'
      followUpBtn.addEventListener('click', () => {
        const targetNode: ReviewRouteNode = effectiveRange
          ? { ...node, target: { ...node.target, ...effectiveRange } }
          : node
        callbacks.onFollowUp(formatNodeFollowUpDraft(route, targetNode))
      })

      const commentBtn = document.createElement('button')
      commentBtn.type = 'button'
      commentBtn.className = 'review-inline-btn'
      commentBtn.classList.toggle('is-active', commentEditorOpen || hasNodeComment)
      commentBtn.textContent = hasNodeComment ? '编辑意见' : '批注意见'
      commentBtn.addEventListener('click', () => {
        commentEditorOpen = !commentEditorOpen
        if (commentEditorOpen) commentDraft = findComment(route, node.id)
        renderDock()
      })

      actionRow.append(followUpBtn, commentBtn)

      if (commentCount > 0) {
        const summaryBtn = document.createElement('button')
        summaryBtn.type = 'button'
        summaryBtn.className = 'review-inline-btn review-inline-btn-accent'
        summaryBtn.classList.toggle('is-active', summaryOpen)
        summaryBtn.textContent = `汇总意见 (${commentCount})`
        summaryBtn.addEventListener('click', () => {
          summaryOpen = !summaryOpen
          renderDock()
        })
        actionRow.append(summaryBtn)
      }

      card.append(actionRow)

      if (commentEditorOpen) {
        const editor = document.createElement('div')
        editor.className = 'review-comment-editor'
        const textarea = document.createElement('textarea')
        textarea.rows = 2
        textarea.maxLength = 4000
        textarea.placeholder = '记录对这段代码的修改意见或疑问，走完路线后可一键汇总给 Agent 修改…'
        textarea.value = commentDraft
        textarea.addEventListener('input', () => {
          commentDraft = textarea.value
        })
        const editorActions = document.createElement('div')
        editorActions.className = 'review-comment-editor-actions'

        const saveBtn = document.createElement('button')
        saveBtn.type = 'button'
        saveBtn.className = 'primary-button'
        saveBtn.textContent = '保存意见'
        saveBtn.disabled = savingProgress
        saveBtn.addEventListener('click', () => {
          const trimmed = commentDraft.trim()
          const others = route.comments.filter((c) => c.nodeId !== node.id)
          const nextComments = trimmed
            ? [...others, { nodeId: node.id, text: trimmed, updatedAt: Date.now() }]
            : others
          commentEditorOpen = Boolean(trimmed)
          void persistProgress(route.checkedNodeIds, nextComments)
        })

        if (hasNodeComment) {
          const clearBtn = document.createElement('button')
          clearBtn.type = 'button'
          clearBtn.className = 'secondary-button'
          clearBtn.textContent = '删除意见'
          clearBtn.disabled = savingProgress
          clearBtn.addEventListener('click', () => {
            commentDraft = ''
            commentEditorOpen = false
            const nextComments = route.comments.filter((c) => c.nodeId !== node.id)
            void persistProgress(route.checkedNodeIds, nextComments)
          })
          editorActions.append(clearBtn)
        }

        editorActions.append(saveBtn)
        editor.append(textarea, editorActions)
        card.append(editor)
      }

      if (summaryOpen && commentCount > 0) {
        card.append(renderSummaryPanel(route))
      }

      fragment.append(card)
    }

    dock.replaceChildren(fragment)
    syncDockHeight()
  }

  resizer.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !isDockResizable()) return
    event.preventDefault()
    resizer.setPointerCapture(event.pointerId)
    resizer.classList.add('is-dragging')
    document.body.classList.add('is-resizing-dock')
    const startY = event.clientY
    const startHeight = dock.getBoundingClientRect().height
    let latestHeight = clampDockHeight(startHeight)

    const onMove = (moveEvent: PointerEvent) => {
      latestHeight = clampDockHeight(startHeight + (moveEvent.clientY - startY))
      applyDockHeight(latestHeight, false)
    }
    const onEnd = () => {
      resizer.removeEventListener('pointermove', onMove)
      resizer.removeEventListener('pointerup', onEnd)
      resizer.removeEventListener('pointercancel', onEnd)
      resizer.classList.remove('is-dragging')
      document.body.classList.remove('is-resizing-dock')
      applyDockHeight(latestHeight, true)
    }
    resizer.addEventListener('pointermove', onMove)
    resizer.addEventListener('pointerup', onEnd)
    resizer.addEventListener('pointercancel', onEnd)
  })

  resizer.addEventListener('dblclick', () => {
    if (isDockResizable()) resetDockHeight()
  })

  resizer.addEventListener('keydown', (event) => {
    if (!isDockResizable()) return
    const current = dock.getBoundingClientRect().height
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      applyDockHeight(current - 24, true)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      applyDockHeight(current + 24, true)
    } else if (event.key === 'Home') {
      event.preventDefault()
      applyDockHeight(getDockHeightBounds().min, true)
    } else if (event.key === 'End') {
      event.preventDefault()
      applyDockHeight(getDockHeightBounds().max, true)
    }
  })

  if (typeof ResizeObserver !== 'undefined') {
    const paneObserver = new ResizeObserver(() => syncDockHeight())
    paneObserver.observe(filePanel)
  } else {
    window.addEventListener('resize', () => syncDockHeight())
  }

  dock.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && routeMapOpen) {
      event.preventDefault()
      event.stopPropagation()
      routeMapOpen = false
      renderDock()
    }
  })

  document.addEventListener('keydown', (event) => {
    if (!activeRoute || !callbacks.filePreview.isOpen()) return
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      if (activeIndex > 0) void navigateTo(activeIndex - 1, true)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      if (activeIndex < activeRoute.nodes.length - 1) void navigateTo(activeIndex + 1, true)
    }
  })

  return {
    async openRoute(route: ReviewRoute, startIndex?: number): Promise<void> {
      const sameRoute = activeRoute?.id === route.id
      activeRoute = route
      if (!sameRoute) {
        routeMapOpen = false
        cardCollapsed = false
        overviewOpen = false
        detachedPath = null
        relocatedRanges.clear()
      }
      summaryOpen = false
      const defaultIdx = startIndex !== undefined
        ? startIndex
        : sameRoute
          ? activeIndex
          : Math.max(0, route.nodes.findIndex((node) => !route.checkedNodeIds.includes(node.id)))
      await navigateTo(defaultIdx, sameRoute)
    },
    syncRoute(route: ReviewRoute): void {
      if (!activeRoute || activeRoute.id !== route.id) return
      activeRoute = route
      if (activeIndex >= route.nodes.length) activeIndex = Math.max(0, route.nodes.length - 1)
      renderDock()
    },
    markDetached,
    clearRoute,
    getActiveRouteId(): string | null {
      return activeRoute?.id ?? null
    },
    getActiveNodeIndex(): number {
      return activeIndex
    },
    isActive(): boolean {
      return activeRoute !== null
    },
  }
}

export function renderReviewRouteCard(
  route: ReviewRoute,
  options: {
    active: boolean
    activeNodeIndex?: number
    mapExpanded?: boolean
    onToggleMap?(routeId: string): void
    onOpen(route: ReviewRoute, startIndex?: number): void
    onRegenerate?(route: ReviewRoute): void
    onDelete(route: ReviewRoute): void
  },
): HTMLLIElement {
  const item = document.createElement('li')
  item.className = 'review-route-card-item'
  item.dataset.reviewRouteId = route.id

  const card = document.createElement('article')
  card.className = 'review-route-card'
  if (options.active) card.classList.add('is-active')

  const header = document.createElement('div')
  header.className = 'review-route-card-header'

  const titleWrap = document.createElement('div')
  titleWrap.className = 'review-route-card-title-wrap'
  const modePill = document.createElement('span')
  modePill.className = 'review-pill review-pill-mode-' + route.mode
  modePill.textContent = formatRouteModeBadge(route)
  const title = document.createElement('strong')
  title.className = 'review-route-card-title'
  title.textContent = route.title
  titleWrap.append(modePill, title)

  const stats = document.createElement('div')
  stats.className = 'review-route-card-stats'
  const checkedCount = route.checkedNodeIds.length
  const totalCount = route.nodes.length
  const progress = document.createElement('span')
  progress.className = 'review-route-progress-pill'
  progress.textContent = `已阅 ${checkedCount}/${totalCount}`
  stats.append(progress)

  const commentCount = route.comments.filter((c) => c.text.trim()).length
  if (commentCount > 0) {
    const commentBadge = document.createElement('span')
    commentBadge.className = 'review-route-comment-pill'
    commentBadge.textContent = `${commentCount} 条意见`
    stats.append(commentBadge)
  }

  header.append(titleWrap, stats)

  const overview = document.createElement('p')
  overview.className = 'review-route-card-overview'
  overview.textContent = route.overview

  const footer = document.createElement('div')
  footer.className = 'review-route-card-footer'

  const files = [...new Set(route.nodes.map((node) => basenameOf(node.target.path)))]
  const filesSummary = document.createElement('span')
  filesSummary.className = 'review-route-card-files'
  filesSummary.textContent = `涉及 ${files.length} 个文件 · ${totalCount} 站`
  filesSummary.title = files.join(', ')

  const actions = document.createElement('div')
  actions.className = 'review-route-card-actions'

  if (options.onToggleMap && route.nodes.length > 0) {
    const mapBtn = document.createElement('button')
    mapBtn.type = 'button'
    mapBtn.className = 'secondary-button review-route-map-toggle'
    mapBtn.classList.toggle('is-active', Boolean(options.mapExpanded))
    mapBtn.setAttribute('aria-expanded', String(Boolean(options.mapExpanded)))
    mapBtn.textContent = options.mapExpanded ? '收起路线图' : '路线图'
    const onToggle = options.onToggleMap
    mapBtn.addEventListener('click', () => onToggle(route.id))
    actions.append(mapBtn)
  }

  const openBtn = document.createElement('button')
  openBtn.type = 'button'
  openBtn.className = options.active ? 'secondary-button' : 'primary-button'
  openBtn.textContent = options.active ? '打开导览' : checkedCount > 0 && checkedCount < totalCount ? '继续导览' : '开始导览'
  openBtn.addEventListener('click', () => options.onOpen(route))

  actions.append(openBtn)

  if (options.onRegenerate) {
    const regenBtn = document.createElement('button')
    regenBtn.type = 'button'
    regenBtn.className = 'secondary-button review-route-regenerate'
    regenBtn.textContent = '重生成'
    regenBtn.title = route.mode === 'turn_review'
      ? '基于当前代码重新生成本轮审查路线'
      : route.mode === 'workspace_diff'
        ? '基于当前 Git 工作区改动重新生成审查路线'
        : '重新编辑或生成此模块导览路线'
    const onRegen = options.onRegenerate
    regenBtn.addEventListener('click', () => onRegen(route))
    actions.append(regenBtn)
  }

  const deleteBtn = document.createElement('button')
  deleteBtn.type = 'button'
  deleteBtn.className = 'secondary-button review-route-delete'
  deleteBtn.textContent = '删除'
  deleteBtn.addEventListener('click', () => options.onDelete(route))

  actions.append(deleteBtn)
  footer.append(filesSummary, actions)

  card.append(header, overview, footer)

  if (options.mapExpanded && route.nodes.length > 0) {
    const inlineMap = renderRouteVisualGraph(route, {
      activeIndex: options.active && options.activeNodeIndex !== undefined ? options.activeNodeIndex : -1,
      maxColumns: 5,
      compact: true,
      onSelectNode: (targetIndex) => options.onOpen(route, targetIndex),
      onCollapse: options.onToggleMap ? () => options.onToggleMap!(route.id) : undefined,
    })
    card.append(inlineMap)
  }

  item.append(card)
  return item
}

export function renderReviewJobItem(
  job: ReviewRouteJob,
  options: {
    onCancel(jobId: string): void
    onRetry?(job: ReviewRouteJob): void
  },
): HTMLLIElement {
  const item = document.createElement('li')
  item.className = 'review-job-row review-job-' + job.status

  const info = document.createElement('div')
  info.className = 'review-job-info'

  if (job.status === 'running') {
    const spinner = document.createElement('span')
    spinner.className = 'step-spinner'
    spinner.setAttribute('aria-hidden', 'true')
    info.append(spinner)
  }

  const labelWrap = document.createElement('div')
  labelWrap.className = 'review-job-text'

  const label = document.createElement('span')
  label.className = 'review-job-label'
  label.textContent = job.status === 'running'
    ? `正在生成路线 · ${job.label}`
    : `路线生成失败 · ${job.label}${job.error ? `（${job.error}）` : ''}`
  labelWrap.append(label)

  if (job.status === 'running' && job.detail) {
    const detail = document.createElement('span')
    detail.className = 'review-job-detail'
    detail.textContent = job.detail
    labelWrap.append(detail)
  }
  info.append(labelWrap)

  const actions = document.createElement('div')
  actions.className = 'review-job-actions'

  if (job.status === 'failed' && options.onRetry) {
    const retryBtn = document.createElement('button')
    retryBtn.type = 'button'
    retryBtn.className = 'secondary-button'
    retryBtn.textContent = '重试'
    const onRetry = options.onRetry
    retryBtn.addEventListener('click', () => onRetry(job))
    actions.append(retryBtn)
  }

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'secondary-button'
  cancelBtn.textContent = job.status === 'running' ? '取消' : '关闭'
  cancelBtn.addEventListener('click', () => options.onCancel(job.jobId))
  actions.append(cancelBtn)

  item.append(info, actions)
  return item
}
