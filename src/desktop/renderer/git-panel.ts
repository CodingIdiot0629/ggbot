import type { FilePreviewTarget, WorkspaceFilesScope } from '../../shared/file-preview.ts'
import {
  gitChangeBadgeLabel,
  gitChangeKindTitle,
  type GitActionResult,
  type GitFileChange,
  type GitFileDiffResult,
  type GitFileSection,
  type GitRepoStatus,
} from '../../shared/git.ts'

export interface GitPanelWorkspaceContext extends WorkspaceFilesScope {
  effectivePath: string | null
  label: string
}

export interface GitPanelController {
  setWorkspace(context: GitPanelWorkspaceContext): void
  setActive(active: boolean): void
  isGitTabActive(): boolean
  refresh(options?: { silent?: boolean }): Promise<void>
  scheduleRefresh(): void
  getTotalChanges(): number
}

interface SectionConfig {
  section: GitFileSection
  title: string
  items: GitFileChange[]
}

function splitFilePath(displayPath: string): { name: string; dir: string } {
  const idx = displayPath.lastIndexOf('/')
  if (idx < 0) return { name: displayPath, dir: '' }
  return { name: displayPath.slice(idx + 1), dir: displayPath.slice(0, idx) }
}

function sectionDiffLabel(section: GitFileSection, deleted: boolean): string {
  if (deleted) return section === 'staged' ? '已暂存 · 已删除' : '未暂存 · 已删除'
  switch (section) {
    case 'staged': return '已暂存变更'
    case 'unstaged': return '未暂存变更'
    case 'untracked': return '未跟踪新文件'
    case 'conflicted': return '冲突文件差异'
  }
}

export function setupGitPanel(callbacks: {
  onBindWorkspace(): void
  onOpenDiff(target: FilePreviewTarget, options: {
    diff: string
    created: boolean
    deleted: boolean
    binary: boolean
    diffOnly: boolean
    diffInfoLabel: string
  }): void
  onTriggerReview(): void
  onRepoMutated(kind: 'init' | 'stage' | 'unstage' | 'discard' | 'commit' | 'branch'): void
  onAnnounce?(text: string): void
}): GitPanelController {
  const gitBadge = document.querySelector<HTMLSpanElement>('#sidebar-git-badge')!
  const workspaceLabel = document.querySelector<HTMLElement>('#git-workspace-label')!
  const reviewButton = document.querySelector<HTMLButtonElement>('#git-review-btn')!
  const refreshButton = document.querySelector<HTMLButtonElement>('#git-refresh')!
  const emptyState = document.querySelector<HTMLElement>('#git-empty-state')!
  const emptyMessage = document.querySelector<HTMLParagraphElement>('#git-empty-message')!
  const initCommitWrap = document.querySelector<HTMLLabelElement>('#git-init-commit-wrap')!
  const initWithCommitCheckbox = document.querySelector<HTMLInputElement>('#git-init-with-commit')!
  const bindWorkspaceButton = document.querySelector<HTMLButtonElement>('#git-bind-workspace')!
  const initRepoButton = document.querySelector<HTMLButtonElement>('#git-init-repo')!
  const retryButton = document.querySelector<HTMLButtonElement>('#git-retry')!
  const loadingStatus = document.querySelector<HTMLParagraphElement>('#git-loading-status')!
  const readyPane = document.querySelector<HTMLElement>('#git-ready-pane')!
  const branchTrigger = document.querySelector<HTMLButtonElement>('#git-branch-trigger')!
  const branchNameEl = document.querySelector<HTMLSpanElement>('#git-branch-name')!
  const headHashEl = document.querySelector<HTMLSpanElement>('#git-head-hash')!
  const branchPanel = document.querySelector<HTMLElement>('#git-branch-panel')!
  const branchCreateForm = document.querySelector<HTMLFormElement>('#git-branch-create-form')!
  const branchCreateInput = document.querySelector<HTMLInputElement>('#git-branch-create-input')!
  const branchCreateSubmit = document.querySelector<HTMLButtonElement>('#git-branch-create-submit')!
  const branchListEl = document.querySelector<HTMLUListElement>('#git-branch-list')!
  const noticeEl = document.querySelector<HTMLParagraphElement>('#git-notice')!
  const commitForm = document.querySelector<HTMLFormElement>('#git-commit-form')!
  const commitInput = document.querySelector<HTMLTextAreaElement>('#git-commit-message')!
  const commitSubmit = document.querySelector<HTMLButtonElement>('#git-commit-submit')!
  const feedbackEl = document.querySelector<HTMLParagraphElement>('#git-feedback')!
  const cleanStateEl = document.querySelector<HTMLParagraphElement>('#git-clean-state')!
  const sectionsEl = document.querySelector<HTMLElement>('#git-sections')!
  const commitsDetails = document.querySelector<HTMLDetailsElement>('#git-commits-details')!
  const commitsListEl = document.querySelector<HTMLUListElement>('#git-commits-list')!

  let context: GitPanelWorkspaceContext = {
    sessionId: null,
    projectId: null,
    workspacePath: null,
    effectivePath: null,
    label: '未绑定工作区',
  }
  let active = false
  let loading = false
  let busy = false
  let loaded = false
  let status: GitRepoStatus | null = null
  let branchPanelOpen = false
  let selectedKey: string | null = null
  let pendingDiscardKey: string | null = null
  let discardConfirmTimer: number | undefined
  let feedbackTimer: number | undefined
  let debounceRefreshTimer: number | undefined
  let revision = 0

  function scopePayload(): WorkspaceFilesScope {
    return {
      sessionId: context.sessionId,
      projectId: context.projectId,
      workspacePath: context.workspacePath,
    }
  }

  function clearPendingDiscard(): void {
    window.clearTimeout(discardConfirmTimer)
    discardConfirmTimer = undefined
    pendingDiscardKey = null
  }

  function setFeedback(text: string | null, kind: 'ok' | 'error' = 'ok'): void {
    window.clearTimeout(feedbackTimer)
    feedbackTimer = undefined
    if (!text) {
      feedbackEl.hidden = true
      feedbackEl.textContent = ''
      feedbackEl.classList.remove('is-error', 'is-ok')
      return
    }
    feedbackEl.textContent = text
    feedbackEl.classList.toggle('is-error', kind === 'error')
    feedbackEl.classList.toggle('is-ok', kind === 'ok')
    feedbackEl.hidden = false
    if (kind === 'ok') {
      feedbackTimer = window.setTimeout(() => {
        feedbackEl.hidden = true
        feedbackEl.textContent = ''
        feedbackEl.classList.remove('is-ok')
      }, 3600)
    }
  }

  function setBranchPanelOpen(open: boolean): void {
    branchPanelOpen = open
    branchPanel.hidden = !open
    branchTrigger.setAttribute('aria-expanded', String(open))
    branchTrigger.classList.toggle('is-open', open)
    if (!open) {
      branchCreateInput.value = ''
    }
  }

  function syncBadge(): void {
    const count = status?.state === 'ready' ? status.totalChanges : 0
    if (count > 0) {
      gitBadge.textContent = count > 99 ? '99+' : String(count)
      gitBadge.hidden = false
      gitBadge.classList.toggle('has-conflict', (status?.conflicted.length ?? 0) > 0)
    } else {
      gitBadge.textContent = ''
      gitBadge.hidden = true
      gitBadge.classList.remove('has-conflict')
    }
  }

  function syncCommitButton(): void {
    if (!status || status.state !== 'ready') {
      commitSubmit.disabled = true
      commitSubmit.textContent = '提交'
      return
    }
    const hasMessage = commitInput.value.trim().length > 0
    const hasConflict = status.conflicted.length > 0
    const stagedCount = status.staged.length
    const totalCount = status.totalChanges

    if (hasConflict) {
      commitSubmit.textContent = '请先解决冲突'
      commitSubmit.disabled = true
    } else if (stagedCount > 0) {
      commitSubmit.textContent = `提交已暂存 (${stagedCount})`
      commitSubmit.disabled = busy || !hasMessage
    } else if (totalCount > 0) {
      commitSubmit.textContent = `暂存并提交 (${totalCount})`
      commitSubmit.disabled = busy || !hasMessage
    } else {
      commitSubmit.textContent = '暂无可提交改动'
      commitSubmit.disabled = true
    }
  }

  function renderBranches(current: GitRepoStatus): void {
    const displayBranch = current.detached
      ? `HEAD (${current.headShortHash ?? 'detached'})`
      : current.branch ?? (current.hasHead ? 'HEAD' : '未初始化分支')
    branchNameEl.textContent = displayBranch
    branchNameEl.title = current.headSubject ? `${displayBranch} · ${current.headSubject}` : displayBranch

    if (current.headShortHash && !current.detached) {
      headHashEl.textContent = current.headShortHash
      headHashEl.title = current.headSubject ?? current.headShortHash
      headHashEl.hidden = false
    } else {
      headHashEl.textContent = ''
      headHashEl.hidden = true
    }

    branchTrigger.disabled = busy
    branchCreateInput.disabled = busy
    branchCreateSubmit.disabled = busy

    branchListEl.replaceChildren()
    if (current.branches.length === 0) {
      const empty = document.createElement('li')
      empty.className = 'git-branch-empty'
      empty.textContent = current.hasHead ? '暂无其他本地分支' : '首次提交后将显示本地分支'
      branchListEl.append(empty)
      return
    }

    const fragment = document.createDocumentFragment()
    for (const branch of current.branches) {
      const li = document.createElement('li')
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'git-branch-option'
      if (branch.current) {
        btn.classList.add('is-current')
        btn.setAttribute('aria-current', 'true')
      }
      btn.disabled = busy || branch.current
      btn.title = branch.current ? `当前分支：${branch.name}` : `切换到分支 ${branch.name}`

      const nameSpan = document.createElement('span')
      nameSpan.className = 'git-branch-option-name'
      nameSpan.textContent = branch.name
      btn.append(nameSpan)

      if (branch.current) {
        const tag = document.createElement('span')
        tag.className = 'git-branch-current-tag'
        tag.textContent = '当前'
        btn.append(tag)
      }

      btn.addEventListener('click', () => {
        if (branch.current || busy) return
        void runAction(
          () => window.ggbot.gitSwitchBranch({ ...scopePayload(), branch: branch.name, create: false }),
          'branch',
          () => setBranchPanelOpen(false),
        )
      })
      li.append(btn)
      fragment.append(li)
    }
    branchListEl.append(fragment)
  }

  function createRowActionButton(options: {
    iconId?: string
    label?: string
    title: string
    className?: string
    onClick: () => void
  }): HTMLButtonElement {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `git-row-action ${options.className ?? ''}`.trim()
    btn.title = options.title
    btn.setAttribute('aria-label', options.title)
    btn.disabled = busy
    if (options.iconId) {
      btn.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#${options.iconId}"/></svg>`
    } else if (options.label) {
      btn.textContent = options.label
    }
    btn.addEventListener('click', (event) => {
      event.stopPropagation()
      options.onClick()
    })
    return btn
  }

  async function openChangeDiff(change: GitFileChange): Promise<void> {
    const key = `${change.section}:${change.repoPath}`
    selectedKey = key
    render()

    const currentRevision = revision
    let result: GitFileDiffResult
    try {
      result = await window.ggbot.gitGetFileDiff({
        ...scopePayload(),
        repoPath: change.repoPath,
        section: change.section,
      })
    } catch {
      if (currentRevision !== revision) return
      setFeedback('读取文件差异失败，请重试。', 'error')
      return
    }
    if (currentRevision !== revision) return
    if (result.error) {
      setFeedback(result.error, 'error')
      return
    }

    const deleted = result.deleted || change.kind === 'deleted'
    const canOpenWorkspaceFile = change.workspacePath !== null && change.workspacePath !== '' && !deleted
    if (result.binary && !canOpenWorkspaceFile) {
      setFeedback('二进制文件或已删除二进制文件暂不支持文本差异对比。', 'error')
      return
    }

    callbacks.onOpenDiff(
      { path: change.workspacePath ?? change.displayPath },
      {
        diff: result.diff,
        created: result.created || change.kind === 'added' || change.kind === 'untracked',
        deleted,
        binary: result.binary,
        diffOnly: !canOpenWorkspaceFile,
        diffInfoLabel: sectionDiffLabel(change.section, deleted),
      },
    )
  }

  function renderSections(current: GitRepoStatus): void {
    sectionsEl.replaceChildren()
    const allGroups: SectionConfig[] = [
      { section: 'conflicted', title: '合并冲突', items: current.conflicted },
      { section: 'staged', title: '已暂存', items: current.staged },
      { section: 'unstaged', title: '未暂存更改', items: current.unstaged },
      { section: 'untracked', title: '未跟踪文件', items: current.untracked },
    ]
    const groups = allGroups.filter((group) => group.items.length > 0)

    cleanStateEl.hidden = groups.length > 0

    const fragment = document.createDocumentFragment()
    for (const group of groups) {
      const sectionEl = document.createElement('section')
      sectionEl.className = `git-section git-section-${group.section}`

      const header = document.createElement('div')
      header.className = 'git-section-header'

      const heading = document.createElement('h3')
      heading.className = 'git-section-title'
      heading.textContent = group.title

      const countBadge = document.createElement('span')
      countBadge.className = 'git-section-count'
      countBadge.textContent = String(group.items.length)

      const titleWrap = document.createElement('div')
      titleWrap.className = 'git-section-title-wrap'
      titleWrap.append(heading, countBadge)
      header.append(titleWrap)

      const headerActions = document.createElement('div')
      headerActions.className = 'git-section-actions'
      if (group.section === 'staged') {
        headerActions.append(createRowActionButton({
          iconId: 'icon-minus',
          title: '全部取消暂存',
          onClick: () => {
            void runAction(() => window.ggbot.gitUnstage(scopePayload()), 'unstage')
          },
        }))
      } else if (group.section === 'unstaged' || group.section === 'untracked') {
        const paths = group.items.map((item) => item.repoPath)
        headerActions.append(createRowActionButton({
          iconId: 'icon-plus',
          title: group.section === 'untracked' ? '暂存全部未跟踪文件' : '暂存全部未暂存更改',
          onClick: () => {
            void runAction(() => window.ggbot.gitStage({ ...scopePayload(), paths }), 'stage')
          },
        }))
      }
      header.append(headerActions)
      sectionEl.append(header)

      const list = document.createElement('ul')
      list.className = 'git-file-list'
      for (const item of group.items) {
        const key = `${item.section}:${item.repoPath}`
        const li = document.createElement('li')
        li.className = 'git-file-item'

        const row = document.createElement('div')
        row.className = 'git-file-row'
        if (selectedKey === key) row.classList.add('is-selected')

        const mainBtn = document.createElement('button')
        mainBtn.type = 'button'
        mainBtn.className = 'git-file-open'
        mainBtn.title = `${item.displayPath}（${gitChangeKindTitle(item.kind)}）`

        const badge = document.createElement('span')
        badge.className = `git-status-badge git-kind-${item.kind}`
        badge.textContent = gitChangeBadgeLabel(item.kind)
        badge.setAttribute('aria-label', gitChangeKindTitle(item.kind))

        const { name, dir } = splitFilePath(item.displayPath)
        const pathWrap = document.createElement('span')
        pathWrap.className = 'git-file-path-wrap'

        const nameEl = document.createElement('span')
        nameEl.className = 'git-file-name'
        nameEl.textContent = name
        pathWrap.append(nameEl)

        if (dir) {
          const dirEl = document.createElement('span')
          dirEl.className = 'git-file-dir'
          dirEl.textContent = dir
          pathWrap.append(dirEl)
        }

        mainBtn.append(badge, pathWrap)
        mainBtn.addEventListener('click', () => {
          void openChangeDiff(item)
        })

        const actions = document.createElement('div')
        actions.className = 'git-file-actions'

        if (item.section === 'staged') {
          actions.append(createRowActionButton({
            iconId: 'icon-minus',
            title: `取消暂存 ${name}`,
            onClick: () => {
              void runAction(
                () => window.ggbot.gitUnstage({ ...scopePayload(), paths: [item.repoPath] }),
                'unstage',
              )
            },
          }))
        } else if (item.section === 'unstaged' || item.section === 'untracked') {
          const isConfirming = pendingDiscardKey === key
          const isUntracked = item.section === 'untracked'
          actions.append(createRowActionButton({
            ...(isConfirming ? { label: '确认?' } : { iconId: isUntracked ? 'icon-close' : 'icon-undo' }),
            title: isConfirming
              ? (isUntracked ? `再次点击确认删除 ${name}` : `再次点击确认丢弃 ${name} 的修改`)
              : (isUntracked ? `删除未跟踪文件 ${name}` : `丢弃 ${name} 的工作区修改`),
            className: isConfirming ? 'is-danger-confirm' : 'is-danger-hover',
            onClick: () => {
              if (!isConfirming) {
                clearPendingDiscard()
                pendingDiscardKey = key
                discardConfirmTimer = window.setTimeout(() => {
                  if (pendingDiscardKey === key) {
                    pendingDiscardKey = null
                    render()
                  }
                }, 3600)
                render()
                return
              }
              clearPendingDiscard()
              void runAction(
                () => window.ggbot.gitDiscard({ ...scopePayload(), paths: [item.repoPath], untracked: isUntracked }),
                'discard',
              )
            },
          }))
          actions.append(createRowActionButton({
            iconId: 'icon-plus',
            title: `暂存 ${name}`,
            onClick: () => {
              void runAction(
                () => window.ggbot.gitStage({ ...scopePayload(), paths: [item.repoPath] }),
                'stage',
              )
            },
          }))
        }

        row.append(mainBtn, actions)
        li.append(row)
        list.append(li)
      }

      sectionEl.append(list)
      fragment.append(sectionEl)
    }
    sectionsEl.append(fragment)
  }

  function renderCommits(current: GitRepoStatus): void {
    commitsListEl.replaceChildren()
    if (!current.hasHead || current.recentCommits.length === 0) {
      commitsDetails.hidden = true
      return
    }
    commitsDetails.hidden = false
    const fragment = document.createDocumentFragment()
    for (const commit of current.recentCommits) {
      const li = document.createElement('li')
      li.className = 'git-commit-item'
      li.title = `${commit.shortHash} · ${commit.subject}（${commit.author} · ${commit.relativeTime}）`

      const hash = document.createElement('code')
      hash.className = 'git-commit-hash'
      hash.textContent = commit.shortHash

      const body = document.createElement('div')
      body.className = 'git-commit-body'

      const subject = document.createElement('span')
      subject.className = 'git-commit-subject'
      subject.textContent = commit.subject || '(无提交说明)'

      const meta = document.createElement('span')
      meta.className = 'git-commit-meta'
      meta.textContent = `${commit.author} · ${commit.relativeTime}`

      body.append(subject, meta)
      li.append(hash, body)
      fragment.append(li)
    }
    commitsListEl.append(fragment)
  }

  function render(): void {
    const hasWorkspace = Boolean(context.effectivePath)
    workspaceLabel.textContent = hasWorkspace ? context.label : '未绑定工作区'
    workspaceLabel.title = context.effectivePath ?? ''
    refreshButton.disabled = !hasWorkspace || loading || busy

    const canReview = hasWorkspace && status?.state === 'ready' && status.totalChanges > 0
    reviewButton.disabled = !canReview || busy
    reviewButton.title = canReview
      ? `基于当前 ${status!.totalChanges} 个改动文件发起代码审查`
      : '暂无未提交改动可审查'

    syncBadge()

    if (!hasWorkspace) {
      loadingStatus.hidden = true
      readyPane.hidden = true
      emptyState.hidden = false
      emptyMessage.textContent = '当前会话未绑定工作区目录。选择项目或为会话绑定工作区后，即可在此管理 Git 变更。'
      initCommitWrap.hidden = true
      bindWorkspaceButton.hidden = false
      initRepoButton.hidden = true
      retryButton.hidden = true
      return
    }

    if (loading && !loaded) {
      emptyState.hidden = true
      readyPane.hidden = true
      loadingStatus.textContent = '正在读取 Git 状态…'
      loadingStatus.hidden = false
      return
    }

    loadingStatus.hidden = true

    if (!status || status.state === 'error' || status.state === 'git_unavailable') {
      readyPane.hidden = true
      emptyState.hidden = false
      emptyMessage.textContent = status?.error ?? '无法读取 Git 仓库状态。'
      initCommitWrap.hidden = true
      bindWorkspaceButton.hidden = true
      initRepoButton.hidden = true
      retryButton.hidden = false
      retryButton.disabled = loading || busy
      return
    }

    if (status.state === 'not_repo') {
      readyPane.hidden = true
      emptyState.hidden = false
      emptyMessage.textContent = '当前工作区还不是 Git 仓库。初始化后即可管理文件变更，并启用工作区代码审查与双模型赛马。'
      initCommitWrap.hidden = false
      initWithCommitCheckbox.disabled = busy
      bindWorkspaceButton.hidden = true
      initRepoButton.hidden = false
      initRepoButton.disabled = busy
      initRepoButton.textContent = busy ? '正在初始化…' : '初始化 Git 仓库'
      retryButton.hidden = true
      return
    }

    emptyState.hidden = true
    readyPane.hidden = false

    renderBranches(status)

    if (status.conflicted.length > 0) {
      noticeEl.textContent = `检测到 ${status.conflicted.length} 个合并冲突文件，请先在外部编辑器解决冲突后再提交或切换分支。`
      noticeEl.className = 'git-notice is-danger'
      noticeEl.hidden = false
    } else if (!status.hasHead) {
      noticeEl.textContent = '仓库尚无提交（HEAD 不存在），创建首次提交后即可使用双模型赛马等功能。'
      noticeEl.className = 'git-notice is-warn'
      noticeEl.hidden = false
    } else {
      noticeEl.hidden = true
      noticeEl.textContent = ''
    }

    commitInput.disabled = busy
    syncCommitButton()
    renderSections(status)
    renderCommits(status)
  }

  async function refresh(options: { silent?: boolean } = {}): Promise<void> {
    if (!context.effectivePath) {
      status = null
      loaded = false
      loading = false
      render()
      return
    }
    const currentRevision = ++revision
    if (!options.silent) {
      loading = true
      render()
    }
    try {
      const next = await window.ggbot.gitGetStatus(scopePayload())
      if (currentRevision !== revision) return
      status = next
      loaded = true
    } catch {
      if (currentRevision !== revision) return
      status = {
        state: 'error',
        error: '读取 Git 状态失败，请重试。',
        branch: null,
        detached: false,
        hasHead: false,
        headShortHash: null,
        headSubject: null,
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        totalChanges: 0,
        branches: [],
        recentCommits: [],
      }
      loaded = true
    } finally {
      if (currentRevision === revision) {
        loading = false
        render()
      }
    }
  }

  function scheduleRefresh(): void {
    if (!context.effectivePath) return
    window.clearTimeout(debounceRefreshTimer)
    debounceRefreshTimer = window.setTimeout(() => {
      debounceRefreshTimer = undefined
      void refresh({ silent: true })
    }, 400)
  }

  async function runAction(
    executor: () => Promise<GitActionResult>,
    kind: 'init' | 'stage' | 'unstage' | 'discard' | 'commit' | 'branch',
    onSuccess?: () => void,
  ): Promise<void> {
    if (busy || !context.effectivePath) return
    busy = true
    clearPendingDiscard()
    setFeedback(null)
    render()

    const currentRevision = revision
    try {
      const result = await executor()
      if (currentRevision !== revision) return
      if (result.status) {
        status = result.status
        loaded = true
      }
      if (!result.ok) {
        setFeedback(result.error ?? 'Git 操作失败，请重试。', 'error')
        if (!result.status) await refresh({ silent: true })
        return
      }
      onSuccess?.()
      if (result.message) {
        setFeedback(result.message, 'ok')
        callbacks.onAnnounce?.(result.message)
      }
      callbacks.onRepoMutated(kind)
      if (!result.status) {
        await refresh({ silent: true })
      }
    } catch {
      if (currentRevision !== revision) return
      setFeedback('执行 Git 操作时发生异常，请重试。', 'error')
    } finally {
      if (currentRevision === revision) {
        busy = false
        render()
      }
    }
  }

  refreshButton.addEventListener('click', () => {
    setFeedback(null)
    void refresh()
  })
  retryButton.addEventListener('click', () => {
    setFeedback(null)
    void refresh()
  })
  bindWorkspaceButton.addEventListener('click', () => callbacks.onBindWorkspace())
  reviewButton.addEventListener('click', () => callbacks.onTriggerReview())

  initRepoButton.addEventListener('click', () => {
    void runAction(
      () => window.ggbot.gitInitRepo({
        ...scopePayload(),
        createInitialCommit: initWithCommitCheckbox.checked,
      }),
      'init',
    )
  })

  branchTrigger.addEventListener('click', () => {
    setBranchPanelOpen(!branchPanelOpen)
    if (branchPanelOpen) branchCreateInput.focus()
  })

  branchCreateForm.addEventListener('submit', (event) => {
    event.preventDefault()
    const name = branchCreateInput.value.trim()
    if (!name) {
      setFeedback('请输入新分支名称。', 'error')
      branchCreateInput.focus()
      return
    }
    void runAction(
      () => window.ggbot.gitSwitchBranch({ ...scopePayload(), branch: name, create: true }),
      'branch',
      () => setBranchPanelOpen(false),
    )
  })

  commitInput.addEventListener('input', () => syncCommitButton())
  commitInput.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      if (!commitSubmit.disabled) commitForm.requestSubmit()
    }
  })

  commitForm.addEventListener('submit', (event) => {
    event.preventDefault()
    if (busy || !status || status.state !== 'ready') return
    const message = commitInput.value.trim()
    if (!message) {
      setFeedback('请输入提交信息。', 'error')
      commitInput.focus()
      return
    }
    const stageAllIfEmpty = status.staged.length === 0
    void runAction(
      () => window.ggbot.gitCommit({ ...scopePayload(), message, stageAllIfEmpty }),
      'commit',
      () => {
        commitInput.value = ''
        selectedKey = null
      },
    )
  })

  render()

  return {
    setWorkspace(nextContext: GitPanelWorkspaceContext): void {
      const sameWorkspace = context.effectivePath === nextContext.effectivePath
      context = nextContext
      if (!sameWorkspace) {
        revision++
        window.clearTimeout(debounceRefreshTimer)
        debounceRefreshTimer = undefined
        clearPendingDiscard()
        setFeedback(null)
        setBranchPanelOpen(false)
        commitInput.value = ''
        selectedKey = null
        status = null
        loaded = false
        loading = false
        if (context.effectivePath) {
          void refresh({ silent: !active })
          return
        }
      }
      render()
    },
    setActive(next: boolean): void {
      active = next
      if (active && context.effectivePath) {
        void refresh({ silent: loaded })
      } else if (!active) {
        clearPendingDiscard()
        setBranchPanelOpen(false)
      }
    },
    isGitTabActive(): boolean {
      return active
    },
    refresh,
    scheduleRefresh,
    getTotalChanges(): number {
      return status?.state === 'ready' ? status.totalChanges : 0
    },
  }
}
