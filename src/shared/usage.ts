export type UsageSource = 'chat' | 'subagent' | 'review' | 'summary' | 'title'

export type UsageTimeRange = 'today' | '7d' | '30d' | 'all'

export interface ModelPricing {
  inputPricePerMillion?: number
  outputPricePerMillion?: number
  cachedInputPricePerMillion?: number
}

export interface UsageRecordInput {
  sessionId: string | null
  projectId: string | null
  modelRef: string | null
  modelName: string
  source: UsageSource
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  estimated: boolean
  costUsd: number | null
  createdAt?: number
}

export interface UsageRecord {
  id: string
  createdAt: number
  sessionId: string | null
  projectId: string | null
  modelRef: string | null
  modelName: string
  source: UsageSource
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  estimated: boolean
  costUsd: number | null
}

export interface UsageSummaryMetrics {
  totalInputTokens: number
  totalOutputTokens: number
  totalCachedTokens: number
  totalTokens: number
  cacheHitRate: number
  totalCostUsd: number | null
  pricedRequestCount: number
  requestCount: number
  estimatedRequestCount: number
}

export interface UsageDailyPoint {
  date: string
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  costUsd: number | null
  requestCount: number
}

export interface UsageProjectBucket {
  projectId: string | null
  projectName: string
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  costUsd: number | null
  requestCount: number
  ratio: number
}

export interface UsageModelBucket {
  modelRef: string | null
  modelName: string
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  costUsd: number | null
  requestCount: number
  ratio: number
}

export interface UsageSourceBucket {
  source: UsageSource
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  costUsd: number | null
  requestCount: number
}

export interface UsageDashboardStats {
  range: UsageTimeRange
  summary: UsageSummaryMetrics
  daily: UsageDailyPoint[]
  byProject: UsageProjectBucket[]
  byModel: UsageModelBucket[]
  bySource: UsageSourceBucket[]
}

export function isUsageTimeRange(value: unknown): value is UsageTimeRange {
  return value === 'today' || value === '7d' || value === '30d' || value === 'all'
}

export function calculateUsageCost(
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number },
  pricing?: ModelPricing | null,
): number | null {
  if (!pricing) return null
  const hasAny = pricing.inputPricePerMillion !== undefined
    || pricing.outputPricePerMillion !== undefined
    || pricing.cachedInputPricePerMillion !== undefined
  if (!hasAny) return null

  const inputTokens = Math.max(0, usage.inputTokens)
  const outputTokens = Math.max(0, usage.outputTokens)
  const cachedTokens = Math.min(inputTokens, Math.max(0, usage.cachedTokens))
  const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens)

  const inputPrice = pricing.inputPricePerMillion ?? 0
  const outputPrice = pricing.outputPricePerMillion ?? 0
  const cachedPrice = pricing.cachedInputPricePerMillion ?? inputPrice

  const cost = (
    uncachedInputTokens * inputPrice
    + cachedTokens * cachedPrice
    + outputTokens * outputPrice
  ) / 1_000_000

  return Number.isFinite(cost) ? Math.round(cost * 1e8) / 1e8 : null
}

export function formatUsd(cost: number | null | undefined): string {
  if (cost === null || cost === undefined || !Number.isFinite(cost)) return '—'
  if (cost === 0) return '$0.00'
  if (cost < 0.0001) return '<$0.0001'
  if (cost < 0.01) return '$' + cost.toFixed(4)
  if (cost < 1) return '$' + cost.toFixed(3)
  return '$' + cost.toFixed(2)
}
