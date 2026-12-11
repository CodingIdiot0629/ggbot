import { join } from 'node:path'
import { app, BrowserWindow, ipcMain } from 'electron'
import { ArenaEngine, type ArenaArchitectSpec, type ArenaSlotModelSpec } from '../../agent/arena/arena-engine.ts'
import { inspectGitWorkspace } from '../../agent/arena/arena-worktree.ts'
import { createChatCompletionsModel } from '../../agent/models/chat-completions.ts'
import { withModelUsage, type ModelUsage } from '../../agent/models/model.ts'
import type { Sessions } from '../../agent/sessions/sessions.ts'
import {
  isArenaSlotId,
  type ArenaActionResult,
  type ArenaRun,
  type ArenaWorkspaceCheckResult,
  type StartArenaResult,
} from '../../shared/arena.ts'
import type { ModelConfigStore } from '../../storage/model-config-store.ts'
import type { SessionStore } from '../../storage/session-store.ts'
import { chatChannels } from '../ipc-contracts.ts'

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !!value.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compactTitle(text: string, limit = 30): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(clean)
  return chars.length <= limit ? clean : chars.slice(0, limit).join('') + '…'
}

export function resolveModelDisplayLabel(models: ModelConfigStore, modelRef: string, reasoningEffort?: string): string {
  const settings = models.getSettings()
  for (const service of settings.services) {
    for (const model of service.models) {
      if (model.id !== modelRef) continue
      const baseName = model.name.trim() || model.modelId
      const levelName = reasoningEffort
        ? model.reasoningLevels.find((level) => level.effort === reasoningEffort)?.name ?? reasoningEffort
        : undefined
      return levelName ? `${baseName} (${levelName})` : baseName
    }
  }
  return modelRef
}

export interface ArenaController {
  registerHandlers(): void
  hasActiveRun(sessionId: string): boolean
  cancelForSession(sessionId: string): Promise<void>
  recoverOnStartup(): Promise<void>
  dispose(): Promise<void>
}

export function createArenaController(deps: {
  sessions: Sessions
  sessionStore: SessionStore
  models: ModelConfigStore
  resolveAuthorizedWorkspace(input: unknown): string | null
  notifySessionChanged(sessionId: string): void
  recordUsage?(event: { usage: ModelUsage; sessionId: string | null; projectId: string | null; modelRef: string | null }): void
}): ArenaController {
  const { sessions, sessionStore, models, resolveAuthorizedWorkspace, notifySessionChanged, recordUsage } = deps

  function notifyArenaChanged(sessionId: string, runId?: string): void {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) {
        window.webContents.send(chatChannels.arenaRunsChanged, sessionId, runId)
      }
    }
  }

  const engine = new ArenaEngine(sessionStore.arenas, {
    baseRootDir: join(app.getPath('userData'), 'arena'),
    onUpdate(run: ArenaRun) {
      notifyArenaChanged(run.sessionId, run.id)
    },
  })

  async function resolveSlotModel(
    slotName: string,
    raw: unknown,
  ): Promise<{ spec: ArenaSlotModelSpec | null; error: string | null }> {
    if (!isRecord(raw) || !validId(raw.modelRef)
      || (raw.reasoningEffort !== undefined && typeof raw.reasoningEffort !== 'string')) {
      return { spec: null, error: `无法识别${slotName}的模型配置。` }
    }
    const connection = await models.getConnection(raw.modelRef).catch(() => null)
    if (!connection) {
      return { spec: null, error: `${slotName}所选模型已不可用，请重新选择。` }
    }
    const requestedEffort = raw.reasoningEffort
    if (requestedEffort !== undefined && !connection.reasoningLevels.some(({ effort }) => effort === requestedEffort)) {
      return { spec: null, error: `${slotName}所选思考档位已不可用，请重新选择。` }
    }
    const reasoningEffort = requestedEffort ?? connection.reasoningLevels[0]?.effort
    const model = createChatCompletionsModel({
      stream: true,
      ...connection,
      reasoningEffort,
      timeoutMs: 120_000,
    })
    return {
      spec: {
        modelRef: raw.modelRef,
        modelLabel: resolveModelDisplayLabel(models, raw.modelRef, reasoningEffort),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        model,
      },
      error: null,
    }
  }

  return {
    registerHandlers(): void {
      ipcMain.handle(chatChannels.arenaCheckWorkspace, async (_event, input: unknown): Promise<ArenaWorkspaceCheckResult> => {
        const workspacePath = resolveAuthorizedWorkspace(input)
        if (!workspacePath) {
          return { valid: false, error: '当前会话未绑定工作区目录，请先选择 Git 仓库项目或绑定工作区。' }
        }
        return inspectGitWorkspace(workspacePath)
      })

      ipcMain.handle(chatChannels.arenaListRuns, (_event, sessionId: unknown): ArenaRun[] => {
        if (!validId(sessionId)) return []
        return engine.listRuns(sessionId)
      })

      ipcMain.handle(chatChannels.arenaStartRun, async (_event, input: unknown): Promise<StartArenaResult> => {
        if (!isRecord(input)
          || (input.sessionId !== null && !validId(input.sessionId))
          || (input.projectId != null && !validId(input.projectId))
          || (input.workspacePath != null && typeof input.workspacePath !== 'string')
          || typeof input.prompt !== 'string'
          || typeof input.blindMode !== 'boolean'
          || typeof input.includeUncommitted !== 'boolean') {
          return { sessionId: null, run: null, error: '无法识别双模型赛马请求参数。' }
        }

        const prompt = input.prompt.trim()
        if (!prompt) {
          return { sessionId: input.sessionId, run: null, error: '请输入赛马任务需求。' }
        }
        if (prompt.length > 20_000) {
          return { sessionId: input.sessionId, run: null, error: '任务需求内容过长，请精简后再试。' }
        }

        const workspacePath = resolveAuthorizedWorkspace({
          sessionId: input.sessionId,
          projectId: input.projectId ?? null,
          workspacePath: input.workspacePath ?? null,
        })
        if (!workspacePath) {
          return { sessionId: input.sessionId, run: null, error: '请先选择 Git 项目或绑定工作区目录，再发起双模型赛马。' }
        }

        const check = await inspectGitWorkspace(workspacePath)
        if (!check.valid) {
          return { sessionId: input.sessionId, run: null, error: check.error ?? '当前工作区不是有效的 Git 仓库。' }
        }

        const [resolvedA, resolvedB] = await Promise.all([
          resolveSlotModel('选手 A', input.slotA),
          resolveSlotModel('选手 B', input.slotB),
        ])
        if (resolvedA.error || !resolvedA.spec) {
          return { sessionId: input.sessionId, run: null, error: resolvedA.error ?? '选手 A 模型不可用。' }
        }
        if (resolvedB.error || !resolvedB.spec) {
          return { sessionId: input.sessionId, run: null, error: resolvedB.error ?? '选手 B 模型不可用。' }
        }

        let existingSession = input.sessionId !== null ? sessions.get(input.sessionId) : null
        if (input.sessionId !== null && !existingSession) {
          return { sessionId: null, run: null, error: '找不到这段会话。' }
        }

        let architectSpec: ArenaArchitectSpec | undefined
        if (input.architect !== undefined) {
          if (!isRecord(input.architect)
            || typeof input.architect.enabled !== 'boolean'
            || typeof input.architect.judgeAfterRun !== 'boolean'
            || (input.architect.modelRef !== null && !validId(input.architect.modelRef))
            || (input.architect.reasoningEffort !== undefined && typeof input.architect.reasoningEffort !== 'string')) {
            return { sessionId: input.sessionId, run: null, error: '无法识别主模型统筹配置。' }
          }
          if (input.architect.enabled) {
            const archModelRef = input.architect.modelRef
              ?? existingSession?.modelRef
              ?? models.getFirstModelRef()
              ?? resolvedA.spec.modelRef
            const archEffort = input.architect.modelRef === null && existingSession?.modelRef === archModelRef
              ? (input.architect.reasoningEffort ?? existingSession.reasoningEffort)
              : input.architect.reasoningEffort
            const resolvedArch = await resolveSlotModel('主模型（架构师）', {
              modelRef: archModelRef,
              ...(archEffort !== undefined ? { reasoningEffort: archEffort } : {}),
            })
            if (resolvedArch.error || !resolvedArch.spec) {
              return { sessionId: input.sessionId, run: null, error: resolvedArch.error ?? '主模型不可用。' }
            }
            architectSpec = {
              ...resolvedArch.spec,
              judgeAfterRun: input.architect.judgeAfterRun,
            }
          }
        }

        let sessionId = input.sessionId
        let resolvedProjectId: string | null = existingSession?.projectId ?? input.projectId ?? null
        if (sessionId === null) {
          const created = sessions.createEmptySession({
            title: `双模型赛马 · ${compactTitle(prompt, 26)}`,
            projectId: input.projectId ?? null,
            workspacePath: input.projectId ? null : workspacePath,
            modelRef: architectSpec?.modelRef ?? resolvedA.spec.modelRef,
            reasoningEffort: architectSpec?.reasoningEffort ?? resolvedA.spec.reasoningEffort,
          })
          existingSession = created
          sessionId = created.id
          resolvedProjectId = created.projectId ?? null
          notifySessionChanged(sessionId)
        }

        const wrapSlot = <T extends ArenaSlotModelSpec>(spec: T): T => recordUsage
          ? {
            ...spec,
            model: withModelUsage(spec.model, (usage) => {
              recordUsage({ usage, sessionId, projectId: resolvedProjectId, modelRef: spec.modelRef })
            }),
          }
          : spec

        const started = await engine.startRun({
          sessionId,
          workspacePath,
          prompt,
          blindMode: input.blindMode,
          includeUncommitted: input.includeUncommitted,
          slotA: wrapSlot(resolvedA.spec),
          slotB: wrapSlot(resolvedB.spec),
          ...(architectSpec ? { architect: wrapSlot(architectSpec) } : {}),
        })

        return {
          sessionId,
          run: started.run,
          error: started.error,
        }
      })

      ipcMain.handle(chatChannels.arenaCancelRun, (_event, runId: unknown, slot: unknown): Promise<ArenaActionResult> => {
        if (!validId(runId) || (slot !== undefined && !isArenaSlotId(slot))) {
          return Promise.resolve({ run: null, error: '无法识别要取消的赛马任务。' })
        }
        return engine.cancelRun(runId, slot)
      })

      ipcMain.handle(chatChannels.arenaRevealRun, (_event, runId: unknown): ArenaActionResult => {
        if (!validId(runId)) return { run: null, error: '无法识别赛马任务。' }
        return engine.revealRun(runId)
      })

      ipcMain.handle(chatChannels.arenaAdoptRun, (_event, runId: unknown, slot: unknown): Promise<ArenaActionResult> => {
        if (!validId(runId) || !isArenaSlotId(slot)) {
          return Promise.resolve({ run: null, error: '无法识别要采纳的赛马方案。' })
        }
        return engine.adoptRun(runId, slot)
      })

      ipcMain.handle(chatChannels.arenaDiscardRun, (_event, runId: unknown): Promise<ArenaActionResult> => {
        if (!validId(runId)) return Promise.resolve({ run: null, error: '无法识别要放弃的赛马任务。' })
        return engine.discardRun(runId)
      })

      ipcMain.handle(chatChannels.arenaDeleteRun, async (_event, runId: unknown): Promise<boolean> => {
        if (!validId(runId)) return false
        const existing = engine.getRun(runId)
        const deleted = await engine.deleteRun(runId)
        if (deleted && existing) notifyArenaChanged(existing.sessionId)
        return deleted
      })
    },

    hasActiveRun(sessionId: string): boolean {
      return engine.hasActiveRun(sessionId)
    },

    cancelForSession(sessionId: string): Promise<void> {
      return engine.cancelForSession(sessionId)
    },

    recoverOnStartup(): Promise<void> {
      const repoRoots = sessionStore.listProjects().map((project) => project.path)
      return engine.recoverOnStartup(repoRoots)
    },

    dispose(): Promise<void> {
      return engine.dispose()
    },
  }
}
