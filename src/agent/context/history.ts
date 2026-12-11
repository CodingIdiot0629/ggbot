import type { ChatMessage } from '../../shared/chat.ts'
import { fitText, tokenEstimate } from './budget.ts'
import { skillPage } from '../skills/skill-tool.ts'

export interface SourceRange {
  firstId: string
  lastId: string
}

export interface Summary extends SourceRange {
  text: string
  sourceIds: string[]
}

export interface StateItem {
  kind: 'goal' | 'constraint' | 'decision' | 'pending'
  text: string
  sourceIds: string[]
}

export interface ContextCheckpoint {
  summaries: Summary[]
  state: StateItem[]
  filtered: string[]
  folded: string[]
  compressions: number
  protectedTurns: number
  protectedTokens: number
  stateThroughId?: string
  cachedTokens?: number
  legacyForkRestored?: true
}

export function emptyCheckpoint(): ContextCheckpoint {
  return {
    summaries: [], state: [], filtered: [], folded: [],
    compressions: 0, protectedTurns: 0, protectedTokens: 0,
  }
}

export function splitTurns(messages: readonly ChatMessage[]): ChatMessage[][] {
  const turns: ChatMessage[][] = []
  for (const message of messages) {
    if ((message.role === 'user' && !message.steering) || !turns.length) turns.push([])
    turns.at(-1)!.push(message)
  }
  return turns
}

export function isHistoryLookup(name: string) {
  return name === 'get_session_message' || name === 'search_session_messages' || name === 'AgentStatus'
}

export function agentEventReference(message: ChatMessage): ChatMessage {
  if (message.role !== 'agent_event') return message
  const { agentId, eventId, status } = message.data
  const payload = historyPayload(message.text)
  const text = JSON.stringify({ eventId, agentId, runId: eventId, status, messageId: payload?.messageId })
  return text.length < message.text.length ? { ...message, text } : message
}

export function toolReference(message: Extract<ChatMessage, { role: 'tool' }>, callName?: string): string {
  if (message.data.placeholder) return message.text
  const reference: { status: string; messageId: string; sourceIds?: string[] } = {
    status: message.data.status, messageId: message.id,
  }
  if (callName === 'Agent' || callName === 'AgentResume' || callName === 'AgentStatus') {
    const saved = historyPayload(message.text)
    const result = saved?.result
    if (result?.agentId) return JSON.stringify({ ...reference,
      status: result.status === 'failed' && callName !== 'AgentStatus' ? 'error' : reference.status,
      agentId: result.agentId, runId: result.runId,
      subagentStatus: result.status, subagentMessageId: result.messageId ?? result.message?.id })
    if (saved?.agentId && saved.messageId === message.id) return message.text
  }
  if (message.data.status === 'success' && ['get_session_message', 'search_session_messages'].includes(callName ?? '')) {
    const saved = historyPayload(message.text)
    const result = saved?.result
    const ids = [result?.id, ...(result?.neighbors?.map(({ id }) => id) ?? []),
      ...(result?.matches?.map(({ id }) => id) ?? [])].filter((id): id is string => typeof id === 'string')
    const sources = ids.length ? ids : saved?.messageId === message.id ? saved.sourceIds : undefined
    if (sources?.length) reference.sourceIds = sources
  }
  return JSON.stringify({ ...reference, ...message.data.skill })
}

export function projectTurn(
  messages: readonly ChatMessage[],
  result: (message: Extract<ChatMessage, { role: 'tool' }>, tool: string) => ChatMessage,
  textOnly = false,
): ChatMessage[] {
  const projected: ChatMessage[] = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message.role === 'assistant' || message.role === 'user' || message.role === 'agent_event') projected.push(message)
    if (textOnly || message.role !== 'tool_calls') continue
    const results = message.data.calls.map((_, offset) => messages[i + offset + 1])
    if (!results.every((entry, offset) => entry?.role === 'tool' && entry.data.callId === message.data.calls[offset].id)) continue
    projected.push(message)
    for (const [offset, entry] of results.entries()) {
      if (entry.role === 'tool') projected.push(result(entry, message.data.calls[offset].name))
    }
    i += results.length
  }
  return projected
}

interface LookupResult {
  agentId?: string
  runId?: string
  status?: string
  messageId?: string
  message?: { id?: string }
  id?: string
  text?: string
  offset?: number
  nextOffset?: number
  role?: string
  neighbors?: { id: string; role?: string; text?: string; nextOffset?: number }[]
  matches?: { id: string; text: string }[]
  nextAfterId?: string
}

function historyPayload(text: string): { result?: LookupResult; messageId?: string; sourceIds?: string[]; agentId?: string } | undefined {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function previewResult(
  message: Extract<ChatMessage, { role: 'tool' }>, limit: number, name: string, fitsRequest: (text: string) => boolean,
): Extract<ChatMessage, { role: 'tool' }> {
  const fits = (text: string) => tokenEstimate(text) <= limit && fitsRequest(text)
  if (fits(message.text)) return message
  const { id: messageId, text, data: { status } } = message
  const reference = { status, messageId }
  const short = toolReference(message, name)
  if (message.data.skill) {
    const page = skillPage(text)
    if (!page) return { ...message, text: short }
    const render = (excerpt: string) => JSON.stringify({ ...reference, result: {
      ...page, text: excerpt, nextOffset: excerpt === page.text ? page.nextOffset : page.offset + Array.from(excerpt).length,
    } })
    if (!fits(render(''))) return { ...message, text: short }
    return { ...message, text: fitText(page.text, render, fits) }
  }
  if (status === 'success' && name === 'get_session_message') {
    const result = historyPayload(text)?.result
    if (result?.id && typeof result.text === 'string') {
      const { id, role, offset = 0 } = result
      const references = result.neighbors?.map(({ id, role, text, nextOffset }) =>
        ({ id, role, text: '', nextOffset: text ? 0 : nextOffset }))
      const render = (excerpt: string, neighbors = references) => {
        const nextOffset = excerpt === result.text ? result.nextOffset : offset + Array.from(excerpt).length
        return JSON.stringify({ ...reference, result: { id, role, offset, text: excerpt, nextOffset, neighbors } })
      }
      if (!fits(render(''))) return { ...message, text: short }
      const text = fitText(result.text, (excerpt) => render(excerpt), fits)
      const excerpt: string = JSON.parse(text).result.text
      if (!references || !result.neighbors) return { ...message, text }
      for (const [index, neighbor] of result.neighbors.entries()) {
        const full = neighbor.text ?? ''
        const renderNeighbor = (part: string) => {
          references[index] = { id: neighbor.id, role: neighbor.role, text: part,
            nextOffset: part === full ? neighbor.nextOffset : Array.from(part).length }
          return render(excerpt)
        }
        fitText(full, renderNeighbor, fits)
      }
      return { ...message, text: render(excerpt) }
    }
  }
  if (status === 'success' && name === 'search_session_messages') {
    const result = historyPayload(text)?.result
    if (result?.matches?.length) {
      for (let count = result.matches.length; count > 0; count--) {
        const matches = result.matches.slice(0, count)
        const nextAfterId = count < result.matches.length ? matches.at(-1)!.id : result.nextAfterId
        const candidate = JSON.stringify({ ...reference, result: { matches, nextAfterId } })
        if (fits(candidate)) return { ...message, text: candidate }
      }
      return { ...message, text: short }
    }
  }
  if (status === 'success' && name === 'AgentStatus') {
    const { result } = (historyPayload(text) ?? {}) as { result?: {
      offset: number; nextOffset?: number; nextAnswerOffset?: number; text?: string; truncated?: boolean;
      message?: { text: string; data?: { calls?: unknown[]; callCount?: number } };
      call?: { arguments: string }; reasoningContent?: string; messages?: { text?: string }[]; runs?: unknown[];
    } }
    if (result) {
      const { message: rawMessage, messages, runs, call, reasoningContent, text: answer, ...meta } = result
      const render = (page: unknown) => JSON.stringify({ ...reference, result: page })
      if (messages) {
        const renderList = (entries: typeof messages, excerpt = '') => {
          const answerOffset = excerpt === answer ? meta.nextAnswerOffset : answer ? Array.from(excerpt).length : undefined
          return render({ ...meta, text: answer === undefined ? undefined : excerpt,
            messages: entries, nextOffset: entries.length < messages.length
              ? entries.length ? meta.offset + entries.length : undefined : meta.nextOffset,
            truncated: answerOffset !== undefined || undefined, nextAnswerOffset: answerOffset })
        }
        for (const entries of [messages, messages.map((entry) => ({ ...entry, text: undefined }))]) {
          for (let count = entries.length; count >= (entries.length ? 1 : 0); count--) {
            const page = entries.slice(0, count)
            if (fits(renderList(page))) return { ...message, text: fitText(answer ?? '', (text) => renderList(page, text), fits) }
          }
        }
        if (fits(renderList([]))) return { ...message, text: fitText(answer ?? '', (text) => renderList([], text), fits) }
      } else if (runs) {
        for (let count = runs.length; count >= (runs.length ? 1 : 0); count--) {
          const nextOffset = count < runs.length ? meta.offset + count : meta.nextOffset
          const candidate = render({ ...meta, runs: runs.slice(0, count), nextOffset })
          if (fits(candidate)) return { ...message, text: candidate }
        }
      } else if (rawMessage || call || reasoningContent !== undefined || answer !== undefined) {
        const full = rawMessage?.text ?? call?.arguments ?? reasoningContent ?? answer ?? ''
        let page = rawMessage
        const renderPage = (excerpt: string) => {
          const nextOffset = excerpt === full ? meta.nextOffset : meta.offset + Array.from(excerpt).length
          return render({ ...meta, ...(page ? { message: { ...page, text: excerpt } }
            : call ? { call: { ...call, arguments: excerpt } }
              : reasoningContent === undefined ? { text: excerpt } : { reasoningContent: excerpt }),
            nextOffset, ...(nextOffset !== undefined && { truncated: true }) })
        }
        const first = Array.from(full)[0] ?? ''
        if (page?.data?.calls && !fits(renderPage(first))) page = { ...page, data: { ...page.data, calls: undefined } }
        if (fits(renderPage(first))) {
          return { ...message, text: fitText(full, renderPage, fits) }
        }
      }
    }
    return { ...message, text: short }
  }
  const preview = fitText(text, (excerpt) =>
    excerpt ? JSON.stringify({ ...reference, preview: excerpt }) : short, fits)
  return { ...message, text: preview }
}
