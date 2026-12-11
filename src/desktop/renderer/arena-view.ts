import {
  arenaSlotTitle,
  formatCompetitorDisplayName,
  formatDurationMs,
  mergeArenaFileList,
  type ArenaCompetitor,
  type ArenaFileDiff,
  type ArenaRun,
  type ArenaSlotId,
  type ArenaWorkspaceCheckResult,
  type MergedArenaFileEntry,
} from '../../shared/arena.ts'
import { highlightCodeLines } from '../../shared/code-highlight.ts'
import { parseUnifiedDiff } from '../../shared/review-route.ts'
import type { ModelOption } from './model-settings.ts'

export interface ArenaCardCallbacks {
  onOpen(run: ArenaRun): void
  onCancel(runId: string): void
  onDiscard(runId: string): void
  onDelete(runId: string): void
}

export interface ArenaLaunchContext {
  sessionId: string | null
  projectId: string | null
  workspacePath: string | null
  effectivePath: string | null
  defaultModelRef: string | null
}

export interface ArenaWorkbenchController {
  setModels(options: readonly ModelOption[]): void
  /** Rebuild the launch settings and re-check the Git workspace (used when the arena mode panel is shown). */
  prepare(context: ArenaLaunchContext): Promise<void>
  /** Start a run from the composer prompt. Resolves to an error message, or null on success. */
  start(context: ArenaLaunchContext, prompt: string): Promise<string | null>
  openWorkbench(run: ArenaRun): void
  syncRun(run: ArenaRun): void
  getOpenRunId(): string | null
  close(): void
}

type WorkbenchViewMode = 'split' | 'a' | 'b' | 'summary' | 'architect'

function judgeRecommendationLabel(slot: ArenaSlotId | 'tie' | null | undefined): string {
  if (slot === 'a') return '裁判推荐：方案 A'
  if (slot === 'b') return '裁判推荐：方案 B'
  if (slot === 'tie') return '裁判结论：旗鼓相当'
  return '主模型评审完成'
}

function fileExtension(path: string): string {
  const base = path.split('/').at(-1) ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1) : ''
}

function statusText(status: ArenaRun['status'], winnerSlot: ArenaSlotId | null): string {
  switch (status) {
    case 'running':
      return '赛马进行中'
    case 'completed':
      return '待评审对比'
    case 'adopted':
      return winnerSlot ? `已采纳${arenaSlotTitle(winnerSlot)}` : '已采纳'
    case 'discarded':
      return '已放弃清理'
    case 'cancelled':
      return '已取消'
    case 'failed':
      return '执行失败'
  }
}

function competitorStatusText(status: ArenaCompetitor['status']): string {
  switch (status) {
    case 'queued':
      return '排队中'
    case 'running':
      return '运行中'
    case 'completed':
      return '已完成'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
  }
}

function fileStatusLabel(status: ArenaFileDiff['status']): string {
  switch (status) {
    case 'added':
      return '新增'
    case 'deleted':
      return '删除'
    case 'renamed':
      return '重命名'
    case 'modified':
      return '修改'
  }
}

function populateEffortSelect(
  wrap: HTMLElement,
  select: HTMLSelectElement,
  model: ModelOption | undefined,
  preferred?: string,
): void {
  const levels = model?.reasoningLevels ?? []
  if (!levels.length) {
    wrap.hidden = true
    select.replaceChildren()
    return
  }
  wrap.hidden = false
  select.replaceChildren(...levels.map((level) => {
    const opt = document.createElement('option')
    opt.value = level.effort
    opt.textContent = level.name
    return opt
  }))
  select.value = preferred && levels.some((l) => l.effort === preferred) ? preferred : levels[0].effort
}

function renderHighlightedDiffBlock(file: ArenaFileDiff | undefined, slotLabel: string): HTMLElement {
  const panel = document.createElement('div')
  panel.className = 'arena-diff-pane'

  const header = document.createElement('div')
  header.className = 'arena-diff-pane-head'
  const title = document.createElement('strong')
  title.textContent = slotLabel
  header.append(title)

  if (!file) {
    const badge = document.createElement('span')
    badge.className = 'arena-diff-badge arena-diff-badge-none'
    badge.textContent = '未修改此文件'
    header.append(badge)
    panel.append(header)

    const empty = document.createElement('div')
    empty.className = 'arena-diff-empty'
    empty.textContent = '该方案未改动此文件。'
    panel.append(empty)
    return panel
  }

  const statBadge = document.createElement('span')
  statBadge.className = 'arena-diff-badge'
  statBadge.textContent = `${fileStatusLabel(file.status)}  +${file.additions} / -${file.deletions}`
  header.append(statBadge)
  panel.append(header)

  const scroll = document.createElement('div')
  scroll.className = 'arena-diff-scroll'

  if (file.binary) {
    const bin = document.createElement('div')
    bin.className = 'arena-diff-empty'
    bin.textContent = file.diff || '二进制文件变更'
    scroll.append(bin)
    panel.append(scroll)
    return panel
  }

  const parsed = parseUnifiedDiff(file.diff).filter((line) => line.kind !== 'header')
  if (!parsed.length) {
    const empty = document.createElement('div')
    empty.className = 'arena-diff-empty'
    empty.textContent = '无文本行差异。'
    scroll.append(empty)
    panel.append(scroll)
    return panel
  }

  const ext = fileExtension(file.path)
  const codeLines = parsed.map((line) => (line.kind === 'hunk' ? '' : line.text))
  const highlighted = highlightCodeLines(codeLines, ext)

  const table = document.createElement('div')
  table.className = 'arena-diff-code'
  const fragment = document.createDocumentFragment()

  for (let i = 0; i < parsed.length; i++) {
    const line = parsed[i]
    const row = document.createElement('div')
    row.className = 'diff-line diff-line-' + line.kind

    const num = document.createElement('span')
    num.className = 'diff-line-num'
    num.textContent = line.kind === 'hunk'
      ? '@@'
      : line.kind === 'del'
        ? String(line.oldLine ?? '')
        : String(line.newLine ?? '')

    const prefix = document.createElement('span')
    prefix.className = 'diff-line-prefix'
    prefix.textContent = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'hunk' ? '' : ' '

    const text = document.createElement('span')
    text.className = 'diff-line-text'
    if (line.kind === 'hunk') {
      text.textContent = line.text
    } else {
      const tokens = highlighted[i]
      if (!tokens?.length) {
        text.textContent = ' '
      } else {
        for (const token of tokens) {
          if (token.kind === 'plain') {
            text.append(document.createTextNode(token.text))
          } else {
            const span = document.createElement('span')
            span.className = 'tok-' + token.kind
            span.textContent = token.text
            text.append(span)
          }
        }
      }
    }

    row.append(num, prefix, text)
    fragment.append(row)
  }

  table.append(fragment)
  scroll.append(table)

  if (file.truncated) {
    const note = document.createElement('p')
    note.className = 'arena-diff-truncated'
    note.textContent = 'Diff 预览已截断；采纳时仍会应用完整 Git 补丁。'
    scroll.append(note)
  }

  panel.append(scroll)
  return panel
}

export function renderArenaRunCard(run: ArenaRun, callbacks: ArenaCardCallbacks): HTMLLIElement {
  const item = document.createElement('li')
  item.className = 'arena-card-item'
  item.dataset.arenaRunId = run.id

  const card = document.createElement('article')
  card.className = 'arena-card arena-card-' + run.status

  const head = document.createElement('div')
  head.className = 'arena-card-head'

  const titleGroup = document.createElement('div')
  titleGroup.className = 'arena-card-title-group'

  const badge = document.createElement('span')
  badge.className = 'arena-status-pill arena-status-' + run.status
  badge.textContent = statusText(run.status, run.winnerSlot)

  const title = document.createElement('strong')
  title.className = 'arena-card-title'
  title.textContent = '双模型盲测赛马'

  const blindBadge = document.createElement('span')
  blindBadge.className = 'arena-blind-pill'
  blindBadge.textContent = run.blindMode && !run.revealed ? '盲测隐藏模型名' : '模型名已揭晓'

  titleGroup.append(badge, title, blindBadge)

  const actions = document.createElement('div')
  actions.className = 'arena-card-actions'

  const openBtn = document.createElement('button')
  openBtn.type = 'button'
  openBtn.className = 'primary-button arena-card-open'
  openBtn.textContent = run.status === 'running' ? '查看实时进度' : '打开对比工作台'
  openBtn.addEventListener('click', () => callbacks.onOpen(run))
  actions.append(openBtn)

  if (run.status === 'running') {
    const stopBtn = document.createElement('button')
    stopBtn.type = 'button'
    stopBtn.className = 'secondary-button'
    stopBtn.textContent = '取消'
    stopBtn.addEventListener('click', () => callbacks.onCancel(run.id))
    actions.append(stopBtn)
  } else if (run.status === 'completed') {
    const discardBtn = document.createElement('button')
    discardBtn.type = 'button'
    discardBtn.className = 'secondary-button'
    discardBtn.textContent = '放弃并清理'
    discardBtn.addEventListener('click', () => callbacks.onDiscard(run.id))
    actions.append(discardBtn)
  } else {
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'secondary-button'
    delBtn.textContent = '移除记录'
    delBtn.addEventListener('click', () => callbacks.onDelete(run.id))
    actions.append(delBtn)
  }

  head.append(titleGroup, actions)

  const promptEl = document.createElement('p')
  promptEl.className = 'arena-card-prompt'
  promptEl.textContent = run.prompt

  const slotsGrid = document.createElement('div')
  slotsGrid.className = 'arena-card-slots'

  for (const slot of ['a', 'b'] as const) {
    const comp = run.competitors[slot]
    const slotCard = document.createElement('div')
    slotCard.className = 'arena-slot-summary arena-slot-status-' + comp.status
    if (run.winnerSlot === slot) slotCard.classList.add('is-winner')

    const slotHead = document.createElement('div')
    slotHead.className = 'arena-slot-summary-head'

    const slotName = document.createElement('strong')
    slotName.textContent = formatCompetitorDisplayName(run, slot)

    const slotState = document.createElement('span')
    slotState.className = 'arena-slot-state'
    slotState.textContent = run.winnerSlot === slot ? '胜出已采纳' : competitorStatusText(comp.status)

    slotHead.append(slotName, slotState)

    const slotMeta = document.createElement('div')
    slotMeta.className = 'arena-slot-meta'
    const metaParts: string[] = [
      `耗时 ${formatDurationMs(comp.durationMs)}`,
      `${comp.stats.filesChanged} 个文件`,
      `+${comp.stats.additions} / -${comp.stats.deletions}`,
    ]
    slotMeta.textContent = metaParts.join(' · ')

    const slotPhase = document.createElement('p')
    slotPhase.className = 'arena-slot-phase'
    slotPhase.textContent = comp.error
      ? `错误：${comp.error}`
      : comp.status === 'running'
        ? (comp.phaseLabel || '正在执行…')
        : (comp.summary ? comp.summary.split(/\r?\n/)[0] : comp.phaseLabel || '已完成')

    slotCard.append(slotHead, slotMeta, slotPhase)
    slotsGrid.append(slotCard)
  }

  card.append(head, promptEl)

  if (run.architect) {
    const archStrip = document.createElement('div')
    archStrip.className = 'arena-card-architect'
    const archBadge = document.createElement('span')
    archBadge.className = 'arena-arch-pill'
    archBadge.textContent = `主模型 · ${run.architect.config.modelLabel}`
    const archDetail = document.createElement('span')
    archDetail.className = 'arena-arch-detail'
    if (run.architect.judge) {
      archDetail.textContent = judgeRecommendationLabel(run.architect.judge.recommendedSlot)
      archDetail.classList.add('is-verdict')
    } else {
      archDetail.textContent = run.architect.phaseLabel || '统一规划方案'
    }
    archStrip.append(archBadge, archDetail)
    card.append(archStrip)
  }

  card.append(slotsGrid)
  item.append(card)
  return item
}

export function setupArenaWorkbench(callbacks: {
  onStarted(sessionId: string, run: ArenaRun): Promise<void>
  onAdopted(run: ArenaRun): void
  onAnnounce(text: string): void
}): ArenaWorkbenchController {
  // Launch settings elements (live inside the composer execution-mode menu)
  const workspaceBanner = document.querySelector<HTMLElement>('#arena-workspace-banner')!
  const architectEnabledCheckbox = document.querySelector<HTMLInputElement>('#arena-architect-enabled')!
  const architectFieldsWrap = document.querySelector<HTMLElement>('#arena-architect-fields')!
  const architectModelSelect = document.querySelector<HTMLSelectElement>('#arena-architect-model')!
  const architectEffortWrap = document.querySelector<HTMLElement>('#arena-architect-effort-wrap')!
  const architectEffortSelect = document.querySelector<HTMLSelectElement>('#arena-architect-effort')!
  const architectJudgeCheckbox = document.querySelector<HTMLInputElement>('#arena-architect-judge')!
  const slotAModelSelect = document.querySelector<HTMLSelectElement>('#arena-slot-a-model')!
  const slotAEffortWrap = document.querySelector<HTMLElement>('#arena-slot-a-effort-wrap')!
  const slotAEffortSelect = document.querySelector<HTMLSelectElement>('#arena-slot-a-effort')!
  const slotBModelSelect = document.querySelector<HTMLSelectElement>('#arena-slot-b-model')!
  const slotBEffortWrap = document.querySelector<HTMLElement>('#arena-slot-b-effort-wrap')!
  const slotBEffortSelect = document.querySelector<HTMLSelectElement>('#arena-slot-b-effort')!
  const blindCheckbox = document.querySelector<HTMLInputElement>('#arena-blind-mode')!
  const uncommittedWrap = document.querySelector<HTMLElement>('#arena-uncommitted-wrap')!
  const uncommittedCheckbox = document.querySelector<HTMLInputElement>('#arena-include-uncommitted')!
  const uncommittedLabel = document.querySelector<HTMLElement>('#arena-include-uncommitted-label')!

  // Workbench dialog elements
  const wbDialog = document.querySelector<HTMLDialogElement>('#arena-workbench-dialog')!
  const wbPrompt = document.querySelector<HTMLElement>('#arena-wb-prompt')!
  const wbCloseBtn = document.querySelector<HTMLButtonElement>('#close-arena-workbench')!
  const wbViewTabs = [...wbDialog.querySelectorAll<HTMLButtonElement>('[data-arena-view]')]
  const wbArchitectTab = document.querySelector<HTMLButtonElement>('#arena-wb-tab-architect')!
  const wbArchitectBar = document.querySelector<HTMLElement>('#arena-wb-architect-bar')!
  const wbCompetitors = document.querySelector<HTMLElement>('#arena-wb-competitors')!
  const wbFileCount = document.querySelector<HTMLElement>('#arena-wb-file-count')!
  const wbFileList = document.querySelector<HTMLUListElement>('#arena-wb-file-list')!
  const wbViewport = document.querySelector<HTMLElement>('#arena-wb-viewport')!
  const wbFeedback = document.querySelector<HTMLParagraphElement>('#arena-wb-feedback')!
  const wbRevealBtn = document.querySelector<HTMLButtonElement>('#arena-wb-reveal')!
  const wbCancelAllBtn = document.querySelector<HTMLButtonElement>('#arena-wb-cancel-all')!
  const wbDiscardBtn = document.querySelector<HTMLButtonElement>('#arena-wb-discard')!
  const wbAdoptABtn = document.querySelector<HTMLButtonElement>('#arena-wb-adopt-a')!
  const wbAdoptBBtn = document.querySelector<HTMLButtonElement>('#arena-wb-adopt-b')!

  let modelOptions: ModelOption[] = []
  let modelMap = new Map<string, ModelOption>()
  let lastWorkspaceCheck: ArenaWorkspaceCheckResult | null = null
  let activeRun: ArenaRun | null = null
  let viewMode: WorkbenchViewMode = 'split'
  let selectedFilePath: string | null = null
  let actionBusy = false

  function syncArchitectFieldVisibility(): void {
    architectFieldsWrap.hidden = !architectEnabledCheckbox.checked
  }

  function rebuildLaunchModelSelects(defaultModelRef?: string | null): void {
    const buildOpts = () => modelOptions.map((model) => {
      const opt = document.createElement('option')
      opt.value = model.id
      opt.textContent = `${model.name} · ${model.serviceName}`
      return opt
    })
    const prevArch = architectModelSelect.value
    const prevA = slotAModelSelect.value
    const prevB = slotBModelSelect.value

    const inheritOpt = document.createElement('option')
    inheritOpt.value = ''
    inheritOpt.textContent = '沿用当前会话模型'
    architectModelSelect.replaceChildren(inheritOpt, ...buildOpts())
    architectModelSelect.value = prevArch && modelMap.has(prevArch) ? prevArch : ''
    populateEffortSelect(
      architectEffortWrap,
      architectEffortSelect,
      architectModelSelect.value ? modelMap.get(architectModelSelect.value) : undefined,
    )

    slotAModelSelect.replaceChildren(...buildOpts())
    slotBModelSelect.replaceChildren(...buildOpts())

    if (modelOptions.length > 0) {
      const pickA = (prevA && modelMap.has(prevA)) ? prevA
        : (defaultModelRef && modelMap.has(defaultModelRef) ? defaultModelRef : modelOptions[0].id)
      const pickB = (prevB && modelMap.has(prevB)) ? prevB
        : (modelOptions.find((m) => m.id !== pickA)?.id ?? pickA)
      slotAModelSelect.value = pickA
      slotBModelSelect.value = pickB
      populateEffortSelect(slotAEffortWrap, slotAEffortSelect, modelMap.get(pickA))
      populateEffortSelect(slotBEffortWrap, slotBEffortSelect, modelMap.get(pickB))
    } else {
      slotAEffortWrap.hidden = true
      slotBEffortWrap.hidden = true
    }
    syncArchitectFieldVisibility()
  }

  architectEnabledCheckbox.addEventListener('change', syncArchitectFieldVisibility)
  architectModelSelect.addEventListener('change', () => {
    populateEffortSelect(
      architectEffortWrap,
      architectEffortSelect,
      architectModelSelect.value ? modelMap.get(architectModelSelect.value) : undefined,
    )
  })
  slotAModelSelect.addEventListener('change', () => {
    populateEffortSelect(slotAEffortWrap, slotAEffortSelect, modelMap.get(slotAModelSelect.value))
  })
  slotBModelSelect.addEventListener('change', () => {
    populateEffortSelect(slotBEffortWrap, slotBEffortSelect, modelMap.get(slotBModelSelect.value))
  })

  let starting = false

  async function refreshWorkspaceStatus(context: ArenaLaunchContext): Promise<void> {
    workspaceBanner.className = 'arena-workspace-banner'
    workspaceBanner.textContent = '正在检测 Git 仓库状态…'
    lastWorkspaceCheck = null

    if (!context.effectivePath) {
      workspaceBanner.className = 'arena-workspace-banner is-error'
      workspaceBanner.textContent = '当前会话未绑定工作区目录。请先在左侧选择一个 Git 仓库项目，或通过会话「配置 Skill / 工作区」绑定 Git 目录后再使用双模型赛马。'
      uncommittedCheckbox.checked = false
      uncommittedWrap.hidden = true
      return
    }
    if (modelOptions.length === 0) {
      workspaceBanner.className = 'arena-workspace-banner is-error'
      workspaceBanner.textContent = '尚未配置可用模型，请先前往左下角「设置 → 模型配置」添加模型后再使用赛马。'
      return
    }

    try {
      const check = await window.ggbot.arenaCheckWorkspace({
        sessionId: context.sessionId,
        projectId: context.projectId,
        workspacePath: context.workspacePath,
      })
      lastWorkspaceCheck = check
      if (!check.valid) {
        workspaceBanner.className = 'arena-workspace-banner is-error'
        workspaceBanner.textContent = check.error ?? '当前工作区不是有效的 Git 仓库。'
        uncommittedCheckbox.checked = false
        uncommittedWrap.hidden = true
        return
      }
      if (check.hasUncommittedChanges) {
        workspaceBanner.className = 'arena-workspace-banner is-warning'
        workspaceBanner.textContent = `检测到主工作区有 ${check.uncommittedCount ?? 1} 项未提交改动（HEAD ${check.headCommit?.slice(0, 7) ?? ''}）。默认基于干净 HEAD 起跑；也可勾选下方选项携带当前未提交改动（绝不修改主工作区）。`
        uncommittedWrap.hidden = false
        uncommittedLabel.textContent = `基于当前未提交改动起跑（将镜像主工作区 ${check.uncommittedCount ?? 1} 项改动到隔离副本，不修改主工作区）`
      } else {
        workspaceBanner.className = 'arena-workspace-banner is-ok'
        workspaceBanner.textContent = `Git 仓库就绪（HEAD ${check.headCommit?.slice(0, 7) ?? ''}，工作区干净）。`
        uncommittedCheckbox.checked = false
        uncommittedWrap.hidden = true
      }
    } catch {
      workspaceBanner.className = 'arena-workspace-banner is-error'
      workspaceBanner.textContent = '无法检测工作区 Git 状态，请重试。'
    }
  }

  async function startRun(context: ArenaLaunchContext, rawPrompt: string): Promise<string | null> {
    if (starting) return '正在启动双模型赛马，请稍候。'
    const prompt = rawPrompt.trim()
    if (!prompt) return '请输入开发任务需求。'
    starting = true
    try {
      await refreshWorkspaceStatus(context)
      if (!lastWorkspaceCheck?.valid) {
        return lastWorkspaceCheck?.error
          ?? (context.effectivePath ? '无法启动双模型赛马，请检查工作区与模型配置。' : '请先选择 Git 项目或绑定工作区目录，再发起双模型赛马。')
      }
      const modelA = slotAModelSelect.value
      const modelB = slotBModelSelect.value
      if (!modelA || !modelB) return '请先为选手 A 和选手 B 选择模型。'

      const archEnabled = architectEnabledCheckbox.checked
      const archModelRef = architectModelSelect.value.trim() || null
      const result = await window.ggbot.arenaStartRun({
        sessionId: context.sessionId,
        projectId: context.projectId,
        workspacePath: context.workspacePath,
        prompt,
        slotA: {
          modelRef: modelA,
          ...(modelMap.get(modelA)?.reasoningLevels.length ? { reasoningEffort: slotAEffortSelect.value } : {}),
        },
        slotB: {
          modelRef: modelB,
          ...(modelMap.get(modelB)?.reasoningLevels.length ? { reasoningEffort: slotBEffortSelect.value } : {}),
        },
        ...(archEnabled
          ? {
              architect: {
                enabled: true,
                modelRef: archModelRef,
                ...(archModelRef && modelMap.get(archModelRef)?.reasoningLevels.length
                  ? { reasoningEffort: architectEffortSelect.value }
                  : {}),
                judgeAfterRun: architectJudgeCheckbox.checked,
              },
            }
          : {}),
        blindMode: blindCheckbox.checked,
        includeUncommitted: uncommittedCheckbox.checked,
      })
      if (result.error || !result.run || !result.sessionId) {
        return result.error ?? '无法启动双模型赛马，请重试。'
      }
      await callbacks.onStarted(result.sessionId, result.run)
      openWorkbench(result.run)
      return null
    } catch {
      return '启动赛马失败，请重试。'
    } finally {
      starting = false
    }
  }

  function setWorkbenchFeedback(text: string, isError = false): void {
    wbFeedback.textContent = text
    wbFeedback.classList.toggle('is-error', isError)
  }

  function renderWorkbench(): void {
    const run = activeRun
    if (!run) return

    wbPrompt.textContent = run.prompt
    wbPrompt.title = run.prompt

    const hasArchitect = Boolean(run.architect)
    wbArchitectTab.hidden = !hasArchitect
    if (!hasArchitect && viewMode === 'architect') viewMode = 'split'

    for (const tab of wbViewTabs) {
      tab.setAttribute('aria-selected', String(tab.dataset.arenaView === viewMode))
    }

    // Architect / Judge status bar
    if (run.architect) {
      const arch = run.architect
      wbArchitectBar.hidden = false
      const left = document.createElement('div')
      left.className = 'arena-wb-arch-info'

      const archTag = document.createElement('span')
      archTag.className = 'arena-arch-pill'
      archTag.textContent = `主模型 · ${arch.config.modelLabel}`
      left.append(archTag)

      if (arch.judge) {
        const verdictPill = document.createElement('span')
        verdictPill.className = 'arena-judge-pill'
        verdictPill.textContent = judgeRecommendationLabel(arch.judge.recommendedSlot)
        left.append(verdictPill)
      }

      const phaseSpan = document.createElement('span')
      phaseSpan.className = 'arena-wb-arch-phase'
      phaseSpan.textContent = arch.error
        ? `提示：${arch.error}`
        : arch.judge
          ? `规划耗时 ${formatDurationMs(arch.planDurationMs)} · 盲评耗时 ${formatDurationMs(arch.judgeDurationMs)}`
          : arch.phaseLabel || '统一规划方案'
      left.append(phaseSpan)

      const viewBtn = document.createElement('button')
      viewBtn.type = 'button'
      viewBtn.className = 'arena-mini-btn'
      viewBtn.textContent = viewMode === 'architect' ? '返回 Diff 对比' : '查看方案与裁判'
      viewBtn.addEventListener('click', () => {
        viewMode = viewMode === 'architect' ? 'split' : 'architect'
        renderWorkbench()
      })

      wbArchitectBar.replaceChildren(left, viewBtn)
    } else {
      wbArchitectBar.hidden = true
      wbArchitectBar.replaceChildren()
    }

    // Competitor cards
    wbCompetitors.replaceChildren(...(['a', 'b'] as const).map((slot) => {
      const comp = run.competitors[slot]
      const card = document.createElement('div')
      card.className = 'arena-wb-comp arena-wb-comp-' + comp.status
      if (run.winnerSlot === slot) card.classList.add('is-winner')

      const top = document.createElement('div')
      top.className = 'arena-wb-comp-top'

      const name = document.createElement('strong')
      name.textContent = formatCompetitorDisplayName(run, slot)

      const right = document.createElement('div')
      right.className = 'arena-wb-comp-badges'

      const pill = document.createElement('span')
      pill.className = 'arena-status-pill arena-slot-pill-' + comp.status
      pill.textContent = run.winnerSlot === slot ? '胜出已采纳' : competitorStatusText(comp.status)
      right.append(pill)

      if (comp.status === 'running' || comp.status === 'queued') {
        const cancelOne = document.createElement('button')
        cancelOne.type = 'button'
        cancelOne.className = 'arena-mini-btn'
        cancelOne.textContent = '停止'
        cancelOne.disabled = actionBusy
        cancelOne.addEventListener('click', () => void handleCancel(slot))
        right.append(cancelOne)
      }

      top.append(name, right)

      const statsRow = document.createElement('div')
      statsRow.className = 'arena-wb-comp-stats'
      statsRow.textContent = [
        `耗时 ${formatDurationMs(comp.durationMs)}`,
        `改动 ${comp.stats.filesChanged} 文件`,
        `+${comp.stats.additions} / -${comp.stats.deletions}`,
        `步骤 ${comp.steps.length}`,
      ].join(' · ')

      const phase = document.createElement('div')
      phase.className = 'arena-wb-comp-phase'
      phase.textContent = comp.error
        ? `失败：${comp.error}`
        : comp.phaseLabel || (comp.status === 'completed' ? '执行完毕' : '运行中…')

      card.append(top, statsRow, phase)

      if (comp.steps.length > 0) {
        const details = document.createElement('details')
        details.className = 'arena-wb-steps-details'
        const summary = document.createElement('summary')
        summary.textContent = `执行轨迹（${comp.steps.length} 步）`
        const list = document.createElement('ul')
        list.className = 'arena-wb-steps-list'
        for (const step of comp.steps.slice(-12)) {
          const li = document.createElement('li')
          li.className = 'arena-wb-step-' + step.status
          li.textContent = [step.label, step.detail, step.note].filter(Boolean).join(' · ')
          list.append(li)
        }
        details.append(summary, list)
        card.append(details)
      }

      return card
    }))

    // Merged file list
    const merged: MergedArenaFileEntry[] = mergeArenaFileList(run.competitors.a.files, run.competitors.b.files)
    wbFileCount.textContent = String(merged.length)

    if (!merged.length) {
      selectedFilePath = null
      const emptyLi = document.createElement('li')
      emptyLi.className = 'arena-wb-file-empty'
      emptyLi.textContent = run.status === 'running' ? '等待选手产生文件改动…' : '两位选手均未产生文件改动。'
      wbFileList.replaceChildren(emptyLi)
    } else {
      if (!selectedFilePath || !merged.some((entry) => entry.path === selectedFilePath)) {
        selectedFilePath = merged[0].path
      }
      wbFileList.replaceChildren(...merged.map((entry) => {
        const li = document.createElement('li')
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'arena-wb-file-btn'
        if (entry.path === selectedFilePath && viewMode !== 'summary' && viewMode !== 'architect') btn.classList.add('is-active')

        const pathSpan = document.createElement('span')
        pathSpan.className = 'arena-wb-file-path'
        pathSpan.textContent = entry.path
        pathSpan.title = entry.path

        const badge = document.createElement('span')
        badge.className = 'arena-presence-badge arena-presence-' + entry.presence
        badge.textContent = entry.presence === 'both' ? 'A+B' : entry.presence === 'only_a' ? '仅 A' : '仅 B'

        btn.append(pathSpan, badge)
        btn.addEventListener('click', () => {
          selectedFilePath = entry.path
          if (viewMode === 'summary' || viewMode === 'architect') viewMode = 'split'
          renderWorkbench()
        })
        li.append(btn)
        return li
      }))
    }

    // Viewport
    wbViewport.replaceChildren()
    if (viewMode === 'architect' && run.architect) {
      const arch = run.architect
      const grid = document.createElement('div')
      grid.className = 'arena-wb-summary-grid'

      const planPane = document.createElement('div')
      planPane.className = 'arena-wb-summary-pane'
      const planHead = document.createElement('h3')
      planHead.textContent = `主模型统一规划方案（${arch.config.modelLabel} · ${formatDurationMs(arch.planDurationMs)}）`
      const planBody = document.createElement('pre')
      planBody.className = 'arena-wb-summary-body'
      planBody.textContent = arch.planText
        || (arch.status === 'planning' ? '主模型正在只读分析代码并起草统一方案…' : arch.error ? `规划失败：${arch.error}` : '（暂无规划正文）')
      planPane.append(planHead, planBody)

      const judgePane = document.createElement('div')
      judgePane.className = 'arena-wb-summary-pane'
      const judgeHead = document.createElement('h3')
      judgeHead.textContent = arch.judge
        ? `主模型盲评裁判结论 · ${judgeRecommendationLabel(arch.judge.recommendedSlot)}`
        : arch.config.judgeAfterRun
          ? '主模型盲评裁判'
          : '主模型裁判（未启用）'
      const judgeBody = document.createElement('pre')
      judgeBody.className = 'arena-wb-summary-body'
      judgeBody.textContent = arch.judge
        ? arch.judge.summary
        : !arch.config.judgeAfterRun
          ? '本次赛马未勾选「赛后由主模型盲评裁判」，可在左侧文件列表直接并排对比 Diff。'
          : arch.status === 'judging'
            ? '主模型正在盲评对比方案 A 与方案 B 的 Diff，请稍候…'
            : arch.error
              ? `裁判评审失败：${arch.error}`
              : '等待方案 A 与方案 B 执行完毕后，主模型将自动盲评对比两份 Diff 并给出推荐结论。'
      judgePane.append(judgeHead, judgeBody)

      grid.append(planPane, judgePane)
      wbViewport.append(grid)
    } else if (viewMode === 'summary') {
      const summaryGrid = document.createElement('div')
      summaryGrid.className = 'arena-wb-summary-grid'
      for (const slot of ['a', 'b'] as const) {
        const comp = run.competitors[slot]
        const box = document.createElement('div')
        box.className = 'arena-wb-summary-pane'
        const h = document.createElement('h3')
        h.textContent = formatCompetitorDisplayName(run, slot)
        const pre = document.createElement('pre')
        pre.className = 'arena-wb-summary-body'
        pre.textContent = comp.error
          ? `执行出错：\n${comp.error}\n\n${comp.summary || ''}`
          : comp.summary || (comp.status === 'running' ? '正在执行中，尚未输出最终总结…' : '（该选手未输出总结说明）')
        box.append(h, pre)
        summaryGrid.append(box)
      }
      wbViewport.append(summaryGrid)
    } else {
      const activeEntry = merged.find((entry) => entry.path === selectedFilePath)
      if (!activeEntry) {
        const empty = document.createElement('div')
        empty.className = 'arena-diff-empty arena-wb-viewport-empty'
        empty.textContent = run.status === 'running'
          ? '选手正在隔离 Worktree 中执行代码修改，改动产生后将实时出现在这里。'
          : '暂无可对比的文件 Diff，可切换至「方案总结」查看选手说明。'
        wbViewport.append(empty)
      } else if (viewMode === 'split') {
        const split = document.createElement('div')
        split.className = 'arena-diff-split'
        split.append(
          renderHighlightedDiffBlock(activeEntry.a, formatCompetitorDisplayName(run, 'a')),
          renderHighlightedDiffBlock(activeEntry.b, formatCompetitorDisplayName(run, 'b')),
        )
        wbViewport.append(split)
      } else {
        const slot: ArenaSlotId = viewMode === 'b' ? 'b' : 'a'
        const file = slot === 'a' ? activeEntry.a : activeEntry.b
        const single = document.createElement('div')
        single.className = 'arena-diff-single'
        single.append(renderHighlightedDiffBlock(file, formatCompetitorDisplayName(run, slot)))
        wbViewport.append(single)
      }
    }

    // Footer buttons state
    const isRunning = run.status === 'running'
    const isFinalized = run.status === 'adopted' || run.status === 'discarded'
    const canAdoptA = !actionBusy && !isFinalized && run.competitors.a.status === 'completed' && Boolean(run.competitors.a.worktreePath)
    const canAdoptB = !actionBusy && !isFinalized && run.competitors.b.status === 'completed' && Boolean(run.competitors.b.worktreePath)

    wbRevealBtn.hidden = !run.blindMode || run.revealed
    wbRevealBtn.disabled = actionBusy
    wbCancelAllBtn.hidden = !isRunning
    wbCancelAllBtn.disabled = actionBusy
    wbDiscardBtn.hidden = isFinalized
    wbDiscardBtn.disabled = actionBusy
    wbAdoptABtn.disabled = !canAdoptA
    wbAdoptBBtn.disabled = !canAdoptB
    wbAdoptABtn.textContent = run.winnerSlot === 'a' ? '已采纳方案 A' : '采纳方案 A'
    wbAdoptBBtn.textContent = run.winnerSlot === 'b' ? '已采纳方案 B' : '采纳方案 B'
  }

  async function handleCancel(slot?: ArenaSlotId): Promise<void> {
    if (!activeRun || actionBusy) return
    actionBusy = true
    renderWorkbench()
    try {
      const res = await window.ggbot.arenaCancelRun(activeRun.id, slot)
      if (res.run) activeRun = res.run
      if (res.error) setWorkbenchFeedback(res.error, true)
      else setWorkbenchFeedback(slot ? `已取消${arenaSlotTitle(slot)}` : '已停止全部选手')
    } finally {
      actionBusy = false
      renderWorkbench()
    }
  }

  wbRevealBtn.addEventListener('click', async () => {
    if (!activeRun || actionBusy) return
    actionBusy = true
    renderWorkbench()
    try {
      const res = await window.ggbot.arenaRevealRun(activeRun.id)
      if (res.run) activeRun = res.run
      if (res.error) setWorkbenchFeedback(res.error, true)
      else {
        setWorkbenchFeedback('已揭晓双方真实模型名称。')
        callbacks.onAnnounce('已揭晓双模型赛马的真实模型名称')
      }
    } finally {
      actionBusy = false
      renderWorkbench()
    }
  })

  wbCancelAllBtn.addEventListener('click', () => void handleCancel())

  wbDiscardBtn.addEventListener('click', async () => {
    if (!activeRun || actionBusy) return
    if (!window.confirm('确认放弃本场赛马的所有改动并清理临时 Worktree？')) return
    actionBusy = true
    renderWorkbench()
    try {
      const res = await window.ggbot.arenaDiscardRun(activeRun.id)
      if (res.run) activeRun = res.run
      if (res.error) setWorkbenchFeedback(res.error, true)
      else {
        setWorkbenchFeedback('已放弃并清理所有临时 Worktree。')
        callbacks.onAnnounce('已放弃并清理临时 Worktree')
      }
    } finally {
      actionBusy = false
      renderWorkbench()
    }
  })

  async function handleAdopt(slot: ArenaSlotId): Promise<void> {
    if (!activeRun || actionBusy) return
    actionBusy = true
    setWorkbenchFeedback(`正在校验主工作区并合入${arenaSlotTitle(slot)}…`)
    renderWorkbench()
    try {
      const res = await window.ggbot.arenaAdoptRun(activeRun.id, slot)
      if (res.run) activeRun = res.run
      if (res.error) {
        setWorkbenchFeedback(res.error, true)
      } else if (res.run) {
        setWorkbenchFeedback(`已将${formatCompetitorDisplayName(res.run, slot)}干净合入主工作区（未自动 commit），并清理了临时 Worktree。`)
        callbacks.onAdopted(res.run)
        callbacks.onAnnounce(`已采纳${arenaSlotTitle(slot)}并合入主工作区`)
      }
    } catch {
      setWorkbenchFeedback('采纳方案失败，请重试。', true)
    } finally {
      actionBusy = false
      renderWorkbench()
    }
  }

  wbAdoptABtn.addEventListener('click', () => void handleAdopt('a'))
  wbAdoptBBtn.addEventListener('click', () => void handleAdopt('b'))

  for (const tab of wbViewTabs) {
    tab.addEventListener('click', () => {
      const mode = tab.dataset.arenaView as WorkbenchViewMode | undefined
      if (!mode) return
      viewMode = mode
      renderWorkbench()
    })
  }

  wbCloseBtn.addEventListener('click', () => wbDialog.close())
  wbDialog.addEventListener('close', () => {
    activeRun = null
    setWorkbenchFeedback('')
  })

  function openWorkbench(run: ArenaRun): void {
    activeRun = run
    viewMode = 'split'
    selectedFilePath = null
    setWorkbenchFeedback('')
    renderWorkbench()
    if (!wbDialog.open) wbDialog.showModal()
  }

  return {
    setModels(options: readonly ModelOption[]): void {
      modelOptions = [...options]
      modelMap = new Map(options.map((model) => [model.id, model]))
      rebuildLaunchModelSelects()
    },

    async prepare(context): Promise<void> {
      rebuildLaunchModelSelects(context.defaultModelRef)
      await refreshWorkspaceStatus(context)
    },

    start: startRun,

    openWorkbench,

    syncRun(run: ArenaRun): void {
      if (activeRun?.id !== run.id) return
      activeRun = run
      renderWorkbench()
    },

    getOpenRunId(): string | null {
      return wbDialog.open ? (activeRun?.id ?? null) : null
    },

    close(): void {
      if (wbDialog.open) wbDialog.close()
    },
  }
}
