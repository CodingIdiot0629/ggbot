import type { LegacyChat } from '../../shared/chat.ts'

const keyPrefix = 'ggbot.default-chat:'

type SavedConversation = Omit<LegacyChat, 'id'>

function isMessage(value: unknown): value is LegacyChat['messages'][number] {
  return typeof value === 'object' && value !== null
    && 'role' in value && (value.role === 'user' || value.role === 'assistant')
    && 'text' in value && typeof value.text === 'string'
}

function isSavedConversation(value: unknown): value is SavedConversation {
  return typeof value === 'object' && value !== null
    && 'title' in value && typeof value.title === 'string' && !!value.title.trim()
    && 'messages' in value && Array.isArray(value.messages) && value.messages.length > 0
    && value.messages.every(isMessage)
    && 'updatedAt' in value && typeof value.updatedAt === 'number' && Number.isSafeInteger(value.updatedAt)
}

function readRecord(text: string | null): SavedConversation | undefined {
  if (text === null) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return isSavedConversation(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function loadDefaultChats(storage: Storage): { chats: LegacyChat[]; unreadable: boolean } {
  const chats: LegacyChat[] = []
  let unreadable = false
  for (const key of Object.keys(storage)) {
    if (!key.startsWith(keyPrefix)) continue

    const id = key.slice(keyPrefix.length)
    const record = readRecord(storage.getItem(key))
    if (record && id.trim() && id.length <= 1024) chats.push({ ...record, id })
    else unreadable = true
  }
  return { chats, unreadable }
}

export function clearImportedChats(storage: Storage, chats: readonly LegacyChat[]): void {
  for (const { id } of chats) storage.removeItem(keyPrefix + id)
}
