import type { DatabaseSync } from 'node:sqlite'
import {
  isWorkspaceDiffScope,
  type ReviewNodeComment,
  type ReviewRoute,
  type ReviewRouteMode,
  type WorkspaceDiffScope,
} from '../shared/review-route.ts'
import { transact } from './database.ts'

export function createReviewRouteTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_routes (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      source_message_id TEXT,
      mode TEXT NOT NULL CHECK (mode IN ('turn_review', 'workspace_diff', 'module_tour')),
      title TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS review_routes_by_session ON review_routes(session_id, created_at DESC, id);
  `)

  // Migrate legacy databases whose CHECK constraint only allowed ('turn_review', 'module_tour').
  const tableRow = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'review_routes'",
  ).get() as { sql?: unknown } | undefined
  if (typeof tableRow?.sql === 'string' && !tableRow.sql.includes("'workspace_diff'")) {
    transact(db, () => {
      db.exec(`
        CREATE TABLE review_routes_v2 (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          source_message_id TEXT,
          mode TEXT NOT NULL CHECK (mode IN ('turn_review', 'workspace_diff', 'module_tour')),
          title TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
        INSERT INTO review_routes_v2 (id, session_id, source_message_id, mode, title, payload, created_at, updated_at)
        SELECT id, session_id, source_message_id, mode, title, payload, created_at, updated_at FROM review_routes;
        DROP TABLE review_routes;
        ALTER TABLE review_routes_v2 RENAME TO review_routes;
        CREATE INDEX IF NOT EXISTS review_routes_by_session ON review_routes(session_id, created_at DESC, id);
      `)
    })
  }
}

interface StoredRoutePayload {
  overview: string
  diffScope?: WorkspaceDiffScope
  instruction?: string
  groups: ReviewRoute['groups']
  nodes: ReviewRoute['nodes']
  checkedNodeIds: string[]
  comments: ReviewNodeComment[]
  fileDiffs?: ReviewRoute['fileDiffs']
}

function readRoute(row: Record<string, unknown>): ReviewRoute {
  const payload = JSON.parse(row.payload as string) as StoredRoutePayload
  return {
    id: row.id as string,
    sessionId: row.session_id as string,
    sourceMessageId: (row.source_message_id as string | null) ?? null,
    mode: row.mode as ReviewRouteMode,
    ...(isWorkspaceDiffScope(payload.diffScope) ? { diffScope: payload.diffScope } : {}),
    title: row.title as string,
    overview: typeof payload.overview === 'string' ? payload.overview : '',
    ...(typeof payload.instruction === 'string' && payload.instruction.trim() ? { instruction: payload.instruction } : {}),
    groups: Array.isArray(payload.groups) ? payload.groups : [],
    nodes: Array.isArray(payload.nodes) ? payload.nodes : [],
    checkedNodeIds: Array.isArray(payload.checkedNodeIds) ? payload.checkedNodeIds : [],
    comments: Array.isArray(payload.comments) ? payload.comments : [],
    ...(Array.isArray(payload.fileDiffs) && payload.fileDiffs.length > 0 ? { fileDiffs: payload.fileDiffs } : {}),
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  }
}

function serializePayload(route: ReviewRoute): string {
  const payload: StoredRoutePayload = {
    overview: route.overview,
    ...(route.diffScope ? { diffScope: route.diffScope } : {}),
    ...(route.instruction ? { instruction: route.instruction } : {}),
    groups: route.groups,
    nodes: route.nodes,
    checkedNodeIds: route.checkedNodeIds,
    comments: route.comments,
    ...(route.fileDiffs?.length ? { fileDiffs: route.fileDiffs } : {}),
  }
  return JSON.stringify(payload)
}

export class ReviewRouteStore {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
    createReviewRouteTables(db)
  }

  listBySession(sessionId: string): ReviewRoute[] {
    return this.#db.prepare(`
      SELECT id, session_id, source_message_id, mode, title, payload, created_at, updated_at
      FROM review_routes
      WHERE session_id = ?
      ORDER BY created_at DESC, id
    `).all(sessionId).map(readRoute)
  }

  get(id: string): ReviewRoute | null {
    const row = this.#db.prepare(`
      SELECT id, session_id, source_message_id, mode, title, payload, created_at, updated_at
      FROM review_routes
      WHERE id = ?
    `).get(id)
    return row ? readRoute(row) : null
  }

  save(route: ReviewRoute): ReviewRoute {
    this.#db.prepare(`
      INSERT INTO review_routes (id, session_id, source_message_id, mode, title, payload, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        source_message_id = excluded.source_message_id,
        mode = excluded.mode,
        title = excluded.title,
        payload = excluded.payload,
        updated_at = excluded.updated_at
    `).run(
      route.id,
      route.sessionId,
      route.sourceMessageId,
      route.mode,
      route.title,
      serializePayload(route),
      route.createdAt,
      route.updatedAt,
    )
    return this.get(route.id) ?? route
  }

  updateProgress(
    id: string,
    checkedNodeIds: readonly string[],
    comments: readonly ReviewNodeComment[],
  ): ReviewRoute | null {
    const existing = this.get(id)
    if (!existing) return null
    const validIds = new Set(existing.nodes.map((node) => node.id))
    const sanitizedChecked = [...new Set(checkedNodeIds.filter((nodeId) => validIds.has(nodeId)))]
    const dedupedComments = new Map<string, ReviewNodeComment>()
    for (const item of comments) {
      if (!validIds.has(item.nodeId)) continue
      const trimmed = item.text.trim()
      if (!trimmed) continue
      dedupedComments.set(item.nodeId, {
        nodeId: item.nodeId,
        text: trimmed,
        updatedAt: Number.isSafeInteger(item.updatedAt) ? item.updatedAt : Date.now(),
      })
    }
    const updated: ReviewRoute = {
      ...existing,
      checkedNodeIds: sanitizedChecked,
      comments: [...dedupedComments.values()],
      updatedAt: Date.now(),
    }
    return this.save(updated)
  }

  delete(id: string): boolean {
    return this.#db.prepare('DELETE FROM review_routes WHERE id = ?').run(id).changes !== 0
  }

  deleteBySession(sessionId: string): void {
    this.#db.prepare('DELETE FROM review_routes WHERE session_id = ?').run(sessionId)
  }
}
