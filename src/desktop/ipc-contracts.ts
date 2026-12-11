import type { ApprovalMode, ApprovalSettings, ApprovalSettingsResult } from '../shared/approval.ts'
import type { ArchitectEditorConfig } from '../shared/architect-editor.ts'
import type {
  ArenaActionResult,
  ArenaRun,
  ArenaSlotId,
  ArenaWorkspaceCheckResult,
  StartArenaInput,
  StartArenaResult,
} from '../shared/arena.ts'
import type { BackgroundSubagent, LegacyChat, ProjectRecord, SendMessageInput, SendMessageResult, SessionConversation, SessionSummary, SessionTag, ToolApprovalRequest } from '../shared/chat.ts'
import type { ContextBreakdown, ContextBreakdownRequest } from '../shared/context-stats.ts'
import type {
  CreateWorkspaceDirectoryRequest,
  CreateWorkspaceDirectoryResult,
  FilePreviewResult,
  ListWorkspaceFilesRequest,
  ReadWorkspaceFileRequest,
  WorkspaceDirectoryResult,
} from '../shared/file-preview.ts'
import type {
  GitActionResult,
  GitCommitRequest,
  GitDiscardRequest,
  GitFileDiffRequest,
  GitFileDiffResult,
  GitInitRequest,
  GitRepoStatus,
  GitStageRequest,
  GitStatusRequest,
  GitSwitchBranchRequest,
  GitUnstageRequest,
} from '../shared/git.ts'
import type { ForkSessionResult, SessionForkTree } from '../shared/session-fork.ts'
import type { TurnProgressEvent } from '../shared/turn-steps.ts'
import type { UsageDashboardStats, UsageTimeRange } from '../shared/usage.ts'
import type {
  McpAssociations, McpCatalogPage, McpCatalogSelection, McpImportResult, McpResult, McpService, McpServiceInput,
} from '../shared/mcp.ts'
import type { ModelSettings, ModelSettingsResult, SaveModelInput, SaveModelServiceInput } from '../shared/model-settings.ts'
import type {
  GenerateReviewRouteInput, GenerateReviewRouteResult, ReviewNodeComment, ReviewRoute, ReviewRouteJob, WorkspaceDiffStatus,
} from '../shared/review-route.ts'
import type {
  LibrarySkill, OnlineSkill, OnlineSkillCategory, OnlineSkillPage, OnlineSkillProvider, OnlineSkillResult, OnlineSkillSort,
  SessionSkillSettings, SessionSkills,
} from '../shared/skills.ts'
import type {
  WebPreviewBounds,
  WebPreviewElementSelection,
  WebPreviewHoverInfo,
  WebPreviewNavigateResult,
  WebPreviewPopOutAnnotationPayload,
  WebPreviewState,
} from '../shared/web-preview.ts'

export const pingChannel = 'ggbot:ping'
export const pickProjectFolderChannel = 'ggbot:pick-project-folder'
export const chatChannels = {
  getSettings: 'ggbot:models:get-settings',
  saveService: 'ggbot:models:save-service',
  saveModel: 'ggbot:models:save-model',
  deleteModel: 'ggbot:models:delete-model',
  deleteService: 'ggbot:models:delete-service',
  testModel: 'ggbot:models:test',
  listProjects: 'ggbot:projects:list',
  importProjects: 'ggbot:projects:import-legacy',
  saveProject: 'ggbot:projects:save',
  listProjectSkillIds: 'ggbot:projects:skills',
  deleteProject: 'ggbot:projects:delete',
  listWorkspaceFiles: 'ggbot:workspace:list-files',
  readWorkspaceFile: 'ggbot:workspace:read-file',
  createWorkspaceDirectory: 'ggbot:workspace:create-directory',
  gitGetStatus: 'ggbot:git:status',
  gitGetFileDiff: 'ggbot:git:file-diff',
  gitInitRepo: 'ggbot:git:init',
  gitStage: 'ggbot:git:stage',
  gitUnstage: 'ggbot:git:unstage',
  gitDiscard: 'ggbot:git:discard',
  gitCommit: 'ggbot:git:commit',
  gitSwitchBranch: 'ggbot:git:switch-branch',
  listSessions: 'ggbot:sessions:list',
  importLegacyChats: 'ggbot:sessions:import-legacy',
  getSession: 'ggbot:sessions:get',
  renameSession: 'ggbot:sessions:rename',
  deleteSession: 'ggbot:sessions:delete',
  setSessionModel: 'ggbot:sessions:set-model',
  setSessionApprovalMode: 'ggbot:sessions:set-approval-mode',
  setSessionReviewMode: 'ggbot:sessions:set-review-mode',
  setSessionArchitectEditor: 'ggbot:sessions:set-architect-editor',
  arenaCheckWorkspace: 'ggbot:arena:check-workspace',
  arenaListRuns: 'ggbot:arena:list-runs',
  arenaStartRun: 'ggbot:arena:start',
  arenaCancelRun: 'ggbot:arena:cancel',
  arenaRevealRun: 'ggbot:arena:reveal',
  arenaAdoptRun: 'ggbot:arena:adopt',
  arenaDiscardRun: 'ggbot:arena:discard',
  arenaDeleteRun: 'ggbot:arena:delete',
  arenaRunsChanged: 'ggbot:arena:changed',
  inspectReviewWorkspaceDiff: 'ggbot:review:inspect-workspace-diff',
  listReviewRoutes: 'ggbot:review:list-routes',
  getReviewRouteJobs: 'ggbot:review:list-jobs',
  generateReviewRoute: 'ggbot:review:generate',
  cancelReviewRouteJob: 'ggbot:review:cancel-job',
  updateReviewRouteProgress: 'ggbot:review:update-progress',
  deleteReviewRoute: 'ggbot:review:delete-route',
  reviewRoutesChanged: 'ggbot:review:changed',
  getApprovalSettings: 'ggbot:approval:get-settings',
  saveApprovalSettings: 'ggbot:approval:save-settings',
  getSessionSkills: 'ggbot:sessions:get-skills',
  saveSessionSkills: 'ggbot:sessions:save-skills',
  listMcpServices: 'ggbot:mcp:list',
  browseMcpCatalog: 'ggbot:mcp:catalog',
  importMcpCatalogService: 'ggbot:mcp:catalog-import',
  saveMcpService: 'ggbot:mcp:save',
  enableMcpService: 'ggbot:mcp:enable',
  testMcpService: 'ggbot:mcp:test',
  getMcpAssociations: 'ggbot:mcp:get-associations',
  saveMcpAssociations: 'ggbot:mcp:save-associations',
  listLibrarySkills: 'ggbot:skills:list',
  importLibrarySkill: 'ggbot:skills:import',
  updateLibrarySkill: 'ggbot:skills:update',
  searchOnlineSkills: 'ggbot:skills:online-search',
  browseOnlineSkills: 'ggbot:skills:online-browse',
  listOnlineSkillCategories: 'ggbot:skills:online-categories',
  installOnlineSkill: 'ggbot:skills:online-install',
  openOnlineSkill: 'ggbot:skills:online-open',
  listSessionTags: 'ggbot:session-tags:list',
  addSessionTag: 'ggbot:session-tags:add',
  deleteSessionTag: 'ggbot:session-tags:delete',
  getSessionContextBreakdown: 'ggbot:context:breakdown',
  toggleContextFold: 'ggbot:context:toggle-fold',
  getUsageStats: 'ggbot:usage:stats',
  exportUsageRecords: 'ggbot:usage:export',
  clearUsageHistory: 'ggbot:usage:clear',
  forkSession: 'ggbot:sessions:fork',
  getSessionForkTree: 'ggbot:sessions:fork-tree',
  sendMessage: 'ggbot:messages:send',
  cancelTurn: 'ggbot:turns:cancel',
  turnText: 'ggbot:turns:text',
  turnProgress: 'ggbot:turns:progress',
  sessionChanged: 'ggbot:sessions:changed',
  getBackgroundWork: 'ggbot:subagents:background-work',
  cancelBackground: 'ggbot:subagents:cancel-background',
  backgroundChanged: 'ggbot:subagents:background-changed',
  toolApproval: 'ggbot:tools:approval',
  toolApprovalClosed: 'ggbot:tools:approval-closed',
  answerToolApproval: 'ggbot:tools:answer-approval',
  openExternalUrl: 'ggbot:shell:open-external',
} as const

export const webPreviewChannels = {
  getState: 'ggbot:web-preview:get-state',
  navigate: 'ggbot:web-preview:navigate',
  goBack: 'ggbot:web-preview:go-back',
  goForward: 'ggbot:web-preview:go-forward',
  reload: 'ggbot:web-preview:reload',
  setBounds: 'ggbot:web-preview:set-bounds',
  setVisible: 'ggbot:web-preview:set-visible',
  setInspecting: 'ggbot:web-preview:set-inspecting',
  highlightElement: 'ggbot:web-preview:highlight-element',
  clearHighlight: 'ggbot:web-preview:clear-highlight',
  clearErrors: 'ggbot:web-preview:clear-errors',
  setPopOut: 'ggbot:web-preview:set-pop-out',
  focusPopOut: 'ggbot:web-preview:focus-pop-out',
  submitPopOutAnnotation: 'ggbot:web-preview:submit-pop-out-annotation',
  syncAnnotationCount: 'ggbot:web-preview:sync-annotation-count',
  stateChanged: 'ggbot:web-preview:state-changed',
  elementSelected: 'ggbot:web-preview:element-selected',
  hoverChanged: 'ggbot:web-preview:hover-changed',
  popOutAnnotationSubmitted: 'ggbot:web-preview:pop-out-annotation-submitted',
  annotationCountChanged: 'ggbot:web-preview:annotation-count-changed',
  guestReportSelect: 'ggbot:web-preview:guest:select',
  guestReportHover: 'ggbot:web-preview:guest:hover',
  guestReportExit: 'ggbot:web-preview:guest:exit',
} as const

export interface DesktopToolApproval extends ToolApprovalRequest {
  turnId: string
  approvalId: string
  background?: { agentId: string; sessionId: string }
}

export type PingReply = 'pong'
export interface ProjectFolder {
  path: string
  defaultName: string
}

export interface DesktopApi {
  ping(): Promise<PingReply>
  pickProjectFolder(scope?: 'workspace'): Promise<ProjectFolder | null>
  getModelSettings(): Promise<ModelSettings>
  saveModelService(input: SaveModelServiceInput): Promise<ModelSettingsResult>
  saveServiceModel(input: SaveModelInput): Promise<ModelSettingsResult>
  deleteServiceModel(id: string, serviceId: string): Promise<ModelSettingsResult>
  deleteModelService(id: string): Promise<ModelSettingsResult>
  testModel(modelRef: string): Promise<string | null>
  listProjects(): Promise<ProjectRecord[]>
  importProjects(projects: Array<Pick<ProjectRecord, 'name' | 'path'>>): Promise<void>
  saveProject(input: { id: string | null; name: string; path: string; skillIds?: string[] }): Promise<ProjectRecord>
  listProjectSkillIds(id: string): Promise<string[]>
  deleteProject(id: string): Promise<string | null>
  listWorkspaceFiles(request: ListWorkspaceFilesRequest): Promise<WorkspaceDirectoryResult>
  readWorkspaceFile(request: ReadWorkspaceFileRequest): Promise<FilePreviewResult>
  createWorkspaceDirectory(request: CreateWorkspaceDirectoryRequest): Promise<CreateWorkspaceDirectoryResult>
  gitGetStatus(request: GitStatusRequest): Promise<GitRepoStatus>
  gitGetFileDiff(request: GitFileDiffRequest): Promise<GitFileDiffResult>
  gitInitRepo(request: GitInitRequest): Promise<GitActionResult>
  gitStage(request: GitStageRequest): Promise<GitActionResult>
  gitUnstage(request: GitUnstageRequest): Promise<GitActionResult>
  gitDiscard(request: GitDiscardRequest): Promise<GitActionResult>
  gitCommit(request: GitCommitRequest): Promise<GitActionResult>
  gitSwitchBranch(request: GitSwitchBranchRequest): Promise<GitActionResult>
  listSessions(): Promise<SessionSummary[]>
  importLegacyChats(chats: LegacyChat[]): Promise<void>
  getSession(id: string): Promise<SessionConversation | null>
  renameSession(id: string, title: string): Promise<string | null>
  deleteSession(id: string): Promise<string | null>
  setSessionModel(id: string, modelRef: string, reasoningEffort?: string): Promise<string | null>
  setSessionApprovalMode(id: string, mode: ApprovalMode): Promise<string | null>
  setSessionReviewMode(id: string, enabled: boolean): Promise<string | null>
  setSessionArchitectEditor(id: string, config: ArchitectEditorConfig | null): Promise<string | null>
  arenaCheckWorkspace(input: { sessionId: string | null; projectId?: string | null; workspacePath?: string | null }): Promise<ArenaWorkspaceCheckResult>
  arenaListRuns(sessionId: string): Promise<ArenaRun[]>
  arenaStartRun(input: StartArenaInput): Promise<StartArenaResult>
  arenaCancelRun(runId: string, slot?: ArenaSlotId): Promise<ArenaActionResult>
  arenaRevealRun(runId: string): Promise<ArenaActionResult>
  arenaAdoptRun(runId: string, slot: ArenaSlotId): Promise<ArenaActionResult>
  arenaDiscardRun(runId: string): Promise<ArenaActionResult>
  arenaDeleteRun(runId: string): Promise<boolean>
  onArenaRunsChanged(listener: (sessionId: string, runId?: string) => void): void
  inspectReviewWorkspaceDiff(input: { sessionId: string | null; projectId?: string | null; workspacePath?: string | null }): Promise<WorkspaceDiffStatus>
  listReviewRoutes(sessionId: string): Promise<ReviewRoute[]>
  getReviewRouteJobs(sessionId: string): Promise<ReviewRouteJob[]>
  generateReviewRoute(input: GenerateReviewRouteInput): Promise<GenerateReviewRouteResult>
  cancelReviewRouteJob(jobId: string): Promise<boolean>
  updateReviewRouteProgress(routeId: string, checkedNodeIds: string[], comments: ReviewNodeComment[]): Promise<ReviewRoute | null>
  deleteReviewRoute(routeId: string): Promise<boolean>
  onReviewRoutesChanged(listener: (sessionId: string, routeId?: string) => void): void
  getApprovalSettings(): Promise<ApprovalSettings>
  saveApprovalSettings(input: ApprovalSettings): Promise<ApprovalSettingsResult>
  getSessionSkills(id: string): Promise<SessionSkillSettings | null>
  saveSessionSkills(id: string, input: SessionSkills): Promise<boolean>
  listMcpServices(): Promise<McpService[]>
  browseMcpCatalog(query: string, cursor: string | null): Promise<McpResult<McpCatalogPage>>
  importMcpCatalogService(selection: McpCatalogSelection): Promise<McpResult<McpImportResult>>
  saveMcpService(input: McpServiceInput): Promise<McpResult<string>>
  enableMcpService(id: string, enabled: boolean): Promise<McpResult<null>>
  testMcpService(input: McpServiceInput): Promise<McpResult<string[]>>
  getMcpAssociations(scope: 'project' | 'session', id: string): Promise<McpAssociations | null>
  saveMcpAssociations(scope: 'project' | 'session', id: string, serviceIds: string[]): Promise<McpResult<null>>
  listLibrarySkills(): Promise<LibrarySkill[]>
  importLibrarySkill(): Promise<LibrarySkill | null>
  updateLibrarySkill(id: string, name: string, tag: string): Promise<boolean>
  searchOnlineSkills(provider: OnlineSkillProvider, query: string, category: string | null): Promise<OnlineSkillResult<OnlineSkill[]>>
  browseOnlineSkills(provider: OnlineSkillProvider, sort: OnlineSkillSort, cursor: string | null, category: string | null): Promise<OnlineSkillResult<OnlineSkillPage>>
  listOnlineSkillCategories(provider: OnlineSkillProvider): Promise<OnlineSkillResult<OnlineSkillCategory[]>>
  installOnlineSkill(provider: OnlineSkillProvider, owner: string, slug: string, version: string | null): Promise<OnlineSkillResult<LibrarySkill>>
  openOnlineSkill(provider: OnlineSkillProvider, owner: string, slug: string): Promise<OnlineSkillResult<null>>
  listSessionTags(id: string): Promise<SessionTag[]>
  addSessionTag(id: string, tag: SessionTag): Promise<string | null>
  deleteSessionTag(id: string, description: string): Promise<string | null>
  getSessionContextBreakdown(input: string | ContextBreakdownRequest): Promise<ContextBreakdown>
  toggleContextFold(sessionId: string, messageId: string, folded: boolean): Promise<ContextBreakdown | null>
  getUsageStats(range: UsageTimeRange): Promise<UsageDashboardStats>
  exportUsageRecords(range: UsageTimeRange, format: 'json' | 'csv'): Promise<{ savedPath: string | null; error: string | null }>
  clearUsageHistory(): Promise<number>
  forkSession(sourceSessionId: string, fromMessageId: string): Promise<ForkSessionResult>
  getSessionForkTree(sessionId: string): Promise<SessionForkTree | null>
  sendMessage(input: SendMessageInput, turnId: string): Promise<SendMessageResult>
  cancelTurn(turnId: string): Promise<boolean>
  onTurnText(listener: (turnId: string, text: string) => void): void
  onTurnProgress(listener: (turnId: string, event: TurnProgressEvent) => void): void
  onSessionChanged(listener: (sessionId: string) => void): void
  getBackgroundWork(): Promise<{ tasks: BackgroundSubagent[]; approvals: DesktopToolApproval[] }>
  cancelBackground(sessionId: string, agentId: string): Promise<boolean>
  onBackgroundChanged(listener: () => void): void
  onToolApproval(listener: (request: DesktopToolApproval) => void): void
  onToolApprovalClosed(listener: (approvalId: string) => void): void
  answerToolApproval(turnId: string, approvalId: string, approved: boolean): Promise<boolean>
  openExternalUrl(url: string): Promise<boolean>
  webPreviewGetState(): Promise<WebPreviewState>
  webPreviewNavigate(rawUrl: string): Promise<WebPreviewNavigateResult>
  webPreviewGoBack(): Promise<WebPreviewState>
  webPreviewGoForward(): Promise<WebPreviewState>
  webPreviewReload(): Promise<WebPreviewState>
  webPreviewSetBounds(bounds: WebPreviewBounds): Promise<void>
  webPreviewSetVisible(visible: boolean): Promise<void>
  webPreviewSetInspecting(enabled: boolean): Promise<WebPreviewState>
  webPreviewHighlightElement(selector: string): Promise<boolean>
  webPreviewClearHighlight(): Promise<void>
  webPreviewClearErrors(): Promise<WebPreviewState>
  webPreviewSetPopOut(popOut: boolean): Promise<WebPreviewState>
  webPreviewFocusPopOut(): Promise<void>
  webPreviewSyncAnnotationCount(count: number): Promise<void>
  onWebPreviewState(listener: (state: WebPreviewState) => void): void
  onWebPreviewElementSelected(listener: (selection: WebPreviewElementSelection) => void): void
  onWebPreviewHover(listener: (hover: WebPreviewHoverInfo | null) => void): void
  onWebPreviewPopOutAnnotation(listener: (payload: WebPreviewPopOutAnnotationPayload) => void): void
}

export interface WebPreviewPopOutApi {
  getState(): Promise<WebPreviewState>
  navigate(rawUrl: string): Promise<WebPreviewNavigateResult>
  goBack(): Promise<WebPreviewState>
  goForward(): Promise<WebPreviewState>
  reload(): Promise<WebPreviewState>
  setBounds(bounds: WebPreviewBounds): Promise<void>
  setVisible(visible: boolean): Promise<void>
  setInspecting(enabled: boolean): Promise<WebPreviewState>
  dockBack(): Promise<WebPreviewState>
  submitAnnotation(payload: WebPreviewPopOutAnnotationPayload): Promise<boolean>
  onState(listener: (state: WebPreviewState) => void): void
  onElementSelected(listener: (selection: WebPreviewElementSelection) => void): void
  onAnnotationCount(listener: (count: number) => void): void
}
