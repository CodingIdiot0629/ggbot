import type { ApprovalMode, ToolApprovalRecord } from './approval.ts'
import type { ArchitectEditorConfig, ArchitectEditorStageRole, ArchitectEditorTurnMetadata } from './architect-editor.ts'
import type { McpToolSource } from './mcp.ts'
import type { SkillReference } from './skills.ts'

export type SubagentStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export type SubagentEndStatus = Extract<SubagentStatus, 'completed' | 'failed' | 'cancelled'>

export interface BackgroundSubagent {
  agentId: string
  parentId: string
  description: string
  status: 'queued' | 'running'
}

export interface SubagentResult {
  agentId: string
  runId?: string
  status: SubagentEndStatus
  text: string
  messageId?: string
  error?: string
  mcpIssues?: string[]
}

export type MessageRole = 'user' | 'assistant'

export const defaultSessionTitle = '新对话'
export const sessionTitleLimit = 120
export const sessionTagDescriptionLimit = 120

export interface SessionTag {
  description: string
  messageId: string
}

export interface ToolCall {
  id: string
  name: string
  arguments: string
  mcp?: McpToolSource
}

export type ToolStatus = 'success' | 'error' | 'denied' | 'cancelled'

interface MessageFields {
  id: string
  sessionId: string
  text: string
  createdAt: number
}

export type MessageContent =
  | { role: 'user'; text: string; steering?: true }
  | { role: 'assistant'; text: string; collaboration?: ArchitectEditorTurnMetadata }
  | { role: 'tool_calls'; text: string; data: { calls: ToolCall[]; reasoningContent?: string; stage?: { role: ArchitectEditorStageRole; modelLabel: string } } }
  | { role: 'tool'; text: string; data: { callId: string; status: ToolStatus; skill?: SkillReference; placeholder?: true; approval?: ToolApprovalRecord } }
  | { role: 'turn_cancelled'; text: string; data: { userMessageId: string } }
  | { role: 'agent_event'; text: string; data: { agentId: string; eventId: string; status: SubagentEndStatus } }

export type ChatMessage = MessageFields & MessageContent

export interface SessionSummary {
  id: string
  title: string
  projectPath: string | null
  projectId?: string | null
  workspacePath?: string | null
  updatedAt: number
  modelRef: string | null
  reasoningEffort?: string
  approvalMode?: ApprovalMode
  reviewMode?: boolean
  architectEditor?: ArchitectEditorConfig
  parentSessionId?: string | null
  forkFromMessageId?: string | null
}

export interface SessionConversation extends SessionSummary {
  messages: ChatMessage[]
}

export interface SendMessageInput {
  sessionId: string | null
  newSessionTitle?: string
  projectPath: string | null
  projectId?: string | null
  workspacePath?: string | null
  skillIds?: string[]
  mcpServiceIds?: string[]
  modelRef?: string | null
  reasoningEffort?: string
  approvalMode?: ApprovalMode
  reviewMode?: boolean
  architectEditor?: ArchitectEditorConfig
  text: string
  retryMessageId?: string
}

export interface ProjectRecord {
  id: string
  name: string
  path: string
}

export function retryableMessage(messages: readonly ChatMessage[]): ChatMessage | undefined {
  const last = messages.findLast(({ role }) => role === 'user')
  if (!last) return undefined
  const tail = messages.slice(messages.lastIndexOf(last) + 1)
  if (tail.some(({ role }) => role === 'assistant' || role === 'turn_cancelled')) return undefined
  for (let index = 0; index < tail.length; index++) {
    const batch = tail[index]
    if (batch.role === 'agent_event') continue
    if (batch.role !== 'tool_calls') return undefined
    for (const { id } of batch.data.calls) {
      const result = tail[++index]
      if (result?.role !== 'tool' || result.data.callId !== id) return undefined
    }
  }
  return last
}

export interface SendMessageResult {
  conversation: SessionConversation | null
  error: string | null
  cancelled?: true
  mcpIssues?: string[]
}

export interface ToolApprovalRequest {
  callId: string
  toolName?: string
  label: string
  arguments: string
  reason?: string
}

export interface LegacyChat {
  id: string
  title: string
  updatedAt: number
  messages: Array<{ role: MessageRole; text: string }>
}
