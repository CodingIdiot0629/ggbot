import type { ToolApprovalRecord } from './approval.ts'
import type { ArchitectEditorStageRole } from './architect-editor.ts'
import type { ChatMessage, SubagentEndStatus, ToolCall, ToolStatus } from './chat.ts'
import type { FilePreviewTarget } from './file-preview.ts'

export type TurnPhase =
  | 'preparing'
  | 'thinking'
  | 'reasoning'
  | 'planning_tools'
  | 'executing_tools'
  | 'responding'
  | 'architect_planning'
  | 'editor_implementing'
  | 'architect_reviewing'

export type TurnStepStatus = 'running' | 'success' | 'error' | 'denied' | 'cancelled'
export type TurnStepKind = 'tool' | 'subagent'

export interface TurnStepStage {
  role: ArchitectEditorStageRole
  modelLabel: string
}

export interface StageBudgetSnapshot {
  role: ArchitectEditorStageRole
  modelLabel: string
  contextWindow: number
  usableBudget: number
  usedTokens: number
  usageRatio: number
  foldedSteps: number
}

export interface TurnStep {
  id: string
  kind: TurnStepKind
  label: string
  detail?: string
  status: TurnStepStatus
  note?: string
  messageIds?: string[]
  fileTarget?: FilePreviewTarget
  stage?: TurnStepStage
}

export type TurnProgressEvent =
  | { type: 'phase'; phase: TurnPhase; round: number; detail?: string; stageBudget?: StageBudgetSnapshot }
  | { type: 'step_start'; step: TurnStep }
  | { type: 'step_finish'; id: string; status: Exclude<TurnStepStatus, 'running'>; note?: string; label?: string; detail?: string }

export interface TurnLiveState {
  phase: TurnPhase
  round: number
  phaseDetail?: string
  stageBudget?: StageBudgetSnapshot
  steps: TurnStep[]
}

export type ConversationBlock =
  | { kind: 'message'; message: Extract<ChatMessage, { role: 'user' | 'assistant' }> }
  | { kind: 'process'; steps: TurnStep[]; messageIds: string[]; completed: boolean; summary: string; issueCount: number }
  | { kind: 'agent_notice'; messageId: string; status: SubagentEndStatus; label: string; preview: string; detail: string; issues: string[] }
  | { kind: 'status'; messageId: string; text: string }

const subagentTools = new Set(['Agent', 'AgentStatus', 'AgentSend', 'AgentCancel', 'AgentResume'])

const subagentStatusLabels: Record<SubagentEndStatus, string> = {
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
}

function compactText(value: unknown, limit = 64): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) return undefined
  const chars = Array.from(normalized)
  return chars.length <= limit ? normalized : chars.slice(0, limit).join('') + '…'
}

function firstLine(value: unknown, limit = 96): string | undefined {
  if (typeof value !== 'string') return undefined
  const line = value.split(/\r?\n/).map((part) => part.trim()).find(Boolean)
  return line ? compactText(line, limit) : undefined
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function shortId(value: unknown): string | undefined {
  const text = compactText(value, 32)
  if (!text) return undefined
  return text.length > 10 ? '#' + text.slice(0, 8) : '#' + text
}

function firstInterestingArg(args: Record<string, unknown> | null): string | undefined {
  if (!args) return undefined
  const preferredKeys = ['path', 'file', 'query', 'pattern', 'url', 'description', 'name', 'title', 'id', 'command']
  for (const key of preferredKeys) {
    const candidate = compactText(args[key], 56)
    if (candidate) return candidate
  }
  for (const value of Object.values(args)) {
    const candidate = compactText(value, 56)
    if (candidate) return candidate
  }
  return undefined
}

export function phaseLabel(phase: TurnPhase, round: number, hasCompletedSteps: boolean, detail?: string): string {
  if (detail?.trim()) return detail.trim()
  switch (phase) {
    case 'preparing':
      return '准备执行环境…'
    case 'thinking':
      return hasCompletedSteps || round > 0 ? '整理步骤结果并规划下一步…' : '理解需求并规划步骤…'
    case 'reasoning':
      return '深度思考中…'
    case 'planning_tools':
      return '准备调用工具…'
    case 'executing_tools':
      return '正在执行步骤…'
    case 'responding':
      return '整理并生成最终回复…'
    case 'architect_planning':
      return '架构师正在规划方案…'
    case 'editor_implementing':
      return '执笔人正在实施修改…'
    case 'architect_reviewing':
      return '架构师正在终审变更 Diff…'
  }
}

export function describeToolCall(
  call: ToolCall,
  context: { skillName?: string } = {},
): TurnStep {
  const args = parseJsonObject(call.arguments)
  const kind: TurnStepKind = subagentTools.has(call.name) ? 'subagent' : 'tool'

  if (call.mcp) {
    const argHint = firstInterestingArg(args)
    const detail = [call.mcp.tool, argHint].filter(Boolean).join(' · ')
    return {
      id: call.id,
      kind: 'tool',
      label: 'MCP · ' + call.mcp.service,
      ...(detail ? { detail: compactText(detail, 72) } : {}),
      status: 'running',
    }
  }

  switch (call.name) {
    case 'project_tree': {
      const path = compactText(args?.path, 64)
      return {
        id: call.id,
        kind,
        label: '梳理目录结构',
        detail: !path || path === '.' ? '工作区根目录' : path,
        status: 'running',
      }
    }
    case 'find_files': {
      const pattern = compactText(args?.pattern, 48)
      const path = compactText(args?.path, 36)
      const detail = [pattern, path && path !== '.' ? path : undefined].filter(Boolean).join(' · ')
      return { id: call.id, kind, label: '查找文件', ...(detail ? { detail } : {}), status: 'running' }
    }
    case 'search_files': {
      const query = compactText(args?.query, 44)
      const path = compactText(args?.path, 32)
      const detail = [query ? `“${query}”` : undefined, path && path !== '.' ? path : undefined].filter(Boolean).join(' · ')
      return { id: call.id, kind, label: '搜索文件内容', ...(detail ? { detail } : {}), status: 'running' }
    }
    case 'read_file': {
      const path = compactText(args?.path, 64)
      const startLine = Number(args?.startLine)
      const detail = path && Number.isSafeInteger(startLine) && startLine > 1
        ? `${path} (L${startLine}+)`
        : path
      return { id: call.id, kind, label: '读取文件', ...(detail ? { detail } : {}), status: 'running' }
    }
    case 'edit_file':
      return {
        id: call.id,
        kind,
        label: '修改文件',
        ...(compactText(args?.path, 64) ? { detail: compactText(args?.path, 64) } : {}),
        status: 'running',
      }
    case 'write_file':
      return {
        id: call.id,
        kind,
        label: '写入文件',
        ...(compactText(args?.path, 64) ? { detail: compactText(args?.path, 64) } : {}),
        status: 'running',
      }
    case 'create_directory':
      return {
        id: call.id,
        kind,
        label: '创建文件夹',
        ...(compactText(args?.path, 64) ? { detail: compactText(args?.path, 64) } : {}),
        status: 'running',
      }
    case 'read_pdf': {
      const path = compactText(args?.path, 64)
      const startPage = Number(args?.startPage)
      const detail = path && Number.isSafeInteger(startPage) && startPage > 1
        ? `${path} (P${startPage}+)`
        : path
      return { id: call.id, kind, label: '读取 PDF', ...(detail ? { detail } : {}), status: 'running' }
    }
    case 'edit_pdf': {
      const targetPath = compactText(args?.outputPath, 64) ?? compactText(args?.path, 64)
      return {
        id: call.id,
        kind,
        label: '修改 PDF',
        ...(targetPath ? { detail: targetPath } : {}),
        status: 'running',
      }
    }
    case 'web_search': {
      const query = compactText(args?.query, 48)
      const domain = compactText(args?.domain, 32)
      const detail = [query ? `“${query}”` : undefined, domain].filter(Boolean).join(' · ')
      return { id: call.id, kind, label: '联网搜索', ...(detail ? { detail } : {}), status: 'running' }
    }
    case 'web_fetch': {
      const rawUrl = compactText(args?.url, 64)
      const startChar = Number(args?.startChar)
      const detail = rawUrl && Number.isSafeInteger(startChar) && startChar > 0
        ? `${rawUrl} (第 ${startChar}+ 字)`
        : rawUrl
      return { id: call.id, kind, label: '读取网页', ...(detail ? { detail } : {}), status: 'running' }
    }
    case 'read_skill': {
      const path = compactText(args?.path, 48)
      const skillRef = compactText(context.skillName, 48) ?? shortId(args?.skillId)
      const detail = [skillRef, path && path !== 'SKILL.md' ? path : undefined].filter(Boolean).join(' · ')
      return { id: call.id, kind, label: '读取 Skill', ...(detail ? { detail } : {}), status: 'running' }
    }
    case 'get_session_message':
      return {
        id: call.id,
        kind,
        label: '回查历史消息',
        ...(shortId(args?.messageId) ? { detail: shortId(args?.messageId) } : {}),
        status: 'running',
      }
    case 'search_session_messages': {
      const query = compactText(args?.query, 48)
      return {
        id: call.id,
        kind,
        label: '检索会话记录',
        ...(query ? { detail: `“${query}”` } : {}),
        status: 'running',
      }
    }
    case 'Agent': {
      const background = args?.run_in_background === true || args?.run_in_background === 'true'
      const detail = compactText(args?.description, 64)
      return {
        id: call.id,
        kind,
        label: background ? '启动后台子任务' : '委派子任务',
        ...(detail ? { detail } : {}),
        status: 'running',
      }
    }
    case 'AgentStatus':
      return {
        id: call.id,
        kind,
        label: '查询子任务状态',
        ...(shortId(args?.agentId) ? { detail: shortId(args?.agentId) } : {}),
        status: 'running',
      }
    case 'AgentSend':
      return {
        id: call.id,
        kind,
        label: '追加子任务指令',
        ...(compactText(args?.prompt, 56) ? { detail: compactText(args?.prompt, 56) } : {}),
        status: 'running',
      }
    case 'AgentCancel':
      return {
        id: call.id,
        kind,
        label: '取消子任务',
        ...(shortId(args?.agentId) ? { detail: shortId(args?.agentId) } : {}),
        status: 'running',
      }
    case 'AgentResume':
      return {
        id: call.id,
        kind,
        label: '续跑子任务',
        ...(compactText(args?.prompt, 56) ? { detail: compactText(args?.prompt, 56) } : {}),
        status: 'running',
      }
    default: {
      const argHint = firstInterestingArg(args)
      return {
        id: call.id,
        kind,
        label: call.name,
        ...(argHint ? { detail: argHint } : {}),
        status: 'running',
      }
    }
  }
}

export function summarizeToolOutcome(
  call: ToolCall | undefined,
  status: ToolStatus,
  rawText: string,
  approval?: ToolApprovalRecord,
): { status: Exclude<TurnStepStatus, 'running'>; note?: string; label?: string; detail?: string } {
  const payload = parseJsonObject(rawText)
  const result = payload?.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
    ? payload.result as Record<string, unknown>
    : null

  if (status === 'cancelled') {
    return { status, note: '已停止' }
  }

  if (status === 'denied') {
    const reason = compactText(approval?.reason, 72)
    return {
      status,
      note: approval?.decision === 'human_denied'
        ? (reason ? `已拒绝（${reason}）` : '已拒绝')
        : (reason ? `已拦截（${reason}）` : '未获批准'),
    }
  }

  if (status === 'error') {
    const errorText = firstLine(payload?.error, 96) ?? firstLine(result?.error, 96)
    return { status, note: errorText ?? '执行失败' }
  }

  let label: string | undefined
  let detail: string | undefined
  let note: string | undefined

  if (call?.name === 'project_tree' && typeof result?.shownEntries === 'number') {
    note = `${result.shownEntries} 项`
  } else if (call?.name === 'find_files' && typeof result?.count === 'number') {
    note = `${result.count} 个文件`
  } else if (call?.name === 'search_files' && typeof result?.matchCount === 'number') {
    note = `${result.matchCount} 处匹配`
  } else if (call?.name === 'read_file') {
    if (result?.totalLines === 0) note = '空文件'
    else if (typeof result?.startLine === 'number' && typeof result?.endLine === 'number'
      && (result.startLine > 1 || result.hasMore === true)) {
      note = `第 ${result.startLine}-${result.endLine} 行`
    }
  } else if (call?.name === 'edit_file') {
    const count = typeof result?.replacements === 'number' ? result.replacements : 1
    note = count > 1 ? `修改 ${count} 处` : '已修改'
  } else if (call?.name === 'write_file') {
    if (result?.created === true) label = '创建文件'
    if (typeof result?.lines === 'number') {
      note = result.created === true ? `${result.lines} 行` : `已写入 ${result.lines} 行`
    }
  } else if (call?.name === 'create_directory') {
    note = result?.created === true ? '已创建' : '已存在'
  } else if (call?.name === 'read_pdf') {
    if (result?.pageCount === 0) note = '空 PDF'
    else if (typeof result?.pageCount === 'number') {
      if (typeof result.startPage === 'number' && typeof result.endPage === 'number'
        && (result.startPage > 1 || result.hasMore === true)) {
        note = `第 ${result.startPage}-${result.endPage} / ${result.pageCount} 页`
      } else {
        note = `共 ${result.pageCount} 页`
      }
    }
  } else if (call?.name === 'edit_pdf') {
    if (result?.created === true) label = '创建 PDF'
    const ops = Array.isArray(result?.appliedOperations) ? result.appliedOperations.length : 0
    if (typeof result?.pageCount === 'number') {
      note = ops > 0 ? `${ops} 项改动 · ${result.pageCount} 页` : `${result.pageCount} 页`
    } else if (ops > 0) {
      note = `${ops} 项改动`
    }
  } else if (call?.name === 'search_session_messages' && Array.isArray(result?.matches)) {
    note = `${result.matches.length} 条匹配`
  } else if (call?.name === 'web_search' && typeof result?.count === 'number') {
    note = result.count > 0 ? `${result.count} 条结果` : '无结果'
  } else if (call?.name === 'web_fetch') {
    if (result?.totalChars === 0) note = '空页面'
    else if (typeof result?.totalChars === 'number') {
      if (typeof result.startChar === 'number' && typeof result.endChar === 'number'
        && (result.startChar > 0 || result.hasMore === true)) {
        note = `第 ${result.startChar}-${result.endChar} / ${result.totalChars} 字`
      } else {
        note = compactText(result.title, 40) ?? `${result.totalChars} 字`
      }
    }
  } else if ((call?.name === 'Agent' || call?.name === 'AgentResume') && result) {
    if (result.status === 'queued') note = '后台已排队'
    else if (result.status === 'running') note = '后台运行中'
    else if (result.status === 'completed') note = firstLine(result.text, 48) ?? '已完成'
    else if (result.status === 'cancelled') note = '已取消'
    else if (result.status === 'failed') note = firstLine(result.error, 72) ?? '执行失败'
  }

  if (!note && approval?.decision === 'ai_approved') {
    note = '模型代审放行'
  }

  return {
    status: 'success',
    ...(label ? { label } : {}),
    ...(detail ? { detail } : {}),
    ...(note ? { note } : {}),
  }
}

function summarizeAgentEvent(message: Extract<ChatMessage, { role: 'agent_event' }>): {
  status: SubagentEndStatus
  label: string
  preview: string
  detail: string
  issues: string[]
} {
  const { status } = message.data
  const label = '后台子任务' + subagentStatusLabels[status]
  const payload = parseJsonObject(message.text)
  const rawText = typeof payload?.text === 'string'
    ? payload.text + (payload.truncated ? '…' : '')
    : (payload ? '' : message.text)
  const error = typeof payload?.error === 'string' ? payload.error : ''
  const issues = Array.isArray(payload?.mcpIssues)
    ? payload.mcpIssues.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
  const preview = firstLine(error || rawText, 88) ?? (issues[0] ? compactText(issues[0], 88)! : '')
  const detail = [rawText, error, ...issues].filter(Boolean).join('\n')
  return { status, label, preview, detail, issues }
}

export function summarizeProcessSteps(steps: readonly TurnStep[]): { summary: string; issueCount: number } {
  const counts = new Map<string, number>()
  let issueCount = 0
  for (const step of steps) {
    counts.set(step.label, (counts.get(step.label) ?? 0) + 1)
    if (step.status === 'error' || step.status === 'denied' || step.status === 'cancelled') {
      issueCount++
    }
  }
  const entries = [...counts.entries()]
  const parts = entries.slice(0, 3).map(([label, count]) => count > 1 ? `${label} ×${count}` : label)
  if (entries.length > 3) parts.push('等')
  return { summary: parts.join('、'), issueCount }
}

function extractCallFileTarget(call: ToolCall): FilePreviewTarget | undefined {
  if (call.mcp) return undefined
  if (call.name !== 'read_file' && call.name !== 'edit_file' && call.name !== 'write_file'
    && call.name !== 'read_pdf' && call.name !== 'edit_pdf') return undefined
  const args = parseJsonObject(call.arguments)
  const rawPath = call.name === 'edit_pdf' && typeof args?.outputPath === 'string' && args.outputPath.trim()
    ? args.outputPath.trim()
    : (typeof args?.path === 'string' ? args.path.trim() : '')
  if (!rawPath) return undefined
  const startLine = call.name === 'read_file' ? Number(args?.startLine) : NaN
  return {
    path: rawPath.replace(/\\/g, '/'),
    ...(Number.isSafeInteger(startLine) && startLine >= 1 ? { startLine } : {}),
  }
}

export function extractProcessSteps(messages: readonly ChatMessage[]): TurnStep[] {
  const steps: TurnStep[] = []
  const byCallId = new Map<string, TurnStep>()
  const callByCallId = new Map<string, ToolCall>()

  for (const message of messages) {
    if (message.role === 'tool_calls') {
      const stage = message.data.stage
      for (const [index, call] of message.data.calls.entries()) {
        const step = describeToolCall(call)
        step.status = 'cancelled'
        step.note = '未完成'
        if (stage) step.stage = stage
        const fileTarget = extractCallFileTarget(call)
        if (fileTarget) step.fileTarget = fileTarget
        if (index === 0) step.messageIds = [message.id]
        steps.push(step)
        byCallId.set(call.id, step)
        callByCallId.set(call.id, call)
      }
      continue
    }

    if (message.role === 'tool') {
      const existing = byCallId.get(message.data.callId)
      const call = callByCallId.get(message.data.callId)
      const outcome = summarizeToolOutcome(call, message.data.status, message.text, message.data.approval)
      if (existing) {
        existing.status = outcome.status
        existing.note = outcome.note
        if (outcome.label) existing.label = outcome.label
        if (outcome.detail) existing.detail = outcome.detail
        if (call?.name === 'read_file' && message.data.status === 'success') {
          const payload = parseJsonObject(message.text)
          const result = payload?.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
            ? payload.result as Record<string, unknown>
            : null
          if (result && typeof result.path === 'string' && result.path.trim()) {
            const startLine = typeof result.startLine === 'number' && Number.isSafeInteger(result.startLine) && result.startLine >= 1
              ? result.startLine
              : existing.fileTarget?.startLine
            const endLine = typeof result.endLine === 'number' && Number.isSafeInteger(result.endLine) && result.endLine >= 1
              ? result.endLine
              : undefined
            existing.fileTarget = {
              path: result.path.trim(),
              ...(startLine !== undefined && (startLine > 1 || result.hasMore === true) ? { startLine } : {}),
              ...(endLine !== undefined && startLine !== undefined && (startLine > 1 || result.hasMore === true) ? { endLine } : {}),
            }
          }
        } else if ((call?.name === 'read_pdf' || call?.name === 'edit_pdf') && message.data.status === 'success') {
          const payload = parseJsonObject(message.text)
          const result = payload?.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
            ? payload.result as Record<string, unknown>
            : null
          if (result && typeof result.path === 'string' && result.path.trim()) {
            existing.fileTarget = { path: result.path.trim() }
          }
        }
        existing.messageIds = [...(existing.messageIds ?? []), message.id]
      } else {
        steps.push({
          id: message.data.callId,
          kind: 'tool',
          label: outcome.label ?? '工具执行',
          status: outcome.status,
          ...(outcome.note ? { note: outcome.note } : {}),
          messageIds: [message.id],
        })
      }
      continue
    }

    if (message.role === 'agent_event') {
      const info = summarizeAgentEvent(message)
      steps.push({
        id: message.data.eventId,
        kind: 'subagent',
        label: info.label,
        ...(info.preview ? { detail: info.preview } : {}),
        status: info.status === 'completed' ? 'success' : info.status === 'cancelled' ? 'cancelled' : 'error',
        messageIds: [message.id],
      })
    }
  }

  return steps
}

export function buildConversationBlocks(
  messages: readonly ChatMessage[],
  options: { hideTailAfterMessageId?: string } = {},
): ConversationBlock[] {
  let effective = messages
  if (options.hideTailAfterMessageId) {
    const index = messages.findIndex(({ id }) => id === options.hideTailAfterMessageId)
    if (index >= 0) effective = messages.slice(0, index + 1)
  }

  const blocks: ConversationBlock[] = []
  let buffer: ChatMessage[] = []

  const flushProcess = (completed: boolean) => {
    if (!buffer.length) return
    const steps = extractProcessSteps(buffer)
    const messageIds = buffer.map(({ id }) => id)
    if (steps.length) {
      const { summary, issueCount } = summarizeProcessSteps(steps)
      blocks.push({ kind: 'process', steps, messageIds, completed, summary, issueCount })
    }
    buffer = []
  }

  for (let index = 0; index < effective.length; index++) {
    const message = effective[index]
    if (message.role === 'user') {
      flushProcess(false)
      blocks.push({ kind: 'message', message })
      continue
    }
    if (message.role === 'assistant') {
      flushProcess(true)
      blocks.push({ kind: 'message', message })
      continue
    }
    if (message.role === 'turn_cancelled') {
      flushProcess(false)
      blocks.push({ kind: 'status', messageId: message.id, text: message.text || '本轮已停止。' })
      continue
    }
    if (message.role === 'tool_calls' || message.role === 'tool') {
      buffer.push(message)
      continue
    }
    if (message.role === 'agent_event') {
      const lastBlock = blocks.at(-1)
      const afterUserTurnStart = buffer.length > 0 || (lastBlock?.kind === 'message' && lastBlock.message.role === 'user')
      if (afterUserTurnStart) {
        buffer.push(message)
      } else {
        const info = summarizeAgentEvent(message)
        blocks.push({ kind: 'agent_notice', messageId: message.id, ...info })
      }
    }
  }

  flushProcess(false)
  return blocks
}

export function createTurnLiveState(seedSteps: readonly TurnStep[] = []): TurnLiveState {
  return {
    phase: 'preparing',
    round: 0,
    steps: seedSteps.map((step) => ({ ...step })),
  }
}

export function applyTurnProgress(state: TurnLiveState, event: TurnProgressEvent): TurnLiveState {
  if (event.type === 'phase') {
    const nextBudget = event.stageBudget ?? (event.phase === 'responding' ? undefined : state.stageBudget)
    if (
      state.phase === event.phase
      && state.round === event.round
      && state.phaseDetail === event.detail
      && state.stageBudget === nextBudget
    ) return state
    return {
      ...state,
      phase: event.phase,
      round: event.round,
      phaseDetail: event.detail,
      ...(nextBudget ? { stageBudget: nextBudget } : { stageBudget: undefined }),
    }
  }

  if (event.type === 'step_start') {
    const existingIndex = state.steps.findIndex(({ id }) => id === event.step.id)
    const steps = existingIndex >= 0
      ? state.steps.map((step, index) => index === existingIndex ? { ...event.step } : step)
      : [...state.steps, { ...event.step }]
    return { ...state, phase: 'executing_tools', steps }
  }

  const index = state.steps.findIndex(({ id }) => id === event.id)
  if (index < 0) return state
  const target = state.steps[index]
  const updated: TurnStep = {
    ...target,
    status: event.status,
    ...(event.label ? { label: event.label } : {}),
    ...(event.detail !== undefined ? { detail: event.detail } : {}),
    ...(event.note !== undefined ? { note: event.note } : { note: undefined }),
  }
  const steps = state.steps.slice()
  steps[index] = updated
  return { ...state, steps }
}
