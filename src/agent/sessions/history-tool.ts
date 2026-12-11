import type { ChatMessage } from '../../shared/chat.ts'
import type { ToolRegistry } from '../tools/tool-registry.ts'
import type { Sessions } from './sessions.ts'

const textField = (description: string) => ({ type: 'string' as const, description, minLength: 1 })

const integerField = (description: string, bounds?: { minimum?: number; maximum?: number }) => ({
  type: 'integer' as const,
  description,
  ...(bounds?.minimum !== undefined ? { minimum: bounds.minimum } : {}),
  ...(bounds?.maximum !== undefined ? { maximum: bounds.maximum } : {}),
})

function readableText(message: ChatMessage): string {
  if (message.role !== 'tool' || message.data.status !== 'success') return message.text
  try {
    const { result } = JSON.parse(message.text)
    if (typeof result === 'string') return result
    return JSON.stringify(result) ?? message.text
  } catch {
    return message.text
  }
}

function page(text: string, start: number, limit: number) {
  const points = Array.from(text)
  return {
    text: points.slice(start, start + limit).join(''),
    ...(start + limit < points.length ? { nextOffset: start + limit } : {}),
  }
}

export function registerHistoryTool(tools: ToolRegistry, sessions: Sessions): void {
  tools.register({
    definition: {
      name: 'get_session_message',
      description: '按 ID 读取会话原文。用 nextOffset 翻页。',
      parameters: {
        type: 'object',
        properties: {
          messageId: textField('原始消息 ID'),
          offset: integerField('起始字符，默认 0', { minimum: 0 }),
          limit: integerField('字符数，范围 1 至 4000，默认 400', { minimum: 1, maximum: 4000 }),
          neighbors: integerField('前后各读几条，0 至 2', { minimum: 0, maximum: 2 }),
        },
        required: ['messageId'],
        additionalProperties: false,
      },
    },
    label: '读取会话消息',
    permission: 'allow',
    async run({ messageId, offset = '0', limit = '400', neighbors = '0' }, { sessionId, history }) {
      const [start, length, radius] = [offset, limit, neighbors].map(Number)
      if (![start, length, radius].every(Number.isSafeInteger) || start < 0 || length < 1 || length > 4000
        || radius < 0 || radius > 2) return { error: '无效的读取范围。' }

      const scoped = history?.()
      const message = scoped ? scoped.find(({ id }) => id === messageId) : sessions.getMessageInSession(sessionId, messageId)
      if (!message) return { error: '当前会话中找不到该消息。' }
      const result = { id: message.id, role: message.role, ...(start ? { offset: start } : {}), ...page(readableText(message), start, length) }
      if (!radius) return result
      const records = scoped ?? sessions.get(sessionId)?.messages ?? []
      const index = records.findIndex(({ id }) => id === messageId)
      return {
        ...result,
        neighbors: records.slice(Math.max(0, index - radius), index + radius + 1)
          .filter(({ id }) => id !== messageId)
          .map((entry) => ({ id: entry.id, role: entry.role, ...page(readableText(entry), 0, Math.min(length, 160)) })),
      }
    },
  })

  tools.register({
    definition: {
      name: 'search_session_messages',
      description: '搜索当前会话原文，按时间返回匹配 ID。',
      parameters: {
        type: 'object',
        properties: {
          query: textField('原文关键词'),
          afterId: textField('翻页起点 ID'),
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    label: '搜索会话原文',
    permission: 'allow',
    async run({ query, afterId }, { sessionId, history }) {
      const records = history?.() ?? sessions.get(sessionId)?.messages ?? []
      const cursor = afterId ? records.findIndex(({ id }) => id === afterId) : -1
      if (afterId && cursor < 0) return { error: '当前会话中找不到搜索起点。' }
      const needle = new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
      const matches = []
      const lastUser = records.findLast(({ role }) => role === 'user')
      let batch = null
      for (const [position, message] of records.entries()) {
        if (message.role === 'tool_calls') batch = message
        if (position <= cursor || message === lastUser) continue
        if (message.role === 'tool' && batch?.data.calls.some(({ id, name }) =>
          id === message.data.callId && (name === 'get_session_message' || name === 'search_session_messages'))) continue
        const text = readableText(message)
        const index = text.search(needle)
        if (index < 0) continue
        const offset = Math.max(0, Array.from(text.slice(0, index)).length - 24)
        matches.push({ id: message.id, role: message.role, offset, ...page(text, offset, 90) })
        if (matches.length === 5) return { matches, nextAfterId: message.id }
      }
      return { matches }
    },
  })
}

