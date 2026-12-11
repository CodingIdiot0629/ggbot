import { formatTokenCount } from '../../shared/context-stats.ts'
import { formatUsd, type UsageDailyPoint, type UsageDashboardStats, type UsageSource, type UsageTimeRange } from '../../shared/usage.ts'

export interface UsageDashboardController {
  show(): void
  refresh(): Promise<void>
}

const svgNs = 'http://www.w3.org/2000/svg'

const sourceLabels: Record<UsageSource, string> = {
  chat: '主对话',
  subagent: '子 Agent',
  review: '代码审查/代审',
  summary: '历史压缩摘要',
  title: '标题生成',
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

function shortDateLabel(isoDate: string): string {
  const parts = isoDate.split('-')
  return parts.length === 3 ? `${parts[1]}/${parts[2]}` : isoDate
}

export function setupUsageDashboard(): UsageDashboardController {
  const rangeGroup = document.querySelector<HTMLElement>('#usage-range-group')!
  const rangeButtons = [...rangeGroup.querySelectorAll<HTMLButtonElement>('[data-usage-range]')]
  const exportJsonBtn = document.querySelector<HTMLButtonElement>('#usage-export-json')!
  const exportCsvBtn = document.querySelector<HTMLButtonElement>('#usage-export-csv')!
  const clearBtn = document.querySelector<HTMLButtonElement>('#usage-clear-history')!
  const feedback = document.querySelector<HTMLParagraphElement>('#usage-feedback')!
  const kpiGrid = document.querySelector<HTMLElement>('#usage-kpi-grid')!
  const chartHost = document.querySelector<HTMLElement>('#usage-trend-chart')!
  const chartTooltip = document.querySelector<HTMLElement>('#usage-chart-tooltip')!
  const chartTooltipDate = chartTooltip.querySelector('strong')!
  const chartTooltipDetails = chartTooltip.querySelector('span')!
  const projectTableBody = document.querySelector<HTMLElement>('#usage-project-rows')!
  const projectEmpty = document.querySelector<HTMLParagraphElement>('#usage-project-empty')!
  const modelTableBody = document.querySelector<HTMLElement>('#usage-model-rows')!
  const modelEmpty = document.querySelector<HTMLParagraphElement>('#usage-model-empty')!
  const sourcePills = document.querySelector<HTMLElement>('#usage-source-pills')!

  let currentRange: UsageTimeRange = '7d'
  let loading = false
  let version = 0

  function setRangeUi(range: UsageTimeRange): void {
    for (const btn of rangeButtons) {
      const active = btn.dataset.usageRange === range
      btn.setAttribute('aria-pressed', String(active))
      btn.classList.toggle('is-active', active)
    }
  }

  function renderKpis(stats: UsageDashboardStats): void {
    const { summary } = stats
    const cachePct = summary.totalInputTokens > 0
      ? (summary.cacheHitRate * 100).toFixed(1).replace(/\.0$/, '') + '%'
      : '0%'
    const estimatedNote = summary.estimatedRequestCount > 0
      ? `含 ${summary.estimatedRequestCount} 次估算`
      : '全部来自服务端真实计量'
    const costNote = summary.totalCostUsd === null
      ? '可在「模型配置」填写单价以启用费用估算'
      : summary.pricedRequestCount < summary.requestCount
        ? `已计价 ${summary.pricedRequestCount}/${summary.requestCount} 次请求`
        : '按请求发生时单价固化核算'

    const cards = [
      {
        label: '总 Token 消耗',
        value: formatTokenCount(summary.totalTokens),
        sub: `${summary.totalTokens.toLocaleString()} tok · ${estimatedNote}`,
      },
      {
        label: '输入 / 输出 / 缓存命中',
        value: `${formatTokenCount(summary.totalInputTokens)} / ${formatTokenCount(summary.totalOutputTokens)}`,
        sub: `缓存命中 ${formatTokenCount(summary.totalCachedTokens)} (${cachePct})`,
      },
      {
        label: '估算总费用',
        value: formatUsd(summary.totalCostUsd),
        sub: costNote,
      },
      {
        label: '模型请求次数',
        value: summary.requestCount.toLocaleString(),
        sub: stats.byModel.length ? `涉及 ${stats.byModel.length} 个模型 · ${stats.byProject.length} 个项目` : '暂无请求记录',
      },
    ]

    kpiGrid.replaceChildren(...cards.map((card) => {
      const box = document.createElement('div')
      box.className = 'usage-kpi-card'
      const label = document.createElement('span')
      label.className = 'usage-kpi-label'
      label.textContent = card.label
      const value = document.createElement('strong')
      value.className = 'usage-kpi-value'
      value.textContent = card.value
      const sub = document.createElement('span')
      sub.className = 'usage-kpi-sub'
      sub.textContent = card.sub
      box.append(label, value, sub)
      return box
    }))

    sourcePills.replaceChildren(...stats.bySource.map((item) => {
      const pill = document.createElement('span')
      pill.className = 'usage-source-pill'
      pill.textContent = `${sourceLabels[item.source]}: ${formatTokenCount(item.totalTokens)} (${item.requestCount}次)`
      return pill
    }))
    sourcePills.hidden = stats.bySource.length === 0
  }

  function renderChart(points: readonly UsageDailyPoint[]): void {
    chartTooltip.hidden = true
    if (points.length === 0 || points.every((p) => p.totalTokens === 0)) {
      const empty = document.createElement('p')
      empty.className = 'usage-chart-empty'
      empty.textContent = '所选时间范围内暂无消耗数据。'
      chartHost.replaceChildren(empty)
      return
    }

    const width = 680
    const height = 210
    const padLeft = 48
    const padRight = 16
    const padTop = 18
    const padBottom = 30
    const plotW = width - padLeft - padRight
    const plotH = height - padTop - padBottom
    const maxVal = Math.max(1, ...points.map((p) => p.totalTokens))

    const svg = createSvgElement('svg', {
      class: 'usage-svg-chart',
      viewBox: `0 0 ${width} ${height}`,
      role: 'img',
      'aria-label': '每日 Token 消耗趋势柱状图',
    })

    // Horizontal gridlines (4 steps)
    for (let step = 0; step <= 4; step++) {
      const ratio = step / 4
      const y = padTop + plotH * (1 - ratio)
      svg.append(createSvgElement('line', {
        x1: padLeft,
        y1: y,
        x2: width - padRight,
        y2: y,
        class: 'usage-grid-line',
      }))
      const tick = createSvgElement('text', {
        x: padLeft - 8,
        y: y + 4,
        'text-anchor': 'end',
        class: 'usage-axis-label',
      })
      tick.textContent = formatTokenCount(Math.round(maxVal * ratio))
      svg.append(tick)
    }

    const slotW = plotW / points.length
    const barW = Math.max(4, Math.min(36, slotW * 0.62))
    const labelStep = points.length <= 10 ? 1 : points.length <= 20 ? 2 : Math.ceil(points.length / 8)

    points.forEach((pt, idx) => {
      const cx = padLeft + slotW * (idx + 0.5)
      const x = cx - barW / 2
      const totalH = (pt.totalTokens / maxVal) * plotH
      const uncachedIn = Math.max(0, pt.inputTokens - pt.cachedTokens)
      const cachedIn = Math.min(pt.inputTokens, pt.cachedTokens)
      const outTok = pt.outputTokens

      const g = createSvgElement('g', { class: 'usage-bar-group' })

      // Include the date label in the hover target.
      const hit = createSvgElement('rect', {
        x: padLeft + slotW * idx,
        y: padTop,
        width: slotW,
        height: height - padTop,
        class: 'usage-bar-hit',
      })
      g.append(hit)

      if (pt.totalTokens > 0) {
        let cursorY = padTop + plotH
        const segments = [
          { value: uncachedIn, cls: 'usage-bar-input' },
          { value: cachedIn, cls: 'usage-bar-cached' },
          { value: outTok, cls: 'usage-bar-output' },
        ]
        for (const seg of segments) {
          if (seg.value <= 0) continue
          const segH = Math.max(1.5, (seg.value / pt.totalTokens) * totalH)
          cursorY -= segH
          g.append(createSvgElement('rect', {
            x,
            y: Math.max(padTop, cursorY),
            width: barW,
            height: segH,
            rx: 2,
            class: seg.cls,
          }))
        }
      }

      if (idx % labelStep === 0 || idx === points.length - 1) {
        const xLabel = createSvgElement('text', {
          x: cx,
          y: height - 8,
          'text-anchor': 'middle',
          class: 'usage-axis-label',
        })
        xLabel.textContent = shortDateLabel(pt.date)
        svg.append(xLabel)
      }

      g.addEventListener('mouseenter', () => {
        const chart = chartHost.getBoundingClientRect()
        const slot = hit.getBoundingClientRect()
        const center = slot.left + slot.width / 2 - chart.left
        chartTooltip.style.setProperty('--usage-tooltip-x', `${100 * center / chart.width}%`)
        chartTooltipDate.textContent = `${pt.date} · 总计 ${formatTokenCount(pt.totalTokens)}`
        chartTooltipDetails.textContent = `输入 ${formatTokenCount(pt.inputTokens)} · 缓存 ${formatTokenCount(pt.cachedTokens)} · 输出 ${formatTokenCount(pt.outputTokens)} · ${pt.requestCount} 次请求 · 费用 ${formatUsd(pt.costUsd)}`
        chartTooltip.hidden = false
      })
      g.addEventListener('mouseleave', () => { chartTooltip.hidden = true })
      svg.append(g)
    })

    chartHost.replaceChildren(svg)
  }

  function renderBucketRows(
    container: HTMLElement,
    emptyEl: HTMLParagraphElement,
    rows: ReadonlyArray<{
      label: string
      inputTokens: number
      outputTokens: number
      cachedTokens: number
      totalTokens: number
      costUsd: number | null
      requestCount: number
      ratio: number
    }>,
  ): void {
    emptyEl.hidden = rows.length > 0
    container.replaceChildren(...rows.map((row) => {
      const tr = document.createElement('tr')

      const tdName = document.createElement('td')
      tdName.className = 'usage-cell-name'
      const title = document.createElement('div')
      title.className = 'usage-row-title'
      title.textContent = row.label
      title.title = row.label
      const barWrap = document.createElement('div')
      barWrap.className = 'usage-ratio-track'
      const barFill = document.createElement('span')
      barFill.className = 'usage-ratio-fill'
      barFill.style.width = `${Math.max(1.5, Math.min(100, row.ratio * 100)).toFixed(1)}%`
      barWrap.append(barFill)
      tdName.append(title, barWrap)

      const tdTokens = document.createElement('td')
      tdTokens.className = 'usage-cell-num'
      const mainTok = document.createElement('strong')
      mainTok.textContent = formatTokenCount(row.totalTokens)
      const detail = document.createElement('span')
      detail.className = 'usage-cell-sub'
      detail.textContent = `入 ${formatTokenCount(row.inputTokens)} · 出 ${formatTokenCount(row.outputTokens)}${row.cachedTokens ? ` · 缓 ${formatTokenCount(row.cachedTokens)}` : ''}`
      tdTokens.append(mainTok, detail)

      const tdReq = document.createElement('td')
      tdReq.className = 'usage-cell-num'
      tdReq.textContent = String(row.requestCount)

      const tdCost = document.createElement('td')
      tdCost.className = 'usage-cell-num usage-cell-cost'
      tdCost.textContent = formatUsd(row.costUsd)

      tr.append(tdName, tdTokens, tdReq, tdCost)
      return tr
    }))
  }

  async function refresh(): Promise<void> {
    const req = ++version
    loading = true
    feedback.textContent = '正在加载用量统计…'
    feedback.classList.remove('form-error')
    try {
      const stats = await window.ggbot.getUsageStats(currentRange)
      if (req !== version) return
      renderKpis(stats)
      renderChart(stats.daily)
      renderBucketRows(projectTableBody, projectEmpty, stats.byProject.map((item) => ({
        ...item,
        label: item.projectName,
      })))
      renderBucketRows(modelTableBody, modelEmpty, stats.byModel.map((item) => ({
        ...item,
        label: item.modelName,
      })))
      feedback.textContent = ''
    } catch {
      if (req !== version) return
      feedback.textContent = '无法读取用量统计，请重试。'
      feedback.classList.add('form-error')
    } finally {
      if (req === version) loading = false
    }
  }

  async function handleExport(format: 'json' | 'csv'): Promise<void> {
    if (loading) return
    feedback.classList.remove('form-error')
    feedback.textContent = `正在导出 ${format.toUpperCase()}…`
    try {
      const result = await window.ggbot.exportUsageRecords(currentRange, format)
      if (result.error) {
        feedback.textContent = result.error
        feedback.classList.add('form-error')
      } else if (result.savedPath) {
        feedback.textContent = `已导出至 ${result.savedPath}`
      } else {
        feedback.textContent = ''
      }
    } catch {
      feedback.textContent = '导出失败，请重试。'
      feedback.classList.add('form-error')
    }
  }

  for (const btn of rangeButtons) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.usageRange as UsageTimeRange
      if (!next || next === currentRange) return
      currentRange = next
      setRangeUi(currentRange)
      void refresh()
    })
  }

  exportJsonBtn.addEventListener('click', () => void handleExport('json'))
  exportCsvBtn.addEventListener('click', () => void handleExport('csv'))
  clearBtn.addEventListener('click', async () => {
    if (loading) return
    if (!window.confirm('确认清空全部历史 Token 与费用统计记录？此操作不可恢复。')) return
    feedback.classList.remove('form-error')
    feedback.textContent = '正在清理历史统计…'
    try {
      const deleted = await window.ggbot.clearUsageHistory()
      await refresh()
      feedback.textContent = `已清理 ${deleted} 条统计记录。`
    } catch {
      feedback.textContent = '清理失败，请重试。'
      feedback.classList.add('form-error')
    }
  })

  setRangeUi(currentRange)
  return {
    show() {
      void refresh()
    },
    refresh,
  }
}
