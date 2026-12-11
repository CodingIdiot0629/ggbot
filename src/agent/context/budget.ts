import type { ChatMessage } from '../../shared/chat.ts'
import type { ModelReplyOptions } from '../models/model.ts'

export const defaultContextWindow = 16_384

// Approximate tokens for endpoints without a model-specific tokenizer.
export function tokenEstimate(value: unknown): number {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  let tokens = 0
  for (const span of text.matchAll(/[A-Za-z]+|[0-9]+|[\t\r\n ]+|[\s\S]/gu)) {
    const part = span[0]
    if (/^[A-Za-z]/.test(part)) tokens += part.length / 4
    else if (/^[0-9]/.test(part)) tokens += part.length / 3
    else if (/^\s/.test(part)) tokens += part.length / 4
    else if (part.charCodeAt(0) < 128) tokens += 0.75
    else if (/^\p{Script=Han}$/u.test(part)) tokens += 1.25
    else tokens += part.length
  }
  return Math.ceil(tokens)
}

export function outputReserve(window: number): number {
  return Math.min(4096, Math.max(1, Math.floor(window / 8)))
}

export function recentAllowance(budget: number): number {
  return Math.min(24_000, Math.floor(budget * 0.12))
}

export function toolAllowance(budget: number): number {
  return Math.min(12_000, Math.floor(budget * 0.10))
}

export function fitPreview(text: string, limit: number, render: (excerpt: string) => string): string {
  return fitText(text, render, (candidate) => tokenEstimate(candidate) <= limit)
}

export function fitText(text: string, render: (excerpt: string) => string, fits: (candidate: string) => boolean): string {
  const full = render(text)
  if (fits(full)) return full
  const points = Array.from(text)
  let low = 0
  let high = points.length
  while (low < high) {
    const length = Math.ceil((low + high) / 2)
    if (fits(render(points.slice(0, length).join('')))) low = length
    else high = length - 1
  }
  return render(points.slice(0, low).join(''))
}

export function estimateRequest(messages: readonly ChatMessage[], options: ModelReplyOptions): number {
  const context = options.context
  return 32 + tokenEstimate(options.tools)
    + tokenEstimate(context ? context.prefix + '\n' + context.summary + '\n' + context.state : '')
    + tokenEstimate(context?.task?.instructions ?? '')
    + messages.reduce((total, message) => total + 8 + tokenEstimate(message.text)
      + (message.role === 'tool_calls' ? tokenEstimate(message.data) : 0), 0)
}
