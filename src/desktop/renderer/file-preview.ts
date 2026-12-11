import { highlightCodeLines } from '../../shared/code-highlight.ts'
import {
  formatFileSize,
  formatLineRange,
  type FilePreviewContent,
  type FilePreviewTarget,
  type WorkspaceFilesScope,
} from '../../shared/file-preview.ts'
import {
  extractAddedLineNumbers,
  parseUnifiedDiff,
  relocateNodeTarget,
  type AnchorRelocationResult,
  type ReviewFileDiff,
  type ReviewRouteAnchor,
} from '../../shared/review-route.ts'

export interface FilePreviewWorkspaceContext extends WorkspaceFilesScope {
  effectivePath: string | null
}

export interface FilePreviewOpenOptions {
  anchor?: ReviewRouteAnchor
  diff?: ReviewFileDiff
  initialDiffMode?: boolean
  diffOnly?: boolean
  diffInfoLabel?: string
  smoothScroll?: boolean
  onRelocate?: (result: AnchorRelocationResult) => void
}

export type PreviewPaneTab = 'file' | 'page'

export interface FilePreviewController {
  setWorkspace(context: FilePreviewWorkspaceContext): void
  open(target: FilePreviewTarget, options?: FilePreviewOpenOptions): Promise<void>
  clearReviewOverlays(): void
  refresh(): Promise<void>
  refreshIfOpen(modifiedPath?: string): Promise<void>
  toggle(): void
  close(): void
  isOpen(): boolean
  getActiveTab(): PreviewPaneTab
  setTab(tab: PreviewPaneTab): void
  openFileTab(): void
  openPageTab(): void
  togglePageTab(): void
  getCurrentPath(): string | null
}

const widthStorageKey = 'ggbot.filePreviewWidth'
const wrapStorageKey = 'ggbot.filePreviewWrap'
const defaultPreviewWidth = 440
const minPreviewWidth = 280
const maxPreviewWidth = 920

function loadSavedWidth(): number {
  try {
    const raw = Number(localStorage.getItem(widthStorageKey))
    if (Number.isFinite(raw) && raw >= minPreviewWidth) return Math.min(raw, maxPreviewWidth)
  } catch {
    // Ignore storage read errors.
  }
  return defaultPreviewWidth
}

function loadSavedWrap(): boolean {
  try {
    return localStorage.getItem(wrapStorageKey) === 'true'
  } catch {
    return false
  }
}

function normalizeComparablePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function setupFilePreview(callbacks: {
  onActiveFileChange?(path: string | null): void
  onPaneStateChange?(state: { open: boolean; tab: PreviewPaneTab }): void
  onEscape?(): boolean
  onAnnounce?(text: string): void
}): FilePreviewController {
  const workspaceEl = document.querySelector<HTMLElement>('#workspace')!
  const toggleButton = document.querySelector<HTMLButtonElement>('#toggle-file-preview')!
  const toggleWebButton = document.querySelector<HTMLButtonElement>('#toggle-web-preview')!
  const pane = document.querySelector<HTMLElement>('#file-preview-pane')!
  const backdrop = document.querySelector<HTMLButtonElement>('#file-preview-backdrop')!
  const resizer = document.querySelector<HTMLElement>('#file-preview-resizer')!
  const fileTabBtn = document.querySelector<HTMLButtonElement>('#preview-tab-file')!
  const pageTabBtn = document.querySelector<HTMLButtonElement>('#preview-tab-page')!
  const fileTabPanel = document.querySelector<HTMLElement>('#preview-file-panel')!
  const pageTabPanel = document.querySelector<HTMLElement>('#preview-page-panel')!
  const reviewDockEl = document.querySelector<HTMLElement>('#review-guide-dock')!
  const nameEl = document.querySelector<HTMLElement>('#file-preview-name')!
  const pathEl = document.querySelector<HTMLElement>('#file-preview-path')!
  const wrapButton = document.querySelector<HTMLButtonElement>('#file-preview-wrap')!
  const copyPathButton = document.querySelector<HTMLButtonElement>('#file-preview-copy-path')!
  const copyContentButton = document.querySelector<HTMLButtonElement>('#file-preview-copy-content')!
  const refreshButton = document.querySelector<HTMLButtonElement>('#file-preview-refresh')!
  const closeButton = document.querySelector<HTMLButtonElement>('#file-preview-close')!
  const metaBar = document.querySelector<HTMLElement>('#file-preview-meta')!
  const infoEl = document.querySelector<HTMLElement>('#file-preview-info')!
  const diffToggleButton = document.querySelector<HTMLButtonElement>('#file-preview-diff-toggle')!
  const rangeButton = document.querySelector<HTMLButtonElement>('#file-preview-range')!
  const emptyView = document.querySelector<HTMLElement>('#file-preview-empty')!
  const loadingView = document.querySelector<HTMLElement>('#file-preview-loading')!
  const errorView = document.querySelector<HTMLElement>('#file-preview-error')!
  const errorText = document.querySelector<HTMLElement>('#file-preview-error-text')!
  const retryButton = document.querySelector<HTMLButtonElement>('#file-preview-retry')!
  const binaryView = document.querySelector<HTMLElement>('#file-preview-binary')!
  const binaryTitle = document.querySelector<HTMLElement>('#file-preview-binary-title')!
  const binaryReason = document.querySelector<HTMLElement>('#file-preview-binary-reason')!
  const binaryMeta = document.querySelector<HTMLElement>('#file-preview-binary-meta')!
  const imageView = document.querySelector<HTMLElement>('#file-preview-image-view')!
  const imageZoomButton = document.querySelector<HTMLButtonElement>('#file-preview-image-zoom')!
  const imageEl = document.querySelector<HTMLImageElement>('#file-preview-img')!
  const pdfView = document.querySelector<HTMLElement>('#file-preview-pdf-view')!
  const pdfMetaContainer = document.querySelector<HTMLElement>('#file-preview-pdf-meta')!
  const pdfFormsContainer = document.querySelector<HTMLElement>('#file-preview-pdf-forms')!
  const pdfPagesContainer = document.querySelector<HTMLElement>('#file-preview-pdf-pages')!
  const pdfTruncatedBanner = document.querySelector<HTMLElement>('#file-preview-pdf-truncated')!
  const codeView = document.querySelector<HTMLElement>('#file-preview-code-view')!
  const codeContainer = document.querySelector<HTMLElement>('#file-preview-code')!
  const truncatedBanner = document.querySelector<HTMLElement>('#file-preview-truncated')!
  const diffView = document.querySelector<HTMLElement>('#file-preview-diff-view')!
  const diffContainer = document.querySelector<HTMLElement>('#file-preview-diff')!

  const overlayQuery = window.matchMedia('(max-width: 1020px)')
  const sidebar = document.querySelector<HTMLElement>('#sidebar')!

  let context: FilePreviewWorkspaceContext = {
    sessionId: null,
    projectId: null,
    workspacePath: null,
    effectivePath: null,
  }
  let open = false
  let activeTab: PreviewPaneTab = 'file'
  let savedFileScroll = { codeTop: 0, codeLeft: 0, diffTop: 0, diffLeft: 0, dockTop: 0 }
  let loading = false
  let currentTarget: FilePreviewTarget | null = null
  let currentFile: FilePreviewContent | null = null
  let currentLines: string[] = []
  let currentAnchor: ReviewRouteAnchor | undefined
  let currentDiff: ReviewFileDiff | undefined
  let currentDiffOnly = false
  let currentDiffInfoLabel: string | undefined
  let currentOnRelocate: ((result: AnchorRelocationResult) => void) | undefined
  let diffMode = false
  let currentError: string | null = null
  let loadRevision = 0
  let preferredWidth = loadSavedWidth()
  let previewWidth = preferredWidth
  let wordWrap = loadSavedWrap()
  let imageActualSize = false
  let copyTimer: number | undefined

  function applyWidth(width: number, persist = false): void {
    const availableWidth = overlayQuery.matches
      ? window.innerWidth - 24
      : window.innerWidth - sidebar.offsetWidth - 360
    const limit = Math.max(minPreviewWidth, Math.min(maxPreviewWidth, availableWidth))
    previewWidth = Math.round(Math.max(minPreviewWidth, Math.min(limit, width)))
    workspaceEl.style.setProperty('--preview-width', previewWidth + 'px')
    resizer.setAttribute('aria-valuenow', String(previewWidth))
    resizer.setAttribute('aria-valuemin', String(minPreviewWidth))
    resizer.setAttribute('aria-valuemax', String(limit))
    if (persist) {
      preferredWidth = previewWidth
      try {
        localStorage.setItem(widthStorageKey, String(preferredWidth))
      } catch {
        // Ignore storage write errors.
      }
    }
  }

  function syncWrap(): void {
    codeContainer.classList.toggle('is-wrapped', wordWrap)
    wrapButton.setAttribute('aria-pressed', String(wordWrap))
    wrapButton.title = wordWrap ? '关闭自动换行' : '开启自动换行'
  }

  function captureFileScroll(): void {
    if (fileTabPanel.hidden) return
    savedFileScroll = {
      codeTop: codeView.scrollTop,
      codeLeft: codeView.scrollLeft,
      diffTop: diffView.scrollTop,
      diffLeft: diffView.scrollLeft,
      dockTop: reviewDockEl.scrollTop,
    }
  }

  function restoreFileScroll(): void {
    requestAnimationFrame(() => {
      if (fileTabPanel.hidden) return
      codeView.scrollTop = savedFileScroll.codeTop
      codeView.scrollLeft = savedFileScroll.codeLeft
      diffView.scrollTop = savedFileScroll.diffTop
      diffView.scrollLeft = savedFileScroll.diffLeft
      reviewDockEl.scrollTop = savedFileScroll.dockTop
    })
  }

  function syncOpenState(): void {
    const showPage = activeTab === 'page'
    const wasFileHidden = fileTabPanel.hidden
    if (showPage && !wasFileHidden) {
      captureFileScroll()
    }

    pane.hidden = !open
    workspaceEl.classList.toggle('preview-open', open)
    backdrop.hidden = !open || !overlayQuery.matches

    fileTabBtn.setAttribute('aria-selected', String(!showPage))
    pageTabBtn.setAttribute('aria-selected', String(showPage))
    fileTabBtn.tabIndex = showPage ? -1 : 0
    pageTabBtn.tabIndex = showPage ? 0 : -1
    fileTabPanel.hidden = showPage
    pageTabPanel.hidden = !showPage

    if (open && !showPage && wasFileHidden) {
      restoreFileScroll()
    }

    const fileActive = open && !showPage
    const pageActive = open && showPage
    toggleButton.setAttribute('aria-expanded', String(fileActive))
    toggleButton.classList.toggle('is-active', fileActive)
    toggleWebButton.setAttribute('aria-expanded', String(pageActive))
    toggleWebButton.classList.toggle('is-active', pageActive)

    callbacks.onPaneStateChange?.({ open, tab: activeTab })
  }

  function setTab(next: PreviewPaneTab): void {
    if (activeTab === next) return
    activeTab = next
    syncOpenState()
  }

  function openFileTab(): void {
    activeTab = 'file'
    open = true
    syncOpenState()
  }

  function openPageTab(): void {
    activeTab = 'page'
    open = true
    syncOpenState()
  }

  function togglePageTab(): void {
    if (!open) {
      openPageTab()
      return
    }
    if (activeTab !== 'page') {
      setTab('page')
      return
    }
    close()
  }

  function updateRangeBadge(): void {
    const start = currentTarget?.startLine
    const end = currentTarget?.endLine
    const label = formatLineRange(start, end)
    if (currentFile?.kind === 'text' && label) {
      rangeButton.textContent = label
      rangeButton.title = '定位到 ' + label
      rangeButton.hidden = false
    } else {
      rangeButton.hidden = true
      rangeButton.textContent = ''
    }
  }

  function resolveActiveRange(): { start?: number; end?: number } {
    if (!currentTarget) return {}
    if (currentTarget.startLine === undefined) return {}
    if (currentAnchor && currentLines.length > 0) {
      const relocated = relocateNodeTarget(currentLines, {
        target: {
          path: currentTarget.path,
          startLine: currentTarget.startLine,
          endLine: currentTarget.endLine ?? currentTarget.startLine,
        },
        anchor: currentAnchor,
      })
      currentTarget = {
        path: currentTarget.path,
        startLine: relocated.startLine,
        endLine: relocated.endLine,
      }
      currentOnRelocate?.(relocated)
      return { start: relocated.startLine, end: relocated.endLine }
    }
    return {
      start: currentTarget.startLine,
      end: currentTarget.endLine ?? currentTarget.startLine,
    }
  }

  function applyDiffGutterMarkers(): void {
    const addedLines = currentDiff?.diff ? extractAddedLineNumbers(currentDiff.diff) : null
    const markAll = currentDiff?.created === true && (!addedLines || addedLines.size === 0)
    for (const row of codeContainer.querySelectorAll<HTMLElement>('.code-line')) {
      const lineNum = Number(row.dataset.line)
      const isAdded = markAll || (addedLines !== null && addedLines.has(lineNum))
      row.classList.toggle('is-diff-added', isAdded)
    }
  }

  function renderDiffView(): void {
    diffContainer.replaceChildren()
    if (!currentDiff) return
    const parsed = currentDiff.diff
      ? parseUnifiedDiff(currentDiff.diff)
      : currentLines.map((line, index) => ({
          kind: 'add' as const,
          text: line,
          newLine: index + 1,
        }))

    if (!parsed.length) {
      const empty = document.createElement('p')
      empty.className = 'file-preview-empty-file'
      empty.textContent = '暂无可展示的代码变更内容。'
      diffContainer.append(empty)
      return
    }

    const start = currentTarget?.startLine
    const end = currentTarget?.endLine ?? start
    const fragment = document.createDocumentFragment()
    let firstMatch: HTMLElement | null = null

    for (const line of parsed) {
      if (line.kind === 'header') continue
      const row = document.createElement('div')
      row.className = 'diff-line diff-line-' + line.kind
      if (line.newLine !== undefined && start !== undefined && end !== undefined
        && line.newLine >= start && line.newLine <= end) {
        row.classList.add('is-highlighted')
        if (!firstMatch) firstMatch = row
      }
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
      text.textContent = line.text || ' '
      row.append(num, prefix, text)
      fragment.append(row)
    }

    diffContainer.append(fragment)
    if (firstMatch) {
      requestAnimationFrame(() => {
        firstMatch?.scrollIntoView({ block: 'center', inline: 'nearest' })
      })
    }
  }

  function syncDiffModeUi(): void {
    const isDiffOnly = !loading && currentDiffOnly && Boolean(currentDiff)
    if (isDiffOnly) {
      diffMode = true
      diffToggleButton.hidden = true
      codeView.hidden = true
      diffView.hidden = false
      renderDiffView()
      return
    }
    const hasDiff = currentFile?.kind === 'text' && Boolean(currentDiff && (currentDiff.diff || currentDiff.created))
    if (!hasDiff) diffMode = false
    diffToggleButton.hidden = !hasDiff
    diffToggleButton.setAttribute('aria-pressed', String(diffMode))
    diffToggleButton.classList.toggle('is-active', diffMode)
    diffToggleButton.textContent = diffMode ? '返回全文' : '变更对比'
    const isText = !loading && currentFile?.kind === 'text'
    codeView.hidden = !isText || diffMode
    diffView.hidden = !isText || !diffMode
    if (isText && diffMode) renderDiffView()
  }

  function applyLineHighlight(scrollIntoView: boolean, smooth = false): void {
    if (currentFile?.kind !== 'text') return
    const { start, end } = resolveActiveRange()
    let firstMatch: HTMLElement | null = null
    for (const row of codeContainer.querySelectorAll<HTMLElement>('.code-line')) {
      const lineNum = Number(row.dataset.line)
      const hit = start !== undefined && end !== undefined && lineNum >= start && lineNum <= end
      row.classList.toggle('is-highlighted', hit)
      if (hit && !firstMatch) firstMatch = row
    }
    applyDiffGutterMarkers()
    updateRangeBadge()
    syncDiffModeUi()
    if (scrollIntoView && !diffMode && firstMatch) {
      requestAnimationFrame(() => {
        firstMatch?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: smooth ? 'smooth' : 'auto' })
      })
    }
  }

  function renderCode(file: Extract<FilePreviewContent, { kind: 'text' }>): void {
    codeContainer.replaceChildren()
    if (file.totalLines === 0) {
      currentLines = []
      const empty = document.createElement('p')
      empty.className = 'file-preview-empty-file'
      empty.textContent = '此文件为空。'
      codeContainer.append(empty)
      truncatedBanner.hidden = true
      syncDiffModeUi()
      return
    }

    const lines = file.content.split('\n')
    currentLines = lines
    const highlighted = highlightCodeLines(lines, file.extension)
    const digits = Math.max(2, String(lines.length).length)
    codeContainer.style.setProperty('--gutter-digits', String(digits))

    const fragment = document.createDocumentFragment()
    for (let i = 0; i < lines.length; i++) {
      const lineNumber = i + 1
      const row = document.createElement('div')
      row.className = 'code-line'
      row.dataset.line = String(lineNumber)

      const num = document.createElement('button')
      num.type = 'button'
      num.className = 'code-line-num'
      num.tabIndex = -1
      num.textContent = String(lineNumber)
      num.setAttribute('aria-label', `第 ${lineNumber} 行`)
      num.addEventListener('click', (event) => {
        if (!currentTarget) return
        currentAnchor = undefined
        if (event.shiftKey && currentTarget.startLine !== undefined) {
          const a = Math.min(currentTarget.startLine, lineNumber)
          const b = Math.max(currentTarget.startLine, lineNumber)
          currentTarget = { path: currentTarget.path, startLine: a, endLine: b }
        } else {
          currentTarget = { path: currentTarget.path, startLine: lineNumber }
        }
        applyLineHighlight(false)
      })

      const text = document.createElement('span')
      text.className = 'code-line-text'
      const tokens = highlighted[i]
      if (!tokens.length) {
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

      row.append(num, text)
      fragment.append(row)
    }

    codeContainer.append(fragment)
    truncatedBanner.hidden = !file.truncated
    applyLineHighlight(true)
  }

  function updateImageZoom(): void {
    imageView.classList.toggle('is-actual-size', imageActualSize)
    imageZoomButton.textContent = imageActualSize ? '适应宽度' : '实际尺寸'
    imageZoomButton.setAttribute('aria-pressed', String(imageActualSize))
  }

  function renderPdf(file: Extract<FilePreviewContent, { kind: 'pdf' }>): void {
    pdfMetaContainer.replaceChildren()
    pdfFormsContainer.replaceChildren()
    pdfPagesContainer.replaceChildren()

    const metaEntries: [string, string][] = []
    if (file.metadata.title) metaEntries.push(['标题', file.metadata.title])
    if (file.metadata.author) metaEntries.push(['作者', file.metadata.author])
    if (file.metadata.subject) metaEntries.push(['主题', file.metadata.subject])
    if (file.metadata.keywords) metaEntries.push(['关键词', file.metadata.keywords])

    if (metaEntries.length > 0) {
      for (const [label, value] of metaEntries) {
        const chip = document.createElement('div')
        chip.className = 'file-preview-pdf-meta-item'
        const keyEl = document.createElement('span')
        keyEl.className = 'file-preview-pdf-meta-key'
        keyEl.textContent = label
        const valEl = document.createElement('span')
        valEl.className = 'file-preview-pdf-meta-val'
        valEl.textContent = value
        chip.append(keyEl, valEl)
        pdfMetaContainer.append(chip)
      }
      pdfMetaContainer.hidden = false
    } else {
      pdfMetaContainer.hidden = true
    }

    if (file.formFields && file.formFields.length > 0) {
      const heading = document.createElement('div')
      heading.className = 'file-preview-pdf-section-title'
      heading.textContent = `表单字段 (${file.formFields.length})`
      const list = document.createElement('ul')
      list.className = 'file-preview-pdf-form-list'
      for (const field of file.formFields) {
        const li = document.createElement('li')
        const nameSpan = document.createElement('code')
        nameSpan.textContent = field.name
        const metaSpan = document.createElement('span')
        metaSpan.className = 'file-preview-pdf-form-meta'
        const valueText = Array.isArray(field.value)
          ? field.value.join(', ')
          : typeof field.value === 'boolean'
            ? (field.value ? '已勾选' : '未勾选')
            : (field.value ?? '')
        metaSpan.textContent = valueText ? `${field.type} · ${valueText}` : field.type
        li.append(nameSpan, metaSpan)
        list.append(li)
      }
      pdfFormsContainer.append(heading, list)
      pdfFormsContainer.hidden = false
    } else {
      pdfFormsContainer.hidden = true
    }

    if (file.pages.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'file-preview-empty-file'
      empty.textContent = '此 PDF 文档暂无可显示的页面。'
      pdfPagesContainer.append(empty)
    } else {
      const fragment = document.createDocumentFragment()
      for (const page of file.pages) {
        const card = document.createElement('section')
        card.className = 'file-preview-pdf-page'

        const header = document.createElement('header')
        header.className = 'file-preview-pdf-page-header'
        const title = document.createElement('strong')
        title.textContent = `第 ${page.pageNumber} 页`
        const dims = document.createElement('span')
        dims.textContent = `${Math.round(page.width)} × ${Math.round(page.height)} pt${page.rotation ? ` · ${page.rotation}°` : ''}`
        header.append(title, dims)

        const body = document.createElement('pre')
        body.className = 'file-preview-pdf-page-text'
        if (page.text.trim()) {
          body.textContent = page.text
        } else {
          body.classList.add('is-empty')
          body.textContent = '（此页无提取出的文本内容，可能为纯图像或空白页）'
        }

        card.append(header, body)
        fragment.append(card)
      }
      pdfPagesContainer.append(fragment)
    }

    pdfTruncatedBanner.hidden = !file.truncated
  }

  function renderState(): void {
    const file = currentFile
    const hasTarget = currentTarget !== null
    const isText = file?.kind === 'text'
    const isPdf = file?.kind === 'pdf'

    nameEl.textContent = file?.name ?? (currentTarget ? currentTarget.path.split('/').at(-1) || currentTarget.path : '文件预览')
    pathEl.textContent = file?.path ?? currentTarget?.path ?? ''
    pathEl.title = pathEl.textContent

    wrapButton.hidden = !isText
    copyContentButton.hidden = !isText && !isPdf
    copyPathButton.disabled = !hasTarget
    refreshButton.disabled = !hasTarget || loading

    const isDiffOnly = !loading && currentDiffOnly && Boolean(currentDiff)
    emptyView.hidden = hasTarget || loading
    loadingView.hidden = !loading
    errorView.hidden = loading || !currentError
    binaryView.hidden = loading || file?.kind !== 'binary'
    imageView.hidden = loading || file?.kind !== 'image'
    pdfView.hidden = loading || file?.kind !== 'pdf'
    codeView.hidden = loading || isDiffOnly || file?.kind !== 'text' || diffMode
    diffView.hidden = loading || (!isDiffOnly && (file?.kind !== 'text' || !diffMode))
    metaBar.hidden = loading || (!file && !isDiffOnly)

    if (currentError) {
      errorText.textContent = currentError
    }

    if (isDiffOnly) {
      infoEl.textContent = currentDiffInfoLabel ?? 'Git 变更对比'
      rangeButton.hidden = true
      syncDiffModeUi()
    } else if (!loading && file) {
      const extBadge = file.extension ? file.extension.toUpperCase() : ''
      if (file.kind === 'text') {
        infoEl.textContent = [
          formatFileSize(file.size),
          `${file.totalLines} 行`,
          extBadge,
        ].filter(Boolean).join(' · ')
        updateRangeBadge()
        syncDiffModeUi()
      } else if (file.kind === 'image') {
        infoEl.textContent = [
          formatFileSize(file.size),
          extBadge,
        ].filter(Boolean).join(' · ')
        rangeButton.hidden = true
        diffToggleButton.hidden = true
      } else if (file.kind === 'pdf') {
        infoEl.textContent = [
          formatFileSize(file.size),
          `${file.pageCount} 页`,
          extBadge || 'PDF',
        ].filter(Boolean).join(' · ')
        rangeButton.hidden = true
        diffToggleButton.hidden = true
      } else {
        infoEl.textContent = [formatFileSize(file.size), extBadge].filter(Boolean).join(' · ')
        rangeButton.hidden = true
        diffToggleButton.hidden = true
        binaryTitle.textContent = file.name
        binaryReason.textContent = file.reason
        binaryMeta.textContent = `${file.path} · ${formatFileSize(file.size)}`
      }
    }

    syncOpenState()
  }

  async function fetchFile(target: FilePreviewTarget, options: { preserveScroll?: boolean } = {}): Promise<void> {
    const revision = ++loadRevision
    const previousScrollTop = options.preserveScroll ? codeView.scrollTop : null
    currentTarget = { ...target }
    loading = true
    currentError = null
    if (!options.preserveScroll) {
      currentFile = null
      imageActualSize = false
      updateImageZoom()
    }
    activeTab = 'file'
    open = true
    renderState()

    if (!context.effectivePath) {
      if (revision !== loadRevision) return
      loading = false
      currentFile = null
      currentError = '当前会话未绑定工作区目录，无法预览文件。'
      callbacks.onActiveFileChange?.(null)
      renderState()
      return
    }

    try {
      const result = await window.ggbot.readWorkspaceFile({
        sessionId: context.sessionId,
        projectId: context.projectId,
        workspacePath: context.workspacePath,
        filePath: target.path,
      })
      if (revision !== loadRevision) return
      loading = false
      if (result.error || !result.file) {
        if (currentDiff?.diff) {
          currentFile = null
          currentDiffOnly = true
          currentError = null
          diffMode = true
          callbacks.onActiveFileChange?.(target.path)
          renderState()
          return
        }
        currentFile = null
        currentError = result.error ?? '无法读取该文件。'
        callbacks.onActiveFileChange?.(null)
        renderState()
        return
      }

      currentFile = result.file
      currentTarget = {
        ...target,
        path: result.file.path,
      }
      currentError = null
      callbacks.onActiveFileChange?.(result.file.path)
      renderState()

      if (result.file.kind === 'text') {
        renderCode(result.file)
        if (previousScrollTop !== null && target.startLine === undefined) {
          codeView.scrollTop = previousScrollTop
        }
      } else if (result.file.kind === 'pdf') {
        renderPdf(result.file)
      } else if (result.file.kind === 'image') {
        const imgFile = result.file
        imageEl.alt = imgFile.name
        imageEl.onload = () => {
          if (currentFile !== imgFile) return
          const dims = imageEl.naturalWidth && imageEl.naturalHeight
            ? `${imageEl.naturalWidth} × ${imageEl.naturalHeight}`
            : ''
          infoEl.textContent = [
            dims,
            formatFileSize(imgFile.size),
            imgFile.extension ? imgFile.extension.toUpperCase() : '',
          ].filter(Boolean).join(' · ')
        }
        imageEl.src = imgFile.dataUrl
      }
    } catch {
      if (revision !== loadRevision) return
      loading = false
      currentFile = null
      currentError = '读取文件失败，请重试。'
      callbacks.onActiveFileChange?.(null)
      renderState()
    }
  }

  async function copyWithFeedback(button: HTMLButtonElement, text: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      button.classList.add('is-copied')
      callbacks.onAnnounce?.(`已复制${label}`)
      window.clearTimeout(copyTimer)
      copyTimer = window.setTimeout(() => {
        copyPathButton.classList.remove('is-copied')
        copyContentButton.classList.remove('is-copied')
      }, 1400)
    } catch {
      callbacks.onAnnounce?.(`无法复制${label}`)
    }
  }

  function close(): void {
    if (!open) return
    open = false
    syncOpenState()
  }

  // Pointer & keyboard drag-to-resize on left edge of preview pane
  resizer.addEventListener('pointerdown', (event) => {
    if (overlayQuery.matches || event.button !== 0) return
    event.preventDefault()
    resizer.setPointerCapture(event.pointerId)
    resizer.classList.add('is-dragging')
    document.body.classList.add('is-resizing-preview')
    const startX = event.clientX
    const startWidth = previewWidth

    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX
      applyWidth(startWidth + delta)
    }
    const onEnd = () => {
      resizer.removeEventListener('pointermove', onMove)
      resizer.removeEventListener('pointerup', onEnd)
      resizer.removeEventListener('pointercancel', onEnd)
      resizer.classList.remove('is-dragging')
      document.body.classList.remove('is-resizing-preview')
      applyWidth(previewWidth, true)
    }
    resizer.addEventListener('pointermove', onMove)
    resizer.addEventListener('pointerup', onEnd)
    resizer.addEventListener('pointercancel', onEnd)
  })

  resizer.addEventListener('dblclick', () => {
    applyWidth(defaultPreviewWidth, true)
  })

  resizer.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      applyWidth(previewWidth + 24, true)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      applyWidth(previewWidth - 24, true)
    }
  })

  window.addEventListener('resize', () => {
    applyWidth(preferredWidth)
    syncOpenState()
  })
  new ResizeObserver(() => applyWidth(preferredWidth)).observe(sidebar)
  overlayQuery.addEventListener('change', syncOpenState)

  toggleButton.addEventListener('click', () => {
    if (!open) {
      openFileTab()
      return
    }
    if (activeTab !== 'file') {
      setTab('file')
      return
    }
    close()
  })
  toggleWebButton.addEventListener('click', togglePageTab)
  fileTabBtn.addEventListener('click', () => setTab('file'))
  pageTabBtn.addEventListener('click', () => setTab('page'))

  for (const [tab, other, nextTab] of [
    [fileTabBtn, pageTabBtn, 'page'],
    [pageTabBtn, fileTabBtn, 'file'],
  ] as const) {
    tab.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      setTab(nextTab)
      other.focus()
    })
  }

  closeButton.addEventListener('click', close)
  backdrop.addEventListener('click', close)

  wrapButton.addEventListener('click', () => {
    wordWrap = !wordWrap
    try {
      localStorage.setItem(wrapStorageKey, String(wordWrap))
    } catch {
      // Ignore storage write errors.
    }
    syncWrap()
  })

  copyPathButton.addEventListener('click', () => {
    const value = currentFile?.path ?? currentTarget?.path
    if (value) void copyWithFeedback(copyPathButton, value, '文件路径')
  })

  copyContentButton.addEventListener('click', () => {
    if (currentFile?.kind === 'text') {
      void copyWithFeedback(copyContentButton, currentFile.content, '文件内容')
    } else if (currentFile?.kind === 'pdf') {
      const text = currentFile.pages
        .map((page) => `--- 第 ${page.pageNumber} 页 ---\n${page.text}`)
        .join('\n\n')
      void copyWithFeedback(copyContentButton, text, 'PDF 文本内容')
    }
  })

  refreshButton.addEventListener('click', () => {
    if (currentTarget && !loading) {
      void fetchFile(currentTarget, { preserveScroll: true })
    }
  })

  retryButton.addEventListener('click', () => {
    if (currentTarget && !loading) {
      void fetchFile(currentTarget)
    }
  })

  diffToggleButton.addEventListener('click', () => {
    if (!currentDiff) return
    diffMode = !diffMode
    syncDiffModeUi()
  })

  rangeButton.addEventListener('click', () => {
    applyLineHighlight(true, true)
  })

  imageZoomButton.addEventListener('click', () => {
    imageActualSize = !imageActualSize
    updateImageZoom()
  })

  pane.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && open) {
      if (callbacks.onEscape?.()) {
        event.preventDefault()
        return
      }
      event.preventDefault()
      close()
      ;(activeTab === 'page' ? toggleWebButton : toggleButton).focus()
    }
  })

  applyWidth(previewWidth)
  syncWrap()
  updateImageZoom()
  renderState()

  return {
    setWorkspace(nextContext: FilePreviewWorkspaceContext): void {
      const sameWorkspace = context.effectivePath === nextContext.effectivePath
      context = nextContext
      if (!sameWorkspace) {
        loadRevision++
        loading = false
        currentTarget = null
        currentFile = null
        currentLines = []
        currentAnchor = undefined
        currentDiff = undefined
        currentDiffOnly = false
        currentDiffInfoLabel = undefined
        currentOnRelocate = undefined
        diffMode = false
        currentError = null
        imageEl.removeAttribute('src')
        pdfMetaContainer.replaceChildren()
        pdfFormsContainer.replaceChildren()
        pdfPagesContainer.replaceChildren()
        codeContainer.replaceChildren()
        diffContainer.replaceChildren()
        if (activeTab === 'file') {
          open = false
        }
        callbacks.onActiveFileChange?.(null)
        renderState()
      }
    },
    async open(target: FilePreviewTarget, options?: FilePreviewOpenOptions): Promise<void> {
      const normalizedTarget = normalizeComparablePath(target.path)
      const wantDiffOnly = Boolean(options?.diffOnly && options?.diff)
      const sameLoadedFile = !wantDiffOnly
        && !currentDiffOnly
        && currentFile !== null
        && !loading
        && !currentError
        && normalizeComparablePath(currentFile.path) === normalizedTarget

      currentAnchor = options?.anchor
      currentDiff = options?.diff
      currentDiffOnly = wantDiffOnly
      currentDiffInfoLabel = options?.diffInfoLabel
      currentOnRelocate = options?.onRelocate
      if (!currentDiff) {
        diffMode = false
      } else if (options?.initialDiffMode || wantDiffOnly) {
        diffMode = true
      }

      if (wantDiffOnly) {
        loadRevision++
        loading = false
        currentFile = null
        currentLines = []
        currentError = null
        currentTarget = { ...target }
        activeTab = 'file'
        open = true
        callbacks.onActiveFileChange?.(target.path)
        renderState()
        return
      }

      if (sameLoadedFile) {
        currentTarget = {
          path: currentFile!.path,
          ...(target.startLine !== undefined ? { startLine: target.startLine } : {}),
          ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
        }
        activeTab = 'file'
        open = true
        syncOpenState()
        callbacks.onActiveFileChange?.(currentFile!.path)
        if (currentFile!.kind === 'text') {
          applyLineHighlight(true, options?.smoothScroll === true)
        }
        return
      }

      await fetchFile(target)
    },
    clearReviewOverlays(): void {
      currentAnchor = undefined
      currentDiff = undefined
      currentDiffOnly = false
      currentDiffInfoLabel = undefined
      currentOnRelocate = undefined
      diffMode = false
      applyDiffGutterMarkers()
      syncDiffModeUi()
    },
    async refresh(): Promise<void> {
      if (!currentTarget || loading) return
      await fetchFile(currentTarget, { preserveScroll: true })
    },
    async refreshIfOpen(modifiedPath?: string): Promise<void> {
      if (!open || !currentTarget || loading) return
      if (modifiedPath) {
        const a = normalizeComparablePath(currentFile?.path ?? currentTarget.path)
        const b = normalizeComparablePath(modifiedPath)
        if (a !== b) return
      }
      await fetchFile(currentTarget, { preserveScroll: true })
    },
    toggle(): void {
      open = !open
      syncOpenState()
    },
    close,
    isOpen(): boolean {
      return open
    },
    getActiveTab(): PreviewPaneTab {
      return activeTab
    },
    setTab,
    openFileTab,
    openPageTab,
    togglePageTab,
    getCurrentPath(): string | null {
      return currentFile?.path ?? currentTarget?.path ?? null
    },
  }
}
