import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  UsageDailyPoint,
  UsageDashboardStats,
  UsageModelBucket,
  UsageProjectBucket,
  UsageRecord,
  UsageRecordInput,
  UsageSource,
  UsageSourceBucket,
  UsageTimeRange,
} from '../shared/usage.ts'

function rangeStartTimestamp(range: UsageTimeRange, now: number): number | null {
  if (range === 'all') return null
  const current = new Date(now)
  if (range === 'today') {
    return new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime()
  }
  const days = range === '7d' ? 6 : 29
  return new Date(current.getFullYear(), current.getMonth(), current.getDate() - days).getTime()
}

function localDateKey(timestamp: number): string {
  const date = new Date(timestamp)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function fillDateSeries(range: UsageTimeRange, now: number, map: Map<string, UsageDailyPoint>): UsageDailyPoint[] {
  if (range === 'all') {
    return [...map.values()].sort((a, b) => a.date.localeCompare(b.date))
  }
  const count = range === 'today' ? 1 : range === '7d' ? 7 : 30
  const current = new Date(now)
  const points: UsageDailyPoint[] = []
  for (let offset = count - 1; offset >= 0; offset--) {
    const day = new Date(current.getFullYear(), current.getMonth(), current.getDate() - offset)
    const key = localDateKey(day.getTime())
    points.push(map.get(key) ?? {
      date: key,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      costUsd: null,
      requestCount: 0,
    })
  }
  return points
}

function csvCell(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text
}

interface RawUsageRow {
  id: string
  createdAt: number
  sessionId: string | null
  projectId: string | null
  projectName: string | null
  modelRef: string | null
  modelName: string
  source: UsageSource
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  estimated: number
  costUsd: number | null
}

export class UsageStore {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS usage_records (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        session_id TEXT,
        project_id TEXT,
        model_ref TEXT,
        model_name TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('chat', 'subagent', 'review', 'summary', 'title')),
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        estimated INTEGER NOT NULL DEFAULT 0 CHECK (estimated IN (0, 1)),
        cost_usd REAL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS usage_records_by_time ON usage_records(created_at);
      CREATE INDEX IF NOT EXISTS usage_records_by_project ON usage_records(project_id);
      CREATE INDEX IF NOT EXISTS usage_records_by_model ON usage_records(model_ref);
    `)
  }

  record(input: UsageRecordInput): UsageRecord {
    const id = randomUUID()
    const createdAt = input.createdAt ?? Date.now()
    const inputTokens = Math.max(0, Math.round(input.inputTokens))
    const outputTokens = Math.max(0, Math.round(input.outputTokens))
    const cachedTokens = Math.min(inputTokens, Math.max(0, Math.round(input.cachedTokens)))
    const estimated = input.estimated ? 1 : 0
    const costUsd = input.costUsd !== null && Number.isFinite(input.costUsd) && input.costUsd >= 0
      ? input.costUsd : null

    this.#db.prepare(`
      INSERT INTO usage_records (
        id, created_at, session_id, project_id, model_ref, model_name,
        source, input_tokens, output_tokens, cached_tokens, estimated, cost_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      createdAt,
      input.sessionId,
      input.projectId,
      input.modelRef,
      input.modelName,
      input.source,
      inputTokens,
      outputTokens,
      cachedTokens,
      estimated,
      costUsd,
    )

    return {
      id,
      createdAt,
      sessionId: input.sessionId,
      projectId: input.projectId,
      modelRef: input.modelRef,
      modelName: input.modelName,
      source: input.source,
      inputTokens,
      outputTokens,
      cachedTokens,
      estimated: input.estimated,
      costUsd,
    }
  }

  #queryRows(range: UsageTimeRange, now: number): RawUsageRow[] {
    const since = rangeStartTimestamp(range, now)
    const hasProjects = Boolean(
      this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'projects'").get(),
    )
    const projectJoin = hasProjects ? 'LEFT JOIN projects p ON p.id = u.project_id' : ''
    const projectNameExpr = hasProjects ? 'p.name' : 'NULL'
    const where = since === null ? '' : 'WHERE u.created_at >= ?'
    const sql = `
      SELECT u.id, u.created_at AS createdAt, u.session_id AS sessionId, u.project_id AS projectId,
        ${projectNameExpr} AS projectName, u.model_ref AS modelRef, u.model_name AS modelName,
        u.source, u.input_tokens AS inputTokens, u.output_tokens AS outputTokens,
        u.cached_tokens AS cachedTokens, u.estimated, u.cost_usd AS costUsd
      FROM usage_records u ${projectJoin}
      ${where}
      ORDER BY u.created_at ASC, u.id ASC
    `
    return (since === null ? this.#db.prepare(sql).all() : this.#db.prepare(sql).all(since)) as unknown as RawUsageRow[]
  }

  getStats(range: UsageTimeRange, now = Date.now()): UsageDashboardStats {
    const rows = this.#queryRows(range, now)

    let totalInputTokens = 0
    let totalOutputTokens = 0
    let totalCachedTokens = 0
    let totalCostUsd: number | null = null
    let pricedRequestCount = 0
    let estimatedRequestCount = 0

    const dailyMap = new Map<string, UsageDailyPoint>()
    const projectMap = new Map<string, Omit<UsageProjectBucket, 'ratio'>>()
    const modelMap = new Map<string, Omit<UsageModelBucket, 'ratio'>>()
    const sourceMap = new Map<UsageSource, UsageSourceBucket>()

    for (const row of rows) {
      const rowTotal = row.inputTokens + row.outputTokens
      totalInputTokens += row.inputTokens
      totalOutputTokens += row.outputTokens
      totalCachedTokens += row.cachedTokens
      if (row.estimated === 1) estimatedRequestCount++
      if (row.costUsd !== null) {
        totalCostUsd = (totalCostUsd ?? 0) + row.costUsd
        pricedRequestCount++
      }

      const dateKey = localDateKey(row.createdAt)
      const day = dailyMap.get(dateKey) ?? {
        date: dateKey,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: null,
        requestCount: 0,
      }
      day.inputTokens += row.inputTokens
      day.outputTokens += row.outputTokens
      day.cachedTokens += row.cachedTokens
      day.totalTokens += rowTotal
      day.requestCount++
      if (row.costUsd !== null) day.costUsd = (day.costUsd ?? 0) + row.costUsd
      dailyMap.set(dateKey, day)

      const projKey = row.projectId ?? '__default__'
      const projectName = row.projectId === null
        ? '默认会话'
        : (row.projectName ?? '已移除项目')
      const proj = projectMap.get(projKey) ?? {
        projectId: row.projectId,
        projectName,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: null,
        requestCount: 0,
      }
      proj.inputTokens += row.inputTokens
      proj.outputTokens += row.outputTokens
      proj.cachedTokens += row.cachedTokens
      proj.totalTokens += rowTotal
      proj.requestCount++
      if (row.costUsd !== null) proj.costUsd = (proj.costUsd ?? 0) + row.costUsd
      projectMap.set(projKey, proj)

      const modelKey = row.modelRef ?? `name:${row.modelName}`
      const model = modelMap.get(modelKey) ?? {
        modelRef: row.modelRef,
        modelName: row.modelName,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: null,
        requestCount: 0,
      }
      model.inputTokens += row.inputTokens
      model.outputTokens += row.outputTokens
      model.cachedTokens += row.cachedTokens
      model.totalTokens += rowTotal
      model.requestCount++
      if (row.costUsd !== null) model.costUsd = (model.costUsd ?? 0) + row.costUsd
      modelMap.set(modelKey, model)

      const src = sourceMap.get(row.source) ?? {
        source: row.source,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: null,
        requestCount: 0,
      }
      src.inputTokens += row.inputTokens
      src.outputTokens += row.outputTokens
      src.cachedTokens += row.cachedTokens
      src.totalTokens += rowTotal
      src.requestCount++
      if (row.costUsd !== null) src.costUsd = (src.costUsd ?? 0) + row.costUsd
      sourceMap.set(row.source, src)
    }

    const totalTokens = totalInputTokens + totalOutputTokens
    const cacheHitRate = totalInputTokens > 0 ? totalCachedTokens / totalInputTokens : 0

    const byProject: UsageProjectBucket[] = [...projectMap.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount)
      .map((item) => ({
        ...item,
        ratio: totalTokens > 0 ? item.totalTokens / totalTokens : 0,
      }))

    const byModel: UsageModelBucket[] = [...modelMap.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount)
      .map((item) => ({
        ...item,
        ratio: totalTokens > 0 ? item.totalTokens / totalTokens : 0,
      }))

    const bySource = [...sourceMap.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount)

    return {
      range,
      summary: {
        totalInputTokens,
        totalOutputTokens,
        totalCachedTokens,
        totalTokens,
        cacheHitRate,
        totalCostUsd,
        pricedRequestCount,
        requestCount: rows.length,
        estimatedRequestCount,
      },
      daily: fillDateSeries(range, now, dailyMap),
      byProject,
      byModel,
      bySource,
    }
  }

  exportRecords(range: UsageTimeRange, format: 'json' | 'csv', now = Date.now()): string {
    const rows = this.#queryRows(range, now)
    if (format === 'json') {
      return JSON.stringify(rows.map((row) => ({
        id: row.id,
        createdAt: new Date(row.createdAt).toISOString(),
        sessionId: row.sessionId,
        projectId: row.projectId,
        projectName: row.projectId === null ? '默认会话' : (row.projectName ?? '已移除项目'),
        modelRef: row.modelRef,
        modelName: row.modelName,
        source: row.source,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cachedTokens: row.cachedTokens,
        totalTokens: row.inputTokens + row.outputTokens,
        estimated: row.estimated === 1,
        costUsd: row.costUsd,
      })), null, 2)
    }

    const header = [
      'id', 'created_at', 'session_id', 'project_id', 'project_name',
      'model_ref', 'model_name', 'source', 'input_tokens', 'output_tokens',
      'cached_tokens', 'total_tokens', 'estimated', 'cost_usd',
    ]
    const lines = [header.join(',')]
    for (const row of rows) {
      lines.push([
        csvCell(row.id),
        csvCell(new Date(row.createdAt).toISOString()),
        csvCell(row.sessionId),
        csvCell(row.projectId),
        csvCell(row.projectId === null ? '默认会话' : (row.projectName ?? '已移除项目')),
        csvCell(row.modelRef),
        csvCell(row.modelName),
        csvCell(row.source),
        csvCell(row.inputTokens),
        csvCell(row.outputTokens),
        csvCell(row.cachedTokens),
        csvCell(row.inputTokens + row.outputTokens),
        csvCell(row.estimated === 1 ? 'true' : 'false'),
        csvCell(row.costUsd),
      ].join(','))
    }
    return lines.join('\n')
  }

  clearHistory(beforeTimestamp?: number): number {
    if (beforeTimestamp === undefined) {
      return Number(this.#db.prepare('DELETE FROM usage_records').run().changes)
    }
    return Number(this.#db.prepare('DELETE FROM usage_records WHERE created_at < ?').run(beforeTimestamp).changes)
  }
}
