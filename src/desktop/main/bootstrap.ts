import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, safeStorage, shell, type WebContents } from 'electron'
import { McpServices } from '../../agent/mcp/services.ts'
import type { ConfirmMcpLaunch } from '../../agent/mcp/connection.ts'
import { createChatCompletionsModel, normalizeModelBaseUrl } from '../../agent/models/chat-completions.ts'
import { ModelError, withModelUsage, type ChatModel, type ModelUsage } from '../../agent/models/model.ts'
import type { RequestApproval } from '../../agent/permissions/permissions.ts'
import { AgentRuntime } from '../../agent/runtime/agent-runtime.ts'
import { Sessions } from '../../agent/sessions/sessions.ts'
import { ClawHub, clawHubListing } from '../../agent/skills/clawhub.ts'
import { OnlineSkillError } from '../../agent/skills/online-skill-http.ts'
import { SkillHub, skillHubListing } from '../../agent/skills/skillhub.ts'
import { Skills } from '../../agent/skills/skills.ts'
import { isApprovalMode, type ApprovalMode, type ApprovalSettingsResult } from '../../shared/approval.ts'
import { isArchitectEditorConfig, normalizeArchitectEditorConfig, type ArchitectEditorConfig } from '../../shared/architect-editor.ts'
import { sessionTagDescriptionLimit, sessionTitleLimit, type LegacyChat, type ProjectRecord, type SendMessageInput, type SendMessageResult, type ToolApprovalRequest } from '../../shared/chat.ts'
import type { ContextBreakdown } from '../../shared/context-stats.ts'
import type { ForkSessionResult } from '../../shared/session-fork.ts'
import type { TurnProgressEvent } from '../../shared/turn-steps.ts'
import type { ModelSettingsResult, SaveModelInput, SaveModelServiceInput } from '../../shared/model-settings.ts'
import type { OnlineSkillResult } from '../../shared/skills.ts'
import { calculateUsageCost, isUsageTimeRange, type UsageSource } from '../../shared/usage.ts'
import { openDatabase } from '../../storage/database.ts'
import { McpStore } from '../../storage/mcp-store.ts'
import { ModelConfigError, ModelConfigStore } from '../../storage/model-config-store.ts'
import { SecretStore } from '../../storage/secret-store.ts'
import { SessionStore } from '../../storage/session-store.ts'
import { UsageStore } from '../../storage/usage-store.ts'
import { chatChannels, pickProjectFolderChannel, pingChannel, type DesktopToolApproval, type PingReply, type ProjectFolder } from '../ipc-contracts.ts'

import { createArenaController, resolveModelDisplayLabel } from './arena-ipc.ts'
import { createGitController } from './git-ipc.ts'
import { confirmMcpLaunch, registerMcpHandlers } from './mcp-ipc.ts'
import { createReviewRouteController } from './review-ipc.ts'
import { createWebPreviewController } from './web-preview-ipc.ts'
import { createWorkspaceDirectory, listWorkspaceDirectory, readWorkspaceFilePreview } from './workspace-files.ts'

interface DesktopTurn {
  sender: WebContents
  controller: AbortController
  sessionId: string | null
  projectId: string | null
  workspacePath: string | null
  approvals: Map<string, (approved: boolean) => void>
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !!value.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validLabel(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && !!value.trim() && !/[\r\n\0]/.test(value)
}

function validLegacyChat(value: unknown): value is LegacyChat {
  return isRecord(value) && validId(value.id) && typeof value.title === 'string' && !!value.title.trim()
    && Number.isSafeInteger(value.updatedAt) && Array.isArray(value.messages) && value.messages.length > 0
    && value.messages.every((message: unknown) => isRecord(message)
      && (message.role === 'user' || message.role === 'assistant') && typeof message.text === 'string')
}

function validProject(value: unknown): value is Pick<ProjectRecord, 'name' | 'path'> {
  return isRecord(value) && typeof value.name === 'string' && !!value.name.trim()
    && validWorkspacePath(value.path)
}

function validWorkspacePath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
}

function validSkillIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(validId)
}

const webPreview = createWebPreviewController()
let mainWindow: BrowserWindow | null = null

async function createWindow(): Promise<void> {
  const window = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 390,
    minHeight: 500,
    backgroundColor: '#121316',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow = window
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
  })
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  webPreview.attachMainWindow(window)
  await window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
}

function handleStartupError(error: unknown): void {
  console.error('Failed to open the ggbot window:', error)
  app.exit(1)
}

const pickedWorkspaceFolders = new Set<string>()

function registerChatHandlers(): void {
  const db = openDatabase(join(app.getPath('userData'), 'ggbot.sqlite'))
  app.once('quit', () => db.close())

  const secrets = new SecretStore(db, safeStorage)
  const models = new ModelConfigStore(db, secrets)
  const sessionStore = new SessionStore(db)
  const usageStore = new UsageStore(db)
  const sessions = new Sessions(sessionStore)
  const skills = new Skills(sessionStore, join(app.getPath('userData'), 'skills'))
  const registries = { clawhub: new ClawHub(skills), skillhub: new SkillHub(skills) }
  const listings = { clawhub: clawHubListing, skillhub: skillHubListing }
  const mcp = new McpServices(new McpStore(db, secrets), sessionStore)
  const forkEnabled = process.env.GGBOT_FORK_ENABLED !== '0'
  function recordModelUsage(event: {
    usage: ModelUsage
    source: UsageSource
    sessionId: string | null
    projectId: string | null
    modelRef: string | null
  }): void {
    const meta = event.modelRef ? models.getModelMetadata(event.modelRef) : null
    const modelName = meta?.name ?? event.modelRef ?? '未知模型'
    const costUsd = calculateUsageCost(event.usage, meta)
    usageStore.record({
      sessionId: event.sessionId,
      projectId: event.projectId,
      modelRef: event.modelRef,
      modelName,
      source: event.source,
      inputTokens: event.usage.inputTokens,
      outputTokens: event.usage.outputTokens,
      cachedTokens: event.usage.cachedTokens,
      estimated: event.usage.estimated,
      costUsd,
    })
  }
  function notifyBackgroundChange() {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send(chatChannels.backgroundChanged)
    }
  }
  function notifySessionChanged(id: string) {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send(chatChannels.sessionChanged, id)
    }
  }
  const runtime = new AgentRuntime(sessions, undefined, skills, mcp, {
    onBackgroundChange: notifyBackgroundChange,
    onSessionChange: notifySessionChanged,
    onUsage: recordModelUsage,
  })
  const activeTurns = new Map<string, DesktopTurn>()
  const backgroundApprovals = new Map<string, { request: DesktopToolApproval; sender: WebContents; resolve(approved: boolean): void }>()
  registerMcpHandlers(mcp, sessionStore)
  const reviewRoutes = createReviewRouteController({
    sessions,
    sessionStore,
    models,
    resolveAuthorizedWorkspace,
    notifySessionChanged,
    recordUsage: (event) => recordModelUsage({ ...event, source: 'review' }),
  })
  reviewRoutes.registerHandlers()
  const arenaController = createArenaController({
    sessions,
    sessionStore,
    models,
    resolveAuthorizedWorkspace,
    notifySessionChanged,
    recordUsage: (event) => recordModelUsage({ ...event, source: 'chat' }),
  })
  arenaController.registerHandlers()
  const gitController = createGitController({
    resolveAuthorizedWorkspace,
    isWorkspaceBusy: (workspacePath) => {
      const target = workspacePath.toLowerCase()
      for (const turn of activeTurns.values()) {
        const turnWs = turn.workspacePath
          ?? (turn.sessionId ? sessionStore.getSummary(turn.sessionId)?.workspacePath ?? null : null)
        if (turnWs && turnWs.toLowerCase() === target) return true
      }
      return false
    },
  })
  gitController.registerHandlers()
  void arenaController.recoverOnStartup().catch((error) => {
    console.warn('清理遗留的赛马 Worktree 失败。', error)
  })
  webPreview.registerHandlers()
  let quitCleanup: Promise<void> | undefined
  let readyToQuit = false
  app.on('before-quit', (event) => {
    if (readyToQuit) return
    event.preventDefault()
    if (quitCleanup) return
    for (const turn of activeTurns.values()) turn.controller.abort()
    reviewRoutes.cancelAll()
    webPreview.dispose()
    quitCleanup = Promise.allSettled([runtime.close(), mcp.close(), arenaController.dispose()]).then(() => {
      readyToQuit = true
      app.quit()
    })
  })

  async function fromOnlineSkillLibrary<T>(
    provider: unknown, operation: (id: keyof typeof registries) => Promise<T>, failure: string,
  ): Promise<OnlineSkillResult<T>> {
    if (provider !== 'clawhub' && provider !== 'skillhub') return { error: '无法识别在线 Skill 库。' }
    try {
      return { value: await operation(provider) }
    } catch (error) {
      return { error: error instanceof OnlineSkillError ? error.message : failure }
    }
  }

  async function updateModels(
    operation: () => string | Promise<string>,
    failure = '无法保存模型配置，请检查本地存储和系统凭据服务。',
  ): Promise<ModelSettingsResult> {
    try {
      const id = await operation()
      return { settings: models.getSettings(), id, error: null }
    } catch (error) {
      return { settings: null, error: error instanceof ModelConfigError
        ? error.message
        : failure }
    }
  }

  ipcMain.handle(chatChannels.getSettings, () => models.getSettings())
  ipcMain.handle(chatChannels.saveService, (_event, input: SaveModelServiceInput): Promise<ModelSettingsResult> | ModelSettingsResult => {
    const baseUrl = typeof input?.baseUrl === 'string' ? normalizeModelBaseUrl(input.baseUrl.trim()) : null
    if (!baseUrl) return { settings: null, error: '请输入有效的 HTTP 或 HTTPS 服务地址。' }
    if ((input.id !== null && !validId(input.id)) || typeof input.name !== 'string'
      || (input.clearApiKey !== undefined && typeof input.clearApiKey !== 'boolean')
      || (input.stream !== undefined && typeof input.stream !== 'boolean')) {
      return { settings: null, error: '无法识别模型服务配置。' }
    }
    if (typeof input.apiKey !== 'string' || /[\r\n]/.test(input.apiKey)) {
      return { settings: null, error: '请输入单行 API Key。' }
    }
    return updateModels(() => models.saveService({
      id: input.id, name: input.name.trim(), baseUrl, apiKey: input.apiKey.trim(),
      clearApiKey: input.clearApiKey, stream: input.stream,
    }))
  })

  ipcMain.handle(chatChannels.saveModel, (_event, input: SaveModelInput): Promise<ModelSettingsResult> | ModelSettingsResult => {
    const modelId = typeof input?.modelId === 'string' ? input.modelId.trim() : ''
    if (!modelId) return { settings: null, error: '请输入模型 ID。' }
    if ((input.id !== null && typeof input.id !== 'string') || typeof input.serviceId !== 'string'
      || (input.name !== undefined && typeof input.name !== 'string')) {
      return { settings: null, error: '无法识别模型配置。' }
    }
    return updateModels(() => models.saveModel({
      id: input.id, serviceId: input.serviceId, modelId, name: input.name?.trim(),
      reasoningLevels: input.reasoningLevels, contextWindow: input.contextWindow,
      inputPricePerMillion: input.inputPricePerMillion,
      outputPricePerMillion: input.outputPricePerMillion,
      cachedInputPricePerMillion: input.cachedInputPricePerMillion,
    }))
  })

  ipcMain.handle(chatChannels.deleteModel, (_event, id: string, serviceId: string) => {
    if (typeof id !== 'string' || typeof serviceId !== 'string') return { settings: null, error: '无法识别要删除的模型。' }
    return updateModels(() => models.deleteModel(id, serviceId), '无法删除模型，请重试。')
  })

  ipcMain.handle(chatChannels.deleteService, (_event, id: string) => {
    if (typeof id !== 'string') return { settings: null, error: '无法识别要删除的服务。' }
    return updateModels(() => models.deleteService(id), '无法删除服务，请重试。')
  })

  ipcMain.handle(chatChannels.testModel, async (_event, id: unknown): Promise<string | null> => {
    if (!validId(id)) return '无法识别要测试的模型。'
    try {
      const connection = await models.getConnection(id)
      if (!connection) return '找不到要测试的模型。'
      const model = createChatCompletionsModel({ stream: true, ...connection, timeoutMs: 30_000 })
      await model.reply([{ id: randomUUID(), sessionId: '', role: 'user', text: 'Reply with OK.', createdAt: Date.now() }], {
        tools: [], signal: new AbortController().signal, onText: () => {},
      })
      return null
    } catch (error) {
      return error instanceof ModelError ? error.message : '无法测试连接，请检查模型配置。'
    }
  })
  ipcMain.handle(chatChannels.listProjects, () => sessionStore.listProjects())
  ipcMain.handle(chatChannels.importProjects, (_event, input: unknown) => {
    if (!Array.isArray(input) || !input.every(validProject)) throw new Error('无法识别旧项目。')
    sessionStore.importProjects(input)
  })
  ipcMain.handle(chatChannels.saveProject, (_event, input: unknown) => {
    if (!isRecord(input) || (input.id !== null && !validId(input.id))) throw new Error('无法识别项目。')
    const { id, skillIds } = input
    if (!validProject(input) || (skillIds !== undefined && !validSkillIds(skillIds))) throw new Error('无法识别项目。')
    return sessionStore.saveProject(id, input.name.trim(), input.path, skillIds)
  })
  ipcMain.handle(chatChannels.listProjectSkillIds, (_event, id: unknown) => {
    if (!validId(id)) throw new Error('无法识别项目。')
    return sessionStore.listProjectSkillIds(id)
  })
  ipcMain.handle(chatChannels.listLibrarySkills, () => sessionStore.listLibrarySkills())
  ipcMain.handle(chatChannels.searchOnlineSkills, (_event, provider: unknown, query: unknown, category: unknown) =>
    fromOnlineSkillLibrary(provider, (id) => registries[id].search(query, category), '读取在线搜索结果失败，请重试。'))
  ipcMain.handle(chatChannels.browseOnlineSkills, (_event, provider: unknown, sort: unknown, cursor: unknown, category: unknown) =>
    fromOnlineSkillLibrary(provider, (id) => registries[id].browse(sort, cursor, category), '读取在线 Skill 库失败，请重试。'))
  ipcMain.handle(chatChannels.listOnlineSkillCategories, (_event, provider: unknown) =>
    fromOnlineSkillLibrary(provider, (id) => registries[id].categories(), '读取在线分类失败，请重试。'))
  ipcMain.handle(chatChannels.installOnlineSkill, (_event, provider: unknown, owner: unknown, slug: unknown, version: unknown) =>
    fromOnlineSkillLibrary(provider, (id) => registries[id].install(owner, slug, version), '下载或保存 Skill 失败，请重试。'))
  ipcMain.handle(chatChannels.openOnlineSkill, (_event, provider: unknown, owner: unknown, slug: unknown) =>
    fromOnlineSkillLibrary(provider, async (id) => {
      await shell.openExternal(listings[id](owner, slug))
      return null
    }, '无法打开 Skill 来源页面。'))
  ipcMain.handle(chatChannels.openExternalUrl, async (_event, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string' || rawUrl.length > 4096) return false
    try {
      const parsed = new URL(rawUrl.trim())
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') return false
      await shell.openExternal(parsed.toString())
      return true
    } catch {
      return false
    }
  })
  ipcMain.handle(chatChannels.importLibrarySkill, async ({ sender }) => {
    const window = BrowserWindow.fromWebContents(sender)
    if (!window) return null
    const { canceled, filePaths: [path] } = await dialog.showOpenDialog(window, {
      title: '选择包含 SKILL.md 的文件夹',
      buttonLabel: '导入 Skill',
      properties: ['openDirectory'],
    })
    if (canceled || !path) return null
    try {
      return await skills.importFolder(path)
    } catch {
      throw new Error('无法导入 Skill。请检查 SKILL.md 元数据和目录内容。')
    }
  })
  ipcMain.handle(chatChannels.updateLibrarySkill, (_event, id: unknown, name: unknown, tag: unknown) => {
    if (!validId(id) || !validLabel(name, 120) || typeof tag !== 'string' || tag.length > 240
      || (tag && !tag.split('/').every((part) => validLabel(part, 60)))) throw new Error('无法识别 Skill 信息。')
    return sessionStore.updateLibrarySkill(id, name.trim(), tag.split('/').map((part) => part.trim()).join('/'))
  })
  ipcMain.handle(chatChannels.deleteProject, (_event, id: unknown): string | null => {
    if (!validId(id)) return '无法识别要移除的项目。'
    if ([...activeTurns.values()].some((turn) => turn.projectId === id)
      || sessions.list().some((session) => session.projectId === id && (runtime.hasSubagentWork(session.id) || arenaController.hasActiveRun(session.id)))) {
      return '请先结束此项目中正在运行的对话和子任务。'
    }
    return sessionStore.deleteProject(id) ? null : '找不到此项目。'
  })

  function resolveAuthorizedWorkspace(input: unknown): string | null {
    if (!isRecord(input)) return null
    const { sessionId, projectId, workspacePath } = input
    if (sessionId !== null && sessionId !== undefined) {
      if (!validId(sessionId)) return null
      return sessionStore.getSummary(sessionId)?.workspacePath ?? null
    }
    if (workspacePath !== null && workspacePath !== undefined) {
      if (!validWorkspacePath(workspacePath)) return null
      if (pickedWorkspaceFolders.has(workspacePath)) return workspacePath
      if (sessionStore.listProjects().some((project) => project.path === workspacePath)) return workspacePath
      return null
    }
    if (projectId !== null && projectId !== undefined) {
      if (!validId(projectId)) return null
      return sessionStore.listProjects().find((project) => project.id === projectId)?.path ?? null
    }
    return null
  }

  ipcMain.handle(chatChannels.listWorkspaceFiles, (_event, input: unknown) => {
    const root = resolveAuthorizedWorkspace(input)
    if (!root) {
      return { rootPath: '', dirPath: '', entries: [], truncated: false, error: '当前会话未绑定工作区目录。' }
    }
    const dirPath = isRecord(input) && typeof input.dirPath === 'string' ? input.dirPath : '.'
    const showAll = isRecord(input) && input.showAll === true
    return listWorkspaceDirectory(root, dirPath, { showAll })
  })

  ipcMain.handle(chatChannels.readWorkspaceFile, (_event, input: unknown) => {
    const root = resolveAuthorizedWorkspace(input)
    if (!root) {
      return { file: null, error: '当前会话未绑定工作区目录，无法预览文件。' }
    }
    const filePath = isRecord(input) && typeof input.filePath === 'string' ? input.filePath : ''
    if (!filePath || filePath.length > 4096 || filePath.includes('\0')) {
      return { file: null, error: '无法识别要预览的文件路径。' }
    }
    return readWorkspaceFilePreview(root, filePath)
  })

  ipcMain.handle(chatChannels.createWorkspaceDirectory, (_event, input: unknown) => {
    const root = resolveAuthorizedWorkspace(input)
    if (!root) {
      return { path: null, created: false, alreadyExists: false, error: '当前会话未绑定工作区目录，无法创建文件夹。' }
    }
    const dirPath = isRecord(input) && typeof input.dirPath === 'string' ? input.dirPath : ''
    if (!dirPath || dirPath.length > 4096 || dirPath.includes('\0')) {
      return { path: null, created: false, alreadyExists: false, error: '请输入有效的文件夹路径。' }
    }
    const recursive = isRecord(input) && typeof input.recursive === 'boolean' ? input.recursive : true
    return createWorkspaceDirectory(root, dirPath, { recursive })
  })
  ipcMain.handle(chatChannels.listSessions, () => sessions.list())
  ipcMain.handle(chatChannels.importLegacyChats, (_event, chats: unknown) => {
    if (!Array.isArray(chats) || !chats.every(validLegacyChat)) throw new Error('无法识别旧会话。')
    sessions.importLegacy(chats)
  })
  ipcMain.handle(chatChannels.getSession, (_event, id: unknown) => validId(id) ? runtime.getSession(id) : null)
  ipcMain.handle(chatChannels.getSessionSkills, (_event, id: unknown) => {
    if (!validId(id)) throw new Error('无法识别这段会话。')
    return sessionStore.getSessionSkills(id)
  })
  ipcMain.handle(chatChannels.saveSessionSkills, (_event, id: unknown, input: unknown) => {
    if (!validId(id) || !isRecord(input) || !validSkillIds(input.skillIds)
      || (input.workspacePath !== null && !validWorkspacePath(input.workspacePath))) throw new Error('无法识别会话的 Skill 配置。')
    return sessionStore.saveSessionSkills(id, { skillIds: input.skillIds, workspacePath: input.workspacePath })
  })
  ipcMain.handle(chatChannels.listSessionTags, (_event, id: unknown) => {
    if (!validId(id)) throw new Error('无法识别这段会话。')
    return sessionStore.listSessionTags(id)
  })
  ipcMain.handle(chatChannels.addSessionTag, (_event, id: unknown, tag: unknown): string | null => {
    if (!validId(id) || !isRecord(tag) || !validLabel(tag.description, sessionTagDescriptionLimit) || !validId(tag.messageId)) {
      return '请输入有效的标签描述和消息 ID。'
    }
    const result = sessionStore.addSessionTag(id, { description: tag.description.trim(), messageId: tag.messageId.trim() })
    if (result === 'missing') return '当前会话中找不到这条消息。'
    if (result === 'duplicate') return '当前会话中已有同名标签。'
    return null
  })
  ipcMain.handle(chatChannels.deleteSessionTag, (_event, id: unknown, description: unknown): string | null => {
    if (!validId(id) || !validLabel(description, sessionTagDescriptionLimit)) return '无法识别要删除的标签。'
    sessionStore.deleteSessionTag(id, description)
    return null
  })
  function resolveModelInfoForContext(
    sessionId: string | null,
    overrideRef?: string | null,
    collabOverride?: ArchitectEditorConfig | null,
  ) {
    const session = sessionId ? sessionStore.getSummary(sessionId) : null
    const modelRef = overrideRef ?? session?.modelRef ?? models.getFirstModelRef()
    const meta = modelRef ? models.getModelMetadata(modelRef) : null
    const effectiveCollab = collabOverride !== undefined
      ? collabOverride
      : (sessionId ? sessionStore.getArchitectEditorConfig(sessionId) : null)

    let collaboration: {
      architect: { modelRef: string | null; modelName: string; contextWindow?: number }
      editor: { modelRef: string | null; modelName: string; contextWindow?: number }
    } | undefined
    if (effectiveCollab?.enabled) {
      const archRef = effectiveCollab.architectModelRef ?? modelRef
      const editRef = effectiveCollab.editorModelRef ?? modelRef
      const archMeta = archRef ? models.getModelMetadata(archRef) : null
      const editMeta = editRef ? models.getModelMetadata(editRef) : null
      collaboration = {
        architect: {
          modelRef: archRef,
          modelName: archMeta?.name ?? (archRef ? '已删除模型' : '未配置模型'),
          contextWindow: archMeta?.contextWindow,
        },
        editor: {
          modelRef: editRef,
          modelName: editMeta?.name ?? (editRef ? '已删除模型' : '未配置模型'),
          contextWindow: editMeta?.contextWindow,
        },
      }
    }

    return {
      modelRef,
      modelName: meta?.name ?? (modelRef ? '已删除模型' : '未配置模型'),
      contextWindow: meta?.contextWindow,
      forkEnabled,
      ...(collaboration ? { collaboration } : {}),
    }
  }
  ipcMain.handle(chatChannels.getSessionContextBreakdown, async (_event, rawInput: unknown): Promise<ContextBreakdown> => {
    let sessionId: string | null = null
    let modelRefOverride: string | null | undefined
    let projectId: string | null | undefined
    let workspacePath: string | null | undefined
    let collabOverride: ArchitectEditorConfig | null | undefined
    if (typeof rawInput === 'string') {
      sessionId = validId(rawInput) ? rawInput : null
    } else if (isRecord(rawInput)) {
      sessionId = validId(rawInput.sessionId) ? rawInput.sessionId : null
      if (rawInput.modelRef === null || validId(rawInput.modelRef)) modelRefOverride = rawInput.modelRef
      if (rawInput.projectId === null || validId(rawInput.projectId)) projectId = rawInput.projectId
      if (rawInput.workspacePath === null || validWorkspacePath(rawInput.workspacePath)) workspacePath = rawInput.workspacePath
      if (rawInput.architectEditor === null) {
        collabOverride = null
      } else if (isArchitectEditorConfig(rawInput.architectEditor)) {
        collabOverride = normalizeArchitectEditorConfig(rawInput.architectEditor) ?? null
      }
    }
    const info = resolveModelInfoForContext(sessionId, modelRefOverride, collabOverride)
    const effectiveWorkspace = sessionId
      ? undefined
      : (workspacePath ?? (projectId ? sessionStore.listProjects().find((p) => p.id === projectId)?.path ?? null : null))
    return runtime.inspectSessionContext({
      sessionId,
      modelRef: info.modelRef,
      modelName: info.modelName,
      contextWindow: info.contextWindow,
      projectId,
      workspacePath: effectiveWorkspace,
      forkEnabled,
      ...(info.collaboration ? { collaboration: info.collaboration } : {}),
    })
  })
  ipcMain.handle(chatChannels.toggleContextFold, async (_event, sessionId: unknown, messageId: unknown, folded: unknown): Promise<ContextBreakdown | null> => {
    if (!validId(sessionId) || !validId(messageId) || typeof folded !== 'boolean') return null
    if ([...activeTurns.values()].some((turn) => turn.sessionId === sessionId)) return null
    const info = resolveModelInfoForContext(sessionId)
    return runtime.toggleSessionContextFold(sessionId, messageId, folded, info)
  })
  ipcMain.handle(chatChannels.getUsageStats, (_event, range: unknown) => {
    const validRange = isUsageTimeRange(range) ? range : '7d'
    return usageStore.getStats(validRange)
  })
  ipcMain.handle(chatChannels.exportUsageRecords, async ({ sender }, range: unknown, format: unknown): Promise<{ savedPath: string | null; error: string | null }> => {
    if (!isUsageTimeRange(range) || (format !== 'json' && format !== 'csv')) {
      return { savedPath: null, error: '无法识别导出参数。' }
    }
    const window = BrowserWindow.fromWebContents(sender)
    if (!window) return { savedPath: null, error: '找不到当前窗口。' }
    const stamp = new Date().toISOString().slice(0, 10)
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: '导出用量与费用统计',
      defaultPath: `ggbot-usage-${range}-${stamp}.${format}`,
      filters: format === 'json'
        ? [{ name: 'JSON 文件', extensions: ['json'] }]
        : [{ name: 'CSV 文件', extensions: ['csv'] }],
    })
    if (canceled || !filePath) return { savedPath: null, error: null }
    try {
      const content = usageStore.exportRecords(range, format)
      await writeFile(filePath, format === 'csv' ? '\uFEFF' + content : content, 'utf8')
      return { savedPath: filePath, error: null }
    } catch {
      return { savedPath: null, error: '导出文件保存失败，请检查目标路径权限。' }
    }
  })
  ipcMain.handle(chatChannels.clearUsageHistory, () => usageStore.clearHistory())
  ipcMain.handle(chatChannels.forkSession, (_event, sourceSessionId: unknown, fromMessageId: unknown): ForkSessionResult => {
    if (!validId(sourceSessionId) || !validId(fromMessageId)) {
      return { conversation: null, error: '无法识别要分叉的会话或消息。' }
    }
    if ([...activeTurns.values()].some((turn) => turn.sessionId === sourceSessionId)) {
      return { conversation: null, error: '请先等待当前会话回复完成后再分叉。' }
    }
    try {
      const forked = sessions.forkSession(sourceSessionId, fromMessageId)
      if (!forked) return { conversation: null, error: '找不到要分叉的会话或消息。' }
      return { conversation: forked, error: null }
    } catch {
      return { conversation: null, error: '分叉会话失败，请重试。' }
    }
  })
  ipcMain.handle(chatChannels.getSessionForkTree, (_event, sessionId: unknown) => {
    if (!validId(sessionId)) return null
    return sessions.getForkTree(sessionId)
  })
  ipcMain.handle(chatChannels.renameSession, (_event, id: unknown, title: unknown): string | null => {
    if (!validId(id)) return '无法识别这段会话。'
    if (!validLabel(title, sessionTitleLimit)) return '请输入有效的会话名称。'
    if ([...activeTurns.values()].some((turn) => turn.sessionId === id)) return '请先结束正在运行的对话。'
    return sessionStore.renameSession(id, title.trim()) ? null : '找不到这段会话。'
  })
  ipcMain.handle(chatChannels.deleteSession, async (_event, id: unknown): Promise<string | null> => {
    if (!validId(id)) return '无法识别要删除的会话。'
    if ([...activeTurns.values()].some((turn) => turn.sessionId === id)) return '请先结束正在运行的对话。'
    if (runtime.hasSubagentWork(id)) return '请先结束这段会话的子任务。'
    if (arenaController.hasActiveRun(id)) return '请先结束这段会话中正在进行的双模型赛马。'
    await arenaController.cancelForSession(id).catch(() => {})
    if (!sessionStore.deleteSession(id)) return '找不到这段会话。'
    reviewRoutes.cancelForSession(id)
    mcp.closeSession(id)
    return null
  })
  ipcMain.handle(chatChannels.setSessionModel, (_event, id: unknown, modelRef: unknown, effort: unknown): string | null => {
    if (!validId(id) || !validId(modelRef) || (effort !== undefined && typeof effort !== 'string')) return '无法识别会话或模型。'
    if ([...activeTurns.values()].some((turn) => turn.sessionId === id)) return '请先结束正在运行的对话。'
    try {
      const levels = models.getReasoningLevels(modelRef)
      if (!levels) return '此模型已不可用，请重新选择。'
      if (effort !== undefined && !levels.some((level) => level.effort === effort)) return '此思考档位已不可用，请重新选择。'
      return sessions.setModelRef(id, modelRef, effort ?? levels[0]?.effort) ? null : '找不到这段会话。'
    } catch {
      return '无法保存会话的模型选择，请重试。'
    }
  })
  ipcMain.handle(chatChannels.setSessionApprovalMode, (_event, id: unknown, mode: unknown): string | null => {
    if (!validId(id) || !isApprovalMode(mode)) return '无法识别会话或审批模式。'
    try {
      return sessions.setApprovalMode(id, mode) ? null : '找不到这段会话。'
    } catch {
      return '无法保存会话的审批模式，请重试。'
    }
  })
  ipcMain.handle(chatChannels.setSessionArchitectEditor, (_event, id: unknown, rawConfig: unknown): string | null => {
    if (!validId(id)) return '无法识别这段会话。'
    if (rawConfig !== null && !isArchitectEditorConfig(rawConfig)) return '无法识别分工模式配置。'
    const normalized = rawConfig === null ? null : normalizeArchitectEditorConfig(rawConfig) ?? null
    if (normalized) {
      if (normalized.architectModelRef !== null) {
        const levels = models.getReasoningLevels(normalized.architectModelRef)
        if (!levels) return '所选架构师模型已不可用，请重新选择。'
        if (normalized.architectReasoningEffort !== undefined
          && !levels.some((level) => level.effort === normalized.architectReasoningEffort)) {
          return '所选架构师思考档位已不可用，请重新选择。'
        }
      }
      if (normalized.editorModelRef !== null) {
        const levels = models.getReasoningLevels(normalized.editorModelRef)
        if (!levels) return '所选执笔人模型已不可用，请重新选择。'
        if (normalized.editorReasoningEffort !== undefined
          && !levels.some((level) => level.effort === normalized.editorReasoningEffort)) {
          return '所选执笔人思考档位已不可用，请重新选择。'
        }
      }
    }
    try {
      return sessions.setArchitectEditorConfig(id, normalized) ? null : '找不到这段会话。'
    } catch {
      return '无法保存会话的分工模式配置，请重试。'
    }
  })
  ipcMain.handle(chatChannels.getApprovalSettings, () => sessionStore.getApprovalSettings())
  ipcMain.handle(chatChannels.saveApprovalSettings, (_event, input: unknown): ApprovalSettingsResult => {
    if (!isRecord(input) || !isApprovalMode(input.defaultMode)
      || (input.reviewerModelRef !== null && !validId(input.reviewerModelRef))) {
      return { settings: null, error: '无法识别审批配置。' }
    }
    if (input.reviewerModelRef !== null && !models.hasModel(input.reviewerModelRef)) {
      return { settings: null, error: '所选代审模型已不可用，请重新选择。' }
    }
    try {
      return {
        settings: sessionStore.saveApprovalSettings({
          defaultMode: input.defaultMode,
          reviewerModelRef: input.reviewerModelRef,
        }),
        error: null,
      }
    } catch {
      return { settings: null, error: '无法保存审批配置，请重试。' }
    }
  })
  ipcMain.handle(chatChannels.cancelTurn, ({ sender }, turnId: string) => {
    const turn = activeTurns.get(turnId)
    if (!turn || turn.sender !== sender) return false
    turn.controller.abort()
    return true
  })
  ipcMain.handle(chatChannels.getBackgroundWork, ({ sender }) => ({
    tasks: runtime.backgroundWork(),
    approvals: [...backgroundApprovals.values()].filter((entry) => entry.sender === sender).map(({ request }) => request),
  }))
  ipcMain.handle(chatChannels.cancelBackground, (_event, sessionId: unknown, agentId: unknown) =>
    validId(sessionId) && validId(agentId) ? runtime.cancelBackground(sessionId, agentId) : false)
  ipcMain.handle(chatChannels.answerToolApproval, ({ sender }, turnId: string, approvalId: string, approved: boolean) => {
    const background = backgroundApprovals.get(approvalId)
    if (background) {
      if (background.sender !== sender || background.request.turnId !== turnId || typeof approved !== 'boolean') return false
      backgroundApprovals.delete(approvalId)
      background.resolve(approved)
      return true
    }
    const turn = activeTurns.get(turnId)
    if (!turn || turn.sender !== sender || turn.controller.signal.aborted || typeof approved !== 'boolean') return false
    const resolve = turn.approvals.get(approvalId)
    if (!resolve) return false
    turn.approvals.delete(approvalId)
    resolve(approved)
    return true
  })
  ipcMain.handle(chatChannels.sendMessage, async ({ sender }, input: SendMessageInput, turnId: string): Promise<SendMessageResult> => {
    if (!validId(turnId) || activeTurns.has(turnId)) {
      return { conversation: null, error: '无法识别本轮请求。' }
    }
    if (!isRecord(input) || (input.sessionId !== null && !validId(input.sessionId))
      || (input.newSessionTitle !== undefined && (input.sessionId !== null || !validLabel(input.newSessionTitle, sessionTitleLimit)))
      || (input.projectPath !== null && typeof input.projectPath !== 'string')
      || (input.projectId != null && !validId(input.projectId))
      || (input.workspacePath != null && (input.sessionId !== null || !validWorkspacePath(input.workspacePath)))
      || (input.skillIds !== undefined && (input.sessionId !== null || !validSkillIds(input.skillIds)))
      || (input.mcpServiceIds !== undefined && (input.sessionId !== null || !validSkillIds(input.mcpServiceIds)))
      || (input.modelRef != null && !validId(input.modelRef))
      || (input.reasoningEffort !== undefined && typeof input.reasoningEffort !== 'string')
      || (input.approvalMode !== undefined && !isApprovalMode(input.approvalMode))
      || (input.reviewMode !== undefined && typeof input.reviewMode !== 'boolean')
      || (input.architectEditor !== undefined && !isArchitectEditorConfig(input.architectEditor))
      || (input.retryMessageId !== undefined && (!validId(input.retryMessageId) || input.sessionId === null))) {
      return { conversation: null, error: '无法识别这段会话。' }
    }
    const session = input.sessionId === null ? null : sessionStore.getSummary(input.sessionId)
    if (input.sessionId !== null && !session) return { conversation: null, error: '找不到这段会话。' }
    if (session && [...activeTurns.values()].some((turn) => turn.sessionId === session.id)) {
      return { conversation: null, error: '这段会话正在等待模型回复。' }
    }
    const turn: DesktopTurn = {
      sender, controller: new AbortController(), sessionId: input.sessionId,
      projectId: session ? session.projectId ?? null : input.projectId ?? null,
      workspacePath: session?.workspacePath ?? input.workspacePath ?? input.projectPath ?? null,
      approvals: new Map(),
    }
    const abort = () => turn.controller.abort()
    sender.once('destroyed', abort)
    activeTurns.set(turnId, turn)
    const effectiveMode: ApprovalMode = input.approvalMode ?? session?.approvalMode ?? sessionStore.getApprovalSettings().defaultMode
    try {
      return await sendMessage(input, session?.modelRef ?? input.modelRef ?? null, effectiveMode, () => (
        turn.sessionId ? (sessionStore.getApprovalMode(turn.sessionId) ?? effectiveMode) : effectiveMode
      ), turn.controller.signal, async (request, signal) => {
        if (sender.isDestroyed() || signal.aborted) return false
        const approvalId = randomUUID()
        const { promise, resolve } = Promise.withResolvers<boolean>()
        const stop = () => resolve(false)
        turn.approvals.set(approvalId, resolve)
        signal.addEventListener('abort', stop, { once: true })
        try {
          sender.send(chatChannels.toolApproval, { ...request, turnId, approvalId } satisfies DesktopToolApproval)
          return await promise
        } finally {
          signal.removeEventListener('abort', stop)
          turn.approvals.delete(approvalId)
          if (!sender.isDestroyed()) sender.send(chatChannels.toolApprovalClosed, approvalId)
        }
      }, (text) => {
        if (!sender.isDestroyed() && !turn.controller.signal.aborted) sender.send(chatChannels.turnText, turnId, text)
      }, (event) => {
        if (!sender.isDestroyed() && !turn.controller.signal.aborted) sender.send(chatChannels.turnProgress, turnId, event)
      }, confirmMcpLaunch(sender), sender)
    } finally {
      sender.off('destroyed', abort)
      for (const resolve of turn.approvals.values()) resolve(false)
      activeTurns.delete(turnId)
    }
  })

  async function requestBackgroundApproval(sender: WebContents, request: ToolApprovalRequest, agentId: string, sessionId: string,
    signal: AbortSignal): Promise<boolean> {
    if (sender.isDestroyed() || signal.aborted) return false
    const approvalId = randomUUID()
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const stop = () => resolve(false)
    const approval = { ...request, approvalId, turnId: agentId, background: { agentId, sessionId } }
    backgroundApprovals.set(approvalId, { request: approval, sender, resolve })
    sender.once('destroyed', stop)
    signal.addEventListener('abort', stop, { once: true })
    try {
      notifyBackgroundChange()
      return await promise
    } finally {
      sender.off('destroyed', stop)
      signal.removeEventListener('abort', stop)
      backgroundApprovals.delete(approvalId)
      notifyBackgroundChange()
    }
  }

  async function sendMessage(input: SendMessageInput, selected: string | null, effectiveMode: ApprovalMode,
    resolveApprovalMode: () => ApprovalMode, signal: AbortSignal, requestApproval: RequestApproval,
    onText: (text: string) => void, onProgress: (event: TurnProgressEvent) => void,
    confirmLaunch: ConfirmMcpLaunch, sender: WebContents): Promise<SendMessageResult> {
    if (typeof input.text !== 'string' || (!input.retryMessageId && !input.text.trim())) {
      return { conversation: null, error: '请输入消息。' }
    }
    let connection
    let modelRef: string | null
    try {
      modelRef = selected ?? models.getFirstModelRef()
      if (modelRef === null) return { conversation: null, error: '请先配置模型。' }
      connection = await models.getConnection(modelRef)
    } catch {
      return { conversation: null, error: '无法读取模型配置，请检查本地存储和系统凭据。' }
    }
    if (!connection) return { conversation: null, error: '此会话的模型已不可用，请重新选择。' }

    const reasoningEffort = input.reasoningEffort ?? connection.reasoningLevels[0]?.effort
    if (reasoningEffort !== undefined && !connection.reasoningLevels.some(({ effort }) => effort === reasoningEffort)) {
      return { conversation: null, error: '此思考档位已不可用，请重新选择。' }
    }
    if (signal.aborted) return { conversation: null, error: null, cancelled: true }
    const normalizedCollab = input.architectEditor ? normalizeArchitectEditorConfig(input.architectEditor) : undefined
    if (input.sessionId !== null) {
      sessions.setModelRef(input.sessionId, modelRef, reasoningEffort)
      if (input.approvalMode !== undefined) sessions.setApprovalMode(input.sessionId, input.approvalMode)
      if (input.reviewMode !== undefined) sessions.setReviewMode(input.sessionId, input.reviewMode)
      if (normalizedCollab !== undefined) sessions.setArchitectEditorConfig(input.sessionId, normalizedCollab)
    }
    const model = createChatCompletionsModel({ stream: true, ...connection, reasoningEffort })
    let reviewerModel: ChatModel | undefined
    const { reviewerModelRef } = sessionStore.getApprovalSettings()
    if (reviewerModelRef && reviewerModelRef !== modelRef) {
      const reviewerConnection = await models.getConnection(reviewerModelRef).catch(() => null)
      if (reviewerConnection) {
        const rawReviewer = createChatCompletionsModel({ stream: false, ...reviewerConnection, timeoutMs: 15_000 })
        const reviewProjectId = input.sessionId ? (sessionStore.getSummary(input.sessionId)?.projectId ?? null) : (input.projectId ?? null)
        reviewerModel = withModelUsage(rawReviewer, (usage) => {
          recordModelUsage({
            usage,
            source: 'review',
            sessionId: input.sessionId,
            projectId: reviewProjectId,
            modelRef: reviewerModelRef,
          })
        })
      }
    }

    const effectiveCollab = normalizedCollab
      ?? (input.sessionId !== null ? sessionStore.getArchitectEditorConfig(input.sessionId) ?? undefined : undefined)
    let architectEditorOption: {
      architectModel: ChatModel
      architectModelLabel: string
      architectModelRef: string
      editorModel: ChatModel
      editorModelLabel: string
      editorModelRef: string
      reviewAfterEdit: boolean
    } | undefined

    if (effectiveCollab?.enabled) {
      const archRef = effectiveCollab.architectModelRef ?? modelRef
      const archConn = archRef === modelRef ? connection : await models.getConnection(archRef).catch(() => null)
      if (!archConn) return { conversation: null, error: '分工模式的架构师模型已不可用，请重新选择。' }
      const archEffort = effectiveCollab.architectModelRef === null
        ? (effectiveCollab.architectReasoningEffort ?? reasoningEffort)
        : (effectiveCollab.architectReasoningEffort ?? archConn.reasoningLevels[0]?.effort)
      if (archEffort !== undefined && !archConn.reasoningLevels.some(({ effort }) => effort === archEffort)) {
        return { conversation: null, error: '分工模式的架构师思考档位已不可用，请重新选择。' }
      }

      const editRef = effectiveCollab.editorModelRef ?? modelRef
      const editConn = editRef === modelRef ? connection : await models.getConnection(editRef).catch(() => null)
      if (!editConn) return { conversation: null, error: '分工模式的执笔人模型已不可用，请重新选择。' }
      const editEffort = effectiveCollab.editorReasoningEffort ?? editConn.reasoningLevels[0]?.effort
      if (editEffort !== undefined && !editConn.reasoningLevels.some(({ effort }) => effort === editEffort)) {
        return { conversation: null, error: '分工模式的执笔人思考档位已不可用，请重新选择。' }
      }

      const architectModel = archRef === modelRef && archEffort === reasoningEffort
        ? model
        : createChatCompletionsModel({ stream: true, ...archConn, reasoningEffort: archEffort })
      const editorModel = editRef === modelRef && editEffort === reasoningEffort
        ? model
        : createChatCompletionsModel({ stream: true, ...editConn, reasoningEffort: editEffort })

      architectEditorOption = {
        architectModel,
        architectModelLabel: resolveModelDisplayLabel(models, archRef, archEffort),
        architectModelRef: archRef,
        editorModel,
        editorModelLabel: resolveModelDisplayLabel(models, editRef, editEffort),
        editorModelRef: editRef,
        reviewAfterEdit: effectiveCollab.reviewAfterEdit,
      }
    }

    const result = await runtime.send(
      { ...input, projectPath: null, modelRef, reasoningEffort, approvalMode: effectiveMode, ...(effectiveCollab ? { architectEditor: effectiveCollab } : {}) },
      model, { signal, requestApproval, confirmMcpLaunch: confirmLaunch, onText, onProgress, titleModel: model,
        approvalMode: resolveApprovalMode, reviewerModel,
        ...(architectEditorOption ? { architectEditor: architectEditorOption } : {}),
        forkEnabled,
        requestBackgroundApproval: (request, agentId, sessionId, childSignal) =>
          requestBackgroundApproval(sender, request, agentId, sessionId, childSignal),
        async resolveSubagentModel(ref, effort) {
          const saved = await models.getConnection(ref)
          if (!saved || (effort !== undefined && !saved.reasoningLevels.some((level) => level.effort === effort))) return null
          return createChatCompletionsModel({ stream: true, ...saved, reasoningEffort: effort })
        },
      },
    )
    if (!result.error && !result.cancelled && result.conversation) {
      reviewRoutes.maybeAutoTriggerForTurn(result.conversation)
    }
    return result
  }
}

async function start(): Promise<void> {
  await app.whenReady()
  nativeTheme.themeSource = 'dark'
  registerChatHandlers()

  ipcMain.handle(pingChannel, (): PingReply => 'pong')
  ipcMain.handle(pickProjectFolderChannel, async (event, scope: unknown): Promise<ProjectFolder | null> => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window) return null

    const result = await dialog.showOpenDialog(window, {
      title: scope === 'workspace' ? '选择会话工作区' : '选择项目文件夹',
      buttonLabel: '选择文件夹',
      properties: ['openDirectory'],
    })
    const path = result.filePaths[0]
    if (result.canceled || !path) return null
    pickedWorkspaceFolders.add(path)
    return { path, defaultName: basename(path) || path }
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow().catch(handleStartupError)
    }
  })
  await createWindow()
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    const window = (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null) ?? BrowserWindow.getAllWindows()[0]
    if (!window) {
      if (app.isReady()) void createWindow().catch(handleStartupError)
      return
    }
    if (window.isMinimized()) window.restore()
    window.focus()
  })
  void start().catch(handleStartupError)
} else {
  app.quit()
}
