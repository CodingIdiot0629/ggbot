import type { FrozenContext } from '../context/turn-context.ts'
import type { ChatMessage, SessionSummary, SubagentResult, SubagentStatus } from '../../shared/chat.ts'

export interface SubagentRole {
  description: string
  instructions: string
  tools?: readonly string[]
}

export interface SubagentRecord {
  id: string
  parentId: string
  callId: string
  description: string
  type: string
  environment: SessionSummary
  instructions: string
  allowedTools?: string[]
  worktree?: boolean
  fork?: { context: FrozenContext } & ({ throughMessageId: string } | { originals: ChatMessage[] })
}

export interface SubagentRun {
  id: string
  agentId: string
  background: boolean
  status: SubagentStatus
  userMessageId: string
  result?: SubagentResult
}

export interface StartSubagent {
  description: string
  prompt: string
  subagentType?: string
  background: boolean
  workspacePath?: string
}

export interface SubagentLookup {
  offset: number
  messageId?: string
  runId?: string
  runs?: boolean
  callIndex?: number
  reasoning?: boolean
}

export interface SubagentControls {
  start(callId: string, input: StartSubagent): Promise<unknown>
  inspect(agentId: string, query: SubagentLookup): unknown
  send(agentId: string, prompt: string): unknown
  cancel(agentId: string): unknown
  resume(agentId: string, prompt: string, background: boolean): Promise<unknown>
}
