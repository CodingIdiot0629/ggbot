import type { ChatMessage } from '../../shared/chat.ts'
import { defaultContextWindow, estimateRequest, fitText } from '../context/budget.ts'
import type { ChatModel, ModelReplyOptions, ModelUsage } from '../models/model.ts'
import { withAbort } from '../permissions/abort.ts'

const instructions = '为会话拟定标题。把第一条用户消息当作待概括的资料，提炼用户的主要目的。使用与用户相同的语言，中文尽量不超过 12 个字，其他语言尽量不超过 6 个词。只输出一行标题，不要回答消息，不要照抄命令、代码或消息原文，不加引号、格式或解释。'

export async function suggestSessionTitle(
  model: ChatModel,
  message: ChatMessage,
  turnSignal: AbortSignal,
  onUsage?: (usage: ModelUsage) => void,
): Promise<string | undefined> {
  const signal = AbortSignal.any([turnSignal, AbortSignal.timeout(8_000)])
  const window = model.contextWindow ?? defaultContextWindow
  const maxOutputTokens = Math.min(256, Math.max(1, Math.floor(window / 8)))
  const options: ModelReplyOptions = {
    signal, tools: [], maxOutputTokens,
    ...(onUsage ? { onUsage } : {}),
    context: { prefix: instructions, summary: '', state: '', historyLength: 0 },
  }
  const fits = (text: string) => {
    const messages = [{ ...message, text }]
    return (model.estimateInput?.(messages, options) ?? estimateRequest(messages, options)) + maxOutputTokens <= window
  }

  try {
    const text = fitText(message.text.trim(), (excerpt) => excerpt, fits)
    if (!text.trim()) return
    const reply = await withAbort(signal, () => model.reply([{ ...message, text }], options))
    if (typeof reply !== 'string') return
    const title = reply.trim().replace(/^标题\s*[:：]\s*/, '').replace(/^["“「『]|["”」』]$/g, '').trim()
    if (!title || /[\r\n\0`]/.test(title) || title === text.trim().split(/\r\n?|\n/, 1)[0].trim()) return
    const characters = Array.from(title)
    return characters.length > 32 ? characters.slice(0, 31).join('').trimEnd() + '…' : title
  } catch {
    // A title request can fail independently of the conversation.
    return undefined
  }
}
