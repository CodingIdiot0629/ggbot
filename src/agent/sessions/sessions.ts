import { randomUUID } from 'node:crypto'
import type { ContextCheckpoint } from '../context/history.ts'
import type { SessionStore } from '../../storage/session-store.ts'
import type { ApprovalMode } from '../../shared/approval.ts'
import type { ArchitectEditorConfig } from '../../shared/architect-editor.ts'
import { defaultSessionTitle, type ChatMessage, type LegacyChat, type MessageContent, type SendMessageInput, type SessionConversation } from '../../shared/chat.ts'

function createMessage(sessionId: string, content: MessageContent, createdAt = Date.now()): ChatMessage {
  return { id: randomUUID(), sessionId, ...content, createdAt }
}

export class Sessions {
  readonly #store: SessionStore

  constructor(store: SessionStore) {
    this.#store = store
  }

  get subagents() {
    return this.#store.subagents
  }

  get reviewRoutes() {
    return this.#store.reviewRoutes
  }

  get arenas() {
    return this.#store.arenas
  }

  deliverSubagentEvents(id: string) {
    return this.#store.deliverSubagentEvents(id)
  }

  list() {
    return this.#store.list()
  }

  get(id: string) {
    return this.#store.get(id)
  }

  getMessage(id: string) {
    return this.#store.getMessage(id)
  }

  getMessageInSession(sessionId: string, id: string): ChatMessage | null {
    return this.#store.getMessage(id, sessionId)
  }

  messagesThrough(sessionId: string, messageId: string): ChatMessage[] {
    return this.#store.messagesThrough(sessionId, messageId)
  }

  getContext(id: string) {
    return this.#store.getContext(id)
  }

  saveContext(id: string, checkpoint: ContextCheckpoint) {
    this.#store.saveContext(id, checkpoint)
  }

  forkSession(sourceSessionId: string, fromMessageId: string) {
    return this.#store.forkSession(sourceSessionId, fromMessageId)
  }

  getForkTree(sessionId: string) {
    return this.#store.getForkTree(sessionId)
  }

  getModelRef(id: string) {
    return this.#store.getModelRef(id)
  }

  setModelRef(id: string, modelRef: string, reasoningEffort?: string): boolean {
    return this.#store.setModelRef(id, modelRef, reasoningEffort)
  }

  getApprovalMode(id: string): ApprovalMode | null | undefined {
    return this.#store.getApprovalMode(id)
  }

  setApprovalMode(id: string, mode: ApprovalMode): boolean {
    return this.#store.setApprovalMode(id, mode)
  }

  getReviewMode(id: string): boolean | undefined {
    return this.#store.getReviewMode(id)
  }

  setReviewMode(id: string, enabled: boolean): boolean {
    return this.#store.setReviewMode(id, enabled)
  }

  getArchitectEditorConfig(id: string): ArchitectEditorConfig | null | undefined {
    return this.#store.getArchitectEditorConfig(id)
  }

  setArchitectEditorConfig(id: string, config: ArchitectEditorConfig | null): boolean {
    return this.#store.setArchitectEditorConfig(id, config)
  }

  setGeneratedTitle(id: string, title: string): boolean {
    return this.#store.renameSession(id, title, defaultSessionTitle)
  }

  importLegacy(chats: readonly LegacyChat[]): void {
    for (const { id, title, updatedAt, messages } of chats) {
      const records = messages.map(({ role, text }) => createMessage(id, { role, text }, updatedAt))
      this.#store.create({ id, title, projectPath: null, updatedAt, modelRef: null }, records, true)
    }
  }

  recordUser({
    sessionId, newSessionTitle, projectPath, projectId, workspacePath, skillIds, mcpServiceIds, modelRef = null, reasoningEffort, approvalMode, reviewMode, architectEditor, text,
  }: SendMessageInput): SessionConversation | null {
    if (sessionId !== null) {
      const session = this.get(sessionId)
      return session && this.record(session, { role: 'user', text }, modelRef)
    }

    const id = randomUUID()
    const message = createMessage(id, { role: 'user', text })
    const title = newSessionTitle?.trim() || defaultSessionTitle
    const created = this.#store.create({
      id, title, projectPath, projectId, workspacePath, updatedAt: message.createdAt, modelRef,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(approvalMode === undefined ? {} : { approvalMode }),
      ...(reviewMode ? { reviewMode: true } : {}),
      ...(architectEditor ? { architectEditor } : {}),
    }, [message], false, skillIds, mcpServiceIds)
    if (!created) throw new Error('Session ID already exists')
    const session = this.#store.getSummary(id)
    if (!session) throw new Error('Session not found')
    return { ...session, messages: [message] }
  }

  createEmptySession(input: {
    title?: string
    projectId?: string | null
    workspacePath?: string | null
    modelRef?: string | null
    reasoningEffort?: string
    approvalMode?: ApprovalMode
    reviewMode?: boolean
    architectEditor?: ArchitectEditorConfig
  }): SessionConversation {
    const id = randomUUID()
    const now = Date.now()
    const title = input.title?.trim() || defaultSessionTitle
    const created = this.#store.create({
      id,
      title,
      projectPath: null,
      projectId: input.projectId ?? null,
      workspacePath: input.workspacePath ?? null,
      updatedAt: now,
      modelRef: input.modelRef ?? null,
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      ...(input.approvalMode === undefined ? {} : { approvalMode: input.approvalMode }),
      ...(input.reviewMode ? { reviewMode: true } : {}),
      ...(input.architectEditor ? { architectEditor: input.architectEditor } : {}),
    }, [])
    if (!created) throw new Error('Session ID already exists')
    const session = this.#store.getSummary(id)
    if (!session) throw new Error('Session not found')
    return { ...session, messages: [] }
  }

  recordAssistant(session: SessionConversation, text: string): SessionConversation {
    return this.record(session, { role: 'assistant', text })
  }

  record(session: SessionConversation, content: MessageContent, modelRef: string | null = null): SessionConversation {
    const message = createMessage(session.id, content)
    const savedModelRef = this.#store.append(message, modelRef)
    return { ...session, updatedAt: message.createdAt, modelRef: savedModelRef, messages: [...session.messages, message] }
  }
}
