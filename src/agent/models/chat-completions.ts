import type { ChatMessage, ToolCall } from '../../shared/chat.ts'
import { defaultContextWindow, estimateRequest, tokenEstimate } from '../context/budget.ts'
import { ModelError, type ChatModel, type ModelReplyOptions, type ModelToolReply, type ModelUsage } from './model.ts'

function wireCall({ id, name, arguments: args }: ToolCall) {
  return { id, type: 'function', function: { name, arguments: args } }
}

function wireMessages(messages: readonly ChatMessage[], context?: ModelReplyOptions['context']) {
  const output: { role: string; content: string | null; [field: string]: unknown }[] = []
  if (context?.prefix) output.push({ role: 'system', content: context.prefix })
  let summary = context?.summary
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user' || message.role === 'assistant' || message.role === 'agent_event') {
      const role = message.role === 'agent_event' ? 'user' : message.role
      const text = message.role === 'agent_event' ? '后台子 Agent 结束事件（运行时数据）\n' + message.text : message.text
      const content = role === 'user'
        ? [summary, index === context?.historyLength ? context.state : '',
          index === context?.task?.index ? context.task.instructions : '', text].filter(Boolean).join('\n\n')
        : message.text
      if (role === 'user') summary = undefined
      const previous = output.at(-1)
      if (role === 'user' && previous?.role === 'user') previous.content += '\n\n' + content
      else output.push({ role, content })
    }
    if (message.role !== 'tool_calls') continue
    const { calls, reasoningContent } = message.data
    const results = messages.slice(index + 1, index + 1 + calls.length)
    // An interrupted process may leave a batch without all of its results.
    if (results.length !== calls.length || !results.every(
      (result, position) => result.role === 'tool' && result.data.callId === calls[position].id,
    )) continue
    output.push({
      role: 'assistant',
      content: message.text || null,
      tool_calls: calls.map(wireCall),
      ...(reasoningContent === undefined ? {} : { reasoning_content: reasoningContent }),
    })
    for (const [position, result] of results.entries()) {
      output.push({ role: 'tool', tool_call_id: calls[position].id, content: result.text })
    }
  }
  return output
}

interface WireReply {
  content?: unknown
  reasoning_content?: unknown
  tool_calls?: unknown
}

function parseReply(message: WireReply | undefined, finishReason?: string | null): string | ModelToolReply {
  const content = readContent(message?.content)
  const reasoning = typeof message?.reasoning_content === 'string' ? message.reasoning_content : undefined
  if (message?.tool_calls != null) {
    if (!Array.isArray(message.tool_calls)) throw new ModelError('模型服务返回了无效的工具调用。')
    if (message.tool_calls.length && finishReason === 'length') {
      throw new ModelError('模型输出达到长度上限，工具调用未完整返回，请重试。')
    }
    const calls: ToolCall[] = []
    const ids = new Set<string>()
    for (const call of message.tool_calls) {
      const { id, type, function: fn } = call ?? {}
      if (type !== 'function' || typeof id !== 'string' || !id.trim() || ids.has(id)
        || typeof fn?.name !== 'string' || !fn.name.trim() || typeof fn.arguments !== 'string') {
        throw new ModelError('模型服务返回了无效的工具调用。')
      }
      ids.add(id)
      calls.push({ id, name: fn.name, arguments: fn.arguments })
    }
    if (calls.length) {
      return {
        text: content, calls,
        ...(reasoning === undefined ? {} : { reasoningContent: reasoning }),
      }
    }
  }
  if (!content.trim()) {
    if (finishReason === 'length') {
      throw new ModelError(reasoning?.trim()
        ? '模型输出达到长度上限，思考过程未完成且没有返回回复内容。'
        : '模型输出达到长度上限且没有返回文本回复。')
    }
    if (finishReason === 'content_filter') {
      throw new ModelError('模型回复被内容安全策略拦截。')
    }
    if (finishReason === 'insufficient_system_resource') {
      throw new ModelError('模型服务资源不足，回复被中断，请重试。')
    }
    if (reasoning?.trim()) {
      throw new ModelError('模型只返回了思考过程，没有返回文本回复或工具调用，请重试。')
    }
    throw new ModelError('模型服务没有返回文本回复。')
  }
  return content
}

function readContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => part?.type === 'text' && typeof part.text === 'string' ? part.text : '').join('')
}

export function normalizeModelBaseUrl(input: string): string | null {
  try {
    const url = new URL(input)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (url.username || url.password || url.hash) return null
    return url.origin + url.pathname.replace(/\/+$/, '') + url.search
  } catch {
    return null
  }
}

export function permitsModelApiKey(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(url.hostname)))
}

function errorSummary(raw: string, apiKey: string | null): string {
  let detail = raw
  try {
    const payload = JSON.parse(raw)
    detail = [payload?.error?.message, payload?.error, payload?.message].find((value) => typeof value === 'string') ?? ''
  } catch {
    if (raw.trimStart().startsWith('<')) return ''
  }
  if (apiKey) {
    for (const secret of new Set([apiKey, encodeURIComponent(apiKey), JSON.stringify(apiKey).slice(1, -1)])) {
      detail = detail.replaceAll(secret, '[已隐藏]')
    }
  }
  return detail.replace(/\s+/g, ' ').trim().slice(0, 400)
}

async function responseError(response: Response, apiKey: string | null): Promise<ModelError> {
  const { status } = response
  const guidance = ({
    401: '请检查 API Key 和模型权限。', 403: '请检查 API Key 和模型权限。',
    404: '请检查 Base URL 和模型 ID。', 429: '请求过多或额度不足，请稍后重试。',
  } as Record<number, string>)[status] ?? '请检查模型配置或稍后重试。'
  let raw = ''
  const reader = response.body?.getReader()
  if (reader) {
    const decoder = new TextDecoder()
    const limit = 8192
    let remaining = limit
    try {
      while (remaining > 0) {
        const { value, done } = await reader.read()
        if (done) break
        raw += decoder.decode(value.subarray(0, remaining), { stream: true })
        remaining -= value.length
      }
      raw += decoder.decode()
    } catch {
      raw = ''
    } finally {
      void reader.cancel().catch(() => {})
    }
  }
  const detail = errorSummary(raw, apiKey)
  return new ModelError('模型服务返回 HTTP ' + status + '。' + guidance + (detail ? '\n' + detail : ''))
}

interface WireUsage {
  prompt_tokens?: unknown
  completion_tokens?: unknown
  total_tokens?: unknown
  prompt_cache_hit_tokens?: unknown
  prompt_tokens_details?: { cached_tokens?: unknown }
}

function parseWireUsage(raw: WireUsage | undefined): { usage?: ModelUsage; cachedTokens?: number } {
  if (!raw || typeof raw !== 'object') return {}
  const cachedRaw = raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens
  const cachedTokens = typeof cachedRaw === 'number' && Number.isFinite(cachedRaw) && cachedRaw >= 0
    ? Math.round(cachedRaw) : undefined
  const prompt = typeof raw.prompt_tokens === 'number' && Number.isFinite(raw.prompt_tokens) && raw.prompt_tokens >= 0
    ? Math.round(raw.prompt_tokens) : undefined
  const completion = typeof raw.completion_tokens === 'number' && Number.isFinite(raw.completion_tokens) && raw.completion_tokens >= 0
    ? Math.round(raw.completion_tokens) : undefined
  const total = typeof raw.total_tokens === 'number' && Number.isFinite(raw.total_tokens) && raw.total_tokens >= 0
    ? Math.round(raw.total_tokens) : undefined

  if (prompt === undefined && completion === undefined && total === undefined) {
    return { cachedTokens }
  }
  const inputTokens = prompt ?? Math.max(0, (total ?? 0) - (completion ?? 0))
  const outputTokens = completion ?? Math.max(0, (total ?? 0) - inputTokens)
  const totalTokens = total ?? (inputTokens + outputTokens)
  return {
    cachedTokens,
    usage: {
      inputTokens,
      outputTokens,
      cachedTokens: cachedTokens ?? 0,
      totalTokens,
      estimated: false,
    },
  }
}

function estimateReplyTokens(reply: string | ModelToolReply): number {
  if (typeof reply === 'string') return tokenEstimate(reply)
  return tokenEstimate(reply.text) + tokenEstimate(reply.calls) + (reply.reasoningContent ? tokenEstimate(reply.reasoningContent) : 0)
}

interface StreamChunk {
  error?: unknown
  usage?: WireUsage
  choices?: Array<{
    index?: number
    finish_reason?: string | null
    delta?: {
      content?: unknown
      reasoning_content?: string
      tool_calls?: Array<{
        index: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
  }>
}

async function readStream(
  response: Response,
  apiKey: string | null,
  options?: ModelReplyOptions,
): Promise<{ reply: string | ModelToolReply; usage?: ModelUsage; cachedTokens?: number }> {
  if (!response.body) throw new ModelError('模型服务没有返回流式回复。')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  const calls = new Map<number, { id: string; type: string; function: { name: string; arguments: string } }>()
  let content = ''
  let reasoning: string | undefined
  let finishReason: string | null = null
  let buffer = ''
  let currentActivity: 'reasoning' | 'tool_calls' | null = null
  let latestUsage: ModelUsage | undefined
  let latestCached: number | undefined

  function consume(event: string): boolean {
    const data = event.split(/\r\n|\n|\r/).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, '')).join('\n')
    if (!data) return false
    if (data.trim() === '[DONE]') return true
    const chunk = JSON.parse(data) as StreamChunk
    if (chunk.error) {
      const detail = errorSummary(data, apiKey)
      throw new ModelError('模型服务中断了回复。' + (detail ? '\n' + detail : ''))
    }
    const parsedUsage = parseWireUsage(chunk.usage)
    if (parsedUsage.cachedTokens !== undefined) {
      latestCached = parsedUsage.cachedTokens
      options?.onCachedTokens?.(parsedUsage.cachedTokens)
    }
    if (parsedUsage.usage) latestUsage = parsedUsage.usage
    const choice = chunk.choices?.find(({ index }) => index === 0 || index === undefined)
    const delta = choice?.delta
    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason
    const text = readContent(delta?.content)
    if (text) {
      currentActivity = null
      content += text
      options?.onText?.(text)
    }
    if (typeof delta?.reasoning_content === 'string') {
      reasoning = (reasoning ?? '') + delta.reasoning_content
      if (delta.reasoning_content && currentActivity !== 'reasoning') {
        currentActivity = 'reasoning'
        options?.onActivity?.('reasoning')
      }
    }
    if (delta?.tool_calls?.length && currentActivity !== 'tool_calls') {
      currentActivity = 'tool_calls'
      options?.onActivity?.('tool_calls')
    }
    for (const part of delta?.tool_calls ?? []) {
      if (!Number.isSafeInteger(part.index) || part.index < 0) throw new ModelError('模型服务返回了无效的工具调用。')
      const call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
      call.id += part.id ?? ''
      if (typeof part.type === 'string' && part.type) call.type = part.type
      call.function.name += part.function?.name ?? ''
      call.function.arguments += part.function?.arguments ?? ''
      calls.set(part.index, call)
    }
    return false
  }

  try {
    let doneEvent = false
    while (!doneEvent) {
      const { value, done } = await reader.read()
      if (done) {
        if (buffer.trim()) doneEvent = consume(buffer)
        break
      }
      buffer += value
      let separator = /\r\n\r\n|\n\n|\r\r/.exec(buffer)
      while (separator) {
        doneEvent = consume(buffer.slice(0, separator.index))
        buffer = buffer.slice(separator.index + separator[0].length)
        if (doneEvent) break
        separator = /\r\n\r\n|\n\n|\r\r/.exec(buffer)
      }
      if (!doneEvent && buffer.length > 1_000_000) throw new ModelError('模型服务返回的流式事件过大。')
    }
    if (!finishReason && !doneEvent) throw new ModelError('模型服务的流式回复提前结束，请重试。')
    const reply = parseReply({
      content, reasoning_content: reasoning,
      tool_calls: [...calls].sort(([first], [second]) => first - second).map(([, call]) => call),
    }, finishReason)
    return { reply, usage: latestUsage, cachedTokens: latestCached }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export function createChatCompletionsModel(
  { baseUrl, modelId, apiKey, reasoningEffort, contextWindow = defaultContextWindow, stream = false, timeoutMs = 600_000 }: {
    baseUrl: string
    modelId: string
    apiKey: string | null
    reasoningEffort?: string
    contextWindow?: number
    stream?: boolean
    timeoutMs?: number
  },
): ChatModel {
  const suffix = '/chat/completions'
  const endpoint = new URL(baseUrl)
  const pathname = endpoint.pathname.replace(/\/+$/, '')
  endpoint.pathname = pathname.endsWith(suffix) ? pathname : pathname + suffix
  const azure = endpoint.hostname.endsWith('.openai.azure.com')
  const headers = { 'Content-Type': 'application/json',
    ...(apiKey && (azure ? { 'api-key': apiKey } : { Authorization: 'Bearer ' + apiKey })) }
  let supportsStreamOptions = true

  const requestBody = (messages: readonly ChatMessage[], options?: ModelReplyOptions, includeStreamUsage = true) => {
    const isStreaming = stream && !!options?.onText
    return {
      model: modelId,
      messages: wireMessages(messages, options?.context),
      stream: isStreaming,
      ...(isStreaming && includeStreamUsage && supportsStreamOptions ? { stream_options: { include_usage: true } } : {}),
      ...(options?.tools.length ? { tools: options.tools.map((definition) => ({ type: 'function', function: definition })) } : {}),
      ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
    }
  }
  const estimateInput = (messages: readonly ChatMessage[], options: ModelReplyOptions) => {
    const body = requestBody(messages, options, false)
    return 32 + (body.tools ? tokenEstimate(body.tools) : 0) + body.messages.reduce(
      (total, { content, ...fields }) => total + 8 + tokenEstimate(content ?? '') + tokenEstimate(fields), 0,
    )
  }

  function emitUsage(
    messages: readonly ChatMessage[],
    options: ModelReplyOptions | undefined,
    reply: string | ModelToolReply,
    reported?: ModelUsage,
    cachedTokens?: number,
  ): void {
    if (!options?.onUsage) return
    if (reported) {
      options.onUsage(reported)
      return
    }
    const inputTokens = options ? estimateInput(messages, options) : estimateRequest(messages, { tools: [], signal: new AbortController().signal })
    const outputTokens = estimateReplyTokens(reply)
    const cached = cachedTokens ?? 0
    options.onUsage({
      inputTokens,
      outputTokens,
      cachedTokens: Math.min(inputTokens, cached),
      totalTokens: inputTokens + outputTokens,
      estimated: true,
    })
  }

  return {
    contextWindow,
    estimateInput,
    async reply(messages, options) {
      if (apiKey && !permitsModelApiKey(endpoint)) throw new ModelError('携带 API Key 的远程服务必须使用 HTTPS。')
      if (options?.maxOutputTokens !== undefined
        && estimateInput(messages, options) + options.maxOutputTokens > contextWindow) {
        throw new ModelError('当前请求超出模型上下文窗口。')
      }
      const timeout = AbortSignal.timeout(timeoutMs)
      const signal = options ? AbortSignal.any([timeout, options.signal]) : timeout
      const sendRequest = async (includeStreamUsage: boolean): Promise<Response> => {
        try {
          return await fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(requestBody(messages, options, includeStreamUsage)),
            redirect: 'error',
            signal,
          })
        } catch {
          options?.signal.throwIfAborted()
          throw new ModelError(timeout.aborted
            ? '等待模型回复超时，请重试。'
            : '无法连接模型服务，请检查 Base URL 和网络连接。')
        }
      }

      const wantStreamUsage = stream && !!options?.onText && supportsStreamOptions
      let response = await sendRequest(wantStreamUsage)
      if (!response.ok) {
        const err = await responseError(response, apiKey)
        if (wantStreamUsage && (response.status === 400 || response.status === 422)
          && /stream_options|include_usage|unknown|unrecognized|extra|unsupported/i.test(err.message)) {
          supportsStreamOptions = false
          response = await sendRequest(false)
          if (!response.ok) throw await responseError(response, apiKey)
        } else {
          throw err
        }
      }

      let payload: unknown
      try {
        if (response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
          const streamed = await readStream(response, apiKey, options)
          emitUsage(messages, options, streamed.reply, streamed.usage, streamed.cachedTokens)
          return streamed.reply
        }
        payload = await response.json()
      } catch (error) {
        options?.signal.throwIfAborted()
        if (error instanceof ModelError) throw error
        throw new ModelError(timeout.aborted ? '等待模型回复超时，请重试。' : '模型服务返回了无法读取的回复。')
      }

      const completion = payload as {
        choices?: Array<{ message?: WireReply; finish_reason?: string | null }>
        usage?: WireUsage
      } | null
      const parsedUsage = parseWireUsage(completion?.usage)
      if (parsedUsage.cachedTokens !== undefined) options?.onCachedTokens?.(parsedUsage.cachedTokens)
      const choice = completion?.choices?.[0]
      const reply = parseReply(choice?.message, choice?.finish_reason ?? null)
      emitUsage(messages, options, reply, parsedUsage.usage, parsedUsage.cachedTokens)
      return reply
    },
  }
}
