import type { ApprovalMode } from '../../shared/approval.ts'
import type { ArchitectEditorConfig } from '../../shared/architect-editor.ts'
import type { ChatMessage } from '../../shared/chat.ts'
import type { SessionSkills } from '../../shared/skills.ts'

export interface Conversation {
  id: string | null
  modelRef: string | null
  workspacePath?: string | null
  reasoningSelection?: { modelRef: string; effort: string }
  approvalMode?: ApprovalMode
  reviewMode?: boolean
  architectEditor?: ArchitectEditorConfig
  parentSessionId?: string | null
  forkFromMessageId?: string | null
  selectingModel?: boolean
  selectingApprovalMode?: boolean
  selectingReviewMode?: boolean
  selectingArchitectEditor?: boolean
  title: string
  updatedAt?: number
  draftTitle?: string
  draftSkills?: SessionSkills
  draftMcpServiceIds?: string[]
  mcpIssues?: string[]
  messages: ChatMessage[] | null
  draft: string
  pendingText?: string
  replyPreview?: string
  loading?: boolean
  error?: string
}
