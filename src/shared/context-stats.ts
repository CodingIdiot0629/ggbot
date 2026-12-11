import type { ArchitectEditorConfig } from './architect-editor.ts'

export type ContextSegmentKey = 'system' | 'tools' | 'skills' | 'summary' | 'messages' | 'toolResults'

export interface ContextSegment {
  key: ContextSegmentKey
  label: string
  tokens: number
  ratio: number
  note?: string
}

export interface FoldableToolItem {
  messageId: string
  callId: string
  toolName: string
  estimatedTokens: number
  originalTokens: number
  foldedTokens: number
  savingsTokens: number
  preview: string
  folded: boolean
  autoFolded?: boolean
  createdAt: number
}

export interface CollaborationRoleWindowInfo {
  modelRef: string | null
  modelName: string
  contextWindow: number
  outputReserve: number
  usableBudget: number
}

export interface CollaborationContextInfo {
  architect: CollaborationRoleWindowInfo
  editor: CollaborationRoleWindowInfo
  sameModel: boolean
  autoStrippedToolTokens: number
}

export interface ContextBreakdown {
  sessionId: string | null
  modelRef: string | null
  modelName: string
  contextWindow: number
  outputReserve: number
  usableBudget: number
  totalEstimated: number
  usageRatio: number
  cachedTokens: number
  compressions: number
  segments: ContextSegment[]
  foldableItems: FoldableToolItem[]
  collaboration?: CollaborationContextInfo
}

export interface ContextBreakdownRequest {
  sessionId: string | null
  modelRef?: string | null
  projectId?: string | null
  workspacePath?: string | null
  skillIds?: string[]
  mcpServiceIds?: string[]
  architectEditor?: ArchitectEditorConfig | null
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens < 1000) return String(Math.round(tokens))
  if (tokens < 100_000) return (tokens / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  if (tokens < 1_000_000) return Math.round(tokens / 1000) + 'k'
  return (tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, '') + 'M'
}
