import { defaultApprovalMode, type ApprovalMode, type ToolApprovalRecord } from '../../shared/approval.ts'
import type { ToolApprovalRequest } from '../../shared/chat.ts'
import type { McpToolSource } from '../../shared/mcp.ts'
import type { ChatModel } from '../models/model.ts'
import { withAbort } from './abort.ts'
import { assessHighRisk, reviewToolApproval } from './approval-policy.ts'

export type ToolPermission = 'allow' | 'ask' | 'deny'
export type RequestApproval = (request: ToolApprovalRequest, signal: AbortSignal) => Promise<boolean>

export interface ApprovalContext {
  mode?: ApprovalMode | (() => ApprovalMode)
  reviewerModel?: ChatModel
  userGoal?: string
  workspacePath?: string
  toolName?: string
  mcp?: McpToolSource
}

export interface AuthorizationOutcome {
  approved: boolean
  record?: ToolApprovalRecord
}

function resolveMode(mode: ApprovalContext['mode']): ApprovalMode {
  return typeof mode === 'function' ? mode() : (mode ?? defaultApprovalMode)
}

export async function authorizeTool(
  permission: ToolPermission,
  request: ToolApprovalRequest,
  signal: AbortSignal,
  requestApproval?: RequestApproval,
  context?: ApprovalContext,
): Promise<AuthorizationOutcome> {
  signal.throwIfAborted()
  if (permission === 'allow') return { approved: true }
  if (permission === 'deny') return { approved: false }

  const mode = resolveMode(context?.mode)
  if (mode === 'full_access') {
    return { approved: true, record: { mode: 'full_access', decision: 'auto' } }
  }

  if (mode === 'human_in_loop') {
    if (!requestApproval) return { approved: false }
    const approved = await withAbort(signal, () => requestApproval(request, signal))
    return { approved }
  }

  // ai_guard: deterministic high-risk rules first, then independent reviewer model, fail-closed to human.
  const toolName = context?.toolName ?? request.toolName
  const risk = assessHighRisk({
    toolName,
    label: request.label,
    arguments: request.arguments,
    workspacePath: context?.workspacePath,
    mcp: context?.mcp,
  })

  let escalateReason: string
  if (risk.highRisk) {
    escalateReason = '高危规则拦截：' + risk.reason
  } else if (!context?.reviewerModel) {
    escalateReason = '未配置代审模型，已转为人工审批'
  } else {
    const review = await reviewToolApproval(context.reviewerModel, {
      toolName,
      label: request.label,
      arguments: request.arguments,
      workspacePath: context.workspacePath,
      mcp: context.mcp,
      userGoal: context.userGoal,
    }, signal)
    signal.throwIfAborted()
    if (review.decision === 'allow') {
      return { approved: true, record: { mode: 'ai_guard', decision: 'ai_approved', reason: review.reason } }
    }
    escalateReason = '模型代审建议人工确认：' + review.reason
  }

  if (!requestApproval) {
    return { approved: false, record: { mode: 'ai_guard', decision: 'denied', reason: escalateReason } }
  }
  const approved = await withAbort(signal, () => requestApproval({ ...request, reason: escalateReason }, signal))
  return {
    approved,
    record: { mode: 'ai_guard', decision: approved ? 'human_approved' : 'human_denied', reason: escalateReason },
  }
}

export async function authorize(
  permission: ToolPermission,
  request: ToolApprovalRequest,
  signal: AbortSignal,
  requestApproval?: RequestApproval,
  context?: ApprovalContext,
): Promise<boolean> {
  const { approved } = await authorizeTool(permission, request, signal, requestApproval, context)
  return approved
}
