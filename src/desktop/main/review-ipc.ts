import { randomUUID } from 'node:crypto'
import { BrowserWindow, ipcMain } from 'electron'
import { createChatCompletionsModel } from '../../agent/models/chat-completions.ts'
import { ModelError, withModelUsage, type ModelUsage } from '../../agent/models/model.ts'
import { generateReviewRoute } from '../../agent/review/review-route-engine.ts'
import {
  extractWorkspaceGitChanges,
  inspectWorkspaceGitDiffStatus,
  WorkspaceGitDiffError,
} from '../../agent/review/workspace-git-diff.ts'
import type { Sessions } from '../../agent/sessions/sessions.ts'
import type { SessionConversation } from '../../shared/chat.ts'
import {
  extractTurnChanges,
  isReviewRouteMode,
  isWorkspaceDiffScope,
  shouldAutoTriggerReview,
  workspaceDiffScopeLabels,
  type GenerateReviewRouteInput,
  type GenerateReviewRouteResult,
  type ReviewNodeComment,
  type ReviewRouteJob,
  type TurnChangeSummary,
  type WorkspaceDiffScope,
  type WorkspaceDiffStatus,
} from '../../shared/review-route.ts'
import type { ModelConfigStore } from '../../storage/model-config-store.ts'
import type { SessionStore } from '../../storage/session-store.ts'
import { chatChannels } from '../ipc-contracts.ts'

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !!value.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validComment(value: unknown): value is ReviewNodeComment {
  return isRecord(value)
    && validId(value.nodeId)
    && typeof value.text === 'string'
    && value.text.length <= 4000
    && (value.updatedAt === undefined || Number.isSafeInteger(value.updatedAt))
}

function compactTitle(text: string, limit = 40): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(clean)
  return chars.length <= limit ? clean : chars.slice(0, limit).join('') + '…'
}

function extractRecentConversationContext(conversation: SessionConversation): string | undefined {
  const recent = conversation.messages
    .filter((msg) => (msg.role === 'user' || msg.role === 'assistant') && msg.text.trim())
    .slice(-4)
  if (!recent.length) return undefined
  return recent
    .map((msg) => {
      const prefix = msg.role === 'user' ? '用户：' : '助手：'
      const body = Array.from(msg.text.trim()).slice(0, 320).join('')
      return prefix + body + (msg.text.trim().length > body.length ? '…' : '')
    })
    .join('\n')
}

export interface ReviewRouteController {
  registerHandlers(): void
  maybeAutoTriggerForTurn(conversation: SessionConversation): void
  cancelForSession(sessionId: string): void
  cancelAll(): void
}

export function createReviewRouteController(deps: {
  sessions: Sessions
  sessionStore: SessionStore
  models: ModelConfigStore
  resolveAuthorizedWorkspace(input: unknown): string | null
  notifySessionChanged(sessionId: string): void
  recordUsage?(event: { usage: ModelUsage; sessionId: string | null; projectId: string | null; modelRef: string | null }): void
}): ReviewRouteController {
  const { sessions, sessionStore, models, resolveAuthorizedWorkspace, notifySessionChanged, recordUsage } = deps
  const activeJobs = new Map<string, { job: ReviewRouteJob; controller: AbortController }>()
  const failedJobs = new Map<string, ReviewRouteJob>()

  function notifyRoutesChanged(sessionId: string, routeId?: string): void {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) {
        window.webContents.send(chatChannels.reviewRoutesChanged, sessionId, routeId)
      }
    }
  }

  function listJobsForSession(sessionId: string): ReviewRouteJob[] {
    const running = [...activeJobs.values()]
      .map(({ job }) => job)
      .filter((job) => job.sessionId === sessionId)
    const failed = [...failedJobs.values()]
      .filter((job) => job.sessionId === sessionId)
    return [...running, ...failed].sort((a, b) => b.startedAt - a.startedAt)
  }

  async function startGeneration(input: GenerateReviewRouteInput): Promise<GenerateReviewRouteResult> {
    if (!isReviewRouteMode(input.mode)) {
      return { sessionId: input.sessionId, job: null, error: '无法识别审查路线模式。' }
    }
    if (input.diffScope !== undefined && !isWorkspaceDiffScope(input.diffScope)) {
      return { sessionId: input.sessionId, job: null, error: '无法识别工作区改动审查范围。' }
    }

    const diffScope: WorkspaceDiffScope | undefined = input.mode === 'workspace_diff'
      ? (input.diffScope ?? 'uncommitted')
      : undefined

    const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : ''
    if (input.mode === 'module_tour' && !instruction) {
      return { sessionId: input.sessionId, job: null, error: '请输入想要理解的功能模块或问题。' }
    }
    if (instruction.length > 2000) {
      return { sessionId: input.sessionId, job: null, error: '关注点或指令内容过长，请精简后再试。' }
    }

    let sessionId = input.sessionId
    let conversation: SessionConversation | null = null
    let workspacePath: string | null = null

    if (sessionId !== null) {
      conversation = sessions.get(sessionId)
      if (!conversation) {
        return { sessionId: null, job: null, error: '找不到这段会话。' }
      }
      workspacePath = conversation.workspacePath ?? conversation.projectPath ?? null
    } else {
      if (input.mode === 'turn_review') {
        return { sessionId: null, job: null, error: '当前还没有已保存的会话轮次可供审查。' }
      }
      workspacePath = resolveAuthorizedWorkspace({
        sessionId: null,
        projectId: input.projectId ?? null,
        workspacePath: input.workspacePath ?? null,
      })
      if (!workspacePath) {
        const actionLabel = input.mode === 'workspace_diff' ? '审查工作区改动' : '生成代码导览路线'
        return { sessionId: null, job: null, error: `请先选择项目或绑定工作区目录，再${actionLabel}。` }
      }
    }

    if (!workspacePath) {
      return { sessionId, job: null, error: '当前会话未绑定工作区目录，无法分析代码生成路线。' }
    }

    // Pre-extract Git workspace changes BEFORE creating a new session so clean/non-git repos do not leave orphan sessions.
    let changes: TurnChangeSummary | undefined
    if (input.mode === 'workspace_diff') {
      try {
        const extracted = await extractWorkspaceGitChanges(workspacePath, diffScope)
        changes = extracted.changes
      } catch (error) {
        const message = error instanceof WorkspaceGitDiffError || error instanceof Error
          ? error.message
          : '无法读取 Git 工作区改动，请重试。'
        return { sessionId, job: null, error: message }
      }
    }

    if (sessionId === null) {
      const sessionTitle = input.mode === 'workspace_diff'
        ? (instruction
            ? `工作区审查 · ${compactTitle(instruction, 24)}`
            : `工作区审查 · ${workspaceDiffScopeLabels[diffScope ?? 'uncommitted']}`)
        : `代码导览 · ${compactTitle(instruction, 28)}`
      const created = sessions.createEmptySession({
        title: sessionTitle,
        projectId: input.projectId ?? null,
        workspacePath: input.projectId ? null : workspacePath,
        modelRef: input.modelRef ?? null,
        reasoningEffort: input.reasoningEffort,
      })
      conversation = created
      sessionId = created.id
      notifySessionChanged(sessionId)
    }

    if (!conversation) {
      return { sessionId: null, job: null, error: '找不到这段会话。' }
    }

    const targetSourceMessageId = input.mode === 'turn_review'
      ? (input.sourceMessageId ?? null)
      : null

    let resolvedSourceMessageId: string | null = targetSourceMessageId
    if (input.mode === 'turn_review') {
      changes = extractTurnChanges(conversation.messages, targetSourceMessageId)
      if (!changes.assistantMessageId) {
        return { sessionId, job: null, error: '当前会话还没有已完成的模型回复，无法生成改动审查路线。' }
      }
      resolvedSourceMessageId = changes.assistantMessageId
      for (const entry of activeJobs.values()) {
        if (entry.job.sessionId === sessionId
          && entry.job.mode === 'turn_review'
          && entry.job.sourceMessageId === resolvedSourceMessageId) {
          return { sessionId, job: entry.job, error: null }
        }
      }
    } else if (input.mode === 'workspace_diff') {
      for (const entry of activeJobs.values()) {
        if (entry.job.sessionId === sessionId
          && entry.job.mode === 'workspace_diff'
          && entry.job.diffScope === diffScope) {
          return { sessionId, job: entry.job, error: null }
        }
      }
    } else {
      const normalizedInstruction = instruction.toLowerCase()
      for (const entry of activeJobs.values()) {
        if (entry.job.sessionId === sessionId
          && entry.job.mode === 'module_tour'
          && (entry.job.instruction ?? '').trim().toLowerCase() === normalizedInstruction) {
          return { sessionId, job: entry.job, error: null }
        }
      }
    }

    let modelRef: string | null
    let connection
    try {
      modelRef = input.modelRef ?? conversation.modelRef ?? models.getFirstModelRef()
      if (!modelRef) {
        return { sessionId, job: null, error: '请先配置模型后再生成代码审查路线。' }
      }
      connection = await models.getConnection(modelRef)
    } catch {
      return { sessionId, job: null, error: '无法读取模型配置，请检查本地存储和系统凭据。' }
    }
    if (!connection) {
      return { sessionId, job: null, error: '当前模型已不可用，请重新选择模型。' }
    }

    const requestedEffort = input.reasoningEffort ?? conversation.reasoningEffort
    const reasoningEffort = requestedEffort && connection.reasoningLevels.some(({ effort }) => effort === requestedEffort)
      ? requestedEffort
      : connection.reasoningLevels[0]?.effort

    const baseModel = createChatCompletionsModel({
      stream: true,
      ...connection,
      reasoningEffort,
      timeoutMs: 120_000,
    })
    const capturedProjectId = conversation.projectId ?? input.projectId ?? null
    const capturedModelRef = modelRef
    const model = recordUsage
      ? withModelUsage(baseModel, (usage) => {
        recordUsage({ usage, sessionId, projectId: capturedProjectId, modelRef: capturedModelRef })
      })
      : baseModel

    // Clear previous failed job for the same turn, workspace diff scope, or module instruction if retrying
    if (resolvedSourceMessageId) {
      for (const [failedId, failed] of failedJobs) {
        if (failed.sessionId === sessionId && failed.sourceMessageId === resolvedSourceMessageId) {
          failedJobs.delete(failedId)
        }
      }
    } else if (input.mode === 'workspace_diff') {
      for (const [failedId, failed] of failedJobs) {
        if (failed.sessionId === sessionId
          && failed.mode === 'workspace_diff'
          && failed.diffScope === diffScope) {
          failedJobs.delete(failedId)
        }
      }
    } else if (input.mode === 'module_tour' && instruction) {
      const normalizedInstruction = instruction.toLowerCase()
      for (const [failedId, failed] of failedJobs) {
        if (failed.sessionId === sessionId
          && failed.mode === 'module_tour'
          && (failed.instruction ?? '').trim().toLowerCase() === normalizedInstruction) {
          failedJobs.delete(failedId)
        }
      }
    }

    const jobId = randomUUID()
    const label = input.mode === 'module_tour'
      ? `模块导览 · ${compactTitle(instruction, 32)}`
      : input.mode === 'workspace_diff'
        ? `工作区审查（${workspaceDiffScopeLabels[diffScope ?? 'uncommitted']}） · ${changes?.files.length ?? 0} 个文件`
        : `改动审查 · ${changes && changes.files.length > 0 ? `${changes.files.length} 个文件` : '最新一轮实现'}`

    const job: ReviewRouteJob = {
      jobId,
      sessionId,
      sourceMessageId: resolvedSourceMessageId,
      mode: input.mode,
      ...(diffScope ? { diffScope } : {}),
      label,
      ...(instruction ? { instruction } : {}),
      detail: '正在准备代码分析…',
      status: 'running',
      startedAt: Date.now(),
    }
    const controller = new AbortController()
    activeJobs.set(jobId, { job, controller })
    notifyRoutesChanged(sessionId)

    const effectiveWorkspace = workspacePath
    const capturedSessionId = sessionId
    const capturedChanges = changes
    const recentContext = input.mode !== 'turn_review' ? extractRecentConversationContext(conversation) : undefined

    void (async () => {
      try {
        const route = await generateReviewRoute({
          sessionId: capturedSessionId,
          workspacePath: effectiveWorkspace,
          mode: input.mode,
          diffScope,
          model,
          sourceMessageId: resolvedSourceMessageId,
          changes: capturedChanges,
          instruction: instruction || undefined,
          recentContext,
          onProgress(detail) {
            if (controller.signal.aborted) return
            const active = activeJobs.get(jobId)
            if (!active || active.job.detail === detail) return
            active.job = { ...active.job, detail }
            notifyRoutesChanged(capturedSessionId)
          },
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (!sessionStore.getSummary(capturedSessionId)) return
        sessionStore.reviewRoutes.save(route)
        activeJobs.delete(jobId)
        notifyRoutesChanged(capturedSessionId, route.id)
      } catch (error) {
        activeJobs.delete(jobId)
        if (controller.signal.aborted) {
          notifyRoutesChanged(capturedSessionId)
          return
        }
        const message = error instanceof ModelError || error instanceof Error
          ? error.message
          : '生成代码审查路线失败，请重试。'
        failedJobs.set(jobId, {
          ...job,
          detail: undefined,
          status: 'failed',
          error: message,
        })
        notifyRoutesChanged(capturedSessionId)
      }
    })()

    return { sessionId, job, error: null }
  }

  return {
    registerHandlers(): void {
      ipcMain.handle(chatChannels.setSessionReviewMode, (_event, id: unknown, enabled: unknown): string | null => {
        if (!validId(id) || typeof enabled !== 'boolean') return '无法识别会话或辅助审查设置。'
        try {
          return sessions.setReviewMode(id, enabled) ? null : '找不到这段会话。'
        } catch {
          return '无法保存辅助审查模式设置，请重试。'
        }
      })

      ipcMain.handle(chatChannels.inspectReviewWorkspaceDiff, async (_event, input: unknown): Promise<WorkspaceDiffStatus> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) {
          return {
            isGitRepo: false,
            hasHead: false,
            uncommittedCount: 0,
            unstagedCount: 0,
            stagedCount: 0,
            untrackedCount: 0,
            deletedCount: 0,
            error: '当前会话未绑定工作区目录，请先选择项目或绑定工作区。',
          }
        }
        return inspectWorkspaceGitDiffStatus(workspacePath)
      })

      ipcMain.handle(chatChannels.listReviewRoutes, (_event, sessionId: unknown) => {
        if (!validId(sessionId)) return []
        return sessionStore.reviewRoutes.listBySession(sessionId)
      })

      ipcMain.handle(chatChannels.getReviewRouteJobs, (_event, sessionId: unknown) => {
        if (!validId(sessionId)) return []
        return listJobsForSession(sessionId)
      })

      ipcMain.handle(chatChannels.generateReviewRoute, (_event, input: unknown): Promise<GenerateReviewRouteResult> => {
        if (!isRecord(input) || !isReviewRouteMode(input.mode)
          || (input.diffScope !== undefined && !isWorkspaceDiffScope(input.diffScope))
          || (input.sessionId !== null && !validId(input.sessionId))
          || (input.projectId != null && !validId(input.projectId))
          || (input.workspacePath != null && typeof input.workspacePath !== 'string')
          || (input.modelRef != null && !validId(input.modelRef))
          || (input.reasoningEffort !== undefined && typeof input.reasoningEffort !== 'string')
          || (input.sourceMessageId != null && !validId(input.sourceMessageId))
          || (input.instruction !== undefined && typeof input.instruction !== 'string')) {
          return Promise.resolve({ sessionId: null, job: null, error: '无法识别审查路线请求参数。' })
        }
        return startGeneration({
          sessionId: input.sessionId,
          projectId: input.projectId ?? null,
          workspacePath: input.workspacePath ?? null,
          modelRef: input.modelRef ?? null,
          reasoningEffort: input.reasoningEffort,
          mode: input.mode,
          diffScope: input.diffScope,
          sourceMessageId: input.sourceMessageId ?? null,
          instruction: input.instruction,
        })
      })

      ipcMain.handle(chatChannels.cancelReviewRouteJob, (_event, jobId: unknown): boolean => {
        if (!validId(jobId)) return false
        const active = activeJobs.get(jobId)
        if (active) {
          active.controller.abort()
          activeJobs.delete(jobId)
          notifyRoutesChanged(active.job.sessionId)
          return true
        }
        const failed = failedJobs.get(jobId)
        if (failed) {
          failedJobs.delete(jobId)
          notifyRoutesChanged(failed.sessionId)
          return true
        }
        return false
      })

      ipcMain.handle(chatChannels.updateReviewRouteProgress, (_event, routeId: unknown, checkedNodeIds: unknown, comments: unknown) => {
        if (!validId(routeId) || !Array.isArray(checkedNodeIds) || !checkedNodeIds.every(validId)
          || !Array.isArray(comments) || !comments.every(validComment)) {
          return null
        }
        const updated = sessionStore.reviewRoutes.updateProgress(
          routeId,
          checkedNodeIds,
          comments.map((item) => ({
            nodeId: item.nodeId,
            text: item.text,
            updatedAt: item.updatedAt ?? Date.now(),
          })),
        )
        if (updated) notifyRoutesChanged(updated.sessionId)
        return updated
      })

      ipcMain.handle(chatChannels.deleteReviewRoute, (_event, routeId: unknown): boolean => {
        if (!validId(routeId)) return false
        const existing = sessionStore.reviewRoutes.get(routeId)
        if (!existing) return false
        const deleted = sessionStore.reviewRoutes.delete(routeId)
        if (deleted) notifyRoutesChanged(existing.sessionId)
        return deleted
      })
    },

    maybeAutoTriggerForTurn(conversation: SessionConversation): void {
      const reviewEnabled = sessionStore.getReviewMode(conversation.id) ?? conversation.reviewMode === true
      if (!reviewEnabled) return
      const workspacePath = conversation.workspacePath ?? conversation.projectPath
      if (!workspacePath) return
      const changes = extractTurnChanges(conversation.messages)
      if (!shouldAutoTriggerReview(changes)) return
      void startGeneration({
        sessionId: conversation.id,
        mode: 'turn_review',
        sourceMessageId: changes.assistantMessageId,
      })
    },

    cancelForSession(sessionId: string): void {
      for (const [jobId, entry] of activeJobs) {
        if (entry.job.sessionId === sessionId) {
          entry.controller.abort()
          activeJobs.delete(jobId)
        }
      }
      for (const [jobId, failed] of failedJobs) {
        if (failed.sessionId === sessionId) {
          failedJobs.delete(jobId)
        }
      }
    },

    cancelAll(): void {
      for (const entry of activeJobs.values()) {
        entry.controller.abort()
      }
      activeJobs.clear()
      failedJobs.clear()
    },
  }
}
