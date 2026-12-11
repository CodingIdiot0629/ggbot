import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ContextCheckpoint } from '../agent/context/history.ts'
import { defaultApprovalMode, isApprovalMode, type ApprovalMode, type ApprovalSettings } from '../shared/approval.ts'
import { normalizeArchitectEditorConfig, type ArchitectEditorConfig } from '../shared/architect-editor.ts'
import { defaultSessionTitle, sessionTitleLimit, type ChatMessage, type ProjectRecord, type SessionConversation, type SessionSummary, type SessionTag } from '../shared/chat.ts'
import type { SessionForkNode, SessionForkTree } from '../shared/session-fork.ts'
import type { LibrarySkill, OnlineSkillOrigin, SessionSkillSettings, SessionSkills } from '../shared/skills.ts'
import { ArenaStore } from './arena-store.ts'
import { transact } from './database.ts'
import { createMcpTables } from './mcp-store.ts'
import type { McpAssociations } from '../shared/mcp.ts'
import { ReviewRouteStore } from './review-route-store.ts'
import { SubagentStore } from './subagent-store.ts'

const sessionQuery = `SELECT s.id, s.title, p.path AS projectPath, s.project_id AS projectId,
  COALESCE(s.workspace_path, p.path) AS workspacePath,
  s.updated_at AS updatedAt, s.model_ref AS modelRef, s.reasoning_effort AS reasoningEffort,
  s.approval_mode AS approvalMode, s.review_mode AS reviewMode, s.architect_editor AS architectEditor,
  s.parent_session_id AS parentSessionId, s.fork_from_message_id AS forkFromMessageId
  FROM sessions s LEFT JOIN projects p ON p.id = s.project_id`
const messageFields = 'id, session_id AS sessionId, role, text, created_at AS createdAt, data'
const messagesTable = `CREATE TABLE IF NOT EXISTS messages (
  sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool_calls', 'tool', 'turn_cancelled', 'agent_event')),
  text TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT
) STRICT;`
const messagesIndex = 'CREATE INDEX IF NOT EXISTS messages_by_session ON messages(session_id, sequence);'
const sessionTagsTable = `CREATE TABLE IF NOT EXISTS session_tags (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  PRIMARY KEY (session_id, description)
) STRICT;`

function readMessage({ data, ...message }: Record<string, unknown>): ChatMessage {
  if (typeof data !== 'string') return message as unknown as ChatMessage
  const parsed: unknown = JSON.parse(data)
  if (message.role === 'assistant' && parsed && typeof parsed === 'object' && 'collaboration' in parsed) {
    return { ...message, collaboration: (parsed as { collaboration: unknown }).collaboration } as unknown as ChatMessage
  }
  return { ...message, data: parsed } as unknown as ChatMessage
}

function parseArchitectEditor(raw: unknown): ArchitectEditorConfig | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    return normalizeArchitectEditorConfig(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function readSession(row: Record<string, unknown>): SessionSummary {
  const { reasoningEffort, approvalMode, reviewMode, architectEditor, parentSessionId, forkFromMessageId, ...session } = row
  const parsedArchitectEditor = parseArchitectEditor(architectEditor)
  return {
    ...session,
    ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
    ...(isApprovalMode(approvalMode) ? { approvalMode } : {}),
    ...(reviewMode === 1 || reviewMode === true ? { reviewMode: true } : {}),
    ...(parsedArchitectEditor ? { architectEditor: parsedArchitectEditor } : {}),
    ...(typeof parentSessionId === 'string' ? { parentSessionId } : {}),
    ...(typeof forkFromMessageId === 'string' ? { forkFromMessageId } : {}),
  } as SessionSummary
}

function readProject(row: Record<string, unknown>): ProjectRecord {
  return { id: row.id as string, name: row.name as string, path: row.path as string }
}

function readLibrarySkill({ id, name, description, tag, provider, owner, slug, version, revision }: Record<string, unknown>): LibrarySkill {
  return {
    id: id as string, name: name as string, description: description as string, tag: tag as string,
    ...((provider === 'clawhub' || provider === 'skillhub') && { origin: {
      provider, owner: owner as string, slug: slug as string, version: version as string | null, revision: revision as string,
    } }),
  }
}

const libraryQuery = `SELECT s.id, s.name, s.description, s.tag, o.provider, o.owner, o.slug, o.version, o.revision
  FROM library_skills s LEFT JOIN library_skill_origins o ON o.skill_id = s.id`

export class SessionStore {
  readonly #db: DatabaseSync
  readonly subagents: SubagentStore
  readonly reviewRoutes: ReviewRouteStore
  readonly arenas: ArenaStore

  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec([
      'CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, recovered INTEGER NOT NULL DEFAULT 0) STRICT;',
      'CREATE TABLE IF NOT EXISTS sessions (',
      '  id TEXT PRIMARY KEY, title TEXT NOT NULL, project_path TEXT, updated_at INTEGER NOT NULL, model_ref TEXT',
      ') STRICT;',
      messagesTable,
      messagesIndex,
      'CREATE TABLE IF NOT EXISTS session_context (session_id TEXT PRIMARY KEY REFERENCES sessions(id), checkpoint TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS legacy_chat_imports (id TEXT PRIMARY KEY) STRICT;',
      'CREATE TABLE IF NOT EXISTS legacy_project_imports (path TEXT PRIMARY KEY) STRICT;',
    ].join('\n'))
    createMcpTables(db)
    this.#migrateModelSelection()
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'reasoning_effort'").get()) {
      db.exec('ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'project_id'").get()) {
      transact(db, () => {
        db.exec('ALTER TABLE sessions ADD COLUMN project_id TEXT REFERENCES projects(id)')
        for (const { project_path } of db.prepare('SELECT DISTINCT project_path FROM sessions WHERE project_path IS NOT NULL').all()) {
          const path = project_path as string
          const id = this.#recoverProject(path)
          db.prepare('UPDATE sessions SET project_id = ? WHERE project_path = ?').run(id, path)
        }
      })
    }
    db.exec('CREATE INDEX IF NOT EXISTS sessions_by_project ON sessions(project_id)')
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'workspace_path'").get()) {
      db.exec('ALTER TABLE sessions ADD COLUMN workspace_path TEXT')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'approval_mode'").get()) {
      db.exec("ALTER TABLE sessions ADD COLUMN approval_mode TEXT CHECK (approval_mode IN ('full_access', 'ai_guard', 'human_in_loop'))")
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'review_mode'").get()) {
      db.exec('ALTER TABLE sessions ADD COLUMN review_mode INTEGER NOT NULL DEFAULT 0')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'architect_editor'").get()) {
      db.exec('ALTER TABLE sessions ADD COLUMN architect_editor TEXT')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'parent_session_id'").get()) {
      db.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'fork_from_message_id'").get()) {
      db.exec('ALTER TABLE sessions ADD COLUMN fork_from_message_id TEXT')
    }
    db.exec('CREATE INDEX IF NOT EXISTS sessions_by_parent ON sessions(parent_session_id)')
    db.exec('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;')
    db.exec(`
      CREATE TABLE IF NOT EXISTS library_skills (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, tag TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS library_skill_origins (
        skill_id TEXT PRIMARY KEY REFERENCES library_skills(id) ON DELETE CASCADE,
        provider TEXT NOT NULL, owner TEXT NOT NULL, slug TEXT NOT NULL, version TEXT, revision TEXT NOT NULL,
        UNIQUE (provider, owner, slug, revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS project_skills (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL REFERENCES library_skills(id) ON DELETE CASCADE,
        PRIMARY KEY (project_id, skill_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS session_skills (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL REFERENCES library_skills(id) ON DELETE CASCADE,
        PRIMARY KEY (session_id, skill_id)
      ) STRICT;
    `)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'data'").get()) {
      transact(db, () => {
        db.exec('ALTER TABLE messages RENAME TO legacy_messages;')
        db.exec(messagesTable)
        db.exec(`INSERT INTO messages (sequence, id, session_id, role, text, created_at)
          SELECT sequence, id, session_id, role, text, created_at FROM legacy_messages;
          DROP TABLE legacy_messages;`)
        db.exec(messagesIndex)
      })
    }
    db.exec(sessionTagsTable)
    const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'messages'").get()?.sql as string
    if (!schema.includes("'agent_event'")) {
      transact(db, () => {
        db.exec('ALTER TABLE session_tags RENAME TO legacy_session_tags; ALTER TABLE messages RENAME TO legacy_messages;')
        db.exec(messagesTable)
        db.exec(sessionTagsTable)
        db.exec(`INSERT INTO messages (sequence, id, session_id, role, text, created_at, data)
          SELECT sequence, id, session_id, role, text, created_at, data FROM legacy_messages;
          INSERT INTO session_tags SELECT * FROM legacy_session_tags;
          DROP TABLE legacy_session_tags;
          DROP TABLE legacy_messages;`)
        db.exec(messagesIndex)
      })
    }
    db.exec('CREATE INDEX IF NOT EXISTS session_tags_by_message ON session_tags(message_id);')
    this.subagents = new SubagentStore(db)
    this.reviewRoutes = new ReviewRouteStore(db)
    this.arenas = new ArenaStore(db)
  }

  deliverSubagentEvents(sessionId: string): ChatMessage[] {
    return transact(this.#db, () => {
      const messages: ChatMessage[] = this.subagents.pendingEvents(sessionId).map(({ eventId, result }) => {
        const { agentId, status, text, error, messageId, mcpIssues } = result
        const points = Array.from(text)
        return {
          id: eventId, sessionId, role: 'agent_event', createdAt: Date.now(), data: { agentId, eventId, status },
          text: JSON.stringify({
            eventId, runId: eventId, agentId, status, text: points.slice(0, 1600).join(''), ...(messageId && { messageId }),
            ...(points.length > 1600 && { truncated: true }), ...(error && { error }),
            ...(mcpIssues?.length && { mcpIssues }),
          }),
        }
      })
      for (const message of messages) this.#insertMessage(message)
      if (messages.length) this.#db.prepare('UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?')
        .run(messages.at(-1)!.createdAt, sessionId)
      return messages
    })
  }

  getContext(id: string): ContextCheckpoint | null {
    const row = this.#db.prepare('SELECT checkpoint FROM session_context WHERE session_id = ?').get(id)
    return row ? JSON.parse(row.checkpoint as string) : null
  }

  saveContext(id: string, checkpoint: ContextCheckpoint): void {
    this.#db.prepare(`INSERT INTO session_context (session_id, checkpoint) VALUES (?, ?)
      ON CONFLICT (session_id) DO UPDATE SET checkpoint = excluded.checkpoint`).run(id, JSON.stringify(checkpoint))
  }

  getModelRef(id: string): string | null | undefined {
    const session = this.#db.prepare('SELECT model_ref AS modelRef FROM sessions WHERE id = ?').get(id)
    return session?.modelRef as string | null | undefined
  }

  setModelRef(id: string, modelRef: string, reasoningEffort?: string): boolean {
    return this.#db.prepare('UPDATE sessions SET model_ref = ?, reasoning_effort = ? WHERE id = ?')
      .run(modelRef, reasoningEffort ?? null, id).changes !== 0
  }

  getApprovalMode(id: string): ApprovalMode | null | undefined {
    const session = this.#db.prepare('SELECT approval_mode AS approvalMode FROM sessions WHERE id = ?').get(id)
    if (!session) return undefined
    return isApprovalMode(session.approvalMode) ? session.approvalMode : null
  }

  setApprovalMode(id: string, mode: ApprovalMode): boolean {
    return this.#db.prepare('UPDATE sessions SET approval_mode = ? WHERE id = ?')
      .run(mode, id).changes !== 0
  }

  getReviewMode(id: string): boolean | undefined {
    const session = this.#db.prepare('SELECT review_mode AS reviewMode FROM sessions WHERE id = ?').get(id)
    if (!session) return undefined
    return Number(session.reviewMode) === 1
  }

  setReviewMode(id: string, enabled: boolean): boolean {
    return this.#db.prepare('UPDATE sessions SET review_mode = ? WHERE id = ?')
      .run(enabled ? 1 : 0, id).changes !== 0
  }

  getArchitectEditorConfig(id: string): ArchitectEditorConfig | null | undefined {
    const session = this.#db.prepare('SELECT architect_editor AS architectEditor FROM sessions WHERE id = ?').get(id)
    if (!session) return undefined
    return parseArchitectEditor(session.architectEditor) ?? null
  }

  setArchitectEditorConfig(id: string, config: ArchitectEditorConfig | null): boolean {
    const serialized = config ? JSON.stringify(config) : null
    return this.#db.prepare('UPDATE sessions SET architect_editor = ? WHERE id = ?')
      .run(serialized, id).changes !== 0
  }

  getApprovalSettings(): ApprovalSettings {
    const modeRow = this.#db.prepare("SELECT value FROM app_settings WHERE key = 'approval_default_mode'").get()
    const reviewerRow = this.#db.prepare("SELECT value FROM app_settings WHERE key = 'approval_reviewer_model_ref'").get()
    return {
      defaultMode: isApprovalMode(modeRow?.value) ? modeRow.value : defaultApprovalMode,
      reviewerModelRef: typeof reviewerRow?.value === 'string' && reviewerRow.value.trim() ? reviewerRow.value : null,
    }
  }

  saveApprovalSettings({ defaultMode, reviewerModelRef }: ApprovalSettings): ApprovalSettings {
    return transact(this.#db, () => {
      this.#db.prepare(`INSERT INTO app_settings (key, value) VALUES ('approval_default_mode', ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(defaultMode)
      if (reviewerModelRef && reviewerModelRef.trim()) {
        this.#db.prepare(`INSERT INTO app_settings (key, value) VALUES ('approval_reviewer_model_ref', ?)
          ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(reviewerModelRef.trim())
      } else {
        this.#db.prepare("DELETE FROM app_settings WHERE key = 'approval_reviewer_model_ref'").run()
      }
      return this.getApprovalSettings()
    })
  }

  renameSession(id: string, title: string, expectedTitle?: string): boolean {
    return this.#db.prepare('UPDATE sessions SET title = ? WHERE id = ? AND title = COALESCE(?, title)')
      .run(title, id, expectedTitle ?? null).changes !== 0
  }

  list(): SessionSummary[] {
    return this.#db.prepare(
      sessionQuery + ' ORDER BY s.updated_at DESC, s.id',
    ).all().map(readSession)
  }

  getSummary(id: string): SessionSummary | null {
    const session = this.#db.prepare(
      sessionQuery + ' WHERE s.id = ?',
    ).get(id)
    return session ? readSession(session) : null
  }

  get(id: string): SessionConversation | null {
    const session = this.getSummary(id)
    if (!session) return null
    const messages = this.#db.prepare(
      'SELECT ' + messageFields + ' FROM messages WHERE session_id = ? ORDER BY sequence',
    ).all(id).map(readMessage)
    return { ...session, messages }
  }

  getMessage(id: string, sessionId?: string): ChatMessage | null {
    const query = 'SELECT ' + messageFields + ' FROM messages WHERE id = ?'
    const message = sessionId === undefined
      ? this.#db.prepare(query).get(id)
      : this.#db.prepare(query + ' AND session_id = ?').get(id, sessionId)
    return message ? readMessage(message) : null
  }

  messagesThrough(sessionId: string, messageId: string): ChatMessage[] {
    return this.#db.prepare('SELECT ' + messageFields + ` FROM messages WHERE session_id = ?
      AND sequence <= (SELECT sequence FROM messages WHERE id = ? AND session_id = ?) ORDER BY sequence`)
      .all(sessionId, messageId, sessionId).map(readMessage)
  }

  listSessionTags(sessionId: string): SessionTag[] {
    return this.#db.prepare('SELECT description, message_id AS messageId FROM session_tags WHERE session_id = ? ORDER BY rowid')
      .all(sessionId).map(({ description, messageId }) => ({ description: description as string, messageId: messageId as string }))
  }

  addSessionTag(sessionId: string, { description, messageId }: SessionTag): 'added' | 'duplicate' | 'missing' {
    const inserted = this.#db.prepare(`INSERT INTO session_tags (session_id, description, message_id)
      SELECT session_id, ?, id FROM messages WHERE session_id = ? AND id = ?
      ON CONFLICT (session_id, description) DO NOTHING`).run(description, sessionId, messageId)
    if (inserted.changes) return 'added'
    return this.#db.prepare('SELECT 1 FROM messages WHERE session_id = ? AND id = ?').get(sessionId, messageId)
      ? 'duplicate' : 'missing'
  }

  deleteSessionTag(sessionId: string, description: string): void {
    this.#db.prepare('DELETE FROM session_tags WHERE session_id = ? AND description = ?')
      .run(sessionId, description)
  }

  create(session: SessionSummary, messages: readonly ChatMessage[], legacy = false, skillIds: readonly string[] = [], mcpServiceIds: readonly string[] = []): boolean {
    return transact(this.#db, () => {
      const { id, title, updatedAt, modelRef, reasoningEffort, approvalMode, reviewMode, architectEditor } = session
      if (legacy && !this.#db.prepare('INSERT INTO legacy_chat_imports VALUES (?) ON CONFLICT DO NOTHING').run(id).changes) {
        return false
      }
      const projectId = session.projectId ?? (session.projectPath !== null ? this.#recoverProject(session.projectPath) : null)
      const inserted = this.#db.prepare([
        'INSERT INTO sessions (id, title, project_id, updated_at, model_ref, reasoning_effort, workspace_path, approval_mode, review_mode, architect_editor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        'ON CONFLICT (id) DO NOTHING',
      ].join(' ')).run(id, title, projectId, updatedAt, modelRef, reasoningEffort ?? null, session.workspacePath ?? null, approvalMode ?? null, reviewMode ? 1 : 0, architectEditor ? JSON.stringify(architectEditor) : null)
      if (inserted.changes === 0) return false

      for (const message of messages) this.#insertMessage(message)
      this.#replaceAssociations('session', 'skills', id, skillIds)
      this.#replaceAssociations('session', 'mcp', id, mcpServiceIds)
      return true
    })
  }

  listProjects(): ProjectRecord[] {
    return this.#db.prepare('SELECT id, name, path FROM projects ORDER BY rowid DESC').all().map(readProject)
  }

  importProjects(projects: readonly Pick<ProjectRecord, 'name' | 'path'>[]): void {
    transact(this.#db, () => {
      for (const { name, path } of projects) {
        if (!this.#db.prepare('INSERT INTO legacy_project_imports VALUES (?) ON CONFLICT DO NOTHING').run(path).changes) continue
        this.#db.prepare(`INSERT INTO projects (id, name, path) VALUES (?, ?, ?)
          ON CONFLICT(path) DO UPDATE SET name = excluded.name, recovered = 0 WHERE projects.recovered = 1`)
          .run(randomUUID(), name, path)
      }
    })
  }

  saveProject(id: string | null, name: string, path: string, skillIds?: readonly string[]): ProjectRecord {
    return transact(this.#db, () => {
      const existing = this.#db.prepare('SELECT id, name, path FROM projects WHERE path = ?').get(path)
      if (existing && id === null) return readProject(existing)
      if (existing && existing.id !== id) throw new Error('Project folder already in use')
      const row = id === null
        ? this.#db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?) RETURNING id, name, path').get(randomUUID(), name, path)
        : this.#db.prepare('UPDATE projects SET name = ?, path = ?, recovered = 0 WHERE id = ? RETURNING id, name, path').get(name, path, id)
      if (!row) throw new Error('Project not found')
      if (skillIds !== undefined) this.#replaceAssociations('project', 'skills', row.id as string, skillIds)
      return readProject(row)
    })
  }

  listLibrarySkills(): LibrarySkill[] {
    return this.#db.prepare(libraryQuery + ' ORDER BY s.name COLLATE NOCASE, s.id').all()
      .map(readLibrarySkill)
  }

  findLibrarySkillByOrigin({ provider, owner, slug, revision }: OnlineSkillOrigin): LibrarySkill | null {
    const row = this.#db.prepare(libraryQuery + ' WHERE o.provider = ? AND o.owner = ? AND o.slug = ? AND o.revision = ?')
      .get(provider, owner, slug, revision)
    return row ? readLibrarySkill(row) : null
  }

  insertLibrarySkill({ id, name, description, tag, origin }: LibrarySkill): void {
    transact(this.#db, () => {
      this.#db.prepare('INSERT INTO library_skills VALUES (?, ?, ?, ?)').run(id, name, description, tag)
      if (origin) {
        this.#db.prepare('INSERT INTO library_skill_origins VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, origin.provider, origin.owner, origin.slug, origin.version, origin.revision)
      }
    })
  }

  updateLibrarySkill(id: string, name: string, tag: string): boolean {
    return this.#db.prepare('UPDATE library_skills SET name = ?, tag = ? WHERE id = ?').run(name, tag, id).changes !== 0
  }

  listProjectSkillIds(id: string): string[] {
    return this.#listAssociationIds('project', 'skills', id)
  }

  listTurnLibrarySkills(sessionId: string): LibrarySkill[] {
    return this.#db.prepare(`
      SELECT id, name, description, tag FROM library_skills WHERE id IN (
        SELECT skill_id FROM session_skills WHERE session_id = ?
        UNION
        SELECT skill_id FROM project_skills JOIN sessions ON sessions.project_id = project_skills.project_id
        WHERE sessions.id = ?
      ) ORDER BY name COLLATE NOCASE, id
    `).all(sessionId, sessionId)
      .map(readLibrarySkill)
  }

  getSessionSkills(id: string): SessionSkillSettings | null {
    const row = this.#db.prepare('SELECT workspace_path, project_id FROM sessions WHERE id = ?').get(id)
    if (!row) return null
    const skillIds = this.#listAssociationIds('session', 'skills', id)
    return {
      workspacePath: row.workspace_path as string | null,
      skillIds,
      inheritedSkillIds: typeof row.project_id === 'string' ? this.listProjectSkillIds(row.project_id) : [],
    }
  }

  saveSessionSkills(id: string, { workspacePath, skillIds }: SessionSkills): boolean {
    return transact(this.#db, () => {
      if (!this.#db.prepare('UPDATE sessions SET workspace_path = ? WHERE id = ?').run(workspacePath, id).changes) return false
      this.#replaceAssociations('session', 'skills', id, skillIds)
      return true
    })
  }

  getMcpAssociations(scope: 'project' | 'session', id: string): McpAssociations | null {
    const row = this.#db.prepare(scope === 'project' ? 'SELECT id FROM projects WHERE id = ?'
      : 'SELECT project_id FROM sessions WHERE id = ?').get(id)
    if (!row) return null
    return {
      serviceIds: this.#listAssociationIds(scope, 'mcp', id),
      inheritedServiceIds: typeof row.project_id === 'string'
        ? this.#listAssociationIds('project', 'mcp', row.project_id) : [],
    }
  }

  saveMcpAssociations(scope: 'project' | 'session', id: string, serviceIds: readonly string[]): boolean {
    return transact(this.#db, () => {
      if (!this.getMcpAssociations(scope, id)) return false
      this.#replaceAssociations(scope, 'mcp', id, serviceIds)
      return true
    })
  }

  #listAssociationIds(scope: 'project' | 'session', kind: 'skills' | 'mcp', id: string): string[] {
    const column = kind === 'skills' ? 'skill_id' : 'service_id'
    return this.#db.prepare(`SELECT ${column} AS id FROM ${scope}_${kind} WHERE ${scope}_id = ?`)
      .all(id).map((row) => row.id as string)
  }

  #replaceAssociations(
    scope: 'project' | 'session', kind: 'skills' | 'mcp', id: string, resourceIds: readonly string[],
  ): void {
    const table = scope + '_' + kind
    this.#db.prepare(`DELETE FROM ${table} WHERE ${scope}_id = ?`).run(id)
    const insert = this.#db.prepare(`INSERT INTO ${table} VALUES (?, ?) ON CONFLICT DO NOTHING`)
    for (const resourceId of resourceIds) insert.run(id, resourceId)
  }

  deleteProject(id: string): boolean {
    return transact(this.#db, () => {
      this.#db.prepare(`INSERT INTO legacy_project_imports SELECT path FROM projects WHERE id = ?
        ON CONFLICT DO NOTHING`).run(id)
      this.#db.prepare('UPDATE sessions SET project_id = NULL, project_path = NULL WHERE project_id = ?').run(id)
      return this.#db.prepare('DELETE FROM projects WHERE id = ?').run(id).changes !== 0
    })
  }

  forkSession(sourceSessionId: string, fromMessageId: string): SessionConversation | null {
    return transact(this.#db, () => {
      const source = this.get(sourceSessionId)
      if (!source) return null
      const targetIndex = source.messages.findIndex((msg) => msg.id === fromMessageId)
      if (targetIndex < 0) return null

      let sliceEnd = targetIndex
      const targetMsg = source.messages[targetIndex]
      if (targetMsg.role === 'tool_calls') {
        const expected = targetMsg.data.calls
        let matched = 0
        while (matched < expected.length) {
          const next = source.messages[sliceEnd + 1]
          if (next?.role === 'tool' && next.data.callId === expected[matched].id) {
            sliceEnd++
            matched++
          } else {
            break
          }
        }
      } else if (targetMsg.role === 'tool') {
        let owner = targetIndex - 1
        while (owner >= 0 && source.messages[owner].role === 'tool') owner--
        const batch = owner >= 0 ? source.messages[owner] : undefined
        if (batch?.role === 'tool_calls') {
          let end = owner
          for (const call of batch.data.calls) {
            const next = source.messages[end + 1]
            if (next?.role === 'tool' && next.data.callId === call.id) end++
            else break
          }
          sliceEnd = Math.max(sliceEnd, end)
        }
      }

      const rawPrefix = source.messages.slice(0, sliceEnd + 1)
      const prefixMessages: ChatMessage[] = []
      for (let i = 0; i < rawPrefix.length; i++) {
        const msg = rawPrefix[i]
        if (msg.role === 'tool_calls') {
          const calls = msg.data.calls
          const results = rawPrefix.slice(i + 1, i + 1 + calls.length)
          if (results.length === calls.length && results.every((r, idx) => r.role === 'tool' && r.data.callId === calls[idx].id)) {
            prefixMessages.push(msg, ...results)
            i += calls.length
          } else {
            while (i + 1 < rawPrefix.length && rawPrefix[i + 1].role === 'tool') i++
          }
          continue
        }
        if (msg.role === 'tool') continue
        prefixMessages.push(msg)
      }

      const rawRow = this.#db.prepare(`
        SELECT project_id, workspace_path, model_ref, reasoning_effort, approval_mode, review_mode, architect_editor
        FROM sessions WHERE id = ?
      `).get(sourceSessionId) as {
        project_id: string | null
        workspace_path: string | null
        model_ref: string | null
        reasoning_effort: string | null
        approval_mode: string | null
        review_mode: number
        architect_editor: string | null
      } | undefined
      if (!rawRow) return null

      const existingChildren = this.#db.prepare('SELECT title FROM sessions WHERE parent_session_id = ?')
        .all(sourceSessionId) as Array<{ title: string }>
      const usedTitles = new Set(existingChildren.map((row) => row.title))
      const baseTitle = source.title.trim() || defaultSessionTitle
      const formatTitle = (index: number) => {
        const suffix = ` · 分支 ${index}`
        const maxBase = Math.max(1, sessionTitleLimit - Array.from(suffix).length)
        return Array.from(baseTitle).slice(0, maxBase).join('') + suffix
      }
      let branchNumber = existingChildren.length + 1
      while (usedTitles.has(formatTitle(branchNumber))) branchNumber++
      const title = formatTitle(branchNumber)

      const forkId = randomUUID()
      const now = Date.now()
      this.#db.prepare(`
        INSERT INTO sessions (
          id, title, project_id, updated_at, model_ref, reasoning_effort, workspace_path,
          approval_mode, review_mode, architect_editor, parent_session_id, fork_from_message_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        forkId,
        title,
        rawRow.project_id,
        now,
        rawRow.model_ref,
        rawRow.reasoning_effort,
        rawRow.workspace_path,
        rawRow.approval_mode,
        rawRow.review_mode,
        rawRow.architect_editor,
        sourceSessionId,
        fromMessageId,
      )

      const idMap = new Map<string, string>()
      for (const msg of prefixMessages) idMap.set(msg.id, randomUUID())

      for (const msg of prefixMessages) {
        const newId = idMap.get(msg.id)!
        const copied: ChatMessage = msg.role === 'turn_cancelled'
          ? { ...msg, id: newId, sessionId: forkId, data: { userMessageId: idMap.get(msg.data.userMessageId) ?? msg.data.userMessageId } }
          : { ...msg, id: newId, sessionId: forkId }
        this.#insertMessage(copied)
      }

      const skillIds = this.#listAssociationIds('session', 'skills', sourceSessionId)
      const mcpIds = this.#listAssociationIds('session', 'mcp', sourceSessionId)
      this.#replaceAssociations('session', 'skills', forkId, skillIds)
      this.#replaceAssociations('session', 'mcp', forkId, mcpIds)

      const sourceCheckpoint = this.getContext(sourceSessionId)
      if (sourceCheckpoint) {
        const keptSummaries = sourceCheckpoint.summaries
          .filter((summary) => idMap.has(summary.firstId) && idMap.has(summary.lastId))
          .map((summary) => ({
            firstId: idMap.get(summary.firstId)!,
            lastId: idMap.get(summary.lastId)!,
            text: summary.text,
            sourceIds: summary.sourceIds.map((id) => idMap.get(id)).filter((id): id is string => id !== undefined),
          }))
        const keepState = typeof sourceCheckpoint.stateThroughId === 'string' && idMap.has(sourceCheckpoint.stateThroughId)
        const keptState = keepState
          ? sourceCheckpoint.state.map((item) => ({
            ...item,
            sourceIds: item.sourceIds.map((id) => idMap.get(id)).filter((id): id is string => id !== undefined),
          }))
          : []
        const keptFolded = sourceCheckpoint.folded
          .map((id) => idMap.get(id))
          .filter((id): id is string => id !== undefined)
        const keptFiltered = sourceCheckpoint.filtered
          .map((id) => idMap.get(id))
          .filter((id): id is string => id !== undefined)
        if (keptSummaries.length > 0 || keptState.length > 0 || keptFolded.length > 0 || keptFiltered.length > 0) {
          this.saveContext(forkId, {
            summaries: keptSummaries,
            state: keptState,
            folded: keptFolded,
            filtered: keptFiltered,
            compressions: keptSummaries.length,
            protectedTurns: 0,
            protectedTokens: 0,
            ...(keepState && sourceCheckpoint.stateThroughId ? { stateThroughId: idMap.get(sourceCheckpoint.stateThroughId) } : {}),
          })
        }
      }

      return this.get(forkId)
    })
  }

  getForkTree(sessionId: string): SessionForkTree | null {
    const start = this.#db.prepare('SELECT id, parent_session_id AS parentSessionId FROM sessions WHERE id = ?')
      .get(sessionId) as { id: string; parentSessionId: string | null } | undefined
    if (!start) return null

    let rootId = start.id
    let currentParent = start.parentSessionId
    const seenUp = new Set<string>([rootId])
    while (currentParent && !seenUp.has(currentParent)) {
      const parent = this.#db.prepare('SELECT id, parent_session_id AS parentSessionId FROM sessions WHERE id = ?')
        .get(currentParent) as { id: string; parentSessionId: string | null } | undefined
      if (!parent) break
      seenUp.add(parent.id)
      rootId = parent.id
      currentParent = parent.parentSessionId
    }

    interface TreeRow {
      id: string
      title: string
      parentSessionId: string | null
      forkFromMessageId: string | null
      updatedAt: number
      modelRef: string | null
      messageCount: number
    }

    const fetchNode = (id: string): TreeRow | undefined => this.#db.prepare(`
      SELECT s.id, s.title, s.parent_session_id AS parentSessionId,
        s.fork_from_message_id AS forkFromMessageId, s.updated_at AS updatedAt, s.model_ref AS modelRef,
        (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id AND m.role IN ('user', 'assistant')) AS messageCount
      FROM sessions s WHERE s.id = ?
    `).get(id) as TreeRow | undefined

    const fetchChildren = (parentId: string): TreeRow[] => this.#db.prepare(`
      SELECT s.id, s.title, s.parent_session_id AS parentSessionId,
        s.fork_from_message_id AS forkFromMessageId, s.updated_at AS updatedAt, s.model_ref AS modelRef,
        (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id AND m.role IN ('user', 'assistant')) AS messageCount
      FROM sessions s WHERE s.parent_session_id = ?
      ORDER BY s.rowid ASC
    `).all(parentId) as unknown as TreeRow[]

    const formatPreview = (messageId: string | null): string | null => {
      if (!messageId) return null
      const row = this.#db.prepare('SELECT role, text FROM messages WHERE id = ?')
        .get(messageId) as { role: string; text: string } | undefined
      if (!row) return null
      const clean = row.text.replace(/\s+/g, ' ').trim()
      if (!clean) return null
      const prefix = row.role === 'user' ? '你：' : row.role === 'assistant' ? 'ggbot：' : ''
      const chars = Array.from(clean)
      const excerpt = chars.length <= 44 ? clean : chars.slice(0, 44).join('') + '…'
      return prefix + excerpt
    }

    const rootRow = fetchNode(rootId)
    if (!rootRow) return null

    const nodes: SessionForkNode[] = []
    const visited = new Set<string>()
    const walk = (row: TreeRow, depth: number) => {
      if (visited.has(row.id)) return
      visited.add(row.id)
      nodes.push({
        id: row.id,
        title: row.title,
        parentSessionId: row.parentSessionId,
        forkFromMessageId: row.forkFromMessageId,
        forkFromPreview: formatPreview(row.forkFromMessageId),
        messageCount: Number(row.messageCount) || 0,
        updatedAt: row.updatedAt,
        modelRef: row.modelRef,
        isCurrent: row.id === sessionId,
        depth,
        subagents: this.subagents.listForkSubagents(row.id),
      })
      for (const child of fetchChildren(row.id)) {
        walk(child, depth + 1)
      }
    }

    walk(rootRow, 0)
    return {
      rootSessionId: rootId,
      currentSessionId: sessionId,
      nodes,
    }
  }

  deleteSession(id: string): boolean {
    return transact(this.#db, () => {
      this.#db.prepare(`INSERT INTO legacy_chat_imports SELECT id FROM sessions WHERE id = ?
        ON CONFLICT DO NOTHING`).run(id)
      this.#db.prepare('UPDATE sessions SET parent_session_id = NULL WHERE parent_session_id = ?').run(id)
      this.#db.prepare('DELETE FROM arena_runs WHERE session_id = ?').run(id)
      this.#db.prepare('DELETE FROM review_routes WHERE session_id = ?').run(id)
      this.#db.prepare('DELETE FROM session_context WHERE session_id = ?').run(id)
      this.#db.prepare('DELETE FROM messages WHERE session_id = ?').run(id)
      return this.#db.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes !== 0
    })
  }

  #recoverProject(path: string): string {
    const existing = this.#db.prepare('SELECT id FROM projects WHERE path = ?').get(path)
    if (existing) return existing.id as string
    const id = randomUUID()
    this.#db.prepare('INSERT INTO projects (id, name, path, recovered) VALUES (?, ?, ?, 1)').run(id, basename(path) || path, path)
    return id
  }

  append(message: ChatMessage, modelRef: string | null): string | null {
    return transact(this.#db, () => {
      this.#insertMessage(message)
      const session = this.#db.prepare([
        'UPDATE sessions SET updated_at = ?, model_ref = COALESCE(model_ref, ?)',
        'WHERE id = ? RETURNING model_ref AS modelRef',
      ].join(' ')).get(message.createdAt, modelRef, message.sessionId)
      if (!session) throw new Error('Session not found')
      return session.modelRef as string | null
    })
  }

  #migrateModelSelection(): void {
    const hasModelRef = this.#db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'model_ref'").get()
    const legacy = this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'active_model'").get()
    if (hasModelRef && !legacy) return
    transact(this.#db, () => {
      // Keep a deleted model's reference so a conversation cannot silently switch providers.
      if (!hasModelRef) this.#db.exec('ALTER TABLE sessions ADD COLUMN model_ref TEXT')
      if (legacy) {
        this.#db.exec([
          'UPDATE sessions SET model_ref = (SELECT model_ref FROM active_model WHERE singleton = 1)',
          'WHERE model_ref IS NULL;',
          'DROP TABLE active_model;',
        ].join(' '))
      }
    })
  }

  #insertMessage(message: ChatMessage): void {
    const { id, sessionId, role, text, createdAt } = message
    const encodedData = 'data' in message
      ? JSON.stringify(message.data)
      : message.role === 'assistant' && message.collaboration
        ? JSON.stringify({ collaboration: message.collaboration })
        : null
    this.#db.prepare(
      'INSERT INTO messages (id, session_id, role, text, created_at, data) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, sessionId, role, text, createdAt, encodedData)
  }
}
