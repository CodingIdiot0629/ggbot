import type { SessionConversation, SubagentStatus } from './chat.ts'

export interface ForkSubagentNode {
  agentId: string
  parentSessionId: string
  description: string
  status: SubagentStatus
  messageCount: number
  throughMessageId?: string
}

export interface SessionForkNode {
  id: string
  title: string
  parentSessionId: string | null
  forkFromMessageId: string | null
  forkFromPreview: string | null
  messageCount: number
  updatedAt: number
  modelRef: string | null
  isCurrent: boolean
  depth: number
  subagents: ForkSubagentNode[]
}

export interface SessionForkTree {
  rootSessionId: string
  currentSessionId: string
  nodes: SessionForkNode[]
}

export type ForkSessionResult =
  | { conversation: SessionConversation; error: null }
  | { conversation: null; error: string }
