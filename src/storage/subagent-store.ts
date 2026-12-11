import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ContextCheckpoint } from '../agent/context/history.ts'
import type { SubagentRecord, SubagentRun } from '../agent/subagents/types.ts'
import type { ChatMessage, MessageContent, SubagentResult, SubagentStatus } from '../shared/chat.ts'
import type { ForkSubagentNode } from '../shared/session-fork.ts'
import { transact } from './database.ts'

function decode<T>(value: unknown): T {
  return JSON.parse(value as string) as T
}

export class SubagentStore {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS subagents (
        id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        record TEXT NOT NULL, checkpoint TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS subagents_by_parent ON subagents(parent_id);
      CREATE TABLE IF NOT EXISTS subagent_messages (
        sequence INTEGER PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES subagents(id) ON DELETE CASCADE,
        message TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS subagent_messages_by_agent ON subagent_messages(agent_id, sequence);
      CREATE TABLE IF NOT EXISTS subagent_runs (
        sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
        agent_id TEXT NOT NULL REFERENCES subagents(id) ON DELETE CASCADE,
        user_message_id TEXT NOT NULL, background INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
        result TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS subagent_runs_by_agent ON subagent_runs(agent_id, sequence);
      CREATE UNIQUE INDEX IF NOT EXISTS subagent_active_run ON subagent_runs(agent_id)
        WHERE status IN ('queued', 'running');
      CREATE TABLE IF NOT EXISTS subagent_instructions (
        sequence INTEGER PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES subagents(id) ON DELETE CASCADE,
        prompt TEXT NOT NULL
      ) STRICT;
    `)
  }

  create(record: SubagentRecord, prompt: string, background: boolean): SubagentRun {
    return transact(this.#db, () => {
      this.#db.prepare('INSERT INTO subagents (id, parent_id, record) VALUES (?, ?, ?)')
        .run(record.id, record.parentId, JSON.stringify(record))
      return this.#begin(record.id, prompt, background)
    })
  }

  begin(agentId: string, prompt: string, background: boolean): SubagentRun {
    return transact(this.#db, () => this.#begin(agentId, prompt, background))
  }

  #begin(agentId: string, prompt: string, background: boolean): SubagentRun {
    const { id: userMessageId } = this.append(agentId, { role: 'user', text: prompt })
    const run: SubagentRun = { id: randomUUID(), agentId, background, status: 'queued', userMessageId }
    this.#db.prepare('INSERT INTO subagent_runs (id, agent_id, user_message_id, background, status) VALUES (?, ?, ?, ?, ?)')
      .run(run.id, agentId, userMessageId, Number(background), run.status)
    this.#db.prepare('DELETE FROM subagent_instructions WHERE agent_id = ?').run(agentId)
    return run
  }

  get(parentId: string, agentId: string): SubagentRecord | undefined {
    const row = this.#db.prepare('SELECT record FROM subagents WHERE id = ? AND parent_id = ?').get(agentId, parentId)
    return row && decode<SubagentRecord>(row.record)
  }

  metadata(parentId: string, agentId: string): Pick<SubagentRecord, 'type' | 'description' | 'callId'> | undefined {
    return this.#db.prepare(`SELECT json_extract(record, '$.type') AS type,
      json_extract(record, '$.description') AS description, json_extract(record, '$.callId') AS callId
      FROM subagents WHERE id = ? AND parent_id = ?`).get(agentId, parentId) as
      Pick<SubagentRecord, 'type' | 'description' | 'callId'> | undefined
  }

  messages(agentId: string): ChatMessage[] {
    const starts = new Set(this.#db.prepare('SELECT user_message_id FROM subagent_runs WHERE agent_id = ?')
      .all(agentId).map(({ user_message_id }) => user_message_id))
    return this.#db.prepare('SELECT message FROM subagent_messages WHERE agent_id = ? ORDER BY sequence')
      .all(agentId).map(({ message }) => {
        const entry = decode<ChatMessage>(message)
        return entry.role === 'user' && !starts.has(entry.id) ? { ...entry, steering: true } : entry
      })
  }

  message(agentId: string, messageId: string): ChatMessage | undefined {
    const row = this.#db.prepare("SELECT message FROM subagent_messages WHERE agent_id = ? AND json_extract(message, '$.id') = ?")
      .get(agentId, messageId)
    return row && decode<ChatMessage>(row.message)
  }

  messagePage(agentId: string, offset: number, limit: number): ChatMessage[] {
    return this.#db.prepare('SELECT message FROM subagent_messages WHERE agent_id = ? ORDER BY sequence LIMIT ? OFFSET ?')
      .all(agentId, limit, offset).map(({ message }) => decode<ChatMessage>(message))
  }

  append(agentId: string, content: MessageContent): ChatMessage {
    const message: ChatMessage = { ...content, id: randomUUID(), sessionId: agentId, createdAt: Date.now() }
    this.#db.prepare('INSERT INTO subagent_messages (agent_id, message) VALUES (?, ?)').run(agentId, JSON.stringify(message))
    return message
  }

  queueInstruction(agentId: string, prompt: string): void {
    this.#db.prepare('INSERT INTO subagent_instructions (agent_id, prompt) VALUES (?, ?)').run(agentId, prompt)
  }

  takeInstructions(agentId: string): ChatMessage[] {
    return transact(this.#db, () => {
      const rows = this.#db.prepare('SELECT prompt FROM subagent_instructions WHERE agent_id = ? ORDER BY sequence').all(agentId)
      const messages = rows.map(({ prompt }) => this.append(agentId, { role: 'user', text: prompt as string, steering: true }))
      this.#db.prepare('DELETE FROM subagent_instructions WHERE agent_id = ?').run(agentId)
      return messages
    })
  }

  checkpoint(agentId: string): ContextCheckpoint | null {
    const row = this.#db.prepare('SELECT checkpoint FROM subagents WHERE id = ?').get(agentId)
    return row?.checkpoint ? decode<ContextCheckpoint>(row.checkpoint) : null
  }

  saveCheckpoint(agentId: string, checkpoint: ContextCheckpoint): void {
    this.#db.prepare('UPDATE subagents SET checkpoint = ? WHERE id = ?').run(JSON.stringify(checkpoint), agentId)
  }

  latest(agentId: string, runId?: string): SubagentRun | undefined {
    const row = this.#db.prepare(`SELECT id, user_message_id AS userMessageId, background, status, result
      FROM subagent_runs WHERE agent_id = ? AND (? IS NULL OR id = ?) ORDER BY sequence DESC LIMIT 1`)
      .get(agentId, runId ?? null, runId ?? null)
    if (!row) return undefined
    const { background, result, ...run } = row
    return { ...run, agentId, background: !!background, ...(result && { result: decode<SubagentResult>(result) }) } as SubagentRun
  }

  runPage(agentId: string, offset: number, limit: number) {
    return this.#db.prepare(`SELECT id AS runId, user_message_id AS userMessageId, status,
      json_extract(result, '$.messageId') AS messageId
      FROM subagent_runs WHERE agent_id = ? ORDER BY sequence DESC LIMIT ? OFFSET ?`)
      .all(agentId, limit, offset)
  }

  start(runId: string): void {
    this.#db.prepare("UPDATE subagent_runs SET status = 'running' WHERE id = ? AND status = 'queued'").run(runId)
  }

  finish(runId: string, result: SubagentResult): void {
    transact(this.#db, () => {
      const saved = this.#db.prepare(`UPDATE subagent_runs SET status = ?, result = ?
        WHERE id = ? AND status IN ('queued', 'running')`).run(result.status, JSON.stringify(result), runId)
      if (saved.changes) this.#db.prepare('DELETE FROM subagent_instructions WHERE agent_id = ?').run(result.agentId)
    })
  }

  interruptUnfinished(): void {
    const interrupted = this.#db.prepare(`SELECT id, agent_id AS agentId, user_message_id AS userMessageId
      FROM subagent_runs WHERE status IN ('queued', 'running')`).all()
    for (const { id, agentId, userMessageId } of interrupted) {
      const messages = this.messages(agentId as string)
      const start = messages.findIndex(({ id }) => id === userMessageId)
      const partial = start < 0 ? undefined : messages.slice(start).findLast((message) =>
        (message.role === 'assistant' || message.role === 'tool_calls') && message.text.trim())
      this.finish(id as string, { agentId: agentId as string, status: 'failed', text: partial?.text ?? '',
        ...(partial && { messageId: partial.id }), error: '应用退出时任务尚未结束，可按 agentId 续跑。' })
    }
  }

  pendingEvents(parentId: string): { eventId: string; result: SubagentResult }[] {
    return this.#db.prepare(`SELECT r.id, r.result FROM subagent_runs r JOIN subagents a ON a.id = r.agent_id
      WHERE a.parent_id = ? AND r.background = 1 AND r.result IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = r.id) ORDER BY r.sequence`)
      .all(parentId).map(({ id, result }) => ({ eventId: id as string, result: decode<SubagentResult>(result) }))
  }

  listForkSubagents(parentId: string): ForkSubagentNode[] {
    const rows = this.#db.prepare(`
      SELECT a.id AS agentId,
        a.parent_id AS parentSessionId,
        json_extract(a.record, '$.description') AS description,
        json_extract(a.record, '$.fork.throughMessageId') AS throughMessageId,
        (SELECT r.status FROM subagent_runs r WHERE r.agent_id = a.id ORDER BY r.sequence DESC LIMIT 1) AS status,
        (SELECT COUNT(*) FROM subagent_messages m WHERE m.agent_id = a.id) AS messageCount
      FROM subagents a
      WHERE a.parent_id = ? AND json_extract(a.record, '$.fork') IS NOT NULL
      ORDER BY a.rowid ASC
    `).all(parentId) as Array<{
      agentId: string
      parentSessionId: string
      description: string | null
      throughMessageId: string | null
      status: SubagentStatus | null
      messageCount: number
    }>
    return rows.map((row) => ({
      agentId: row.agentId,
      parentSessionId: row.parentSessionId,
      description: row.description ?? 'Fork 子 Agent',
      status: row.status ?? 'completed',
      messageCount: Number(row.messageCount) || 0,
      ...(row.throughMessageId ? { throughMessageId: row.throughMessageId } : {}),
    }))
  }
}
