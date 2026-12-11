import type { ChatMessage, ToolCall } from '../../shared/chat.ts'
import type { ToolDefinition } from '../tools/tool-registry.ts'

export interface ModelUsage {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  estimated: boolean
}

export interface ModelReplyOptions {
  tools: readonly ToolDefinition[]
  signal: AbortSignal
  maxOutputTokens?: number
  onCachedTokens?: (tokens: number) => void
  onUsage?: (usage: ModelUsage) => void
  onText?: (delta: string) => void
  onActivity?: (activity: 'reasoning' | 'tool_calls') => void
  context?: {
    prefix: string
    summary: string
    state: string
    historyLength: number
    task?: { index: number; instructions: string }
  }
}

export interface ModelToolReply {
  text: string
  calls: ToolCall[]
  reasoningContent?: string
}

export interface ChatModel {
  readonly contextWindow?: number
  estimateInput?(messages: readonly ChatMessage[], options: ModelReplyOptions): number
  reply(messages: readonly ChatMessage[], options?: ModelReplyOptions): Promise<string | ModelToolReply>
}

export class ModelError extends Error {}

export function withModelUsage(model: ChatModel, onUsage: (usage: ModelUsage) => void): ChatModel {
  return {
    get contextWindow() {
      return model.contextWindow
    },
    ...(model.estimateInput ? { estimateInput: (messages, options) => model.estimateInput!(messages, options) } : {}),
    reply(messages, options) {
      const upstream = options?.onUsage
      return model.reply(messages, options ? {
        ...options,
        onUsage: (usage) => {
          upstream?.(usage)
          onUsage(usage)
        },
      } : {
        tools: [],
        signal: new AbortController().signal,
        onUsage,
      })
    },
  }
}
