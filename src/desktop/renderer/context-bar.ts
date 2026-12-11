import {
  formatTokenCount,
  type ContextBreakdown,
  type ContextBreakdownRequest,
  type ContextSegmentKey,
} from '../../shared/context-stats.ts'
import type { StageBudgetSnapshot } from '../../shared/turn-steps.ts'

export interface ContextBarController {
  refresh(request: ContextBreakdownRequest): Promise<void>
  setLiveStage(stage: StageBudgetSnapshot | null): void
  setBusy(busy: boolean): void
  close(): void
}

const segmentColors: Record<ContextSegmentKey, string> = {
  system: '#6d8fd8',
  tools: '#9e84d6',
  skills: '#4fb8a9',
  summary: '#d6a354',
  messages: '#65b87a',
  toolResults: '#d97b66',
}

const stageColors: Record<StageBudgetSnapshot['role'], string> = {
  architect: '#6d8fd8',
  editor: '#4fb8a9',
  architect_review: '#9e84d6',
}

const stageShortLabels: Record<StageBudgetSnapshot['role'], string> = {
  architect: '规划阶段',
  editor: '执笔阶段',
  architect_review: '终审阶段',
}

const defaultFoldHint = '折叠仅影响后续发给模型的上下文，不删除原始记录，仍可按消息 ID 回查。'

export function setupContextBar(callbacks: {
  onLocateMessage?(messageId: string): void
  onAnnounce?(text: string): void
}): ContextBarController {
  const bar = document.querySelector<HTMLElement>('#context-bar')!
  const trigger = document.querySelector<HTMLButtonElement>('#context-bar-trigger')!
  const labelEl = document.querySelector<HTMLElement>('#context-bar-label')!
  const track = document.querySelector<HTMLElement>('#context-bar-track')!
  const summary = document.querySelector<HTMLElement>('#context-bar-summary')!
  const cachePill = document.querySelector<HTMLElement>('#context-bar-cache')!
  const popover = document.querySelector<HTMLElement>('#context-breakdown-popover')!
  const popTitle = document.querySelector<HTMLElement>('#context-pop-model')!
  const popMeta = document.querySelector<HTMLElement>('#context-pop-meta')!
  const popCollab = document.querySelector<HTMLElement>('#context-pop-collab')!
  const popRefresh = document.querySelector<HTMLButtonElement>('#context-pop-refresh')!
  const popClose = document.querySelector<HTMLButtonElement>('#context-pop-close')!
  const popSegments = document.querySelector<HTMLUListElement>('#context-pop-segments')!
  const popFoldList = document.querySelector<HTMLUListElement>('#context-pop-fold-list')!
  const popFoldEmpty = document.querySelector<HTMLParagraphElement>('#context-pop-fold-empty')!
  const popHint = document.querySelector<HTMLParagraphElement>('#context-pop-hint')!
  const popStatus = document.querySelector<HTMLParagraphElement>('#context-pop-status')!

  let latest: ContextBreakdown | null = null
  let liveStage: StageBudgetSnapshot | null = null
  let lastRequest: ContextBreakdownRequest | null = null
  let requestVersion = 0
  let busy = false
  let togglingIds = new Set<string>()

  function close(): void {
    if (popover.matches(':popover-open')) popover.hidePopover()
  }

  function positionPopover(): void {
    const rect = trigger.getBoundingClientRect()
    const popRect = popover.getBoundingClientRect()
    const width = Math.min(480, Math.max(320, window.innerWidth - 24))
    popover.style.width = width + 'px'
    const left = Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12))
    const actualHeight = popRect.height || 360
    const top = Math.max(12, rect.top - actualHeight - 8)
    popover.style.left = Math.round(left) + 'px'
    popover.style.top = Math.round(top) + 'px'
  }

  function renderBar(data: ContextBreakdown | null): void {
    if (liveStage) {
      bar.hidden = false
      const pct = Math.round(liveStage.usageRatio * 100)
      const level = liveStage.usageRatio >= 0.9 ? 'critical' : liveStage.usageRatio >= 0.75 ? 'warning' : 'normal'
      bar.dataset.level = level
      labelEl.textContent = stageShortLabels[liveStage.role]

      const slice = document.createElement('span')
      slice.className = 'context-bar-segment'
      slice.style.width = Math.min(100, Math.max(0.8, liveStage.usageRatio * 100)).toFixed(2) + '%'
      slice.style.background = stageColors[liveStage.role]
      slice.title = `${stageShortLabels[liveStage.role]}（${liveStage.modelLabel}）: ${formatTokenCount(liveStage.usedTokens)} / ${formatTokenCount(liveStage.usableBudget)} (${pct}%)`
      track.replaceChildren(slice)

      const foldedNote = liveStage.foldedSteps > 0 ? ` · 已折叠 ${liveStage.foldedSteps} 步` : ''
      summary.textContent = `${liveStage.modelLabel} · ${formatTokenCount(liveStage.usedTokens)} / ${formatTokenCount(liveStage.usableBudget)} (${pct}%)${foldedNote}`
      summary.title = `当前运行阶段独立窗口 ${formatTokenCount(liveStage.contextWindow)}，可用输入预算 ${formatTokenCount(liveStage.usableBudget)}（超 80% 自动折叠本阶段早期步骤）`
      cachePill.hidden = true
      return
    }

    if (!data) {
      bar.hidden = true
      return
    }
    bar.hidden = false
    const pct = Math.round(data.usageRatio * 100)
    const level = data.usageRatio >= 0.9 ? 'critical' : data.usageRatio >= 0.75 ? 'warning' : 'normal'
    bar.dataset.level = level

    track.replaceChildren(...data.segments
      .filter((seg) => seg.tokens > 0)
      .map((seg) => {
        const slice = document.createElement('span')
        slice.className = 'context-bar-segment context-seg-' + seg.key
        const widthPct = Math.min(100, Math.max(0.6, (seg.tokens / data.usableBudget) * 100))
        slice.style.width = widthPct.toFixed(2) + '%'
        slice.style.background = segmentColors[seg.key]
        slice.title = `${seg.label}: ${formatTokenCount(seg.tokens)} (${Math.round(seg.ratio * 100)}%)`
        return slice
      }))

    if (data.collaboration) {
      const { architect, editor, sameModel } = data.collaboration
      labelEl.textContent = '分工记忆'
      summary.textContent = sameModel
        ? `${formatTokenCount(data.totalEstimated)} / ${formatTokenCount(architect.usableBudget)} (${pct}%)`
        : `${formatTokenCount(data.totalEstimated)} / ${formatTokenCount(architect.usableBudget)} (${pct}%) · 执笔窗 ${formatTokenCount(editor.usableBudget)}`
      summary.title = [
        `架构师（${architect.modelName}）：跨轮记忆可用预算 ${formatTokenCount(architect.usableBudget)}（总窗口 ${formatTokenCount(architect.contextWindow)}，达 80% 压缩会话摘要）`,
        `执笔人（${editor.modelName}）：单阶段独立可用预算 ${formatTokenCount(editor.usableBudget)}（总窗口 ${formatTokenCount(editor.contextWindow)}，阶段内达 80% 自动折叠早期步骤）`,
      ].join('\n')
    } else {
      labelEl.textContent = '上下文'
      summary.textContent = `${formatTokenCount(data.totalEstimated)} / ${formatTokenCount(data.usableBudget)} (${pct}%)`
      summary.title = `模型窗口 ${formatTokenCount(data.contextWindow)}，输出预留 ${formatTokenCount(data.outputReserve)}，可用输入预算 ${formatTokenCount(data.usableBudget)}`
    }

    if (data.cachedTokens > 0) {
      cachePill.hidden = false
      cachePill.textContent = `缓存 ${formatTokenCount(data.cachedTokens)}`
      cachePill.title = `最近一次请求命中提示缓存 ${data.cachedTokens.toLocaleString()} tokens`
    } else {
      cachePill.hidden = true
    }
  }

  function buildRoleCard(params: {
    roleTitle: string
    windowText: string
    description: string
    isLive?: boolean
  }): HTMLElement {
    const card = document.createElement('div')
    card.className = params.isLive ? 'context-collab-card is-live' : 'context-collab-card'

    const head = document.createElement('div')
    head.className = 'context-collab-head'

    const role = document.createElement('span')
    role.className = 'context-collab-role'
    role.textContent = params.roleTitle

    const win = document.createElement('span')
    win.className = 'context-collab-window'
    win.textContent = params.windowText

    head.append(role, win)

    const desc = document.createElement('p')
    desc.className = 'context-collab-desc'
    desc.textContent = params.description

    card.append(head, desc)
    return card
  }

  function renderPopover(): void {
    const data = latest
    if (!data) return
    const pct = Math.round(data.usageRatio * 100)

    if (data.collaboration) {
      const { architect, editor, sameModel, autoStrippedToolTokens } = data.collaboration
      popTitle.textContent = sameModel
        ? `上下文透视 · 分工模式（${architect.modelName}）`
        : '上下文透视 · 架构师 / 执笔人分工'
      const metaParts = [
        `跨轮记忆 ${formatTokenCount(data.totalEstimated)} / ${formatTokenCount(architect.usableBudget)} (${pct}%)`,
      ]
      if (data.cachedTokens > 0) metaParts.push(`最近缓存命中 ${formatTokenCount(data.cachedTokens)}`)
      if (data.compressions > 0) metaParts.push(`已压缩 ${data.compressions} 次`)
      popMeta.textContent = metaParts.join(' · ')

      const archLive = liveStage && (liveStage.role === 'architect' || liveStage.role === 'architect_review')
        ? liveStage
        : null
      const editLive = liveStage && liveStage.role === 'editor' ? liveStage : null

      const archCard = buildRoleCard({
        roleTitle: `架构师（规划 & 终审）· ${architect.modelName}`,
        windowText: archLive
          ? `运行中 ${formatTokenCount(archLive.usedTokens)} / ${formatTokenCount(archLive.usableBudget)} (${Math.round(archLive.usageRatio * 100)}%)`
          : `可用 ${formatTokenCount(architect.usableBudget)}（总窗 ${formatTokenCount(architect.contextWindow)}）`,
        description: archLive
          ? `${stageShortLabels[archLive.role]}执行中${archLive.foldedSteps > 0 ? ` · 本阶段已自动折叠 ${archLive.foldedSteps} 步` : ''}；跨轮记忆达 80% 由此模型压缩归档。`
          : '持有会话跨轮记忆（达可用预算 80% 时生成摘要与状态），规划与终审阶段各自按此窗口在 80% 水位保护。',
        isLive: Boolean(archLive),
      })

      const editCard = buildRoleCard({
        roleTitle: `执笔人（实施 & 修订）· ${editor.modelName}`,
        windowText: editLive
          ? `运行中 ${formatTokenCount(editLive.usedTokens)} / ${formatTokenCount(editLive.usableBudget)} (${Math.round(editLive.usageRatio * 100)}%)`
          : `可用 ${formatTokenCount(editor.usableBudget)}（总窗 ${formatTokenCount(editor.contextWindow)}）`,
        description: editLive
          ? `执笔阶段执行中${editLive.foldedSteps > 0 ? ` · 本阶段已自动折叠 ${editLive.foldedSteps} 步` : ''}；只读裁剪跨轮记忆，不反向压缩架构师历史。`
          : '每轮独立阶段上下文，按此窗口动态分配方案配额并在阶段内达 80% 自动折叠早期工具输出。',
        isLive: Boolean(editLive),
      })

      popCollab.hidden = false
      popCollab.replaceChildren(archCard, editCard)
      popHint.textContent = autoStrippedToolTokens > 0
        ? `分工模式跨轮已自动剥离历史工具输出（省约 ${formatTokenCount(autoStrippedToolTokens)} tok），模型可按消息 ID 回查；下方手动折叠开关将在切回普通模式时生效。`
        : '分工模式跨轮仅携带对话与摘要，各阶段按各自模型窗口守 80% 水位；下方手动折叠开关将在切回普通模式时生效。'
    } else {
      popCollab.hidden = true
      popCollab.replaceChildren()
      popTitle.textContent = `上下文透视 · ${data.modelName}`
      const metaParts = [
        `估算 ${formatTokenCount(data.totalEstimated)} / 可用 ${formatTokenCount(data.usableBudget)} (${pct}%)`,
        `总窗口 ${formatTokenCount(data.contextWindow)}（预留输出 ${formatTokenCount(data.outputReserve)}）`,
      ]
      if (data.cachedTokens > 0) metaParts.push(`最近缓存命中 ${formatTokenCount(data.cachedTokens)}`)
      if (data.compressions > 0) metaParts.push(`已压缩 ${data.compressions} 次`)
      popMeta.textContent = metaParts.join(' · ')
      popHint.textContent = defaultFoldHint
    }

    popSegments.replaceChildren(...data.segments.map((seg) => {
      const li = document.createElement('li')
      li.className = 'context-seg-row'
      const dot = document.createElement('span')
      dot.className = 'context-seg-dot'
      dot.style.background = segmentColors[seg.key]

      const labelWrap = document.createElement('span')
      labelWrap.className = 'context-seg-label-wrap'
      const name = document.createElement('span')
      name.className = 'context-seg-name'
      name.textContent = seg.label
      labelWrap.append(name)
      if (seg.note) {
        const note = document.createElement('span')
        note.className = 'context-seg-note'
        note.textContent = seg.note
        labelWrap.append(note)
      }

      const value = document.createElement('span')
      value.className = 'context-seg-val'
      const segPct = (seg.ratio * 100)
      const pctText = seg.tokens === 0 ? '0%' : segPct < 0.1 ? '<0.1%' : segPct < 10 ? segPct.toFixed(1) + '%' : Math.round(segPct) + '%'
      value.textContent = `${formatTokenCount(seg.tokens)} (${pctText})`

      li.append(dot, labelWrap, value)
      return li
    }))

    popFoldEmpty.hidden = data.foldableItems.length > 0
    popFoldList.hidden = data.foldableItems.length === 0
    popFoldList.replaceChildren(...data.foldableItems.map((item) => {
      const li = document.createElement('li')
      li.className = 'context-fold-item'
      if (item.folded) li.classList.add('is-folded')

      const info = document.createElement('div')
      info.className = 'context-fold-info'

      const head = document.createElement('div')
      head.className = 'context-fold-head'
      const toolBtn = document.createElement('button')
      toolBtn.type = 'button'
      toolBtn.className = 'context-fold-tool'
      toolBtn.textContent = item.toolName
      toolBtn.title = `点击定位消息 ${item.messageId}`
      toolBtn.addEventListener('click', () => {
        if (callbacks.onLocateMessage) {
          close()
          callbacks.onLocateMessage(item.messageId)
        }
      })

      const tokens = document.createElement('span')
      tokens.className = 'context-fold-tokens'
      tokens.textContent = item.folded
        ? `已折叠 ${formatTokenCount(item.estimatedTokens)}（原 ${formatTokenCount(item.originalTokens)}）`
        : `${formatTokenCount(item.originalTokens)} tok（可省 ${formatTokenCount(item.savingsTokens)}）`
      head.append(toolBtn, tokens)

      const preview = document.createElement('p')
      preview.className = 'context-fold-preview'
      preview.textContent = item.preview || '(空输出)'
      preview.title = item.preview
      info.append(head, preview)

      const actionWrap = document.createElement('div')
      actionWrap.className = 'context-fold-action'
      if (item.autoFolded) {
        const pill = document.createElement('span')
        pill.className = 'context-fold-auto-pill'
        pill.textContent = '自动折叠'
        pill.title = '超过 12k 或历史检索结果由上下文管理器自动折叠'
        actionWrap.append(pill)
      } else {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = item.folded ? 'secondary-button context-fold-btn is-folded' : 'secondary-button context-fold-btn'
        btn.textContent = item.folded ? '展开' : '折叠'
        btn.disabled = busy || !data.sessionId || togglingIds.has(item.messageId)
        btn.addEventListener('click', () => {
          if (!data.sessionId) return
          void handleToggleFold(data.sessionId, item.messageId, !item.folded)
        })
        actionWrap.append(btn)
      }

      li.append(info, actionWrap)
      return li
    }))
  }

  async function handleToggleFold(sessionId: string, messageId: string, nextFolded: boolean): Promise<void> {
    if (busy || togglingIds.has(messageId)) return
    togglingIds.add(messageId)
    popStatus.textContent = nextFolded ? '正在折叠工具输出…' : '正在恢复工具输出…'
    renderPopover()
    try {
      const updated = await window.ggbot.toggleContextFold(sessionId, messageId, nextFolded)
      if (updated) {
        latest = updated
        renderBar(updated)
        renderPopover()
        popStatus.textContent = nextFolded ? '已折叠，后续请求将仅传递消息引用。' : '已展开，后续请求将包含完整输出。'
        callbacks.onAnnounce?.(nextFolded ? '已折叠该工具输出' : '已恢复该工具输出')
      } else {
        popStatus.textContent = '当前会话忙碌或消息不可操作，请稍后再试。'
      }
    } catch {
      popStatus.textContent = '操作失败，请重试。'
    } finally {
      togglingIds.delete(messageId)
      renderPopover()
    }
  }

  async function refresh(request: ContextBreakdownRequest): Promise<void> {
    lastRequest = request
    const version = ++requestVersion
    try {
      const data = await window.ggbot.getSessionContextBreakdown(request)
      if (version !== requestVersion) return
      latest = data
      renderBar(data)
      if (popover.matches(':popover-open')) {
        renderPopover()
        positionPopover()
      }
    } catch {
      // Keep previous breakdown on transient error.
    }
  }

  function setLiveStage(stage: StageBudgetSnapshot | null): void {
    liveStage = stage
    renderBar(latest)
    if (popover.matches(':popover-open')) {
      renderPopover()
      positionPopover()
    }
  }

  function setBusy(nextBusy: boolean): void {
    if (busy === nextBusy) return
    busy = nextBusy
    if (popover.matches(':popover-open')) renderPopover()
  }

  trigger.addEventListener('click', () => {
    if (popover.matches(':popover-open')) {
      close()
      return
    }
    popStatus.textContent = ''
    renderPopover()
    popover.showPopover({ source: trigger })
    positionPopover()
    if (lastRequest) void refresh(lastRequest)
  })

  popClose.addEventListener('click', close)
  popRefresh.addEventListener('click', () => {
    if (lastRequest) {
      popStatus.textContent = '已刷新'
      void refresh(lastRequest)
    }
  })

  popover.addEventListener('beforetoggle', (event) => {
    const toggle = event as ToggleEvent
    trigger.setAttribute('aria-expanded', String(toggle.newState === 'open'))
  })

  window.addEventListener('resize', () => {
    if (popover.matches(':popover-open')) positionPopover()
  })

  return { refresh, setLiveStage, setBusy, close }
}
