import type { ArchitectEditorTurnMetadata } from '../../shared/architect-editor.ts'
import {
  extractStepFileTarget,
  formatLineRange,
  tokenizeMessageWithFiles,
  type FilePreviewTarget,
} from '../../shared/file-preview.ts'
import {
  phaseLabel,
  type ConversationBlock,
  type TurnLiveState,
  type TurnStep,
} from '../../shared/turn-steps.ts'
import { renderMarkdownInto } from './markdown-view.ts'

export interface TurnReviewActionState {
  label: string
  title: string
  active?: boolean
  disabled?: boolean
}

export interface RenderMessageCallbacks {
  locatedMessageId: string | null
  onCopyId(id: string): void
  onCopyText?(text: string, label: string): Promise<boolean> | boolean | void
  onPreviewFile?(target: FilePreviewTarget): void
  onOpenUrl?(url: string): void
  isRawSource?(messageId: string): boolean
  onToggleRawSource?(messageId: string): void
  getTurnReviewAction?(messageId: string): TurnReviewActionState | null
  onTriggerTurnReview?(messageId: string): void
  onForkMessage?(messageId: string): void
}

export interface StreamPanelOptions {
  live: TurnLiveState
  stopping?: boolean
  awaitingApprovalCallIds: ReadonlySet<string>
  onPreviewFile?(target: FilePreviewTarget): void
}

function stepMarkerText(status: TurnStep['status']): string {
  switch (status) {
    case 'success':
      return '✓'
    case 'error':
      return '✕'
    case 'denied':
    case 'cancelled':
      return '⊘'
    case 'running':
      return ''
  }
}

function createStepRow(
  step: TurnStep,
  options: {
    locatedMessageId?: string | null
    awaitingApproval?: boolean
    onPreviewFile?(target: FilePreviewTarget): void
  } = {},
): HTMLLIElement {
  const row = document.createElement('li')
  row.className = 'step-row step-' + step.status
  if (options.awaitingApproval) row.classList.add('step-awaiting-approval')

  const primaryId = step.messageIds?.at(-1)
  if (primaryId) {
    row.dataset.messageId = primaryId
    if (primaryId === options.locatedMessageId) row.tabIndex = -1
  }
  if (step.messageIds && step.messageIds.length > 1) {
    for (const extraId of step.messageIds.slice(0, -1)) {
      const anchor = document.createElement('span')
      anchor.className = 'sr-only'
      anchor.dataset.messageId = extraId
      if (extraId === options.locatedMessageId) anchor.tabIndex = -1
      row.append(anchor)
    }
  }

  if (step.status === 'running') {
    const spinner = document.createElement('span')
    spinner.className = 'step-spinner'
    spinner.setAttribute('aria-hidden', 'true')
    row.append(spinner)
  } else {
    const marker = document.createElement('span')
    marker.className = 'step-marker'
    marker.setAttribute('aria-hidden', 'true')
    marker.textContent = stepMarkerText(step.status)
    row.append(marker)
  }

  const label = document.createElement('span')
  label.className = 'step-label'
  label.textContent = step.label
  if (step.stage) {
    const stageBadge = document.createElement('span')
    stageBadge.className = 'step-stage-badge step-stage-' + step.stage.role
    const roleLabel = step.stage.role === 'architect'
      ? '架构师'
      : step.stage.role === 'architect_review'
        ? '终审'
        : '执笔人'
    stageBadge.textContent = `${roleLabel} · ${step.stage.modelLabel}`
    stageBadge.title = stageBadge.textContent
    row.append(stageBadge)
  }
  row.append(label)

  if (step.detail) {
    const fileTarget = options.onPreviewFile ? extractStepFileTarget(step) : null
    if (fileTarget && options.onPreviewFile) {
      const detail = document.createElement('button')
      detail.type = 'button'
      detail.className = 'step-detail step-file-link'
      detail.textContent = step.detail
      const range = formatLineRange(fileTarget.startLine, fileTarget.endLine)
      detail.title = `点击预览 ${fileTarget.path}${range ? ` (${range})` : ''}`
      const onPreview = options.onPreviewFile
      detail.addEventListener('click', () => onPreview(fileTarget))
      row.append(detail)
    } else {
      const detail = document.createElement('span')
      detail.className = 'step-detail'
      detail.textContent = step.detail
      detail.title = step.detail
      row.append(detail)
    }
  }

  if (options.awaitingApproval) {
    const badge = document.createElement('span')
    badge.className = 'step-badge-approval'
    badge.textContent = '等待审批'
    row.append(badge)
  } else if (step.note) {
    const note = document.createElement('span')
    note.className = 'step-note'
    note.textContent = step.note
    note.title = step.note
    row.append(note)
  }

  return row
}

function renderAssistantBodyContent(
  body: HTMLElement,
  text: string,
  rawSource: boolean,
  callbacks: Pick<RenderMessageCallbacks, 'onPreviewFile' | 'onOpenUrl' | 'onCopyText'>,
  preview = false,
): void {
  if (rawSource) {
    body.className = 'message-body message-source-mode'
    const pre = document.createElement('pre')
    pre.className = 'message-source'
    const code = document.createElement('code')
    code.textContent = text
    pre.append(code)
    body.replaceChildren(pre)
    return
  }

  body.className = 'message-body message-markdown'
  renderMarkdownInto(body, text, {
    detectFiles: !preview && Boolean(callbacks.onPreviewFile),
    onPreviewFile: preview ? undefined : callbacks.onPreviewFile,
    onOpenUrl: callbacks.onOpenUrl,
    onCopyText: callbacks.onCopyText,
  })
}

export function updateStreamingMarkdownBody(
  body: HTMLElement,
  text: string,
  callbacks: Pick<RenderMessageCallbacks, 'onOpenUrl' | 'onCopyText'>,
): void {
  renderAssistantBodyContent(body, text, false, callbacks, true)
}

export function renderChatBubble(
  message: { id?: string; role: 'user' | 'assistant'; text: string; collaboration?: ArchitectEditorTurnMetadata },
  callbacks: RenderMessageCallbacks,
  options: { preview?: boolean } = {},
): HTMLLIElement {
  const item = document.createElement('li')
  item.className = 'message message-' + message.role
  if (options.preview) item.classList.add('message-preview')
  if (message.id) {
    item.dataset.messageId = message.id
    if (message.id === callbacks.locatedMessageId) item.tabIndex = -1
  }

  const header = document.createElement('div')
  header.className = 'message-header'

  const author = document.createElement('strong')
  author.className = 'message-author'
  author.textContent = message.role === 'user' ? '你' : 'ggbot'
  header.append(author)

  if (message.role === 'assistant' && message.collaboration) {
    const collab = message.collaboration
    const badge = document.createElement('span')
    badge.className = 'message-collab-badge'
    const parts = [
      `架构师: ${collab.architectModelLabel}`,
      `执笔人: ${collab.editorModelLabel}`,
    ]
    if (collab.reviewAfterEdit) {
      parts.push(
        collab.reviewVerdict === 'max_rework_reached'
          ? '终审已达上限'
          : collab.reworkCount > 0
            ? '修订后通过'
            : '终审通过',
      )
    }
    badge.textContent = parts.join(' · ')
    badge.title = badge.textContent
    header.append(badge)
  }

  const isAssistant = message.role === 'assistant'
  let rawSource = isAssistant && !options.preview && Boolean(message.id && callbacks.isRawSource?.(message.id))

  const body = document.createElement(isAssistant ? 'div' : 'p')
  body.className = 'message-body'
  let sourceToggle: HTMLButtonElement | null = null

  if (options.preview) {
    const badge = document.createElement('span')
    badge.className = 'message-live-badge'
    badge.textContent = '生成中'
    header.append(badge)
  } else {
    if (isAssistant) {
      sourceToggle = document.createElement('button')
      sourceToggle.type = 'button'
      sourceToggle.className = 'message-action message-source-toggle'
      const syncSourceToggle = () => {
        if (!sourceToggle) return
        sourceToggle.textContent = rawSource ? '渲染' : '源码'
        sourceToggle.title = rawSource ? '切换回 Markdown 渲染视图' : '查看 Markdown 源码'
        sourceToggle.setAttribute('aria-pressed', String(rawSource))
        sourceToggle.classList.toggle('is-active', rawSource)
      }
      syncSourceToggle()
      const messageId = message.id
      sourceToggle.addEventListener('click', () => {
        rawSource = !rawSource
        if (messageId) callbacks.onToggleRawSource?.(messageId)
        syncSourceToggle()
        renderAssistantBodyContent(body, message.text, rawSource, callbacks, false)
      })

      const copyText = document.createElement('button')
      copyText.type = 'button'
      copyText.className = 'message-action message-copy-text'
      copyText.textContent = '复制消息文本'
      copyText.title = '复制 Markdown 原文'
      copyText.addEventListener('click', () => {
        const markCopied = (ok: boolean | void) => {
          if (ok === false) return
          copyText.textContent = '已复制'
          window.setTimeout(() => { copyText.textContent = '复制消息文本' }, 1500)
        }
        if (callbacks.onCopyText) {
          void Promise.resolve(callbacks.onCopyText(message.text, '消息文本')).then(markCopied, () => {})
        } else {
          void navigator.clipboard.writeText(message.text).then(() => markCopied(true), () => {})
        }
      })
      header.append(copyText)

      if (message.id && callbacks.getTurnReviewAction && callbacks.onTriggerTurnReview) {
        const reviewAction = callbacks.getTurnReviewAction(message.id)
        if (reviewAction) {
          const reviewBtn = document.createElement('button')
          reviewBtn.type = 'button'
          reviewBtn.className = 'message-action message-review-action'
          if (reviewAction.active) reviewBtn.classList.add('is-active')
          reviewBtn.textContent = reviewAction.label
          reviewBtn.title = reviewAction.title
          reviewBtn.disabled = Boolean(reviewAction.disabled)
          const messageId = message.id
          const onTrigger = callbacks.onTriggerTurnReview
          reviewBtn.addEventListener('click', () => onTrigger(messageId))
          header.append(reviewBtn)
        }
      }
    }

    if (message.id) {
      if (callbacks.onForkMessage) {
        const forkBtn = document.createElement('button')
        forkBtn.type = 'button'
        forkBtn.className = 'message-action message-fork-action'
        forkBtn.textContent = '从此处分叉'
        forkBtn.title = '保留到此消息为止的完整上下文并分叉出一条新分支会话'
        const messageId = message.id
        const onFork = callbacks.onForkMessage
        forkBtn.addEventListener('click', () => onFork(messageId))
        header.append(forkBtn)
      }
      const copy = document.createElement('button')
      copy.type = 'button'
      copy.className = 'message-action message-copy-id'
      copy.textContent = '复制消息 ID'
      copy.title = '复制消息 ID'
      const messageId = message.id
      copy.addEventListener('click', () => callbacks.onCopyId(messageId))
      header.append(copy)
    }
  }

  if (isAssistant) {
    renderAssistantBodyContent(body, message.text, rawSource, callbacks, Boolean(options.preview))
  } else if (options.preview || !callbacks.onPreviewFile) {
    body.textContent = message.text
  } else {
    const onPreview = callbacks.onPreviewFile
    const segments = tokenizeMessageWithFiles(message.text)
    if (!segments.some((segment) => segment.kind === 'file')) {
      body.textContent = message.text
    } else {
      const fragment = document.createDocumentFragment()
      for (const segment of segments) {
        if (segment.kind === 'text') {
          fragment.append(document.createTextNode(segment.text))
          continue
        }
        const link = document.createElement('button')
        link.type = 'button'
        link.className = segment.inlineCode ? 'inline-file-link inline-file-code' : 'inline-file-link'
        link.textContent = segment.label
        const range = formatLineRange(segment.target.startLine, segment.target.endLine)
        link.title = `预览 ${segment.target.path}${range ? ` (${range})` : ''}`
        link.addEventListener('click', () => onPreview(segment.target))
        fragment.append(link)
      }
      body.append(fragment)
    }
  }

  if (sourceToggle) {
    const bodyWrap = document.createElement('div')
    bodyWrap.className = 'message-body-wrap'
    bodyWrap.append(sourceToggle, body)
    item.append(header, bodyWrap)
  } else {
    item.append(header, body)
  }
  return item
}

export function renderConversationBlock(
  block: ConversationBlock,
  callbacks: RenderMessageCallbacks,
): HTMLLIElement {
  if (block.kind === 'message') {
    return renderChatBubble(block.message, callbacks)
  }

  if (block.kind === 'status') {
    const item = document.createElement('li')
    item.className = 'message-status'
    item.dataset.messageId = block.messageId
    if (block.messageId === callbacks.locatedMessageId) item.tabIndex = -1
    const pill = document.createElement('span')
    pill.textContent = block.text
    item.append(pill)
    return item
  }

  if (block.kind === 'agent_notice') {
    const item = document.createElement('li')
    item.className = 'message-notice'
    item.dataset.messageId = block.messageId
    if (block.messageId === callbacks.locatedMessageId) item.tabIndex = -1

    const details = document.createElement('details')
    details.className = 'agent-notice agent-notice-' + block.status
    const hasExpandedDetail = block.detail.trim() !== '' && block.detail.trim() !== block.preview.trim()

    if (!hasExpandedDetail) {
      const bar = document.createElement('div')
      bar.className = 'agent-notice-bar'
      const marker = document.createElement('span')
      marker.className = 'step-marker step-' + (block.status === 'completed' ? 'success' : block.status === 'cancelled' ? 'cancelled' : 'error')
      marker.setAttribute('aria-hidden', 'true')
      marker.textContent = block.status === 'completed' ? '✓' : block.status === 'cancelled' ? '⊘' : '✕'
      const label = document.createElement('span')
      label.className = 'agent-notice-label'
      label.textContent = block.label
      bar.append(marker, label)
      if (block.preview) {
        const preview = document.createElement('span')
        preview.className = 'agent-notice-preview'
        preview.textContent = block.preview
        bar.append(preview)
      }
      item.append(bar)
      return item
    }

    const summary = document.createElement('summary')
    summary.className = 'agent-notice-summary'
    summary.innerHTML = '<svg class="icon turn-trace-caret" aria-hidden="true"><use href="#icon-chevron"/></svg>'
    const marker = document.createElement('span')
    marker.className = 'step-marker step-' + (block.status === 'completed' ? 'success' : block.status === 'cancelled' ? 'cancelled' : 'error')
    marker.setAttribute('aria-hidden', 'true')
    marker.textContent = block.status === 'completed' ? '✓' : block.status === 'cancelled' ? '⊘' : '✕'
    const label = document.createElement('span')
    label.className = 'agent-notice-label'
    label.textContent = block.label
    summary.append(marker, label)
    if (block.preview) {
      const preview = document.createElement('span')
      preview.className = 'agent-notice-preview'
      preview.textContent = block.preview
      summary.append(preview)
    }
    const detail = document.createElement('p')
    detail.className = 'agent-notice-detail'
    detail.textContent = block.detail
    details.append(summary, detail)
    item.append(details)
    return item
  }

  const item = document.createElement('li')
  item.className = 'message-process'

  const details = document.createElement('details')
  details.className = 'turn-trace'
  const containsLocated = callbacks.locatedMessageId !== null
    && block.messageIds.includes(callbacks.locatedMessageId)
  if (containsLocated) details.open = true

  const summary = document.createElement('summary')
  summary.className = 'turn-trace-summary'
  summary.innerHTML = '<svg class="icon turn-trace-caret" aria-hidden="true"><use href="#icon-chevron"/></svg>'

  const title = document.createElement('span')
  title.className = 'turn-trace-title'
  title.textContent = `已执行 ${block.steps.length} 步`
  summary.append(title)

  if (block.summary) {
    const preview = document.createElement('span')
    preview.className = 'turn-trace-preview'
    preview.textContent = block.summary
    summary.append(preview)
  }

  if (block.issueCount > 0) {
    const issues = document.createElement('span')
    issues.className = 'turn-trace-issues'
    issues.textContent = `${block.issueCount} 项异常`
    summary.append(issues)
  } else if (!block.completed) {
    const incomplete = document.createElement('span')
    incomplete.className = 'turn-trace-incomplete'
    incomplete.textContent = '未生成回复'
    summary.append(incomplete)
  }

  const list = document.createElement('ol')
  list.className = 'turn-trace-steps'
  list.append(...block.steps.map((step) => createStepRow(step, {
    locatedMessageId: callbacks.locatedMessageId,
    onPreviewFile: callbacks.onPreviewFile,
  })))

  details.append(summary, list)
  item.append(details)
  return item
}

function streamHeaderTitle(
  live: TurnLiveState,
  runningSteps: readonly TurnStep[],
  stopping: boolean,
  hasApproval: boolean,
): string {
  if (stopping) return '正在停止本轮'
  if (hasApproval) return '等待工具审批'
  if (runningSteps.length > 0) return '正在执行步骤'
  switch (live.phase) {
    case 'preparing':
      return '正在准备环境'
    case 'reasoning':
      return '正在深度思考'
    case 'planning_tools':
      return '正在准备工具'
    case 'responding':
      return '正在生成回复'
    case 'architect_planning':
      return '架构师正在规划方案'
    case 'editor_implementing':
      return '执笔人正在实施修改'
    case 'architect_reviewing':
      return '架构师正在终审 Diff'
    case 'thinking':
    case 'executing_tools':
      return '正在分析处理'
  }
}

export function renderStreamPanel(options: StreamPanelOptions): HTMLLIElement {
  const item = document.createElement('li')
  item.className = 'stream-screen-item'
  item.dataset.streamScreen = 'true'
  updateStreamPanelContent(item, options)
  return item
}

export function updateStreamPanelContent(container: HTMLLIElement, options: StreamPanelOptions): void {
  const previousList = container.querySelector<HTMLElement>('.stream-completed-scroll')
  const shouldStickBottom = !previousList
    || previousList.scrollHeight - previousList.scrollTop - previousList.clientHeight <= 24
  const previousScrollTop = previousList?.scrollTop ?? 0

  const { live, stopping = false, awaitingApprovalCallIds } = options
  const completedSteps = live.steps.filter((step) => step.status !== 'running')
  const runningSteps = live.steps.filter((step) => step.status === 'running')
  const hasApproval = awaitingApprovalCallIds.size > 0

  const panel = document.createElement('section')
  panel.className = 'stream-panel'
  if (hasApproval) panel.classList.add('stream-panel-approval')
  if (stopping) panel.classList.add('stream-panel-stopping')
  panel.setAttribute('aria-label', '执行进度流式屏')
  panel.setAttribute('aria-live', 'polite')

  const header = document.createElement('header')
  header.className = 'stream-panel-header'

  const statusWrap = document.createElement('div')
  statusWrap.className = 'stream-panel-status'
  const pulse = document.createElement('span')
  pulse.className = 'stream-pulse'
  pulse.setAttribute('aria-hidden', 'true')
  const title = document.createElement('strong')
  title.className = 'stream-panel-title'
  title.textContent = streamHeaderTitle(live, runningSteps, stopping, hasApproval)
  statusWrap.append(pulse, title)

  const meta = document.createElement('span')
  meta.className = 'stream-panel-meta'
  const metaParts: string[] = []
  if (completedSteps.length > 0) metaParts.push(`已完成 ${completedSteps.length} 步`)
  if (runningSteps.length > 0) metaParts.push(`执行中 ${runningSteps.length} 项`)
  meta.textContent = metaParts.length ? metaParts.join(' · ') : '实时流式进度'
  header.append(statusWrap, meta)
  panel.append(header)

  let completedScroll: HTMLDivElement | null = null
  if (completedSteps.length > 0) {
    const completedSection = document.createElement('div')
    completedSection.className = 'stream-section stream-completed'

    const sectionLabel = document.createElement('div')
    sectionLabel.className = 'stream-section-label'
    sectionLabel.textContent = '已实现步骤'

    completedScroll = document.createElement('div')
    completedScroll.className = 'stream-completed-scroll'

    const list = document.createElement('ol')
    list.className = 'stream-step-list'
    list.append(...completedSteps.map((step) => createStepRow(step, {
      onPreviewFile: options.onPreviewFile,
    })))
    completedScroll.append(list)
    completedSection.append(sectionLabel, completedScroll)
    panel.append(completedSection)
  }

  const activeSection = document.createElement('div')
  activeSection.className = 'stream-section stream-active'

  const activeLabel = document.createElement('div')
  activeLabel.className = 'stream-section-label'
  activeLabel.textContent = '正在执行'

  const activeList = document.createElement('ol')
  activeList.className = 'stream-step-list'

  if (runningSteps.length > 0) {
    activeList.append(...runningSteps.map((step) => createStepRow(step, {
      awaitingApproval: awaitingApprovalCallIds.has(step.id),
      onPreviewFile: options.onPreviewFile,
    })))
  } else {
    const phaseRow = document.createElement('li')
    phaseRow.className = 'step-row step-running step-phase'
    const spinner = document.createElement('span')
    spinner.className = 'step-spinner'
    spinner.setAttribute('aria-hidden', 'true')
    const label = document.createElement('span')
    label.className = 'step-label'
    label.textContent = stopping
      ? '正在停止当前步骤…'
      : phaseLabel(live.phase, live.round, completedSteps.length > 0, live.phaseDetail)
    phaseRow.append(spinner, label)
    activeList.append(phaseRow)
  }

  activeSection.append(activeLabel, activeList)
  panel.append(activeSection)

  container.replaceChildren(panel)
  if (completedScroll) {
    completedScroll.scrollTop = shouldStickBottom ? completedScroll.scrollHeight : previousScrollTop
  }
}
