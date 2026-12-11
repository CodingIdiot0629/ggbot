import type { ForkSubagentNode, SessionForkNode, SessionForkTree } from '../../shared/session-fork.ts'

export interface ForkTreeController {
  setSession(sessionId: string | null): Promise<void>
  refresh(): Promise<void>
  close(): void
}

const svgNs = 'http://www.w3.org/2000/svg'

const lanePalette = [
  '#6ea8fe',
  '#56c7a8',
  '#e0a958',
  '#c68df2',
  '#e37d7d',
  '#7cc5e8',
]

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

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 30) return `${diffDay} 天前`
  return new Date(timestamp).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

type VisualRow =
  | { kind: 'session'; node: SessionForkNode; row: number; lane: number; parentRow: number | null; parentLane: number | null }
  | { kind: 'subagent'; subagent: ForkSubagentNode; row: number; lane: number; parentRow: number; parentLane: number }

function layoutForkTree(tree: SessionForkTree): { rows: VisualRow[]; maxLane: number } {
  const childrenByParent = new Map<string, SessionForkNode[]>()
  for (const node of tree.nodes) {
    if (node.parentSessionId) {
      const list = childrenByParent.get(node.parentSessionId) ?? []
      list.push(node)
      childrenByParent.set(node.parentSessionId, list)
    }
  }
  const byId = new Map(tree.nodes.map((node) => [node.id, node]))
  const root = byId.get(tree.rootSessionId) ?? tree.nodes[0]
  if (!root) return { rows: [], maxLane: 0 }

  const rows: VisualRow[] = []
  let nextLane = 1
  let maxLane = 0

  const visit = (node: SessionForkNode, lane: number, parentRow: number | null, parentLane: number | null) => {
    const myRow = rows.length
    maxLane = Math.max(maxLane, lane)
    rows.push({ kind: 'session', node, row: myRow, lane, parentRow, parentLane })

    // Attach read-only fork subagents on a side lane
    for (const subagent of node.subagents) {
      const subLane = nextLane++
      maxLane = Math.max(maxLane, subLane)
      rows.push({
        kind: 'subagent',
        subagent,
        row: rows.length,
        lane: subLane,
        parentRow: myRow,
        parentLane: lane,
      })
    }

    const children = childrenByParent.get(node.id) ?? []
    children.forEach((child, idx) => {
      const childLane = idx === 0 && node.subagents.length === 0 ? lane : nextLane++
      visit(child, childLane, myRow, lane)
    })
  }

  visit(root, 0, null, null)
  return { rows, maxLane }
}

const subagentStatusLabels: Record<ForkSubagentNode['status'], string> = {
  queued: '排队中',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

export function setupForkTree(callbacks: {
  onSelectSession(sessionId: string): void
}): ForkTreeController {
  const trigger = document.querySelector<HTMLButtonElement>('#open-fork-tree')!
  const badge = document.querySelector<HTMLElement>('#fork-tree-count')!
  const popover = document.querySelector<HTMLElement>('#fork-tree-popover')!
  const popMeta = document.querySelector<HTMLElement>('#fork-tree-meta')!
  const popClose = document.querySelector<HTMLButtonElement>('#close-fork-tree')!
  const stage = document.querySelector<HTMLElement>('#fork-tree-stage')!
  const emptyEl = document.querySelector<HTMLParagraphElement>('#fork-tree-empty')!

  let sessionId: string | null = null
  let tree: SessionForkTree | null = null
  let version = 0

  function close(): void {
    if (popover.matches(':popover-open')) popover.hidePopover()
  }

  function positionPopover(): void {
    const rect = trigger.getBoundingClientRect()
    const width = Math.min(460, Math.max(320, window.innerWidth - 24))
    popover.style.width = width + 'px'
    const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))
    const top = Math.min(rect.bottom + 8, window.innerHeight - 160)
    popover.style.left = Math.round(left) + 'px'
    popover.style.top = Math.round(top) + 'px'
  }

  function syncTrigger(): void {
    trigger.hidden = sessionId === null
    if (!tree) {
      badge.hidden = true
      trigger.classList.remove('has-branches')
      return
    }
    const totalBranches = tree.nodes.length
    const totalSubagents = tree.nodes.reduce((sum, n) => sum + n.subagents.length, 0)
    const hasFamily = totalBranches > 1 || totalSubagents > 0
    trigger.classList.toggle('has-branches', hasFamily)
    badge.hidden = !hasFamily
    badge.textContent = String(totalBranches)
    trigger.title = hasFamily
      ? `会话分支树（${totalBranches} 个分支${totalSubagents ? ` · ${totalSubagents} 个子 Agent` : ''}）`
      : '会话分支树（可在任意消息点击「从此处分叉」创建分支）'
  }

  function renderTree(): void {
    if (!tree || tree.nodes.length === 0) {
      emptyEl.hidden = false
      stage.replaceChildren()
      popMeta.textContent = '当前会话暂无分支'
      return
    }
    emptyEl.hidden = true
    const totalSubagents = tree.nodes.reduce((sum, n) => sum + n.subagents.length, 0)
    popMeta.textContent = `${tree.nodes.length} 个会话分支${totalSubagents ? ` · ${totalSubagents} 个 Fork 子 Agent` : ''}`

    const { rows, maxLane } = layoutForkTree(tree)
    const rowHeight = 64
    const laneSpacing = 22
    const padLeft = 18
    const railWidth = Math.max(44, padLeft + (maxLane + 1) * laneSpacing + 8)
    const totalHeight = rows.length * rowHeight

    const wrapper = document.createElement('div')
    wrapper.className = 'fork-tree-canvas'
    wrapper.style.height = totalHeight + 'px'

    const svg = createSvgElement('svg', {
      class: 'fork-tree-svg',
      width: railWidth,
      height: totalHeight,
      viewBox: `0 0 ${railWidth} ${totalHeight}`,
      'aria-hidden': 'true',
    })

    const laneX = (lane: number) => padLeft + lane * laneSpacing
    const rowY = (row: number) => row * rowHeight + rowHeight / 2

    // Draw edges first
    for (const item of rows) {
      if (item.parentRow === null || item.parentLane === null) continue
      const x1 = laneX(item.parentLane)
      const y1 = rowY(item.parentRow)
      const x2 = laneX(item.lane)
      const y2 = rowY(item.row)
      const midY = y1 + (y2 - y1) * 0.5
      const d = x1 === x2
        ? `M ${x1} ${y1} L ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`
      const color = lanePalette[item.lane % lanePalette.length]
      svg.append(createSvgElement('path', {
        d,
        fill: 'none',
        stroke: item.kind === 'subagent' ? 'var(--muted)' : color,
        'stroke-width': item.kind === 'subagent' ? 1.5 : 2,
        ...(item.kind === 'subagent' ? { 'stroke-dasharray': '4 3', opacity: '0.75' } : {}),
        'stroke-linecap': 'round',
      }))
    }

    // Draw station dots on SVG
    for (const item of rows) {
      const cx = laneX(item.lane)
      const cy = rowY(item.row)
      const color = lanePalette[item.lane % lanePalette.length]
      if (item.kind === 'session') {
        if (item.node.isCurrent) {
          svg.append(createSvgElement('circle', {
            cx,
            cy,
            r: 8.5,
            fill: 'none',
            stroke: color,
            'stroke-width': 1.8,
            opacity: '0.55',
          }))
        }
        svg.append(createSvgElement('circle', {
          cx,
          cy,
          r: item.node.isCurrent ? 5.2 : 4.2,
          fill: item.node.isCurrent ? color : 'var(--surface)',
          stroke: color,
          'stroke-width': 2.2,
        }))
      } else {
        svg.append(createSvgElement('rect', {
          x: cx - 3.6,
          y: cy - 3.6,
          width: 7.2,
          height: 7.2,
          rx: 1.8,
          fill: 'var(--inset)',
          stroke: 'var(--muted)',
          'stroke-width': 1.5,
        }))
      }
    }

    wrapper.append(svg)

    // Render interactive row cards
    const cardsLayer = document.createElement('div')
    cardsLayer.className = 'fork-tree-cards'
    cardsLayer.style.paddingLeft = railWidth + 'px'

    for (const item of rows) {
      if (item.kind === 'session') {
        const { node } = item
        const card = document.createElement('button')
        card.type = 'button'
        card.className = 'fork-tree-node'
        if (node.isCurrent) card.classList.add('is-current')
        card.style.height = (rowHeight - 6) + 'px'
        card.style.margin = '3px 0'

        const topRow = document.createElement('div')
        topRow.className = 'fork-tree-node-top'
        const title = document.createElement('strong')
        title.className = 'fork-tree-node-title'
        title.textContent = node.title
        title.title = node.title
        topRow.append(title)

        if (node.isCurrent) {
          const pill = document.createElement('span')
          pill.className = 'fork-tree-current-pill'
          pill.textContent = '当前'
          topRow.append(pill)
        } else if (node.parentSessionId === null) {
          const pill = document.createElement('span')
          pill.className = 'fork-tree-root-pill'
          pill.textContent = '根会话'
          topRow.append(pill)
        }

        const meta = document.createElement('div')
        meta.className = 'fork-tree-node-meta'
        meta.textContent = `${node.messageCount} 条消息 · ${formatRelativeTime(node.updatedAt)}`

        card.append(topRow, meta)
        if (node.forkFromPreview) {
          const origin = document.createElement('div')
          origin.className = 'fork-tree-node-origin'
          origin.textContent = `分叉点：${node.forkFromPreview}`
          origin.title = node.forkFromPreview
          card.append(origin)
        }

        card.addEventListener('click', () => {
          close()
          if (!node.isCurrent) callbacks.onSelectSession(node.id)
        })
        cardsLayer.append(card)
      } else {
        const { subagent } = item
        const card = document.createElement('div')
        card.className = 'fork-tree-subagent'
        card.style.height = (rowHeight - 6) + 'px'
        card.style.margin = '3px 0'

        const topRow = document.createElement('div')
        topRow.className = 'fork-tree-node-top'
        const pill = document.createElement('span')
        pill.className = 'fork-tree-subagent-pill'
        pill.textContent = 'Fork 子 Agent'
        const title = document.createElement('span')
        title.className = 'fork-tree-subagent-title'
        title.textContent = subagent.description
        title.title = subagent.description
        topRow.append(pill, title)

        const meta = document.createElement('div')
        meta.className = 'fork-tree-node-meta'
        meta.textContent = `只读委派 · ${subagentStatusLabels[subagent.status]} · ${subagent.messageCount} 条记录`
        card.append(topRow, meta)
        cardsLayer.append(card)
      }
    }

    wrapper.append(cardsLayer)
    stage.replaceChildren(wrapper)
  }

  async function refresh(): Promise<void> {
    const id = sessionId
    if (!id) {
      tree = null
      syncTrigger()
      return
    }
    const req = ++version
    try {
      const next = await window.ggbot.getSessionForkTree(id)
      if (req !== version || sessionId !== id) return
      tree = next
      syncTrigger()
      if (popover.matches(':popover-open')) {
        renderTree()
        positionPopover()
      }
    } catch {
      // Keep previous tree state.
    }
  }

  async function setSession(nextId: string | null): Promise<void> {
    if (sessionId !== nextId) close()
    sessionId = nextId
    if (!nextId) {
      tree = null
      syncTrigger()
      return
    }
    syncTrigger()
    await refresh()
  }

  trigger.addEventListener('click', () => {
    if (popover.matches(':popover-open')) {
      close()
      return
    }
    renderTree()
    popover.showPopover({ source: trigger })
    positionPopover()
    void refresh()
  })

  popClose.addEventListener('click', close)

  popover.addEventListener('beforetoggle', (event) => {
    const toggle = event as ToggleEvent
    trigger.setAttribute('aria-expanded', String(toggle.newState === 'open'))
  })

  window.addEventListener('resize', () => {
    if (popover.matches(':popover-open')) positionPopover()
  })

  return { setSession, refresh, close }
}
