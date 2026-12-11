import { approvalModeMeta, defaultApprovalMode, type ApprovalMode } from '../../shared/approval.ts'
import type { ArchitectEditorConfig } from '../../shared/architect-editor.ts'
import type { ArenaRun } from '../../shared/arena.ts'
import { defaultSessionTitle, retryableMessage, sessionTitleLimit, type BackgroundSubagent, type ProjectRecord, type SendMessageResult } from '../../shared/chat.ts'
import { extractStepFileTarget, type FilePreviewTarget } from '../../shared/file-preview.ts'
import {
  extractTurnChanges,
  type ReviewRoute,
  type ReviewRouteJob,
  type WorkspaceDiffScope,
  type WorkspaceDiffStatus,
} from '../../shared/review-route.ts'
import { applyTurnProgress, buildConversationBlocks, createTurnLiveState, extractProcessSteps, type TurnLiveState } from '../../shared/turn-steps.ts'
import type { DesktopApi, DesktopToolApproval, ProjectFolder } from '../ipc-contracts.ts'
import { setupApprovalPicker } from './approval-picker.ts'
import { setupApprovalSettings } from './approval-settings.ts'
import { setupArchitectEditorPicker } from './architect-editor-picker.ts'
import { renderArenaRunCard, setupArenaWorkbench, type ArenaLaunchContext } from './arena-view.ts'
import { setupContextBar } from './context-bar.ts'
import type { Conversation } from './conversation.ts'
import { renderChatBubble, renderConversationBlock, renderStreamPanel, updateStreamingMarkdownBody, updateStreamPanelContent } from './conversation-view.ts'
import { clearImportedChats, loadDefaultChats } from './default-chat-storage.ts'
import { setupFilePreview } from './file-preview.ts'
import { setupFileTree } from './file-tree.ts'
import { setupForkTree } from './fork-tree.ts'
import { setupGitPanel } from './git-panel.ts'
import { setupMcpCatalog } from './mcp-catalog.ts'
import { loadMcpLibrary, openMcpServiceEditor, openProjectMcp, openSessionMcp, recordImportedMcpService } from './mcp-settings.ts'
import { setupModelPicker } from './model-picker.ts'
import { setupModelSettings, type ModelOption } from './model-settings.ts'
import { closeProjectMenu, isProjectMenuOpen, toggleProjectMenu, type ProjectAction } from './project-menu.ts'
import { renderReviewJobItem, renderReviewRouteCard, setupReviewGuide } from './review-guide.ts'
import { setupSessionTags } from './session-tags.ts'
import { openSessionSkillEditor, setupSkillPicker } from './skill-picker.ts'
import { setupOnlineSkills } from './online-skills.ts'
import { setupUsageDashboard } from './usage-dashboard.ts'
import { setupWebPreview, type WebPreviewUiController } from './web-preview.ts'

declare global {
  interface Window {
    ggbot: DesktopApi
  }
}

interface Project extends ProjectRecord {
  chats: Conversation[]
  draftChat: Conversation
  activeChat: Conversation
  collapsed: boolean
  showAllChats: boolean
}

type ProjectEditor = { folder: ProjectFolder } | { project: Project; folder?: ProjectFolder }

const newChat = document.querySelector<HTMLButtonElement>('#new-chat')!
const defaultChatList = document.querySelector<HTMLUListElement>('#default-chat-list')!
const defaultChatEmpty = document.querySelector<HTMLParagraphElement>('#default-chat-empty')!
const defaultChatError = document.querySelector<HTMLParagraphElement>('#default-chat-error')!
const search = document.querySelector<HTMLInputElement>('#chat-search')!
const searchEmpty = document.querySelector<HTMLParagraphElement>('#search-empty')!
const newProject = document.querySelector<HTMLButtonElement>('#new-project')!
const projectSection = document.querySelector<HTMLElement>('#project-section')!
const projectList = document.querySelector<HTMLUListElement>('#project-list')!
const conversationScope = document.querySelector<HTMLElement>('#conversation-scope')!
const projectError = document.querySelector<HTMLParagraphElement>('#project-error')!
const projectDialog = document.querySelector<HTMLDialogElement>('#project-dialog')!
const projectForm = document.querySelector<HTMLFormElement>('#project-form')!
const projectDialogTitle = document.querySelector<HTMLElement>('#project-dialog-title')!
const projectNameLabel = document.querySelector<HTMLElement>('#project-name-label')!
const projectNameHint = document.querySelector<HTMLElement>('#project-name-hint')!
const projectSubmit = document.querySelector<HTMLButtonElement>('#project-submit')!
const projectSkills = setupSkillPicker(document.querySelector('#project-skill-picker')!, 'project')
const projectFolder = document.querySelector<HTMLParagraphElement>('#project-folder')!
const changeProjectFolder = document.querySelector<HTMLButtonElement>('#change-project-folder')!
const projectName = document.querySelector<HTMLInputElement>('#project-name')!
const projectFormError = document.querySelector<HTMLParagraphElement>('#project-form-error')!
const chatTitle = document.querySelector<HTMLElement>('#chat-title')!
const chatMenu = document.querySelector<HTMLElement>('#chat-menu')!
const chatMenuActions = [...chatMenu.querySelectorAll<HTMLButtonElement>('[data-chat-action]')]
const deleteChat = document.querySelector<HTMLButtonElement>('#chat-menu-delete')!
const renameChat = document.querySelector<HTMLButtonElement>('#chat-menu-rename')!
const renameDialog = document.querySelector<HTMLDialogElement>('#rename-chat-dialog')!
const renameForm = document.querySelector<HTMLFormElement>('#rename-chat-form')!
const renameFields = document.querySelector<HTMLFieldSetElement>('#rename-chat-fields')!
const renameName = document.querySelector<HTMLInputElement>('#rename-chat-name')!
const renameError = document.querySelector<HTMLParagraphElement>('#rename-chat-error')!
renameName.maxLength = sessionTitleLimit
const retryTurn = document.querySelector<HTMLButtonElement>('#retry-turn')!
const openLookup = document.querySelector<HTMLButtonElement>('#open-message-lookup')!
const closeLookup = document.querySelector<HTMLButtonElement>('#close-message-lookup')!
const lookupForm = document.querySelector<HTMLFormElement>('#message-lookup-form')!
const lookupInput = document.querySelector<HTMLInputElement>('#message-lookup-id')!
const lookupStatus = document.querySelector<HTMLParagraphElement>('#message-lookup-status')!
const conversationView = document.querySelector<HTMLDivElement>('#conversation')!
const jumpToLatest = document.querySelector<HTMLButtonElement>('#jump-to-latest')!
const welcome = document.querySelector<HTMLElement>('#welcome')!
const messages = document.querySelector<HTMLOListElement>('#messages')!
const form = document.querySelector<HTMLFormElement>('#message-form')!
const messageInput = document.querySelector<HTMLTextAreaElement>('#message-input')!
const sendButton = document.querySelector<HTMLButtonElement>('#send-message')!
const stopButton = document.querySelector<HTMLButtonElement>('#stop-turn')!
const approvalPanel = document.querySelector<HTMLElement>('#tool-approval')!
const backgroundTasks = document.querySelector<HTMLUListElement>('#background-tasks')!
const reviewJobsList = document.querySelector<HTMLUListElement>('#review-jobs')!
const approvalReason = document.querySelector<HTMLParagraphElement>('#tool-approval-reason')!
const approvalDescription = document.querySelector<HTMLParagraphElement>('#tool-approval-description')!
const rejectTool = document.querySelector<HTMLButtonElement>('#reject-tool')!
const approveTool = document.querySelector<HTMLButtonElement>('#approve-tool')!
const composerHint = document.querySelector<HTMLParagraphElement>('#composer-hint')!
const composerError = document.querySelector<HTMLParagraphElement>('#composer-error')!
const announcements = document.querySelector<HTMLParagraphElement>('#announcements')!

const workspace = document.querySelector<HTMLElement>('#workspace')!
const main = workspace.querySelector<HTMLElement>('main')!
const sidebar = document.querySelector<HTMLElement>('#sidebar')!
const openSidebar = document.querySelector<HTMLButtonElement>('#open-sidebar')!
const closeSidebar = document.querySelector<HTMLButtonElement>('#close-sidebar')!
const sidebarBackdrop = document.querySelector<HTMLButtonElement>('#sidebar-backdrop')!
const narrowLayout = window.matchMedia('(max-width: 760px)')

const openSettings = document.querySelector<HTMLAnchorElement>('#open-settings')!
const settingsPage = document.querySelector<HTMLElement>('#settings-page')!
const settingsTitle = document.querySelector<HTMLElement>('#settings-title')!
const modelSettingsNav = document.querySelector<HTMLAnchorElement>('#settings-model-nav')!
const skillSettingsNav = document.querySelector<HTMLAnchorElement>('#settings-skills-nav')!
const modelSettingsView = document.querySelector<HTMLElement>('#settings-models-view')!
const skillSettingsView = document.querySelector<HTMLElement>('#settings-skills-view')!
const skillSettingsTitle = document.querySelector<HTMLElement>('#settings-skills-title')!
const skillLibrary = setupSkillPicker(document.querySelector('#settings-skill-library')!, 'library')
const onlineSkills = setupOnlineSkills((skill) => skillLibrary.upsert(skill))
const onlineMcp = setupMcpCatalog(recordImportedMcpService, openMcpServiceEditor)
const composerMcpStatus = document.querySelector<HTMLParagraphElement>('#composer-mcp-status')!
const composerTools = document.querySelector<HTMLButtonElement>('#composer-tools')!
const composerToolsBadge = document.querySelector<HTMLSpanElement>('#composer-tools-badge')!
const composerToolsMenu = document.querySelector<HTMLElement>('#composer-tools-menu')!
const composerReviewMode = document.querySelector<HTMLButtonElement>('#composer-review-mode')!
const composerReviewBadge = document.querySelector<HTMLSpanElement>('#composer-review-badge')!
const composerReviewMenu = document.querySelector<HTMLElement>('#composer-review-menu')!
const reviewMenuBack = document.querySelector<HTMLButtonElement>('#review-menu-back')!
const reviewTabTurn = document.querySelector<HTMLButtonElement>('#review-tab-turn')!
const reviewTabTurnDot = document.querySelector<HTMLSpanElement>('#review-tab-turn-dot')!
const reviewTabWorkspace = document.querySelector<HTMLButtonElement>('#review-tab-workspace')!
const reviewTabWorkspaceCount = document.querySelector<HTMLSpanElement>('#review-tab-workspace-count')!
const reviewPanelTurn = document.querySelector<HTMLElement>('#review-panel-turn')!
const reviewPanelWorkspace = document.querySelector<HTMLElement>('#review-panel-workspace')!
const reviewAutoEnabled = document.querySelector<HTMLInputElement>('#review-auto-enabled')!
const reviewTurnStatusEl = document.querySelector<HTMLParagraphElement>('#review-turn-status')!
const reviewTurnSubmit = document.querySelector<HTMLButtonElement>('#review-turn-submit')!
const reviewTurnRegen = document.querySelector<HTMLButtonElement>('#review-turn-regen')!
const reviewTurnGotoWorkspace = document.querySelector<HTMLButtonElement>('#review-turn-goto-workspace')!
const reviewWorkspaceRefresh = document.querySelector<HTMLButtonElement>('#review-workspace-refresh')!
const reviewWorkspaceStatusEl = document.querySelector<HTMLParagraphElement>('#review-workspace-status')!
const reviewWorkspaceScopeGroup = document.querySelector<HTMLFieldSetElement>('#review-workspace-scope-group')!
const reviewScopeUncommitted = document.querySelector<HTMLInputElement>('#review-scope-uncommitted')!
const reviewScopeUnstaged = document.querySelector<HTMLInputElement>('#review-scope-unstaged')!
const reviewScopeUncommittedMeta = document.querySelector<HTMLSpanElement>('#review-scope-uncommitted-meta')!
const reviewScopeUnstagedMeta = document.querySelector<HTMLSpanElement>('#review-scope-unstaged-meta')!
const reviewWorkspaceInstruction = document.querySelector<HTMLTextAreaElement>('#review-workspace-instruction')!
const reviewWorkspaceError = document.querySelector<HTMLParagraphElement>('#review-workspace-error')!
const reviewWorkspaceSubmit = document.querySelector<HTMLButtonElement>('#review-workspace-submit')!
const composerMode = document.querySelector<HTMLButtonElement>('#composer-mode')!
const composerModeLabel = document.querySelector<HTMLSpanElement>('#composer-mode-label')!
const composerModeMenu = document.querySelector<HTMLElement>('#composer-mode-menu')!
const composerModeTabs = [...composerModeMenu.querySelectorAll<HTMLButtonElement>('[data-exec-mode]')]
const composerModePanels = [...composerModeMenu.querySelectorAll<HTMLElement>('[data-mode-panel]')]
type ExecMode = 'normal' | 'collab' | 'arena'
let composerArenaSelected = false
let arenaStarting = false
const composerCodeTour = document.querySelector<HTMLButtonElement>('#composer-code-tour')!
const codeTourDialog = document.querySelector<HTMLDialogElement>('#code-tour-dialog')!
const codeTourForm = document.querySelector<HTMLFormElement>('#code-tour-form')!
const codeTourFields = document.querySelector<HTMLFieldSetElement>('#code-tour-fields')!
const codeTourInput = document.querySelector<HTMLTextAreaElement>('#code-tour-input')!
const codeTourError = document.querySelector<HTMLParagraphElement>('#code-tour-error')!
const composerModelSettings = document.querySelector<HTMLAnchorElement>('#composer-model-settings')!
const modelPicker = setupModelPicker((modelRef, effort) => void selectConversationModel(modelRef, effort))
function closeToolsMenu(): void {
  if (composerToolsMenu.matches(':popover-open')) composerToolsMenu.hidePopover()
}

function openToolsMenu(): void {
  if (composerTools.disabled) return
  if (!composerToolsMenu.matches(':popover-open')) {
    composerToolsMenu.showPopover({ source: composerTools })
  }
}

const approvalPicker = setupApprovalPicker((mode) => void selectConversationApprovalMode(mode))
const architectEditorPicker = setupArchitectEditorPicker(
  (config) => void selectConversationArchitectEditor(config),
)
const arenaRunsBySession = new Map<string, ArenaRun[]>()
const arenaWorkbench = setupArenaWorkbench({
  async onStarted(sessionId, run) {
    const project = currentProject
    if (currentChat.id === null) {
      const saved = await window.ggbot.getSession(sessionId).catch(() => null)
      if (saved) {
        const chats = project?.chats ?? defaultChats
        const createdChat: Conversation = {
          id: saved.id,
          title: saved.title,
          modelRef: saved.modelRef,
          workspacePath: saved.workspacePath,
          updatedAt: saved.updatedAt,
          messages: saved.messages,
          draft: '',
          ...(saved.approvalMode !== undefined ? { approvalMode: saved.approvalMode } : {}),
          ...(saved.reviewMode ? { reviewMode: true } : {}),
          ...(saved.architectEditor ? { architectEditor: saved.architectEditor } : {}),
          ...(saved.modelRef && saved.reasoningEffort !== undefined
            ? { reasoningSelection: { modelRef: saved.modelRef, effort: saved.reasoningEffort } }
            : {}),
        }
        if (!chats.some((item) => item.id === saved.id)) {
          chats.unshift(createdChat)
        }
        const liveChat = chats.find((item) => item.id === saved.id) ?? createdChat
        selectConversation(liveChat, project ?? undefined)
      }
    }
    const existing = arenaRunsBySession.get(sessionId) ?? []
    arenaRunsBySession.set(sessionId, [run, ...existing.filter((item) => item.id !== run.id)])
    if (currentChat.id === sessionId) renderConversation({ preserveScroll: false })
    announcements.textContent = '已启动双模型 Worktree 盲测赛马'
  },
  onAdopted() {
    void filePreview.refreshIfOpen()
    if (fileTree.isFilesTabActive()) void fileTree.refresh()
    void gitPanel.refresh({ silent: true })
  },
  onAnnounce(text) {
    announcements.textContent = text
  },
})
const sessionTags = setupSessionTags(locateMessage)
const contextBar = setupContextBar({
  onLocateMessage: locateMessage,
  onAnnounce: (text) => { announcements.textContent = text },
})
const forkTree = setupForkTree({
  onSelectSession: (sessionId) => void jumpToSessionById(sessionId),
})
const usageDashboard = setupUsageDashboard()
let webPreview: WebPreviewUiController | null = null
const filePreview = setupFilePreview({
  onActiveFileChange: (path) => fileTree.setActiveFile(path),
  onPaneStateChange: (paneState) => webPreview?.setPaneState(paneState),
  onEscape: () => webPreview?.handleEscape() ?? false,
  onAnnounce: (text) => { announcements.textContent = text },
})
webPreview = setupWebPreview({
  onSendAnnotations(prompt, autoSend) {
    if (autoSend && !isChatBusy(currentChat) && historyReady && modelLoaded && currentChat.messages !== null) {
      messageInput.value = prompt
      currentChat.draft = prompt
      syncComposer()
      void sendCurrentMessage()
      return
    }
    const next = [messageInput.value.trimEnd(), prompt].filter(Boolean).join('\n\n')
    messageInput.value = next
    currentChat.draft = next
    syncComposer()
    messageInput.focus()
    messageInput.setSelectionRange(next.length, next.length)
    announcements.textContent = autoSend
      ? '当前会话忙碌中，已将页面批注填入输入框，稍后可直接发送'
      : '已将页面批注填入输入框'
  },
  onPopOutChanged(poppedOut) {
    if (poppedOut) {
      if (filePreview.isOpen()) filePreview.setTab('file')
      announcements.textContent = '页面预览已拆出独立窗口，主窗口已切回文件视图'
    } else {
      filePreview.openPageTab()
      announcements.textContent = '页面预览已收回右侧栏'
    }
  },
  onAnnounce(text) {
    announcements.textContent = text
  },
})
webPreview.setPaneState({ open: filePreview.isOpen(), tab: filePreview.getActiveTab() })
const reviewRoutesBySession = new Map<string, ReviewRoute[]>()
const reviewJobsBySession = new Map<string, ReviewRouteJob[]>()
const autoOpenRouteSessions = new Set<string>()
const expandedCardRouteMaps = new Set<string>()
const reviewGuide = setupReviewGuide({
  filePreview,
  onRouteUpdated(updated) {
    const existing = reviewRoutesBySession.get(updated.sessionId) ?? []
    const next = existing.map((route) => (route.id === updated.id ? updated : route))
    reviewRoutesBySession.set(updated.sessionId, next)
    if (currentChat.id === updated.sessionId) renderConversation({ preserveScroll: true })
  },
  onActiveNodeChange(routeId) {
    if (routeId === null || expandedCardRouteMaps.has(routeId)) {
      syncReviewRouteActiveUi()
    }
  },
  onFollowUp(draftText) {
    const next = [messageInput.value.trimEnd(), draftText].filter(Boolean).join('\n\n')
    messageInput.value = next
    currentChat.draft = next
    syncComposer()
    messageInput.focus()
    messageInput.setSelectionRange(next.length, next.length)
    announcements.textContent = '已将当前代码片段上下文填入输入框'
  },
  onSendReviewComments(prompt, autoSend) {
    if (autoSend && !isChatBusy(currentChat) && historyReady && modelLoaded && currentChat.messages !== null) {
      messageInput.value = prompt
      currentChat.draft = prompt
      syncComposer()
      void sendCurrentMessage()
      return
    }
    const next = [messageInput.value.trimEnd(), prompt].filter(Boolean).join('\n\n')
    messageInput.value = next
    currentChat.draft = next
    syncComposer()
    messageInput.focus()
    messageInput.setSelectionRange(next.length, next.length)
    announcements.textContent = autoSend
      ? '当前会话忙碌中，已将汇总审查意见填入输入框，稍后可直接发送'
      : '已将汇总审查意见填入输入框'
  },
  onAnnounce(text) {
    announcements.textContent = text
  },
})
const sidebarTabChats = document.querySelector<HTMLButtonElement>('#sidebar-tab-chats')!
const sidebarTabFiles = document.querySelector<HTMLButtonElement>('#sidebar-tab-files')!
const sidebarTabGit = document.querySelector<HTMLButtonElement>('#sidebar-tab-git')!
const sidebarChatsPane = document.querySelector<HTMLElement>('#sidebar-chats-pane')!
const sidebarFilesPane = document.querySelector<HTMLElement>('#sidebar-files-pane')!
const sidebarGitPane = document.querySelector<HTMLElement>('#sidebar-git-pane')!

type SidebarTabId = 'chats' | 'files' | 'git'

const fileTree = setupFileTree({
  onSelectFile: (target) => openFilePreview(target),
  onBindWorkspace: () => void openSessionSkillEditor(currentChat, currentProject ?? undefined, syncWorkspacePanels),
})
const gitPanel = setupGitPanel({
  onBindWorkspace: () => void openSessionSkillEditor(currentChat, currentProject ?? undefined, syncWorkspacePanels),
  onOpenDiff: (target, options) => {
    if (reviewGuide.isActive()) reviewGuide.clearRoute(false)
    if (options.binary) {
      filePreview.clearReviewOverlays()
      void filePreview.open(target)
      return
    }
    void filePreview.open(target, {
      diff: {
        path: target.path,
        diff: options.diff,
        created: options.created,
        ...(options.deleted ? { deleted: true } : {}),
      },
      initialDiffMode: true,
      diffOnly: options.diffOnly,
      diffInfoLabel: options.diffInfoLabel,
    })
  },
  onTriggerReview: () => {
    closeToolsMenu()
    setReviewMenuTab('workspace_diff')
    renderReviewMenu()
    if (!composerReviewMenu.matches(':popover-open')) {
      composerReviewMenu.showPopover({ source: composerTools })
    } else {
      void refreshWorkspaceDiffStatus()
    }
  },
  onRepoMutated: (kind) => {
    if (kind === 'discard' || kind === 'branch' || kind === 'commit' || kind === 'init') {
      void filePreview.refreshIfOpen()
      if (fileTree.isFilesTabActive()) void fileTree.refresh()
    }
    if (composerReviewMenu.matches(':popover-open')) {
      void refreshWorkspaceDiffStatus()
    }
  },
  onAnnounce: (text) => { announcements.textContent = text },
})

const sidebarTabsOrder: readonly { id: SidebarTabId; button: HTMLButtonElement; pane: HTMLElement }[] = [
  { id: 'chats', button: sidebarTabChats, pane: sidebarChatsPane },
  { id: 'files', button: sidebarTabFiles, pane: sidebarFilesPane },
  { id: 'git', button: sidebarTabGit, pane: sidebarGitPane },
]

function setSidebarTab(next: SidebarTabId): void {
  for (const item of sidebarTabsOrder) {
    const selected = item.id === next
    item.button.setAttribute('aria-selected', String(selected))
    item.button.tabIndex = selected ? 0 : -1
    item.pane.hidden = !selected
  }
  fileTree.setActive(next === 'files')
  gitPanel.setActive(next === 'git')
}

for (let i = 0; i < sidebarTabsOrder.length; i++) {
  const entry = sidebarTabsOrder[i]
  entry.button.addEventListener('click', () => setSidebarTab(entry.id))
  entry.button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const delta = event.key === 'ArrowRight' ? 1 : -1
    const nextEntry = sidebarTabsOrder[(i + delta + sidebarTabsOrder.length) % sidebarTabsOrder.length]
    setSidebarTab(nextEntry.id)
    nextEntry.button.focus()
  })
}
setSidebarTab('chats')

const projectStoragePrefix = 'ggbot.project:'
const projectChatLimit = 4
const projects: Project[] = []
const collapsedSearchProjects = new Set<Project>()
const defaultChats: Conversation[] = []
type PendingApproval = { request: DesktopToolApproval; answering: boolean }
const pendingTurns = new Map<Conversation, {
  id: string
  stopping?: boolean
  retryMessageId?: string
  live: TurnLiveState
  approvals: Map<string, PendingApproval>
}>()
const backgroundApprovals = new Map<string, PendingApproval>()
let backgroundWork: BackgroundSubagent[] = []
let backgroundRefresh = 0
let renderedBackground = ''
const stoppingBackground = new Set<string>()
const deletingChats = new Set<Conversation>()
const chatMenuTriggers = new WeakMap<Conversation, HTMLButtonElement>()
let chatMenuTarget: { chat: Conversation; project?: Project; trigger: HTMLButtonElement } | null = null
let renameTarget: Conversation | null = null
let projectEditor: ProjectEditor | null = null
let currentProject: Project | null = null
let defaultDraft = createConversation()
let currentChat = defaultDraft
let modelLoaded = false
let modelOptions = new Map<string, ModelOption>()
let historyReady = false
let settingsOpener: HTMLElement | null = null
const mcpSettingsNav = document.querySelector<HTMLAnchorElement>('#settings-mcp-nav')!
const mcpSettingsView = document.querySelector<HTMLElement>('#settings-mcp-view')!
const mcpSettingsTitle = document.querySelector<HTMLElement>('#settings-mcp-title')!
const approvalSettingsNav = document.querySelector<HTMLAnchorElement>('#settings-approval-nav')!
const approvalSettingsView = document.querySelector<HTMLElement>('#settings-approval-view')!
const approvalSettingsTitle = document.querySelector<HTMLElement>('#settings-approval-title')!
const usageSettingsNav = document.querySelector<HTMLAnchorElement>('#settings-usage-nav')!
const usageSettingsView = document.querySelector<HTMLElement>('#settings-usage-view')!
const usageSettingsTitle = document.querySelector<HTMLElement>('#settings-usage-title')!
let defaultApprovalModeSetting: ApprovalMode = defaultApprovalMode
let currentSettings: 'models' | 'skills' | 'mcp' | 'approval' | 'usage' | null = null
let locatedMessageId: string | null = null

function createConversation(): Conversation {
  return { id: null, modelRef: null, title: defaultSessionTitle, messages: [], draft: '' }
}

function createProjectRecord(record: ProjectRecord): Project {
  const draftChat = createConversation()
  return {
    ...record,
    chats: [],
    draftChat,
    activeChat: draftChat,
    collapsed: false,
    showAllChats: false,
  }
}

const sidebarCollapsedStorageKey = 'ggbot.sidebarCollapsed'

function loadSavedSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(sidebarCollapsedStorageKey) === 'true'
  } catch {
    return false
  }
}

function saveSidebarCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(sidebarCollapsedStorageKey, String(collapsed))
  } catch {
    // Ignore storage write errors.
  }
}

let desktopSidebarCollapsed = loadSavedSidebarCollapsed()
let narrowDrawerOpen = false

function isSidebarVisible(): boolean {
  return narrowLayout.matches ? narrowDrawerOpen : !desktopSidebarCollapsed
}

function syncSidebarState(): void {
  const narrow = narrowLayout.matches
  const drawerOpen = narrow && narrowDrawerOpen
  const collapsedOnDesktop = !narrow && desktopSidebarCollapsed
  const visible = narrow ? drawerOpen : !collapsedOnDesktop

  if (!visible) {
    closeProjectMenu()
    closeChatMenu()
  }

  workspace.classList.toggle('sidebar-collapsed', collapsedOnDesktop)
  sidebar.classList.toggle('sidebar-open', drawerOpen)
  sidebar.inert = !visible
  main.inert = drawerOpen
  sidebarBackdrop.hidden = !drawerOpen
  openSidebar.setAttribute('aria-expanded', String(visible))
  closeSidebar.setAttribute('aria-expanded', String(visible))
}

function setSidebarOpen(open: boolean): void {
  if (narrowLayout.matches) {
    narrowDrawerOpen = open
  } else {
    desktopSidebarCollapsed = !open
    saveSidebarCollapsed(desktopSidebarCollapsed)
  }
  syncSidebarState()
}

function closeNarrowSidebar(): void {
  if (!narrowDrawerOpen) return
  narrowDrawerOpen = false
  syncSidebarState()
}

function dismissSidebar(): void {
  setSidebarOpen(false)
  openSidebar.focus()
}

function toggleSidebar(): void {
  const nextOpen = !isSidebarVisible()
  const focusInsideSidebar = sidebar.contains(document.activeElement)
  setSidebarOpen(nextOpen)
  if (!nextOpen && focusInsideSidebar) {
    openSidebar.focus()
  } else if (nextOpen && narrowLayout.matches) {
    closeSidebar.focus()
  }
}

function showProjectError(message: string): void {
  projectError.textContent = message
  projectError.hidden = false
}

async function loadProjects(): Promise<void> {
  try {
    const records: Array<Pick<ProjectRecord, 'name' | 'path'>> = []
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(projectStoragePrefix)) continue
      const name = localStorage.getItem(key)
      const path = key.slice(projectStoragePrefix.length)
      if (name?.trim() && /^(?:[a-z]:)?[\\/]/i.test(path) && !path.includes('\0')) records.push({ name, path })
    }
    if (records.length) {
      await window.ggbot.importProjects(records)
      for (const { path } of records) localStorage.removeItem(projectStoragePrefix + path)
    }
  } catch {
    showProjectError('无法导入旧项目。')
  }
  try {
    projects.push(...(await window.ggbot.listProjects()).map(createProjectRecord))
  } catch {
    showProjectError('无法读取已保存的项目。')
  }
}

function showHistoryError(message: string): void {
  defaultChatError.textContent = message
  defaultChatError.hidden = false
}

async function loadSessions(): Promise<void> {
  try {
    const { chats, unreadable } = loadDefaultChats(localStorage)
    if (chats.length > 0) {
      await window.ggbot.importLegacyChats(chats)
      clearImportedChats(localStorage, chats)
    }
    if (unreadable) showHistoryError('部分旧会话无法读取。')
  } catch {
    showHistoryError('无法导入旧会话。')
  }

  try {
    for (const {
      id, title, projectId, workspacePath, modelRef, reasoningEffort, approvalMode, reviewMode, architectEditor,
      parentSessionId, forkFromMessageId, updatedAt,
    } of await window.ggbot.listSessions()) {
      const chat: Conversation = {
        id, title, updatedAt, modelRef, workspacePath, messages: null, draft: '',
        ...(approvalMode !== undefined ? { approvalMode } : {}),
        ...(reviewMode ? { reviewMode: true } : {}),
        ...(architectEditor ? { architectEditor } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(forkFromMessageId ? { forkFromMessageId } : {}),
      }
      if (modelRef && reasoningEffort !== undefined) chat.reasoningSelection = { modelRef, effort: reasoningEffort }
      const project = projects.find(({ id }) => id === projectId)
      if (project) {
        if (project.chats.length === 0 && project.activeChat !== currentChat && !project.activeChat.draft) {
          project.activeChat = chat
        }
        project.chats.push(chat)
      } else {
        defaultChats.push(chat)
      }
    }
    renderSidebar()
  } catch {
    showHistoryError('无法读取已保存的会话。')
  } finally {
    historyReady = true
    syncComposer()
  }
}

function renderProjectList(matchingChats: Set<Conversation>, searching: boolean): void {
  closeProjectMenu()
  projectSection.hidden = projects.length === 0
  projectList.replaceChildren(...projects.map((project, index) => {
    const matching = project.chats.filter((chat) => matchingChats.has(chat))
    const shown = project.showAllChats ? matching : matching.slice(0, projectChatLimit)
    const expanded = searching ? !collapsedSearchProjects.has(project) : !project.collapsed
    const listId = 'project-chats-' + index
    const item = document.createElement('li')
    const row = document.createElement('div')
    row.className = 'project-row'
    row.toggleAttribute('data-active', project === currentProject)

    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'chat-link project-link'
    button.title = project.path
    button.innerHTML = '<svg class="icon project-caret" aria-hidden="true"><use href="#icon-chevron"/></svg>'
      + '<svg class="icon" aria-hidden="true"><use href="#icon-folder"/></svg><span></span>'
    button.querySelector('span')!.textContent = project.name
    if (project === currentProject && (!expanded || !shown.includes(currentChat))) {
      button.setAttribute('aria-current', 'true')
    }
    if (project.chats.length > 0) {
      button.setAttribute('aria-controls', listId)
      button.setAttribute('aria-expanded', String(expanded))
      button.addEventListener('click', () => toggleProjectChats(project, searching, expanded))
    } else {
      button.addEventListener('click', () => selectProject(project))
    }

    const actions = document.createElement('div')
    actions.className = 'project-actions'
    const add = createSidebarActionButton('plus', '新建项目会话')
    add.setAttribute('aria-label', '在 ' + project.name + ' 中新建会话')
    add.addEventListener('click', () => newProjectChat(project))
    const menu = createSidebarActionButton('more', '项目操作')
    menu.classList.add('project-menu-trigger')
    menu.setAttribute('aria-label', project.name + ' 的项目操作')
    menu.setAttribute('aria-haspopup', 'menu')
    menu.setAttribute('aria-expanded', 'false')
    menu.setAttribute('aria-controls', 'project-menu')
    menu.addEventListener('click', () => toggleProjectMenu(menu, (action, trigger) => {
      handleProjectAction(project, action, trigger)
    }))
    actions.append(add, menu)
    row.append(button, actions)
    item.append(row)

    if (project.chats.length > 0) {
      item.append(createProjectChatGroup(project, listId, shown, matching.length, expanded))
    }
    return item
  }))
}

function focusProjectControl(project: Project, selector: string): void {
  projectList.children[projects.indexOf(project)]
    ?.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true })
}

function toggleProjectChats(project: Project, searching: boolean, expanded: boolean): void {
  if (searching) {
    if (expanded) collapsedSearchProjects.add(project)
    else collapsedSearchProjects.delete(project)
  } else {
    project.collapsed = expanded
  }
  renderSidebar()
  focusProjectControl(project, '.project-link')
}

function createProjectChatGroup(
  project: Project,
  listId: string,
  shown: Conversation[],
  matchCount: number,
  expanded: boolean,
): HTMLDivElement {
  const group = document.createElement('div')
  group.className = 'project-chat-group'
  group.id = listId
  group.hidden = !expanded

  const list = document.createElement('ul')
  list.className = 'project-chat-list'
  list.id = listId + '-list'
  list.append(...shown.map((chat) => createChatItem(chat, project)))
  group.append(list)

  if (matchCount > projectChatLimit) {
    const more = document.createElement('button')
    more.type = 'button'
    more.className = 'project-more'
    more.setAttribute('aria-controls', list.id)
    more.setAttribute('aria-expanded', String(project.showAllChats))
    more.textContent = project.showAllChats ? '收起更多' : '展开更多（' + (matchCount - projectChatLimit) + '）'
    more.addEventListener('click', () => {
      project.showAllChats = !project.showAllChats
      renderSidebar()
      focusProjectControl(project, '.project-more')
    })
    group.append(more)
  }
  return group
}

function createSidebarActionButton(icon: 'plus' | 'more', label: string): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'project-action'
  button.title = label
  button.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#icon-' + icon + '"/></svg>'
  return button
}

function findConversationById(id: string): { chat: Conversation; project?: Project } | null {
  const defaultMatch = defaultChats.find((chat) => chat.id === id)
  if (defaultMatch) return { chat: defaultMatch }
  for (const project of projects) {
    const match = project.chats.find((chat) => chat.id === id)
    if (match) return { chat: match, project }
  }
  return null
}

function createChatItem(chat: Conversation, project?: Project): HTMLLIElement {
  const item = document.createElement('li')
  item.className = 'chat-row'
  item.toggleAttribute('data-active', chat === currentChat)
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'chat-link'
  const isFork = Boolean(chat.parentSessionId)
  if (isFork) {
    button.classList.add('is-fork-chat')
    const parent = chat.parentSessionId ? findConversationById(chat.parentSessionId)?.chat : null
    button.title = parent ? `分叉自：${parent.title}` : '分支会话'
  }
  button.innerHTML = isFork
    ? '<svg class="icon chat-fork-icon" aria-hidden="true"><use href="#icon-fork"/></svg><span></span>'
    : '<svg class="icon" aria-hidden="true"><use href="#icon-chat"/></svg><span></span>'
  button.querySelector('span')!.textContent = chat.title
  const awaiting = [...backgroundApprovals.values()].filter(({ request }) => request.background?.sessionId === chat.id).length
  const working = backgroundWork.filter(({ parentId }) => parentId === chat.id).length
  if (awaiting || working) {
    const count = document.createElement('span')
    count.className = 'background-count'
    count.textContent = awaiting ? '待审批 ' + awaiting : '后台 ' + working
    button.append(count)
  }
  if (chat === currentChat) button.setAttribute('aria-current', 'true')
  button.addEventListener('click', () => selectConversation(chat, project))
  const trigger = createSidebarActionButton('more', '会话操作')
  trigger.classList.add('chat-menu-trigger')
  trigger.setAttribute('aria-label', chat.title + ' 的会话操作')
  trigger.setAttribute('aria-haspopup', 'menu')
  trigger.setAttribute('aria-expanded', 'false')
  trigger.setAttribute('aria-controls', chatMenu.id)
  trigger.popoverTargetElement = chatMenu
  chatMenuTriggers.set(chat, trigger)
  trigger.addEventListener('click', (event) => {
    event.preventDefault()
    if (chatMenuTarget?.trigger === trigger) {
      closeChatMenu()
      return
    }
    const { right, bottom } = trigger.getBoundingClientRect()
    openChatMenu(chat, project, trigger, right, bottom, true)
  })
  item.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    openChatMenu(chat, project, trigger, event.clientX, event.clientY)
  })
  item.addEventListener('keydown', (event) => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
    event.preventDefault()
    const { left, bottom } = button.getBoundingClientRect()
    openChatMenu(chat, project, trigger, left, bottom)
  })
  item.append(button, trigger)
  return item
}

function renderSidebar(): void {
  closeChatMenu()
  const query = search.value.trim().toLowerCase()
  const matches = (chat: Conversation) => chat.title.toLowerCase().includes(query)
  const ordinary = defaultChats.filter(matches)
  const projectChats = new Set(projects.flatMap(({ chats }) => chats).filter(matches))

  defaultChatList.replaceChildren(...ordinary.map((chat) => createChatItem(chat)))
  defaultChatEmpty.hidden = defaultChats.length > 0 || query !== ''
  renderProjectList(projectChats, query !== '')
  searchEmpty.hidden = query === '' || ordinary.length + projectChats.size > 0
}

function awaitingApprovalCallIds(turn: { approvals: Map<string, PendingApproval> }): Set<string> {
  return new Set([...turn.approvals.values()].map(({ request }) => request.callId))
}

function isNearBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= 48
}

function syncLatestMessageButton(): void {
  // Keep the focused control available until the user acts or tabs away.
  jumpToLatest.hidden = messages.hidden
    || (isNearBottom(conversationView) && document.activeElement !== jumpToLatest)
}

const rawMarkdownMessageIds = new Set<string>()
let pendingPreviewFrame: number | null = null

function cancelPendingPreviewRender(): void {
  if (pendingPreviewFrame !== null) {
    window.cancelAnimationFrame(pendingPreviewFrame)
    pendingPreviewFrame = null
  }
}

function copyText(text: string, label: string): Promise<boolean> {
  return navigator.clipboard.writeText(text).then(() => {
    announcements.textContent = `已复制${label}`
    return true
  }, () => {
    announcements.textContent = `无法复制${label}`
    return false
  })
}

function copyMessageId(id: string): void {
  void copyText(id, '消息 ID')
}

function openExternalUrl(url: string): void {
  void window.ggbot.openExternalUrl(url)
}

function toggleMessageRawSource(id: string): void {
  if (rawMarkdownMessageIds.has(id)) rawMarkdownMessageIds.delete(id)
  else rawMarkdownMessageIds.add(id)
}

function openFilePreview(target: FilePreviewTarget): void {
  closeNarrowSidebar()
  if (reviewGuide.isActive()) {
    filePreview.clearReviewOverlays()
    reviewGuide.markDetached(target.path)
  }
  void filePreview.open(target)
}

function syncReviewRouteActiveUi(): void {
  const activeRouteId = reviewGuide.getActiveRouteId()
  const activeRouteNodeIndex = reviewGuide.getActiveNodeIndex()
  const sessionRoutes = currentChat.id ? (reviewRoutesBySession.get(currentChat.id) ?? []) : []
  const routeById = new Map(sessionRoutes.map((route) => [route.id, route]))

  for (const item of messages.querySelectorAll<HTMLLIElement>('.review-route-card-item[data-review-route-id]')) {
    const routeId = item.dataset.reviewRouteId
    const route = routeId ? routeById.get(routeId) : undefined
    if (!route) continue
    item.replaceWith(renderReviewRouteCard(route, {
      active: route.id === activeRouteId,
      activeNodeIndex: activeRouteNodeIndex,
      mapExpanded: expandedCardRouteMaps.has(route.id),
      onToggleMap: toggleRouteCardMap,
      onOpen: (targetRoute, startIndex) => void openReviewRoute(targetRoute, startIndex),
      onRegenerate: (targetRoute) => void regenerateReviewRoute(targetRoute),
      onDelete: (targetRoute) => void removeReviewRoute(targetRoute),
    }))
  }

  for (const btn of messages.querySelectorAll<HTMLButtonElement>('.message-review-action')) {
    const messageId = btn.closest<HTMLElement>('[data-message-id]')?.dataset.messageId
    const latestRoute = messageId
      ? sessionRoutes.find((route) => route.sourceMessageId === messageId)
      : undefined
    btn.classList.toggle('is-active', Boolean(latestRoute && latestRoute.id === activeRouteId))
  }
}

function getCurrentWorkspaceContext() {
  const customWorkspace = currentChat.id === null
    ? currentChat.draftSkills?.workspacePath ?? null
    : currentChat.workspacePath ?? null
  const effectivePath = customWorkspace ?? currentProject?.path ?? null
  const folderName = effectivePath
    ? effectivePath.split(/[\\/]/).filter(Boolean).at(-1) ?? effectivePath
    : '未绑定工作区'
  const label = currentProject && effectivePath === currentProject.path ? currentProject.name : folderName
  return {
    sessionId: currentChat.id,
    projectId: currentProject?.id ?? null,
    workspacePath: currentChat.id === null ? customWorkspace : null,
    effectivePath,
    label,
  }
}

function syncWorkspacePanels(): void {
  const ctx = getCurrentWorkspaceContext()
  fileTree.setWorkspace(ctx)
  gitPanel.setWorkspace(ctx)
  filePreview.setWorkspace(ctx)
  webPreview?.setWorkspaceKey(ctx.projectId ?? ctx.effectivePath ?? null)
  if (!ctx.effectivePath && reviewGuide.isActive()) {
    reviewGuide.clearRoute(false)
  }
}

async function refreshArenaRuns(sessionId: string, updatedRunId?: string): Promise<void> {
  try {
    const runs = await window.ggbot.arenaListRuns(sessionId)
    arenaRunsBySession.set(sessionId, runs)
    const openRunId = arenaWorkbench.getOpenRunId()
    if (openRunId) {
      const matched = runs.find((run) => run.id === openRunId)
      if (matched) arenaWorkbench.syncRun(matched)
    }
    if (currentChat.id === sessionId) {
      const stickToBottom = Boolean(updatedRunId) && isNearBottom(conversationView)
      renderConversation({ preserveScroll: !stickToBottom })
    }
  } catch {
    // Ignore transient arena fetch errors.
  }
}

async function refreshReviewRoutes(sessionId: string, createdRouteId?: string): Promise<void> {
  try {
    const [routes, jobs] = await Promise.all([
      window.ggbot.listReviewRoutes(sessionId),
      window.ggbot.getReviewRouteJobs(sessionId),
    ])
    reviewRoutesBySession.set(sessionId, routes)
    reviewJobsBySession.set(sessionId, jobs)

    const activeRouteId = reviewGuide.getActiveRouteId()
    if (activeRouteId && currentChat.id === sessionId) {
      const matched = routes.find((route) => route.id === activeRouteId)
      if (matched) reviewGuide.syncRoute(matched)
      else reviewGuide.clearRoute(true)
    }

    if (currentChat.id === sessionId) {
      const stickToBottom = Boolean(createdRouteId) && isNearBottom(conversationView)
      renderConversation({ preserveScroll: !stickToBottom })
      renderReviewJobs()
      renderReviewMenu()
      if (createdRouteId) {
        const created = routes.find((route) => route.id === createdRouteId)
        if (created) {
          announcements.textContent = `代码审查路线「${created.title}」已生成`
          if (autoOpenRouteSessions.delete(sessionId)) {
            void openReviewRoute(created)
          }
        }
      }
    }
  } catch {
    // Ignore transient review route fetch errors.
  }
}

async function openReviewRoute(route: ReviewRoute, startIndex?: number): Promise<void> {
  closeNarrowSidebar()
  await reviewGuide.openRoute(route, startIndex)
  renderConversation({ preserveScroll: true })
}

function toggleRouteCardMap(routeId: string): void {
  if (expandedCardRouteMaps.has(routeId)) expandedCardRouteMaps.delete(routeId)
  else expandedCardRouteMaps.add(routeId)
  renderConversation({ preserveScroll: true })
}

async function removeReviewRoute(route: ReviewRoute): Promise<void> {
  if (!window.confirm(`删除路线「${route.title}」及其审查意见？`)) return
  const deleted = await window.ggbot.deleteReviewRoute(route.id).catch(() => false)
  if (!deleted) {
    announcements.textContent = '无法删除路线，请重试。'
    return
  }
  if (reviewGuide.getActiveRouteId() === route.id) {
    reviewGuide.clearRoute(true)
  }
  expandedCardRouteMaps.delete(route.id)
  await refreshReviewRoutes(route.sessionId)
}

async function triggerTurnReview(
  messageId: string,
  options: { forceRegenerate?: boolean } = {},
): Promise<void> {
  const chat = currentChat
  if (!chat.id) return
  if (!options.forceRegenerate) {
    const routes = reviewRoutesBySession.get(chat.id) ?? []
    const existing = routes.find((route) => route.mode === 'turn_review' && route.sourceMessageId === messageId)
    if (existing) {
      await openReviewRoute(existing)
      return
    }
  }
  autoOpenRouteSessions.add(chat.id)
  const result = await window.ggbot.generateReviewRoute({
    sessionId: chat.id,
    mode: 'turn_review',
    sourceMessageId: messageId,
    modelRef: selectedModelRef(chat),
    reasoningEffort: chat.reasoningSelection?.effort,
  }).catch(() => ({ sessionId: chat.id, job: null, error: '无法启动代码审查路线生成，请重试。' }))
  if (result.error) {
    autoOpenRouteSessions.delete(chat.id)
    chat.error = result.error
    if (chat === currentChat) {
      composerError.textContent = chat.error
      composerError.hidden = false
    }
    return
  }
  await refreshReviewRoutes(chat.id)
}

async function regenerateReviewRoute(route: ReviewRoute): Promise<void> {
  if (route.mode === 'turn_review' && route.sourceMessageId) {
    await triggerTurnReview(route.sourceMessageId, { forceRegenerate: true })
    return
  }
  if (route.mode === 'workspace_diff') {
    const { error } = await startWorkspaceDiffReview(route.diffScope ?? 'uncommitted', route.instruction ?? '')
    if (error) {
      currentChat.error = error
      composerError.textContent = error
      composerError.hidden = false
    }
    return
  }
  openCodeTourDialog(route.instruction)
}

function renderReviewJobs(): void {
  const jobs = currentChat.id ? (reviewJobsBySession.get(currentChat.id) ?? []) : []
  reviewJobsList.hidden = jobs.length === 0
  reviewJobsList.replaceChildren(...jobs.map((job) => renderReviewJobItem(job, {
    onCancel: async (jobId) => {
      await window.ggbot.cancelReviewRouteJob(jobId).catch(() => false)
      if (currentChat.id) await refreshReviewRoutes(currentChat.id)
    },
    onRetry: async (failedJob) => {
      await window.ggbot.cancelReviewRouteJob(failedJob.jobId).catch(() => false)
      if (failedJob.mode === 'turn_review' && failedJob.sourceMessageId) {
        await triggerTurnReview(failedJob.sourceMessageId, { forceRegenerate: true })
      } else if (failedJob.mode === 'workspace_diff') {
        const { error } = await startWorkspaceDiffReview(failedJob.diffScope ?? 'uncommitted', failedJob.instruction ?? '')
        if (error) {
          currentChat.error = error
          composerError.textContent = error
          composerError.hidden = false
        }
      } else if (failedJob.mode === 'module_tour' && failedJob.instruction) {
        const result = await startModuleTourGeneration(failedJob.instruction)
        if (result.error) {
          openCodeTourDialog(failedJob.instruction)
          codeTourError.textContent = result.error
          codeTourError.hidden = false
        }
      } else {
        openCodeTourDialog(failedJob.instruction)
      }
    },
  })))
}

function syncActiveStreamPanel(chat: Conversation): void {
  if (chat !== currentChat) return
  const turn = pendingTurns.get(chat)
  const container = messages.querySelector<HTMLLIElement>('[data-stream-screen="true"]')
  if (!turn || !container) {
    renderConversation()
    return
  }
  const stick = locatedMessageId === null && isNearBottom(conversationView)
  updateStreamPanelContent(container, {
    live: turn.live,
    stopping: turn.stopping,
    awaitingApprovalCallIds: awaitingApprovalCallIds(turn),
    onPreviewFile: openFilePreview,
  })
  if (stick) conversationView.scrollTop = conversationView.scrollHeight
}

function renderConversationScope(): void {
  const name = currentProject?.name ?? '默认会话'
  conversationScope.textContent = name
  conversationScope.title = currentProject?.path ?? ''
}

function refreshContextBar(): void {
  const ctx = getCurrentWorkspaceContext()
  contextBar.setLiveStage(pendingTurns.get(currentChat)?.live.stageBudget ?? null)
  void contextBar.refresh({
    sessionId: currentChat.id,
    modelRef: selectedModelRef(currentChat),
    projectId: currentProject?.id ?? null,
    workspacePath: currentChat.id === null ? ctx.workspacePath : null,
    architectEditor: currentChat.architectEditor ?? null,
  })
}

async function jumpToSessionById(id: string): Promise<void> {
  const existing = findConversationById(id)
  if (existing) {
    selectConversation(existing.chat, existing.project)
    return
  }
  const saved = await window.ggbot.getSession(id).catch(() => null)
  if (!saved) return
  const project = projects.find((item) => item.id === saved.projectId)
  const chats = project?.chats ?? defaultChats
  const created: Conversation = {
    id: saved.id,
    title: saved.title,
    modelRef: saved.modelRef,
    workspacePath: saved.workspacePath,
    updatedAt: saved.updatedAt,
    messages: saved.messages,
    draft: '',
    ...(saved.approvalMode !== undefined ? { approvalMode: saved.approvalMode } : {}),
    ...(saved.reviewMode ? { reviewMode: true } : {}),
    ...(saved.architectEditor ? { architectEditor: saved.architectEditor } : {}),
    ...(saved.parentSessionId ? { parentSessionId: saved.parentSessionId } : {}),
    ...(saved.forkFromMessageId ? { forkFromMessageId: saved.forkFromMessageId } : {}),
    ...(saved.modelRef && saved.reasoningEffort !== undefined
      ? { reasoningSelection: { modelRef: saved.modelRef, effort: saved.reasoningEffort } }
      : {}),
  }
  chats.unshift(created)
  selectConversation(created, project)
}

async function forkFromMessage(messageId: string): Promise<void> {
  const sourceChat = currentChat
  const sourceProject = currentProject
  if (!sourceChat.id || isChatBusy(sourceChat)) return
  try {
    const result = await window.ggbot.forkSession(sourceChat.id, messageId)
    if (result.error || !result.conversation) {
      sourceChat.error = result.error ?? '分叉会话失败，请重试。'
      if (sourceChat === currentChat) {
        composerError.textContent = sourceChat.error
        composerError.hidden = false
      }
      return
    }
    const saved = result.conversation
    const owner = saved.projectId ? projects.find((item) => item.id === saved.projectId) : sourceProject ?? undefined
    const chats = owner?.chats ?? defaultChats
    const forked: Conversation = {
      id: saved.id,
      title: saved.title,
      modelRef: saved.modelRef,
      workspacePath: saved.workspacePath,
      updatedAt: saved.updatedAt,
      messages: saved.messages,
      draft: '',
      ...(saved.approvalMode !== undefined ? { approvalMode: saved.approvalMode } : {}),
      ...(saved.reviewMode ? { reviewMode: true } : {}),
      ...(saved.architectEditor ? { architectEditor: saved.architectEditor } : {}),
      ...(saved.parentSessionId ? { parentSessionId: saved.parentSessionId } : {}),
      ...(saved.forkFromMessageId ? { forkFromMessageId: saved.forkFromMessageId } : {}),
      ...(saved.modelRef && saved.reasoningEffort !== undefined
        ? { reasoningSelection: { modelRef: saved.modelRef, effort: saved.reasoningEffort } }
        : {}),
    }
    chats.unshift(forked)
    selectConversation(forked, owner)
    announcements.textContent = `已分叉并切换至「${forked.title}」`
  } catch {
    sourceChat.error = '分叉会话失败，请重试。'
    if (sourceChat === currentChat) {
      composerError.textContent = sourceChat.error
      composerError.hidden = false
    }
  }
}

function renderConversation(options: { preserveScroll?: boolean } = {}): void {
  cancelPendingPreviewRender()
  const preserveScroll = options.preserveScroll ?? !isNearBottom(conversationView)
  const retainedScroll = (locatedMessageId !== null || preserveScroll) ? conversationView.scrollTop : null
  const restoreLocatedFocus = document.activeElement instanceof HTMLElement
    && (document.activeElement.dataset.messageId === locatedMessageId
      || document.activeElement.querySelector('[data-message-id="' + CSS.escape(locatedMessageId ?? '') + '"]') !== null)
  const turn = pendingTurns.get(currentChat)
  const chatMessages = currentChat.messages ?? []
  const sessionRoutes = currentChat.id ? (reviewRoutesBySession.get(currentChat.id) ?? []) : []
  const sessionJobs = currentChat.id ? (reviewJobsBySession.get(currentChat.id) ?? []) : []
  const hasWorkspace = Boolean(getCurrentWorkspaceContext().effectivePath)
  const activeRouteId = reviewGuide.getActiveRouteId()
  const activeRouteNodeIndex = reviewGuide.getActiveNodeIndex()
  const routesBySourceMessage = new Map<string, ReviewRoute[]>()
  const standaloneRoutes: ReviewRoute[] = []
  const messageIdSet = new Set(chatMessages.map((msg) => msg.id))

  for (const route of [...sessionRoutes].reverse()) {
    if (route.sourceMessageId && messageIdSet.has(route.sourceMessageId)) {
      const list = routesBySourceMessage.get(route.sourceMessageId) ?? []
      list.push(route)
      routesBySourceMessage.set(route.sourceMessageId, list)
    } else {
      standaloneRoutes.push(route)
    }
  }

  const callbacks = {
    locatedMessageId,
    onCopyId: copyMessageId,
    onCopyText: copyText,
    onPreviewFile: openFilePreview,
    onOpenUrl: openExternalUrl,
    isRawSource: (id: string) => rawMarkdownMessageIds.has(id),
    onToggleRawSource: toggleMessageRawSource,
    getTurnReviewAction: (messageId: string) => {
      if (!hasWorkspace || !currentChat.id) return null
      const runningJob = sessionJobs.find(
        (job) => job.status === 'running' && job.mode === 'turn_review' && job.sourceMessageId === messageId,
      )
      if (runningJob) {
        return { label: '路线生成中…', title: '正在分析本轮改动并生成代码审查路线', disabled: true }
      }
      const existing = routesBySourceMessage.get(messageId)?.at(-1)
      if (existing) {
        return {
          label: `打开路线 (${existing.checkedNodeIds.length}/${existing.nodes.length})`,
          title: `打开审查路线：${existing.title}`,
          active: existing.id === activeRouteId,
        }
      }
      const changes = extractTurnChanges(chatMessages, messageId)
      if (changes.files.length === 0) return null
      return {
        label: '审查路线',
        title: `为本轮修改的 ${changes.files.length} 个文件生成代码审查路线`,
      }
    },
    onTriggerTurnReview: (messageId: string) => {
      void triggerTurnReview(messageId)
    },
    ...(currentChat.id && !isChatBusy(currentChat) ? {
      onForkMessage: (messageId: string) => {
        void forkFromMessage(messageId)
      },
    } : {}),
  }
  const blocks = buildConversationBlocks(
    chatMessages,
    turn?.retryMessageId ? { hideTailAfterMessageId: turn.retryMessageId } : undefined,
  )
  const items: HTMLLIElement[] = []
  for (const block of blocks) {
    items.push(renderConversationBlock(block, callbacks))
    if (block.kind === 'message' && block.message.role === 'assistant') {
      for (const route of routesBySourceMessage.get(block.message.id) ?? []) {
        items.push(renderReviewRouteCard(route, {
          active: route.id === activeRouteId,
          activeNodeIndex: activeRouteNodeIndex,
          mapExpanded: expandedCardRouteMaps.has(route.id),
          onToggleMap: toggleRouteCardMap,
          onOpen: (targetRoute, startIndex) => void openReviewRoute(targetRoute, startIndex),
          onRegenerate: (targetRoute) => void regenerateReviewRoute(targetRoute),
          onDelete: (targetRoute) => void removeReviewRoute(targetRoute),
        }))
      }
    }
  }
  for (const route of standaloneRoutes) {
    items.push(renderReviewRouteCard(route, {
      active: route.id === activeRouteId,
      activeNodeIndex: activeRouteNodeIndex,
      mapExpanded: expandedCardRouteMaps.has(route.id),
      onToggleMap: toggleRouteCardMap,
      onOpen: (targetRoute, startIndex) => void openReviewRoute(targetRoute, startIndex),
      onRegenerate: (targetRoute) => void regenerateReviewRoute(targetRoute),
      onDelete: (targetRoute) => void removeReviewRoute(targetRoute),
    }))
  }
  const sessionArenas = currentChat.id ? (arenaRunsBySession.get(currentChat.id) ?? []) : []
  for (const run of [...sessionArenas].reverse()) {
    items.push(renderArenaRunCard(run, {
      onOpen: (targetRun) => arenaWorkbench.openWorkbench(targetRun),
      onCancel: (runId) => { void window.ggbot.arenaCancelRun(runId) },
      onDiscard: (runId) => {
        if (window.confirm('确认放弃本场赛马的所有改动并清理临时 Worktree？')) {
          void window.ggbot.arenaDiscardRun(runId)
        }
      },
      onDelete: (runId) => {
        if (window.confirm('移除此条赛马记录？')) {
          void window.ggbot.arenaDeleteRun(runId)
        }
      },
    }))
  }
  if (currentChat.pendingText !== undefined) {
    items.push(renderChatBubble({ role: 'user', text: currentChat.pendingText }, callbacks))
  }
  if (turn) {
    items.push(renderStreamPanel({
      live: turn.live,
      stopping: turn.stopping,
      awaitingApprovalCallIds: awaitingApprovalCallIds(turn),
      onPreviewFile: openFilePreview,
    }))
  }
  if (currentChat.replyPreview) {
    items.push(renderChatBubble({ role: 'assistant', text: currentChat.replyPreview }, callbacks, { preview: true }))
  }

  renderConversationScope()
  chatTitle.textContent = currentChat.title
  chatTitle.title = currentChat.title
  welcome.hidden = items.length > 0 || currentChat.messages === null
  messages.hidden = items.length === 0
  messages.replaceChildren(...items)
  composerError.textContent = currentChat.error ?? ''
  composerError.hidden = !currentChat.error
  composerMcpStatus.textContent = currentChat.mcpIssues?.join('\n') ?? ''
  composerMcpStatus.hidden = !currentChat.mcpIssues?.length
  conversationView.scrollTop = retainedScroll ?? conversationView.scrollHeight
  syncLatestMessageButton()
  if (restoreLocatedFocus) messages.querySelector<HTMLElement>('[tabindex="-1"]')?.focus({ preventScroll: true })
}

function selectedModelRef(chat: Conversation): string | null {
  const modelRef = chat.modelRef ?? modelOptions.keys().next().value
  return modelRef && modelOptions.has(modelRef) ? modelRef : null
}

function isChatBusy(chat: Conversation): boolean {
  return pendingTurns.has(chat) || chat.selectingModel === true || deletingChats.has(chat)
}

function closeChatMenu(): void {
  if (chatMenu.matches(':popover-open')) chatMenu.hidePopover()
}

function syncChatMenuActions(chat: Conversation): void {
  const disabled = String(isChatBusy(chat))
  renameChat.setAttribute('aria-disabled', disabled)
  deleteChat.setAttribute('aria-disabled', disabled)
  for (const action of ['skill', 'mcp']) {
    chatMenu.querySelector('[data-chat-action="' + action + '"]')?.setAttribute('aria-disabled',
      String(deletingChats.has(chat) || (chat.id === null && isChatBusy(chat))))
  }
}

function openChatMenu(
  chat: Conversation,
  project: Project | undefined,
  trigger: HTMLButtonElement,
  x: number,
  y: number,
  alignRight = false,
): void {
  closeChatMenu()
  chatMenuTarget = { chat, project, trigger }
  trigger.setAttribute('aria-expanded', 'true')
  syncChatMenuActions(chat)
  chatMenu.showPopover({ source: trigger })
  const { width, height } = chatMenu.getBoundingClientRect()
  chatMenu.style.left = Math.max(0, Math.min(alignRight ? x - width : x, window.innerWidth - Math.ceil(width))) + 'px'
  chatMenu.style.top = Math.max(0, Math.min(y, window.innerHeight - Math.ceil(height))) + 'px'
  chatMenuActions[0].focus({ preventScroll: true })
}

function backgroundApproval(sessionId: string | null) {
  return [...backgroundApprovals.values()].find(({ request }) => request.background?.sessionId === sessionId)
    ?? backgroundApprovals.values().next().value
}

async function refreshBackgroundWork(): Promise<void> {
  const revision = ++backgroundRefresh
  const state = await window.ggbot.getBackgroundWork().catch(() => null)
  if (!state || revision !== backgroundRefresh) return
  backgroundWork = state.tasks
  const active = new Set(state.approvals.map(({ approvalId }) => approvalId))
  for (const id of backgroundApprovals.keys()) if (!active.has(id)) backgroundApprovals.delete(id)
  for (const request of state.approvals) {
    if (!backgroundApprovals.has(request.approvalId)) backgroundApprovals.set(request.approvalId, { request, answering: false })
  }
  renderSidebar()
  syncComposer()
}

function renderBackgroundTasks(): void {
  const tasks = backgroundWork.filter(({ parentId }) => parentId === currentChat.id)
  const view = JSON.stringify(tasks.map((task) => [task, stoppingBackground.has(task.agentId)]))
  if (view === renderedBackground) return
  renderedBackground = view
  backgroundTasks.hidden = !tasks.length
  backgroundTasks.replaceChildren(...tasks.map(({ agentId, parentId, description, status }) => {
    const item = document.createElement('li')
    const label = document.createElement('span')
    label.textContent = (status === 'queued' ? '排队中' : '运行中') + ' · ' + description
    const stop = document.createElement('button')
    stop.type = 'button'
    stop.className = 'secondary-button'
    stop.textContent = '取消'
    stop.setAttribute('aria-label', '取消后台任务 ' + description)
    stop.disabled = stoppingBackground.has(agentId)
    stop.addEventListener('click', async () => {
      stoppingBackground.add(agentId)
      stop.disabled = true
      const cancelled = await window.ggbot.cancelBackground(parentId, agentId).catch(() => false)
      stoppingBackground.delete(agentId)
      await refreshBackgroundWork()
      if (!cancelled && backgroundWork.some((task) => task.agentId === agentId)) {
        announcements.textContent = '无法取消后台任务，请重试。'
        stop.disabled = false
      }
    })
    item.append(label, stop)
    return item
  }))
}

function syncComposer(): void {
  sessionTags.setSession(currentChat.id)
  renderBackgroundTasks()
  renderReviewJobs()
  const loading = !historyReady || !modelLoaded || currentChat.messages === null
  const turn = pendingTurns.get(currentChat)
  const foreground = turn?.approvals.values().next().value
  const approval = foreground ?? backgroundApproval(currentChat.id)
  const busy = isChatBusy(currentChat)
  contextBar.setBusy(busy)
  if (chatMenuTarget) syncChatMenuActions(chatMenuTarget.chat)
  const modelRef = selectedModelRef(currentChat)
  const needsSetup = modelLoaded && modelOptions.size === 0
  const model = modelRef === null ? undefined : modelOptions.get(modelRef)
  const previous = currentChat.reasoningSelection
  const currentEffort = previous?.modelRef === modelRef ? previous.effort : undefined
  const level = model?.reasoningLevels.find(({ effort }) => effort === currentEffort) ?? model?.reasoningLevels[0]
  currentChat.reasoningSelection = model && level ? { modelRef: model.id, effort: level.effort } : undefined
  modelPicker.sync(model, level, loading || busy, needsSetup)
  architectEditorPicker.sync(
    currentChat.architectEditor,
    modelRef,
    loading || busy || currentChat.selectingArchitectEditor === true,
  )
  approvalPicker.sync(
    currentChat.approvalMode ?? defaultApprovalModeSetting,
    !historyReady || deletingChats.has(currentChat) || currentChat.selectingApprovalMode === true || (currentChat.id === null && busy),
  )
  const hasWorkspace = Boolean(getCurrentWorkspaceContext().effectivePath)
  syncExecModeUi(loading || busy || currentChat.selectingArchitectEditor === true)
  const reviewEnabled = currentChat.reviewMode === true
  composerReviewMode.disabled = !historyReady || !modelLoaded || deletingChats.has(currentChat) || !hasWorkspace
  composerReviewMode.classList.toggle('is-active', reviewEnabled)
  composerReviewMode.setAttribute('aria-pressed', String(reviewEnabled))
  composerReviewBadge.hidden = !reviewEnabled
  composerReviewMode.title = !hasWorkspace
    ? '请先选择项目或绑定工作区目录后再使用辅助审查'
    : reviewEnabled
      ? '辅助审查（已开启本轮自动审查）：点击切换本轮审查或 Git 工作区改动审查'
      : '辅助审查：切换本轮审查与 Git 工作区改动审查'
  renderReviewMenu()
  composerCodeTour.disabled = !historyReady || !modelLoaded || deletingChats.has(currentChat) || modelRef === null || !hasWorkspace
  composerCodeTour.title = hasWorkspace
    ? '指定任意功能模块，生成循序渐进的代码导览路线'
    : '请先选择项目或绑定工作区目录后再使用模块导览'
  const activeTools: string[] = []
  if (reviewEnabled) activeTools.push('自动审查')
  composerTools.disabled = !historyReady || !modelLoaded || deletingChats.has(currentChat)
  composerTools.classList.toggle('is-active', activeTools.length > 0)
  composerToolsBadge.hidden = activeTools.length === 0
  composerToolsBadge.textContent = activeTools[0] ?? ''
  composerTools.title = activeTools.length > 0
    ? `更多功能（已开启：${activeTools.join('、')}）`
    : '更多功能：辅助审查、理解模块'
  if (composerTools.disabled) closeToolsMenu()
  composerModelSettings.hidden = !needsSetup
  sendButton.disabled = loading || busy || arenaStarting || !messageInput.value.trim()
  retryTurn.hidden = busy || !retryableMessage(currentChat.messages ?? [])
  retryTurn.disabled = loading || modelRef === null
  sendButton.hidden = turn !== undefined
  stopButton.hidden = !turn
  stopButton.disabled = turn?.stopping === true
  approvalPanel.hidden = !approval
  const approvalSession = approval?.request.background?.sessionId
  const otherChat = approvalSession && approvalSession !== currentChat.id
  const approvalTitle = otherChat
    ? [...defaultChats, ...projects.flatMap(({ chats }) => chats)].find(({ id }) => id === approvalSession)?.title ?? '其他会话'
    : ''
  approvalReason.textContent = approval?.request.reason ?? ''
  approvalReason.hidden = !approval?.request.reason
  approvalDescription.textContent = approval
    ? [approvalTitle, approval.request.background?.agentId, approval.request.label, approval.request.arguments].filter(Boolean).join(' · ') : ''
  approveTool.disabled = rejectTool.disabled = approval?.answering === true || (!!foreground && turn?.stopping === true)

  if (!historyReady || !modelLoaded || currentChat.loading) composerHint.textContent = '正在读取本地数据…'
  else if (currentChat.messages === null) composerHint.textContent = ''
  else if (turn?.stopping) composerHint.textContent = '正在停止本轮…'
  else if (approval) composerHint.textContent = '正在等待工具审批…'
  else if (turn) composerHint.textContent = '正在等待模型回复…'
  else if (currentChat.selectingModel) composerHint.textContent = '正在保存模型选择…'
  else if (deletingChats.has(currentChat)) composerHint.textContent = '正在删除会话…'
  else if (needsSetup) composerHint.textContent = '发送前请先配置模型。'
  else if (modelRef === null) composerHint.textContent = '此会话的模型已不可用，请重新选择。'
  else if (arenaStarting) composerHint.textContent = '正在创建隔离 Worktree 并启动双模型赛马…'
  else if (composerArenaSelected) composerHint.textContent = '双模型赛马模式 · Enter 发起赛马（隔离 Worktree，不修改主工作区）'
  else composerHint.textContent = 'Enter 发送 · Shift + Enter 换行'
}

function currentExecMode(): ExecMode {
  if (composerArenaSelected) return 'arena'
  return currentChat.architectEditor?.enabled === true ? 'collab' : 'normal'
}

function arenaLaunchContext(): ArenaLaunchContext {
  const ctx = getCurrentWorkspaceContext()
  return {
    sessionId: currentChat.id,
    projectId: currentProject?.id ?? null,
    workspacePath: ctx.workspacePath,
    effectivePath: ctx.effectivePath,
    defaultModelRef: selectedModelRef(currentChat),
  }
}

function showExecModePanel(mode: ExecMode): void {
  for (const tab of composerModeTabs) {
    const selected = tab.dataset.execMode === mode
    tab.setAttribute('aria-selected', String(selected))
    tab.tabIndex = selected ? 0 : -1
  }
  for (const panel of composerModePanels) panel.hidden = panel.dataset.modePanel !== mode
  if (mode === 'arena') void arenaWorkbench.prepare(arenaLaunchContext())
}

function syncExecModeUi(locked: boolean): void {
  const mode = currentExecMode()
  composerModeLabel.textContent = mode === 'arena' ? '双模型赛马' : mode === 'collab' ? '分工模式' : '常规模式'
  composerMode.classList.toggle('is-active', mode !== 'normal')
  composerMode.disabled = !historyReady || !modelLoaded || deletingChats.has(currentChat)
  composerMode.title = mode === 'collab'
    ? `分工模式：${architectEditorPicker.summary()}`
    : mode === 'arena'
      ? '双模型赛马：在输入框写需求并发送即可发起；点击切换执行模式'
      : '执行模式：常规 / 分工 / 双模型赛马'
  messageInput.placeholder = mode === 'arena' ? '描述要让两位选手并行实现的需求…' : '输入消息…'
  composerTabsDisabled(locked)
  if (composerMode.disabled && composerModeMenu.matches(':popover-open')) composerModeMenu.hidePopover()
}

function composerTabsDisabled(locked: boolean): void {
  for (const tab of composerModeTabs) tab.disabled = locked && tab.dataset.execMode !== 'arena'
}

function closeModeMenu(): void {
  if (composerModeMenu.matches(':popover-open')) composerModeMenu.hidePopover()
}

function selectExecMode(mode: ExecMode): void {
  composerArenaSelected = mode === 'arena'
  architectEditorPicker.setEnabled(mode === 'collab')
  showExecModePanel(mode)
  syncComposer()
  const hint = { normal: '已切换为常规模式', collab: '已切换为分工模式', arena: '已切换为双模型赛马模式' }[mode]
  announcements.textContent = hint
}

composerModeMenu.addEventListener('beforetoggle', (event) => {
  if ((event as ToggleEvent).newState === 'open') showExecModePanel(currentExecMode())
})
for (const tab of composerModeTabs) {
  tab.addEventListener('click', () => selectExecMode(tab.dataset.execMode as ExecMode))
}

async function startArenaFromComposer(text: string): Promise<void> {
  if (arenaStarting) return
  arenaStarting = true
  composerError.hidden = true
  syncComposer()
  const error = await arenaWorkbench.start(arenaLaunchContext(), text)
  arenaStarting = false
  if (error) {
    composerError.textContent = error
    composerError.hidden = false
  } else {
    messageInput.value = ''
    currentChat.draft = ''
  }
  syncComposer()
}

async function loadConversation(chat: Conversation, id: string): Promise<void> {
  try {
    const conversation = await window.ggbot.getSession(id)
    chat.messages = conversation?.messages ?? null
    if (conversation) {
      chat.modelRef = conversation.modelRef
      chat.workspacePath = conversation.workspacePath
      chat.approvalMode = conversation.approvalMode
      chat.reviewMode = conversation.reviewMode === true
      chat.architectEditor = conversation.architectEditor
      chat.parentSessionId = conversation.parentSessionId
      chat.forkFromMessageId = conversation.forkFromMessageId
      chat.reasoningSelection = conversation.modelRef && conversation.reasoningEffort !== undefined
        ? { modelRef: conversation.modelRef, effort: conversation.reasoningEffort } : undefined
      void refreshReviewRoutes(id)
      void refreshArenaRuns(id)
    }
    chat.error = conversation ? undefined : '找不到这段会话。'
  } catch {
    chat.error = '无法读取会话，请重新打开后重试。'
  } finally {
    chat.loading = false
    if (chat === currentChat) {
      renderConversation()
      syncComposer()
      syncWorkspacePanels()
      refreshContextBar()
      void forkTree.refresh()
    }
  }
}

async function refreshSubagentEvents(chat: Conversation, id: string): Promise<void> {
  if (pendingTurns.has(chat)) return
  const saved = await window.ggbot.getSession(id).catch(() => null)
  if (!saved || pendingTurns.has(chat) || deletingChats.has(chat)) return
  if ((chat.updatedAt ?? 0) < saved.updatedAt) {
    chat.updatedAt = saved.updatedAt
    const chats = projects.find(({ chats }) => chats.includes(chat))?.chats ?? defaultChats
    chats.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    renderSidebar()
  }
  if (chat.messages === null) return
  const present = new Set(chat.messages.map(({ id }) => id))
  const events = saved.messages.filter(({ role, id }) => role === 'agent_event' && !present.has(id))
  if (!events.length || saved.messages.length < chat.messages.length) return
  chat.messages = saved.messages
  if (chat === currentChat) {
    renderConversation()
    refreshContextBar()
    void forkTree.refresh()
    announcements.textContent = '后台子 Agent 已结束'
  }
}

async function refreshChangedSession(id: string): Promise<void> {
  const findChat = () => [...defaultChats, ...projects.flatMap(({ chats }) => chats)].find((chat) => chat.id === id)
  const chat = findChat()
  if (chat) return refreshSubagentEvents(chat, id)
  if (!historyReady || [...pendingTurns.keys()].some(({ id }) => id === null)) return
  const saved = await window.ggbot.getSession(id).catch(() => null)
  if (!saved || findChat() || [...pendingTurns.keys()].some(({ id }) => id === null)) return
  const project = projects.find(({ id }) => id === saved.projectId)
  const chats = project?.chats ?? defaultChats
  const {
    title, modelRef, workspacePath, updatedAt, reasoningEffort, approvalMode, reviewMode, architectEditor,
    parentSessionId, forkFromMessageId,
  } = saved
  chats.push({ id, title, modelRef, workspacePath, updatedAt, messages: null, draft: '',
    ...(approvalMode !== undefined && { approvalMode }),
    ...(reviewMode ? { reviewMode: true } : {}),
    ...(architectEditor ? { architectEditor } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(forkFromMessageId ? { forkFromMessageId } : {}),
    ...(modelRef && reasoningEffort !== undefined && { reasoningSelection: { modelRef, effort: reasoningEffort } }) })
  chats.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
  renderSidebar()
}

function selectConversation(chat: Conversation, project?: Project): void {
  modelPicker.close()
  approvalPicker.close()
  closeToolsMenu()
  architectEditorPicker.close()
  closeModeMenu()
  closeReviewMenu()
  contextBar.close()
  forkTree.close()
  if (chat !== currentChat) {
    locatedMessageId = null
    sessionTags.close()
    setLookupOpen(false)
    reviewGuide.clearRoute(true)
    workspaceDiffStatus = null
    workspaceDiffInspectSeq++
  }
  currentChat = chat
  currentProject = project ?? null
  if (project) {
    project.activeChat = chat
    project.collapsed = false
    collapsedSearchProjects.delete(project)
  }
  messageInput.value = chat.draft
  announcements.textContent = ''
  if (chat.id !== null && chat.messages === null && !chat.loading) {
    chat.loading = true
    chat.error = undefined
    void loadConversation(chat, chat.id)
  } else if (chat.id !== null) {
    void refreshReviewRoutes(chat.id)
    void refreshArenaRuns(chat.id)
  }
  renderSidebar()
  renderConversation({ preserveScroll: false })
  syncComposer()
  syncWorkspacePanels()
  refreshContextBar()
  void forkTree.setSession(chat.id)
  closeNarrowSidebar()
  messageInput.focus()
}

function loadModelOptions(): void {
  const options = modelSettings.getModelOptions()
  modelOptions = new Map(options.map((model) => [model.id, model]))
  modelPicker.setOptions(options)
  architectEditorPicker.setModels(options)
  arenaWorkbench.setModels(options)
  approvalSettings.setModels(options)
  modelLoaded = true
  syncComposer()
  refreshContextBar()
}

async function selectConversationArchitectEditor(config: ArchitectEditorConfig): Promise<void> {
  const chat = currentChat
  if (deletingChats.has(chat) || chat.selectingArchitectEditor) return
  if (chat.id === null) {
    chat.architectEditor = config
    syncComposer()
    refreshContextBar()
    announcements.textContent = config.enabled ? '已开启架构师/执笔人分工模式' : '已关闭架构师/执笔人分工模式'
    return
  }

  chat.selectingArchitectEditor = true
  syncComposer()
  try {
    const error = await window.ggbot.setSessionArchitectEditor(chat.id, config)
    chat.error = error ?? undefined
    if (error === null) {
      chat.architectEditor = config
      announcements.textContent = config.enabled ? '已保存架构师/执笔人分工配置' : '已关闭架构师/执笔人分工模式'
    }
  } catch {
    chat.error = '无法保存分工模式配置，请重试。'
  } finally {
    chat.selectingArchitectEditor = false
    if (chat === currentChat) {
      composerError.textContent = chat.error ?? ''
      composerError.hidden = !chat.error
      syncComposer()
      refreshContextBar()
    }
  }
}

async function selectConversationApprovalMode(mode: ApprovalMode): Promise<void> {
  const chat = currentChat
  if (deletingChats.has(chat) || chat.selectingApprovalMode) return
  if (chat.id === null) {
    chat.approvalMode = mode
    syncComposer()
    announcements.textContent = '已切换为' + approvalModeMeta(mode).label
    return
  }

  chat.selectingApprovalMode = true
  syncComposer()
  try {
    const error = await window.ggbot.setSessionApprovalMode(chat.id, mode)
    chat.error = error ?? undefined
    if (error === null) {
      chat.approvalMode = mode
      announcements.textContent = '已切换为' + approvalModeMeta(mode).label
    }
  } catch {
    chat.error = '无法保存会话的审批模式，请重试。'
  } finally {
    chat.selectingApprovalMode = false
    if (chat === currentChat) {
      composerError.textContent = chat.error ?? ''
      composerError.hidden = !chat.error
      syncComposer()
    }
  }
}

async function selectConversationModel(modelRef: string, effort?: string): Promise<void> {
  const chat = currentChat
  const model = modelOptions.get(modelRef)
  if (isChatBusy(chat) || !model) return
  effort ??= model.reasoningLevels[0]?.effort

  function applySelection(): void {
    chat.modelRef = modelRef
    chat.reasoningSelection = effort === undefined ? undefined : { modelRef, effort }
  }

  if (chat.id === null) {
    applySelection()
    syncComposer()
    refreshContextBar()
    return
  }

  chat.selectingModel = true
  syncComposer()
  try {
    const error = await window.ggbot.setSessionModel(chat.id, modelRef, effort)
    chat.error = error ?? undefined
    if (error === null) applySelection()
  } catch {
    chat.error = '无法保存会话的模型选择，请重试。'
  } finally {
    chat.selectingModel = false
    if (chat === currentChat) {
      composerError.textContent = chat.error ?? ''
      composerError.hidden = !chat.error
      syncComposer()
      refreshContextBar()
    }
  }
}

function renderPage(): void {
  const nextSettings = location.hash === modelSettingsNav.hash ? 'models'
    : location.hash === skillSettingsNav.hash ? 'skills'
      : location.hash === mcpSettingsNav.hash ? 'mcp'
        : location.hash === approvalSettingsNav.hash ? 'approval'
          : location.hash === usageSettingsNav.hash ? 'usage' : null
  if (nextSettings === currentSettings) return

  const wasSettings = currentSettings !== null
  if (currentSettings === 'models') modelSettings.hide()
  if (currentSettings === 'skills') onlineSkills.close()
  if (currentSettings === 'mcp') onlineMcp.close()
  currentSettings = nextSettings
  const showSettings = nextSettings !== null
  workspace.hidden = showSettings
  settingsPage.hidden = !showSettings
  document.title = showSettings ? '设置 · ggbot' : 'ggbot'
  modelSettingsView.hidden = nextSettings !== 'models'
  skillSettingsView.hidden = nextSettings !== 'skills'
  mcpSettingsView.hidden = nextSettings !== 'mcp'
  approvalSettingsView.hidden = nextSettings !== 'approval'
  usageSettingsView.hidden = nextSettings !== 'usage'
  for (const [link, page] of [
    [modelSettingsNav, 'models'],
    [skillSettingsNav, 'skills'],
    [mcpSettingsNav, 'mcp'],
    [approvalSettingsNav, 'approval'],
    [usageSettingsNav, 'usage'],
  ] as const) {
    const active = nextSettings === page
    if (active) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  if (showSettings) {
    if (!wasSettings) {
      modelPicker.close()
      approvalPicker.close()
      closeToolsMenu()
      architectEditorPicker.close()
      closeModeMenu()
      closeReviewMenu()
      sessionTags.close()
      contextBar.close()
      forkTree.close()
      closeNarrowSidebar()
    }
    if (nextSettings === 'skills') {
      skillSettingsTitle.focus()
      void skillLibrary.load()
    } else if (nextSettings === 'mcp') {
      mcpSettingsTitle.focus()
      void loadMcpLibrary()
    } else if (nextSettings === 'approval') {
      approvalSettings.show()
      approvalSettingsTitle.focus()
    } else if (nextSettings === 'usage') {
      usageDashboard.show()
      usageSettingsTitle.focus()
    } else {
      modelSettings.show()
      settingsTitle.focus()
    }
  } else {
    const opener = settingsOpener === openSettings && !isSidebarVisible() ? openSidebar : settingsOpener
    const focusTarget = opener ?? messageInput
    focusTarget.focus()
    settingsOpener = null
    refreshContextBar()
  }
  webPreview?.syncLayout()
}

function selectProject(project: Project): void {
  search.value = ''
  selectConversation(project.activeChat, project)
}

function newProjectChat(project: Project): void {
  search.value = ''
  selectConversation(project.draftChat, project)
}

function handleProjectAction(project: Project, action: ProjectAction, trigger: HTMLButtonElement): void {
  if (action === 'delete') {
    void removeProject(project)
    return
  }
  if (action === 'edit' || action === 'skill') {
    openProjectEditor({ project }, trigger, action === 'skill')
    return
  }

  void openProjectMcp(project)
}

async function removeProject(project: Project): Promise<void> {
  if (!window.confirm('移除项目「' + project.name + '」？会话将移到默认会话，本地文件夹会保留。')) return
  try {
    const error = await window.ggbot.deleteProject(project.id)
    if (error) {
      showProjectError(error)
      return
    }
    const index = projects.indexOf(project)
    if (index === -1) return
    projects.splice(index, 1)
    collapsedSearchProjects.delete(project)
    defaultChats.unshift(...project.chats)
    projectError.hidden = true
    if (currentProject === project) selectConversation(project.chats.includes(currentChat) ? currentChat : defaultDraft)
    else renderSidebar()
  } catch {
    showProjectError('无法移除项目，请重试。')
  }
}

async function chooseProjectFolder(): Promise<void> {
  newProject.disabled = true
  projectError.hidden = true
  let folder: ProjectFolder | null
  try {
    folder = await window.ggbot.pickProjectFolder()
  } catch {
    showProjectError('无法打开文件夹选择器，请重试。')
    return
  } finally {
    newProject.disabled = false
    if (!sidebar.inert) newProject.focus()
  }
  if (!folder) return

  const existing = projects.find((project) => project.path === folder.path)
  if (existing) {
    selectProject(existing)
    announcements.textContent = '已打开项目 ' + existing.name
    return
  }

  openProjectEditor({ folder }, newProject)
}

function openProjectEditor(editor: ProjectEditor, trigger: HTMLButtonElement, focusSkills = false): void {
  projectEditor = editor
  const editing = 'project' in editor
  projectDialogTitle.textContent = editing ? '编辑项目' : '新建项目'
  projectFolder.textContent = editor.folder?.path ?? (editing ? editor.project.path : '')
  projectNameLabel.textContent = editing ? '项目名称' : '项目名称（可选）'
  projectName.value = editing ? editor.project.name : ''
  projectName.placeholder = editing ? '' : editor.folder.defaultName
  projectName.required = editing
  projectName.setCustomValidity('')
  projectNameHint.hidden = editing
  projectFormError.hidden = true
  projectSubmit.textContent = editing ? '保存' : '创建项目'
  trigger.focus()
  projectDialog.showModal()
  projectName.focus()
  void projectSkills.load(editing ? window.ggbot.listProjectSkillIds(editor.project.id) : Promise.resolve([]))
    .then((loaded) => {
      if (loaded && focusSkills && projectEditor === editor && projectDialog.open) projectSkills.focus()
    })
}

async function saveProject(event: SubmitEvent): Promise<void> {
  event.preventDefault()
  const editor = projectEditor
  if (!editor || !projectDialog.open || projectSubmit.disabled) return

  const editing = 'project' in editor
  const path = editor.folder?.path ?? (editing ? editor.project.path : '')
  const name = projectName.value.trim() || (editing ? '' : editor.folder.defaultName)
  if (name === '') {
    projectName.setCustomValidity('请输入项目名称。')
    projectName.reportValidity()
    return
  }
  if (projects.some((project) => project.path === path && (!editing || project !== editor.project))) {
    projectFormError.textContent = '此文件夹已关联到另一个项目。'
    projectFormError.hidden = false
    return
  }
  let record: ProjectRecord
  projectSubmit.disabled = true
  try {
    record = await window.ggbot.saveProject({ id: editing ? editor.project.id : null, name, path, skillIds: projectSkills.value() })
  } catch {
    projectFormError.textContent = '无法保存项目，请重试。'
    projectFormError.hidden = false
    return
  } finally {
    projectSubmit.disabled = false
  }

  if (projectEditor === editor && projectDialog.open) projectDialog.close()
  if ('project' in editor) {
    const project = editor.project
    Object.assign(project, record)
    if (project === currentProject) {
      renderConversationScope()
      syncWorkspacePanels()
    }
    renderSidebar()
    focusProjectControl(project, '.project-menu-trigger')
    announcements.textContent = '已保存项目 ' + name
    return
  }

  const existing = projects.find(({ id }) => id === record.id)
  const project = existing ?? createProjectRecord(record)
  project.name = record.name
  if (!existing) projects.unshift(project)
  selectProject(project)
  announcements.textContent = '已创建项目 ' + name
}

newProject.addEventListener('click', () => void chooseProjectFolder())
changeProjectFolder.addEventListener('click', async () => {
  const editor = projectEditor
  if (!editor || projectSubmit.disabled) return
  projectSubmit.disabled = changeProjectFolder.disabled = true
  try {
    const folder = await window.ggbot.pickProjectFolder()
    if (!folder || !projectDialog.open || editor !== projectEditor) return
    editor.folder = folder
    projectFolder.textContent = folder.path
    if (!('project' in editor)) projectName.placeholder = folder.defaultName
    projectFormError.hidden = true
  } catch {
    projectFormError.textContent = '无法打开文件夹选择器，请重试。'
    projectFormError.hidden = false
  } finally {
    projectSubmit.disabled = changeProjectFolder.disabled = false
  }
})
projectForm.addEventListener('submit', (event) => void saveProject(event))
projectName.addEventListener('input', () => projectName.setCustomValidity(''))
projectDialog.addEventListener('close', () => {
  if (!projectDialog.open) projectEditor = null
})
document.querySelector('#close-project')!.addEventListener('click', () => projectDialog.close())
document.querySelector('#cancel-project')!.addEventListener('click', () => projectDialog.close())
newChat.addEventListener('click', () => {
  search.value = ''
  selectConversation(defaultDraft)
})
chatMenu.addEventListener('beforetoggle', (event) => {
  if (event.newState === 'closed') {
    chatMenuTarget?.trigger.setAttribute('aria-expanded', 'false')
    chatMenuTarget = null
  }
})

chatMenu.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  event.preventDefault()
  const index = chatMenuActions.findIndex((button) => button === document.activeElement)
  const step = event.key === 'ArrowDown' ? 1 : -1
  chatMenuActions[(index + step + chatMenuActions.length) % chatMenuActions.length].focus()
})

for (const button of chatMenuActions) {
  button.addEventListener('click', () => {
    const target = chatMenuTarget
    if (!target || button.getAttribute('aria-disabled') === 'true') return
    closeChatMenu()
    target.trigger.focus({ preventScroll: true })
    const action = button.dataset.chatAction
    switch (action) {
      case 'skill':
        void openSessionSkillEditor(target.chat, target.project, syncWorkspacePanels)
        break
      case 'mcp':
        void openSessionMcp(target.chat, target.project)
        break
      case 'rename':
        openRenameDialog(target.chat)
        break
      case 'delete':
        void removeChat(target)
        break
    }
  })
}

function openRenameDialog(chat: Conversation): void {
  renameTarget = chat
  renameName.value = chat.title
  renameName.setCustomValidity('')
  renameError.hidden = true
  renameDialog.showModal()
  renameName.select()
}

let activeReviewMenuTab: 'turn_review' | 'workspace_diff' = 'turn_review'
let latestEditedTurnTargetId: string | null = null
let workspaceDiffStatus: WorkspaceDiffStatus | null = null
let inspectingWorkspaceDiff = false
let submittingWorkspaceDiff = false
let workspaceDiffInspectSeq = 0

function closeReviewMenu(): void {
  if (composerReviewMenu.matches(':popover-open')) composerReviewMenu.hidePopover()
}

function setReviewMenuTab(tab: 'turn_review' | 'workspace_diff'): void {
  activeReviewMenuTab = tab
  const isTurn = tab === 'turn_review'
  reviewTabTurn.setAttribute('aria-selected', String(isTurn))
  reviewTabTurn.tabIndex = isTurn ? 0 : -1
  reviewTabWorkspace.setAttribute('aria-selected', String(!isTurn))
  reviewTabWorkspace.tabIndex = isTurn ? -1 : 0
  reviewPanelTurn.hidden = !isTurn
  reviewPanelWorkspace.hidden = isTurn
}

function findLatestEditedTurn(chat: Conversation): {
  messageId: string
  fileCount: number
  changedLines: number
} | null {
  const list = chat.messages ?? []
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i]
    if (msg.role !== 'assistant' || !msg.id) continue
    const summary = extractTurnChanges(list, msg.id)
    if (summary.files.length > 0 && summary.assistantMessageId) {
      return {
        messageId: summary.assistantMessageId,
        fileCount: summary.files.length,
        changedLines: summary.changedLines,
      }
    }
  }
  return null
}

function getSelectedWorkspaceDiffScope(): WorkspaceDiffScope {
  return reviewScopeUnstaged.checked && !reviewScopeUnstaged.disabled ? 'unstaged' : 'uncommitted'
}

function renderTurnReviewPanel(): void {
  const hasWorkspace = Boolean(getCurrentWorkspaceContext().effectivePath)
  const busy = isChatBusy(currentChat)
  const reviewEnabled = currentChat.reviewMode === true
  const hasModel = selectedModelRef(currentChat) !== null

  reviewTabTurnDot.hidden = !reviewEnabled
  reviewAutoEnabled.checked = reviewEnabled
  reviewAutoEnabled.disabled = currentChat.selectingReviewMode === true || !hasWorkspace || (currentChat.id === null && busy)

  reviewTurnStatusEl.classList.remove('is-ready', 'is-warn')
  reviewTurnRegen.hidden = true
  reviewTurnGotoWorkspace.hidden = true
  latestEditedTurnTargetId = null

  if (!hasWorkspace) {
    reviewTurnStatusEl.textContent = '请先选择项目或绑定工作区目录。'
    reviewTurnStatusEl.classList.add('is-warn')
    reviewTurnSubmit.disabled = true
    reviewTurnSubmit.textContent = '审查本轮实现'
    return
  }

  const latestEdited = currentChat.id ? findLatestEditedTurn(currentChat) : null
  if (!latestEdited || !currentChat.id) {
    reviewTurnStatusEl.textContent = '当前会话还没有包含代码修改的轮次；发送编码任务后，也可直接在对应回复下方点击「审查路线」。'
    reviewTurnSubmit.disabled = true
    reviewTurnSubmit.textContent = '暂无本轮改动可审查'
    if (workspaceDiffStatus?.isGitRepo && workspaceDiffStatus.uncommittedCount > 0) {
      reviewTurnGotoWorkspace.textContent = `检测到工作区有 ${workspaceDiffStatus.uncommittedCount} 个未提交改动，切换至「工作区 Git」审查 →`
      reviewTurnGotoWorkspace.hidden = false
    }
    return
  }

  latestEditedTurnTargetId = latestEdited.messageId
  const sessionJobs = reviewJobsBySession.get(currentChat.id) ?? []
  const runningJob = sessionJobs.find(
    (job) => job.status === 'running' && job.mode === 'turn_review' && job.sourceMessageId === latestEdited.messageId,
  )
  if (runningJob) {
    reviewTurnStatusEl.classList.add('is-ready')
    reviewTurnStatusEl.textContent = runningJob.detail
      ? `正在生成本轮审查路线 · ${runningJob.detail}`
      : '正在分析本轮改动并生成代码审查路线…'
    reviewTurnSubmit.disabled = true
    reviewTurnSubmit.textContent = '路线生成中…'
    return
  }

  const sessionRoutes = reviewRoutesBySession.get(currentChat.id) ?? []
  const existing = sessionRoutes.find(
    (route) => route.mode === 'turn_review' && route.sourceMessageId === latestEdited.messageId,
  )
  if (existing) {
    reviewTurnStatusEl.classList.add('is-ready')
    reviewTurnStatusEl.textContent = `最近改动了 ${latestEdited.fileCount} 个文件（约 ${latestEdited.changedLines} 行）· 已生成「${existing.title}」`
    reviewTurnSubmit.disabled = false
    reviewTurnSubmit.textContent = `打开本轮审查路线 (${existing.checkedNodeIds.length}/${existing.nodes.length})`
    reviewTurnRegen.hidden = false
    reviewTurnRegen.disabled = !hasModel
    return
  }

  reviewTurnStatusEl.classList.add('is-ready')
  reviewTurnStatusEl.textContent = `最近一轮修改了 ${latestEdited.fileCount} 个文件（约 ${latestEdited.changedLines} 行），可一键生成审查路线。`
  reviewTurnSubmit.disabled = !hasModel
  reviewTurnSubmit.textContent = hasModel
    ? `审查本轮实现（${latestEdited.fileCount} 个文件）`
    : '请先配置可用模型'
}

function renderWorkspaceDiffPanel(): void {
  const hasWorkspace = Boolean(getCurrentWorkspaceContext().effectivePath)
  reviewWorkspaceRefresh.disabled = inspectingWorkspaceDiff || submittingWorkspaceDiff || !hasWorkspace

  const wsCount = workspaceDiffStatus?.isGitRepo ? workspaceDiffStatus.uncommittedCount : 0
  reviewTabWorkspaceCount.hidden = wsCount <= 0
  if (wsCount > 0) reviewTabWorkspaceCount.textContent = String(wsCount)

  reviewWorkspaceStatusEl.classList.remove('is-ready', 'is-warn')

  if (!hasWorkspace) {
    reviewWorkspaceStatusEl.textContent = '请先选择项目或绑定工作区目录。'
    reviewWorkspaceStatusEl.classList.add('is-warn')
    reviewWorkspaceScopeGroup.hidden = true
    reviewWorkspaceSubmit.disabled = true
    reviewWorkspaceSubmit.textContent = '生成工作区审查路线'
    return
  }

  if (inspectingWorkspaceDiff) {
    reviewWorkspaceStatusEl.textContent = '正在检测 Git 工作区改动…'
    reviewWorkspaceScopeGroup.hidden = true
    reviewWorkspaceSubmit.disabled = true
    reviewWorkspaceSubmit.textContent = '正在检测工作区…'
    return
  }

  if (!workspaceDiffStatus) {
    reviewWorkspaceStatusEl.textContent = '点击刷新检测 Git 工作区改动。'
    reviewWorkspaceScopeGroup.hidden = true
    reviewWorkspaceSubmit.disabled = true
    reviewWorkspaceSubmit.textContent = '生成工作区审查路线'
    return
  }

  if (!workspaceDiffStatus.isGitRepo) {
    reviewWorkspaceStatusEl.textContent = workspaceDiffStatus.error ?? '当前工作区不是 Git 仓库，无法按 Git 改动生成审查路线。'
    reviewWorkspaceStatusEl.classList.add('is-warn')
    reviewWorkspaceScopeGroup.hidden = true
    reviewWorkspaceSubmit.disabled = true
    reviewWorkspaceSubmit.textContent = '生成工作区审查路线'
    return
  }

  if (workspaceDiffStatus.uncommittedCount === 0) {
    reviewWorkspaceStatusEl.textContent = '当前工作区干净，没有未提交的代码改动。'
    reviewWorkspaceScopeGroup.hidden = true
    reviewWorkspaceSubmit.disabled = true
    reviewWorkspaceSubmit.textContent = '暂无改动可审查'
    return
  }

  const { uncommittedCount, unstagedCount, stagedCount, untrackedCount, deletedCount } = workspaceDiffStatus
  const details: string[] = []
  if (stagedCount > 0) details.push(`${stagedCount} 个已暂存`)
  if (untrackedCount > 0) details.push(`${untrackedCount} 个新建`)
  if (deletedCount > 0) details.push(`${deletedCount} 个删除`)

  reviewWorkspaceStatusEl.classList.add('is-ready')
  if (stagedCount > 0) {
    reviewWorkspaceStatusEl.textContent = `检测到 ${uncommittedCount} 个未提交文件（含 ${details.join('、')}）`
    reviewWorkspaceScopeGroup.hidden = false
    reviewScopeUncommittedMeta.textContent = `相对 HEAD · ${uncommittedCount} 个文件（含已暂存，默认）`
    reviewScopeUnstagedMeta.textContent = `未 git add · ${unstagedCount} 个文件`
    reviewScopeUnstaged.disabled = unstagedCount === 0
    if (reviewScopeUnstaged.disabled && reviewScopeUnstaged.checked) {
      reviewScopeUncommitted.checked = true
    }
  } else {
    const extra = details.length > 0 ? `，含 ${details.join('、')}` : ''
    reviewWorkspaceStatusEl.textContent = `检测到 ${uncommittedCount} 个未提交改动文件（暂存区为空${extra}）`
    reviewWorkspaceScopeGroup.hidden = true
    reviewScopeUncommitted.checked = true
    reviewScopeUnstaged.disabled = false
  }

  const scope = getSelectedWorkspaceDiffScope()
  const targetCount = scope === 'unstaged' ? unstagedCount : uncommittedCount
  const hasModel = selectedModelRef(currentChat) !== null
  reviewWorkspaceSubmit.disabled = submittingWorkspaceDiff || !hasModel || targetCount === 0
  if (submittingWorkspaceDiff) {
    reviewWorkspaceSubmit.textContent = '正在启动审查…'
  } else if (!hasModel) {
    reviewWorkspaceSubmit.textContent = '请先配置可用模型'
  } else if (scope === 'unstaged') {
    reviewWorkspaceSubmit.textContent = `审查未暂存改动（${targetCount} 个文件）`
  } else {
    reviewWorkspaceSubmit.textContent = `审查工作区改动（${targetCount} 个文件）`
  }
}

function renderReviewMenu(): void {
  setReviewMenuTab(activeReviewMenuTab)
  renderTurnReviewPanel()
  renderWorkspaceDiffPanel()
}

async function refreshWorkspaceDiffStatus(): Promise<void> {
  const ctx = getCurrentWorkspaceContext()
  if (!ctx.effectivePath) {
    workspaceDiffStatus = null
    inspectingWorkspaceDiff = false
    renderReviewMenu()
    return
  }
  const seq = ++workspaceDiffInspectSeq
  inspectingWorkspaceDiff = true
  renderReviewMenu()
  try {
    const status = await window.ggbot.inspectReviewWorkspaceDiff({
      sessionId: currentChat.id,
      projectId: currentProject?.id ?? null,
      workspacePath: ctx.workspacePath,
    })
    if (seq !== workspaceDiffInspectSeq) return
    workspaceDiffStatus = status
  } catch {
    if (seq !== workspaceDiffInspectSeq) return
    workspaceDiffStatus = {
      isGitRepo: false,
      hasHead: false,
      uncommittedCount: 0,
      unstagedCount: 0,
      stagedCount: 0,
      untrackedCount: 0,
      deletedCount: 0,
      error: '检测 Git 工作区状态失败，请稍后重试。',
    }
  } finally {
    if (seq === workspaceDiffInspectSeq) {
      inspectingWorkspaceDiff = false
      renderReviewMenu()
    }
  }
}

async function adoptCreatedReviewSession(
  chat: Conversation,
  project: Project | null,
  targetSessionId: string,
): Promise<void> {
  if (chat.id !== null) return
  const saved = await window.ggbot.getSession(targetSessionId).catch(() => null)
  if (!saved) return
  const chats = project?.chats ?? defaultChats
  const createdChat: Conversation = {
    id: saved.id,
    title: saved.title,
    modelRef: saved.modelRef,
    workspacePath: saved.workspacePath,
    updatedAt: saved.updatedAt,
    messages: saved.messages,
    draft: '',
    ...(saved.approvalMode !== undefined ? { approvalMode: saved.approvalMode } : {}),
    ...(saved.reviewMode ? { reviewMode: true } : {}),
    ...(saved.architectEditor ? { architectEditor: saved.architectEditor } : {}),
    ...(saved.modelRef && saved.reasoningEffort !== undefined
      ? { reasoningSelection: { modelRef: saved.modelRef, effort: saved.reasoningEffort } }
      : {}),
  }
  if (!chats.some((item) => item.id === saved.id)) {
    chats.unshift(createdChat)
  }
  const liveChat = chats.find((item) => item.id === saved.id) ?? createdChat
  selectConversation(liveChat, project ?? undefined)
}

async function startWorkspaceDiffReview(
  diffScope: WorkspaceDiffScope,
  instruction: string,
): Promise<{ error: string | null }> {
  const chat = currentChat
  const project = currentProject
  const ctx = getCurrentWorkspaceContext()
  const modelRef = selectedModelRef(chat)
  const result = await window.ggbot.generateReviewRoute({
    sessionId: chat.id,
    projectId: project?.id ?? null,
    workspacePath: ctx.workspacePath,
    modelRef,
    reasoningEffort: chat.reasoningSelection?.effort,
    mode: 'workspace_diff',
    diffScope,
    instruction: instruction.trim() || undefined,
  }).catch(() => ({ sessionId: chat.id, job: null, error: '无法启动工作区改动审查，请重试。' }))
  if (result.error || !result.sessionId) {
    return { error: result.error ?? '无法启动工作区改动审查，请重试。' }
  }
  const targetSessionId = result.sessionId
  autoOpenRouteSessions.add(targetSessionId)
  await adoptCreatedReviewSession(chat, project, targetSessionId)
  await refreshReviewRoutes(targetSessionId)
  announcements.textContent = '已开始分析工作区改动并生成审查路线'
  return { error: null }
}

async function toggleConversationReviewMode(desired?: boolean): Promise<void> {
  const chat = currentChat
  if (!getCurrentWorkspaceContext().effectivePath || chat.selectingReviewMode) {
    renderReviewMenu()
    return
  }
  const next = desired ?? (chat.reviewMode !== true)
  if (next === (chat.reviewMode === true)) return
  chat.reviewMode = next
  syncComposer()
  if (chat.id !== null) {
    chat.selectingReviewMode = true
    syncComposer()
    try {
      const error = await window.ggbot.setSessionReviewMode(chat.id, next)
      if (error) {
        chat.reviewMode = !next
        chat.error = error
        if (chat === currentChat) {
          composerError.textContent = error
          composerError.hidden = false
        }
        return
      }
    } catch {
      chat.reviewMode = !next
      chat.error = '无法保存辅助审查模式设置，请重试。'
      if (chat === currentChat) {
        composerError.textContent = chat.error
        composerError.hidden = false
      }
      return
    } finally {
      chat.selectingReviewMode = false
      syncComposer()
    }
  }
  announcements.textContent = next
    ? '已开启辅助审查：较大代码改动后将自动生成审查路线'
    : '已关闭辅助审查自动生成'
}

composerReviewMode.addEventListener('click', () => {
  if (composerReviewMode.disabled) return
  closeToolsMenu()
  if (!composerReviewMenu.matches(':popover-open')) {
    composerReviewMenu.showPopover({ source: composerTools })
  }
})

reviewMenuBack.addEventListener('click', () => {
  closeReviewMenu()
  openToolsMenu()
})

reviewTabTurn.addEventListener('click', () => {
  setReviewMenuTab('turn_review')
  renderTurnReviewPanel()
})

reviewTabWorkspace.addEventListener('click', () => {
  setReviewMenuTab('workspace_diff')
  renderWorkspaceDiffPanel()
})

for (const tabButton of [reviewTabTurn, reviewTabWorkspace]) {
  tabButton.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const nextTab = activeReviewMenuTab === 'turn_review' ? 'workspace_diff' : 'turn_review'
      setReviewMenuTab(nextTab)
      ;(nextTab === 'turn_review' ? reviewTabTurn : reviewTabWorkspace).focus()
    }
  })
}

reviewTurnGotoWorkspace.addEventListener('click', () => {
  setReviewMenuTab('workspace_diff')
  renderWorkspaceDiffPanel()
})

reviewTurnSubmit.addEventListener('click', () => {
  if (!latestEditedTurnTargetId || reviewTurnSubmit.disabled) return
  const targetId = latestEditedTurnTargetId
  closeReviewMenu()
  void triggerTurnReview(targetId)
})

reviewTurnRegen.addEventListener('click', () => {
  if (!latestEditedTurnTargetId || reviewTurnRegen.disabled) return
  const targetId = latestEditedTurnTargetId
  closeReviewMenu()
  void triggerTurnReview(targetId, { forceRegenerate: true })
})

reviewAutoEnabled.addEventListener('change', () => {
  void toggleConversationReviewMode(reviewAutoEnabled.checked)
})

composerReviewMenu.addEventListener('toggle', (event) => {
  const toggleEvent = event as ToggleEvent
  if (toggleEvent.newState === 'open') {
    reviewWorkspaceError.hidden = true
    reviewWorkspaceError.textContent = ''
    renderReviewMenu()
    void refreshWorkspaceDiffStatus()
  }
})

reviewWorkspaceRefresh.addEventListener('click', () => {
  reviewWorkspaceError.hidden = true
  reviewWorkspaceError.textContent = ''
  void refreshWorkspaceDiffStatus()
})

reviewScopeUncommitted.addEventListener('change', () => renderReviewMenu())
reviewScopeUnstaged.addEventListener('change', () => renderReviewMenu())

async function submitWorkspaceDiffFromMenu(): Promise<void> {
  if (submittingWorkspaceDiff || reviewWorkspaceSubmit.disabled) return
  submittingWorkspaceDiff = true
  reviewWorkspaceError.hidden = true
  reviewWorkspaceError.textContent = ''
  renderReviewMenu()
  try {
    const scope = getSelectedWorkspaceDiffScope()
    const { error } = await startWorkspaceDiffReview(scope, reviewWorkspaceInstruction.value)
    if (error) {
      reviewWorkspaceError.textContent = error
      reviewWorkspaceError.hidden = false
      return
    }
    reviewWorkspaceInstruction.value = ''
    closeReviewMenu()
  } finally {
    submittingWorkspaceDiff = false
    renderReviewMenu()
  }
}

reviewWorkspaceSubmit.addEventListener('click', () => {
  void submitWorkspaceDiffFromMenu()
})

reviewWorkspaceInstruction.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault()
    void submitWorkspaceDiffFromMenu()
  }
})

function openCodeTourDialog(initialInstruction?: string): void {
  closeToolsMenu()
  closeReviewMenu()
  if (!getCurrentWorkspaceContext().effectivePath) {
    currentChat.error = '请先选择项目或绑定工作区目录，再生成代码导览路线。'
    composerError.textContent = currentChat.error
    composerError.hidden = false
    return
  }
  if (initialInstruction !== undefined) {
    codeTourInput.value = initialInstruction
  }
  codeTourError.hidden = true
  codeTourError.textContent = ''
  codeTourDialog.showModal()
  codeTourInput.focus()
}

async function startModuleTourGeneration(instruction: string): Promise<{ error: string | null }> {
  const chat = currentChat
  const project = currentProject
  const ctx = getCurrentWorkspaceContext()
  const modelRef = selectedModelRef(chat)
  const result = await window.ggbot.generateReviewRoute({
    sessionId: chat.id,
    projectId: project?.id ?? null,
    workspacePath: ctx.workspacePath,
    modelRef,
    reasoningEffort: chat.reasoningSelection?.effort,
    mode: 'module_tour',
    instruction,
  })
  if (result.error || !result.sessionId) {
    return { error: result.error ?? '无法生成代码导览路线，请重试。' }
  }
  const targetSessionId = result.sessionId
  autoOpenRouteSessions.add(targetSessionId)
  await adoptCreatedReviewSession(chat, project, targetSessionId)
  await refreshReviewRoutes(targetSessionId)
  announcements.textContent = '已开始分析代码并生成模块导览路线'
  return { error: null }
}

composerCodeTour.addEventListener('click', () => {
  openCodeTourDialog()
})

for (const preset of codeTourForm.querySelectorAll<HTMLButtonElement>('[data-tour-preset]')) {
  preset.addEventListener('click', () => {
    codeTourInput.value = preset.dataset.tourPreset ?? ''
    codeTourError.hidden = true
    codeTourInput.focus()
  })
}

document.querySelector('#close-code-tour')!.addEventListener('click', () => codeTourDialog.close())
document.querySelector('#cancel-code-tour')!.addEventListener('click', () => codeTourDialog.close())
codeTourDialog.addEventListener('cancel', (event) => {
  if (codeTourFields.disabled) event.preventDefault()
})
codeTourForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (codeTourFields.disabled) return
  const instruction = codeTourInput.value.trim()
  if (!instruction) {
    codeTourError.textContent = '请输入你想理解的功能模块或问题。'
    codeTourError.hidden = false
    codeTourInput.focus()
    return
  }
  codeTourFields.disabled = true
  codeTourError.hidden = true
  try {
    const { error } = await startModuleTourGeneration(instruction)
    if (error) {
      codeTourError.textContent = error
      codeTourError.hidden = false
      return
    }
    codeTourInput.value = ''
    codeTourDialog.close()
  } catch {
    codeTourError.textContent = '生成请求失败，请重试。'
    codeTourError.hidden = false
  } finally {
    codeTourFields.disabled = false
  }
})

for (const button of renameForm.querySelectorAll('[data-close-rename-chat]')) {
  button.addEventListener('click', () => renameDialog.close())
}
renameDialog.addEventListener('cancel', (event) => {
  if (renameFields.disabled) event.preventDefault()
})
renameDialog.addEventListener('close', () => {
  if (!renameDialog.open) renameTarget = null
})
renameName.addEventListener('input', () => renameName.setCustomValidity(''))
renameForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const chat = renameTarget
  if (!chat || renameFields.disabled || isChatBusy(chat)) return
  const title = renameName.value.trim()
  if (!title || title.length > sessionTitleLimit) {
    renameName.setCustomValidity('请输入有效的会话名称。')
    renameName.reportValidity()
    return
  }

  renameFields.disabled = true
  renameError.hidden = true
  try {
    if (chat.id === null) chat.draftTitle = title
    else {
      const error = await window.ggbot.renameSession(chat.id, title)
      if (error) throw new Error(error)
    }
    chat.title = title
    if (chat === currentChat) chatTitle.textContent = title
    renameTarget = null
    renameDialog.close()
    renderSidebar()
    void forkTree.refresh()
    const trigger = chatMenuTriggers.get(chat)
    if (trigger?.isConnected) trigger.focus({ preventScroll: true })
    else search.focus({ preventScroll: true })
  } catch (error) {
    renameError.textContent = error instanceof Error ? error.message : '无法重命名会话，请重试。'
    renameError.hidden = false
  } finally {
    renameFields.disabled = false
    if (renameDialog.open) renameName.focus()
  }
})

async function removeChat(target: NonNullable<typeof chatMenuTarget>): Promise<void> {
  const { chat, project, trigger } = target
  if (isChatBusy(chat)) return
  if (!window.confirm('删除会话「' + chat.title + '」及其中的消息？')) return
  deletingChats.add(chat)
  syncComposer()
  try {
    const error = chat.id === null ? null : await window.ggbot.deleteSession(chat.id)
    if (error) throw new Error(error)
    if (chat.id !== null) {
      reviewRoutesBySession.delete(chat.id)
      reviewJobsBySession.delete(chat.id)
      autoOpenRouteSessions.delete(chat.id)
      arenaRunsBySession.delete(chat.id)
      for (const candidate of [...defaultChats, ...projects.flatMap(({ chats }) => chats)]) {
        if (candidate.parentSessionId === chat.id) candidate.parentSessionId = null
      }
    }
    const owner = project && projects.includes(project) ? project : undefined
    const chats = owner?.chats ?? defaultChats
    const index = chats.indexOf(chat)
    if (index !== -1) chats.splice(index, 1)
    if (owner?.activeChat === chat) owner.activeChat = owner.draftChat
    if (chat === currentChat) selectConversation(owner?.draftChat ?? defaultDraft, owner)
    else {
      const restoreFocus = document.activeElement === trigger
      renderSidebar()
      void forkTree.refresh()
      if (restoreFocus) search.focus({ preventScroll: true })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法删除会话，请重试。'
    if (chat === currentChat) {
      chat.error = message
      renderConversation()
    } else if (project && projects.includes(project)) showProjectError(message)
    else showHistoryError(message)
  } finally {
    deletingChats.delete(chat)
    syncComposer()
  }
}
function setLookupOpen(open: boolean): void {
  lookupForm.hidden = !open
  openLookup.setAttribute('aria-expanded', String(open))
  if (!open) {
    lookupForm.reset()
    clearLookupStatus()
  }
}

function clearLookupStatus(): void {
  lookupInput.removeAttribute('aria-invalid')
  lookupStatus.textContent = ''
}

function dismissLookup(): void {
  setLookupOpen(false)
  openLookup.focus()
}

openLookup.addEventListener('click', () => {
  if (lookupForm.hidden) {
    setLookupOpen(true)
    lookupInput.focus()
  } else dismissLookup()
})
closeLookup.addEventListener('click', dismissLookup)
lookupInput.addEventListener('input', clearLookupStatus)
lookupForm.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  dismissLookup()
})
lookupForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const id = lookupInput.value.trim()
  if (!id || !locateMessage(id)) {
    if (!currentChat.loading) lookupInput.setAttribute('aria-invalid', 'true')
    lookupStatus.textContent = currentChat.loading ? '正在加载会话，请稍后定位。'
      : !id ? '请输入消息 ID。' : '当前会话中找不到这条消息。'
    lookupInput.focus()
  }
})

function locateMessage(id: string): boolean {
  const target = messages.querySelector<HTMLElement>('[data-message-id="' + CSS.escape(id) + '"]')
  if (!target) return false
  if (!lookupForm.hidden) setLookupOpen(false)
  const details = target.closest('details')
  if (details && !details.open) details.open = true
  const focusTarget = target.classList.contains('sr-only') ? (target.parentElement ?? target) : target
  messages.querySelector('[tabindex="-1"]')?.removeAttribute('tabindex')
  locatedMessageId = id
  focusTarget.tabIndex = -1
  focusTarget.focus({ preventScroll: true })
  focusTarget.scrollIntoView({ block: 'center', inline: 'nearest' })
  syncLatestMessageButton()
  return true
}
conversationView.addEventListener('scroll', syncLatestMessageButton, { passive: true })
const latestMessageObserver = new ResizeObserver(syncLatestMessageButton)
latestMessageObserver.observe(conversationView)
latestMessageObserver.observe(messages)
jumpToLatest.addEventListener('blur', () => {
  jumpToLatest.hidden = messages.hidden || isNearBottom(conversationView)
})
jumpToLatest.addEventListener('click', () => {
  locatedMessageId = null
  messages.querySelector('[tabindex="-1"]')?.removeAttribute('tabindex')
  conversationView.scrollTop = conversationView.scrollHeight
  messageInput.focus({ preventScroll: true })
  syncLatestMessageButton()
})

search.addEventListener('input', () => {
  collapsedSearchProjects.clear()
  renderSidebar()
})

openSidebar.addEventListener('click', () => {
  setSidebarOpen(true)
  closeSidebar.focus()
})
closeSidebar.addEventListener('click', dismissSidebar)
sidebarBackdrop.addEventListener('click', dismissSidebar)
narrowLayout.addEventListener('change', () => {
  narrowDrawerOpen = false
  syncSidebarState()
})

document.addEventListener('keydown', (event) => {
  if (!settingsPage.hidden || document.querySelector('dialog[open]')
    || isProjectMenuOpen() || chatMenuTarget) return
  if (event.key === 'Escape' && !sidebarBackdrop.hidden) {
    dismissSidebar()
  }
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'b') {
    event.preventDefault()
    toggleSidebar()
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    setSidebarTab('chats')
    setSidebarOpen(true)
    search.focus()
  }
})

for (const suggestion of document.querySelectorAll<HTMLButtonElement>('[data-prompt]')) {
  suggestion.addEventListener('click', () => {
    const prompt = suggestion.dataset.prompt ?? ''
    messageInput.value = [messageInput.value.trimEnd(), prompt].filter(Boolean).join('\n\n')
    currentChat.draft = messageInput.value
    syncComposer()
    messageInput.focus()
    messageInput.setSelectionRange(messageInput.value.length, messageInput.value.length)
  })
}

messageInput.addEventListener('input', () => {
  currentChat.draft = messageInput.value
  syncComposer()
})
messageInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    if (!event.repeat && !sendButton.disabled) form.requestSubmit()
  }
})
async function sendCurrentMessage(retryMessageId?: string): Promise<void> {
  const chat = currentChat
  const project = currentProject
  const explicitRetry = retryMessageId !== undefined
  const text = explicitRetry ? '' : messageInput.value
  if (!historyReady || !modelLoaded || chat.messages === null || isChatBusy(chat)) return
  if (!explicitRetry && !text.trim()) return
  if (!explicitRetry && composerArenaSelected) {
    void startArenaFromComposer(text)
    return
  }
  const retry = retryableMessage(chat.messages)
  if (explicitRetry ? retry?.id !== retryMessageId : !text.trim()) return
  if (!explicitRetry && retry?.text === text) retryMessageId = retry.id
  const modelRef = selectedModelRef(chat)
  if (!modelRef) {
    if (modelOptions.size === 0) {
      settingsOpener = messageInput
      location.hash = openSettings.hash
    } else {
      modelPicker.focus()
    }
    return
  }

  const reasoningEffort = chat.reasoningSelection?.effort
  const turnId = crypto.randomUUID()
  locatedMessageId = null
  const retryIndex = retryMessageId !== undefined ? chat.messages.findIndex(({ id }) => id === retryMessageId) : -1
  const seedSteps = retryIndex >= 0 ? extractProcessSteps(chat.messages.slice(retryIndex + 1)) : []
  pendingTurns.set(chat, {
    id: turnId,
    retryMessageId,
    live: createTurnLiveState(seedSteps),
    approvals: new Map(),
  })
  if (!explicitRetry) {
    if (retryMessageId === undefined) chat.pendingText = text
    chat.draft = ''
    messageInput.value = ''
  }
  const chats = project?.chats ?? defaultChats
  if (chat.id === null && !chats.includes(chat)) {
    chat.title = chat.draftTitle ?? '新对话（发送中）'
    chats.unshift(chat)
    if (project?.draftChat === chat) project.draftChat = createConversation()
    if (chat === defaultDraft) defaultDraft = createConversation()
    renderSidebar()
  }
  chat.error = undefined
  chat.mcpIssues = undefined
  renderConversation({ preserveScroll: false })
  syncComposer()
  announcements.textContent = '正在等待模型回复'
  messageInput.focus()

  let result: SendMessageResult
  try {
    result = await window.ggbot.sendMessage({
      sessionId: chat.id, newSessionTitle: chat.id === null ? chat.draftTitle : undefined,
      ...(chat.id === null ? { ...chat.draftSkills, mcpServiceIds: chat.draftMcpServiceIds } : undefined),
      projectPath: null, projectId: project?.id ?? null, modelRef, reasoningEffort,
      approvalMode: chat.approvalMode ?? defaultApprovalModeSetting,
      reviewMode: chat.reviewMode === true,
      ...(chat.architectEditor ? { architectEditor: chat.architectEditor } : {}),
      text, retryMessageId,
    }, turnId)
  } catch {
    result = { conversation: null, error: '无法发送消息，请重试。' }
  }
  pendingTurns.delete(chat)
  chat.pendingText = undefined
  chat.replyPreview = undefined
  chat.error = result.error ?? undefined
  chat.mcpIssues = result.mcpIssues
  if (result.conversation) {
    const firstMessage = chat.id === null
    const { id, title, messages, updatedAt, modelRef: savedModelRef, workspacePath, approvalMode, reviewMode, architectEditor } = result.conversation
    Object.assign(chat, { id, title, messages, updatedAt, modelRef: savedModelRef, workspacePath, approvalMode, reviewMode: reviewMode === true, architectEditor })
    void refreshSubagentEvents(chat, id)
    void refreshReviewRoutes(id)
    void refreshArenaRuns(id)
    chat.draftTitle = undefined
    chat.draftSkills = undefined
    chat.draftMcpServiceIds = undefined

    const index = chats.indexOf(chat)
    if (index !== -1) chats.splice(index, 1)
    chats.unshift(chat)
    if (firstMessage && chat === currentChat) search.value = ''
    renderSidebar()
    if (chat === currentChat) syncWorkspacePanels()
  } else if (!explicitRetry) {
    chat.draft = [text, chat.draft].filter(Boolean).join('\n\n')
    if (chat.id === null) {
      chat.title = chat.draftTitle ?? '未发送的对话'
      renderSidebar()
    }
  }

  if (chat === currentChat) {
    messageInput.value = chat.draft
    renderConversation()
    syncComposer()
    refreshContextBar()
    void forkTree.setSession(chat.id)
    announcements.textContent = result.error ? '' : result.cancelled ? '本轮已停止' : '模型已回复'
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault()
  void sendCurrentMessage()
})
retryTurn.addEventListener('click', () => {
  const message = retryableMessage(currentChat.messages ?? [])
  if (message) void sendCurrentMessage(message.id)
})
window.ggbot.onTurnProgress((turnId, event) => {
  for (const [chat, turn] of pendingTurns) {
    if (turn.id !== turnId) continue
    turn.live = applyTurnProgress(turn.live, event)
    syncActiveStreamPanel(chat)
    if (chat === currentChat && event.type === 'phase') {
      contextBar.setLiveStage(turn.live.stageBudget ?? null)
    }
    if (chat === currentChat && event.type === 'step_finish' && event.status === 'success') {
      const finished = turn.live.steps.find((step) => step.id === event.id)
      if (finished && (
        finished.label === '修改文件'
        || finished.label === '写入文件'
        || finished.label === '创建文件'
        || finished.label === '修改 PDF'
        || finished.label === '创建 PDF'
        || finished.label === '创建文件夹'
      )) {
        if (finished.label !== '创建文件夹') {
          const target = extractStepFileTarget(finished)
          void filePreview.refreshIfOpen(target?.path)
        }
        if ((finished.label === '创建文件' || finished.label === '创建 PDF' || finished.label === '创建文件夹')
          && fileTree.isFilesTabActive()) {
          void fileTree.refresh()
        }
        gitPanel.scheduleRefresh()
      }
    }
    break
  }
})
window.ggbot.onTurnText((turnId, delta) => {
  for (const [chat, turn] of pendingTurns) {
    if (turn.id !== turnId) continue
    chat.replyPreview = delta ? (chat.replyPreview ?? '') + delta : undefined
    if (delta && turn.live.phase !== 'responding') {
      turn.live = applyTurnProgress(turn.live, { type: 'phase', phase: 'responding', round: turn.live.round })
      syncActiveStreamPanel(chat)
    }
    if (chat === currentChat) {
      const preview = messages.querySelector<HTMLElement>('.message-preview .message-body')
      if (delta && preview) {
        if (pendingPreviewFrame === null) {
          pendingPreviewFrame = window.requestAnimationFrame(() => {
            pendingPreviewFrame = null
            if (chat !== currentChat) return
            const activePreview = messages.querySelector<HTMLElement>('.message-preview .message-body')
            if (!activePreview) return
            const stick = locatedMessageId === null && isNearBottom(conversationView)
            updateStreamingMarkdownBody(activePreview, chat.replyPreview ?? '', {
              onOpenUrl: openExternalUrl,
              onCopyText: copyText,
            })
            if (stick) conversationView.scrollTop = conversationView.scrollHeight
          })
        }
      } else renderConversation()
    }
    break
  }
})
window.ggbot.onSessionChanged((id) => void refreshChangedSession(id))
window.ggbot.onBackgroundChanged(() => void refreshBackgroundWork())
window.ggbot.onReviewRoutesChanged((sessionId, routeId) => void refreshReviewRoutes(sessionId, routeId))
window.ggbot.onArenaRunsChanged((sessionId, runId) => void refreshArenaRuns(sessionId, runId))
window.ggbot.onToolApproval((request) => {
  for (const [chat, turn] of pendingTurns) {
    if (turn.id !== request.turnId) continue
    turn.approvals.set(request.approvalId, { request, answering: false })
    if (chat === currentChat) {
      syncActiveStreamPanel(chat)
      syncComposer()
    }
    break
  }
})
window.ggbot.onToolApprovalClosed((id) => {
  for (const [chat, turn] of pendingTurns) {
    if (turn.approvals.delete(id) && chat === currentChat) {
      syncActiveStreamPanel(chat)
      syncComposer()
    }
  }
})

async function answerApproval(approved: boolean): Promise<void> {
  const chat = currentChat
  const turn = pendingTurns.get(chat)
  const foreground = turn?.approvals.values().next().value
  const approval = foreground ?? backgroundApproval(chat.id)
  if (!approval || approval.answering || (foreground && turn?.stopping)) return
  approval.answering = true
  syncComposer()
  const { turnId, approvalId } = approval.request
  const accepted = await window.ggbot.answerToolApproval(turnId, approvalId, approved).catch(() => false)
  const pending = foreground ? turn!.approvals : backgroundApprovals
  if (!accepted && pending.has(approvalId)) {
    approval.answering = false
    if (chat === currentChat) announcements.textContent = '无法提交审批，请重试。'
  }
  if (chat === currentChat) syncComposer()
}

approveTool.addEventListener('click', () => void answerApproval(true))
rejectTool.addEventListener('click', () => void answerApproval(false))
stopButton.addEventListener('click', async () => {
  const chat = currentChat
  const turn = pendingTurns.get(chat)
  if (!turn || turn.stopping) return
  turn.stopping = true
  syncActiveStreamPanel(chat)
  syncComposer()
  const stopped = await window.ggbot.cancelTurn(turn.id).catch(() => false)
  if (!stopped && pendingTurns.get(chat) === turn) {
    turn.stopping = false
    if (chat === currentChat) {
      announcements.textContent = '无法停止本轮，请重试。'
      syncActiveStreamPanel(chat)
      syncComposer()
    }
  }
})

for (const link of [openSettings, composerModelSettings]) {
  link.addEventListener('click', () => { settingsOpener = link })
}
window.addEventListener('hashchange', renderPage)

const isMac = navigator.platform.startsWith('Mac')
const sidebarShortcut = isMac ? '⌘B' : 'Ctrl+B'
openSidebar.title = `展开侧栏 (${sidebarShortcut})`
closeSidebar.title = `收起侧栏 (${sidebarShortcut})`
if (isMac) {
  document.querySelector('#search-shortcut')!.textContent = '⌘ K'
}

const approvalSettings = setupApprovalSettings((settings) => {
  defaultApprovalModeSetting = settings.defaultMode
  syncComposer()
})
const modelSettings = setupModelSettings(loadModelOptions)
syncSidebarState()
renderSidebar()
renderConversation()
syncComposer()
syncWorkspacePanels()
renderPage()
void modelSettings.load()
void approvalSettings.load()
void refreshBackgroundWork()
newProject.disabled = true
void loadProjects().then(() => {
  newProject.disabled = false
  renderSidebar()
  return loadSessions()
})
