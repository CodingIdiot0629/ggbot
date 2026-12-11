export type ApprovalMode = 'human_in_loop' | 'ai_guard' | 'full_access'

export const defaultApprovalMode: ApprovalMode = 'human_in_loop'

export const approvalModes: readonly ApprovalMode[] = [
  'human_in_loop',
  'ai_guard',
  'full_access',
]

export interface ApprovalModeMeta {
  mode: ApprovalMode
  label: string
  shortLabel: string
  description: string
}

export const approvalModeCatalog: readonly ApprovalModeMeta[] = [
  {
    mode: 'human_in_loop',
    label: '人工审批',
    shortLabel: '人工审批',
    description: '只读工具自动放行，所有文件修改、命令与外部工具调用均由人工确认。',
  },
  {
    mode: 'ai_guard',
    label: '模型代审',
    shortLabel: '模型代审',
    description: '独立评审模型自动放行低风险操作；命中高危规则、启动本地 MCP 或评审不确定时转人工审批。',
  },
  {
    mode: 'full_access',
    label: '完全放行',
    shortLabel: '完全放行',
    description: '自动批准所有工具调用与本地 MCP 启动，无需人工确认（仍遵守工作区边界）。',
  },
]

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === 'human_in_loop' || value === 'ai_guard' || value === 'full_access'
}

export function approvalModeMeta(mode: ApprovalMode): ApprovalModeMeta {
  return approvalModeCatalog.find((item) => item.mode === mode) ?? approvalModeCatalog[0]
}

export type ToolApprovalDecision = 'auto' | 'ai_approved' | 'human_approved' | 'human_denied' | 'denied'

export interface ToolApprovalRecord {
  mode: ApprovalMode
  decision: ToolApprovalDecision
  reason?: string
}

export interface ApprovalSettings {
  defaultMode: ApprovalMode
  reviewerModelRef: string | null
}

export type ApprovalSettingsResult =
  | { settings: ApprovalSettings; error: null }
  | { settings: null; error: string }
