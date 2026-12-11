export interface ArchitectEditorConfig {
  enabled: boolean
  architectModelRef: string | null
  architectReasoningEffort?: string
  editorModelRef: string | null
  editorReasoningEffort?: string
  reviewAfterEdit: boolean
}

export type ArchitectEditorStageRole = 'architect' | 'editor' | 'architect_review'

export interface ArchitectEditorStageSummary {
  role: ArchitectEditorStageRole
  modelLabel: string
  reworkRound?: number
  verdict?: 'approved' | 'revised' | 'max_rework_reached'
}

export interface ArchitectEditorTurnMetadata {
  architectModelLabel: string
  editorModelLabel: string
  reviewAfterEdit: boolean
  reworkCount: number
  reviewVerdict?: 'approved' | 'revised' | 'max_rework_reached'
  stages: ArchitectEditorStageSummary[]
}

export function defaultArchitectEditorConfig(): ArchitectEditorConfig {
  return {
    enabled: false,
    architectModelRef: null,
    editorModelRef: null,
    reviewAfterEdit: true,
  }
}

export function isArchitectEditorConfig(value: unknown): value is ArchitectEditorConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.enabled === 'boolean'
    && (record.architectModelRef === null || (typeof record.architectModelRef === 'string' && record.architectModelRef.trim().length > 0))
    && (record.architectReasoningEffort === undefined || typeof record.architectReasoningEffort === 'string')
    && (record.editorModelRef === null || (typeof record.editorModelRef === 'string' && record.editorModelRef.trim().length > 0))
    && (record.editorReasoningEffort === undefined || typeof record.editorReasoningEffort === 'string')
    && typeof record.reviewAfterEdit === 'boolean'
}

export function normalizeArchitectEditorConfig(value: unknown): ArchitectEditorConfig | undefined {
  if (!isArchitectEditorConfig(value)) return undefined
  return {
    enabled: value.enabled,
    architectModelRef: value.architectModelRef ? value.architectModelRef.trim() : null,
    ...(value.architectReasoningEffort?.trim() ? { architectReasoningEffort: value.architectReasoningEffort.trim() } : {}),
    editorModelRef: value.editorModelRef ? value.editorModelRef.trim() : null,
    ...(value.editorReasoningEffort?.trim() ? { editorReasoningEffort: value.editorReasoningEffort.trim() } : {}),
    reviewAfterEdit: value.reviewAfterEdit,
  }
}
