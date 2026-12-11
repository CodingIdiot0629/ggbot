import type { DatabaseSync } from 'node:sqlite'
import type { ArenaRun, ArenaRunStatus } from '../shared/arena.ts'

export function createArenaTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS arena_runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'adopted', 'discarded', 'cancelled', 'failed')),
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS arena_runs_by_session ON arena_runs(session_id, created_at DESC, id);
  `)
}

function readArenaRun(row: Record<string, unknown>): ArenaRun {
  const payload = JSON.parse(row.payload as string) as ArenaRun
  return {
    ...payload,
    id: row.id as string,
    sessionId: row.session_id as string,
    status: row.status as ArenaRunStatus,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  }
}

export class ArenaStore {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
    createArenaTables(db)
  }

  listBySession(sessionId: string): ArenaRun[] {
    return this.#db.prepare(`
      SELECT id, session_id, status, payload, created_at, updated_at
      FROM arena_runs
      WHERE session_id = ?
      ORDER BY created_at DESC, id
    `).all(sessionId).map(readArenaRun)
  }

  listAll(): ArenaRun[] {
    return this.#db.prepare(`
      SELECT id, session_id, status, payload, created_at, updated_at
      FROM arena_runs
      ORDER BY created_at DESC, id
    `).all().map(readArenaRun)
  }

  get(id: string): ArenaRun | null {
    const row = this.#db.prepare(`
      SELECT id, session_id, status, payload, created_at, updated_at
      FROM arena_runs
      WHERE id = ?
    `).get(id)
    return row ? readArenaRun(row) : null
  }

  save(run: ArenaRun): ArenaRun {
    this.#db.prepare(`
      INSERT INTO arena_runs (id, session_id, status, payload, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        status = excluded.status,
        payload = excluded.payload,
        updated_at = excluded.updated_at
    `).run(
      run.id,
      run.sessionId,
      run.status,
      JSON.stringify(run),
      run.createdAt,
      run.updatedAt,
    )
    return this.get(run.id) ?? run
  }

  delete(id: string): boolean {
    return this.#db.prepare('DELETE FROM arena_runs WHERE id = ?').run(id).changes !== 0
  }

  deleteBySession(sessionId: string): void {
    this.#db.prepare('DELETE FROM arena_runs WHERE session_id = ?').run(sessionId)
  }

  interruptUnfinished(): ArenaRun[] {
    const rows = this.#db.prepare(`
      SELECT id, session_id, status, payload, created_at, updated_at
      FROM arena_runs
      WHERE status = 'running'
    `).all().map(readArenaRun)

    const updated: ArenaRun[] = []
    const now = Date.now()
    for (const run of rows) {
      const fixCompetitor = (comp: ArenaRun['competitors']['a']) => {
        if (comp.status !== 'queued' && comp.status !== 'running') return comp
        return {
          ...comp,
          status: 'cancelled' as const,
          phaseLabel: '应用退出时已中断',
          finishedAt: now,
          durationMs: Math.max(0, now - comp.startedAt),
          error: comp.error ?? '应用退出时赛马任务尚未结束。',
        }
      }
      const next: ArenaRun = {
        ...run,
        status: 'cancelled',
        ...(run.architect && (run.architect.status === 'planning' || run.architect.status === 'judging')
          ? {
              architect: {
                ...run.architect,
                status: 'cancelled' as const,
                phaseLabel: '应用退出时已中断',
                error: run.architect.error ?? '应用退出时主模型阶段尚未结束。',
              },
            }
          : {}),
        competitors: {
          a: fixCompetitor(run.competitors.a),
          b: fixCompetitor(run.competitors.b),
        },
        updatedAt: now,
      }
      updated.push(this.save(next))
    }
    return updated
  }
}
