import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { SafeStorage } from 'electron'
import { createChatCompletionsModel } from '../../../src/agent/models/chat-completions.ts'
import type { ModelUsage } from '../../../src/agent/models/model.ts'
import { calculateUsageCost } from '../../../src/shared/usage.ts'
import { ModelConfigStore } from '../../../src/storage/model-config-store.ts'
import { SecretStore } from '../../../src/storage/secret-store.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'
import { UsageStore } from '../../../src/storage/usage-store.ts'

function useTestProtection(db: DatabaseSync): SecretStore {
  const encrypt = (value: string) => Buffer.from(value, 'utf8').reverse()
  const decrypt = (value: Buffer) => Buffer.from(value).reverse().toString('utf8')
  const safeStorage: SafeStorage = {
    encryptString: encrypt,
    decryptString: decrypt,
    async encryptStringAsync(value) { return encrypt(value) },
    async decryptStringAsync(value) { return { result: decrypt(value), shouldReEncrypt: false } },
    async isAsyncEncryptionAvailable() { return true },
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    setUsePlainTextEncryption() {},
  }
  return new SecretStore(db, safeStorage)
}

test('calculateUsageCost handles unpriced, normal, and cached input rates accurately', () => {
  assert.equal(calculateUsageCost({ inputTokens: 1000, outputTokens: 500, cachedTokens: 200 }, null), null)
  assert.equal(calculateUsageCost({ inputTokens: 1000, outputTokens: 500, cachedTokens: 200 }, {}), null)

  // Input $2/1M, Output $8/1M, Cached $0.5/1M
  // Uncached = 800,000 ($1.6), Cached = 200,000 ($0.1), Output = 500,000 ($4.0) => $5.70
  const cost = calculateUsageCost(
    { inputTokens: 1_000_000, outputTokens: 500_000, cachedTokens: 200_000 },
    { inputPricePerMillion: 2, outputPricePerMillion: 8, cachedInputPricePerMillion: 0.5 },
  )
  assert.equal(cost, 5.7)

  // When cachedInputPricePerMillion is omitted, cached tokens fall back to inputPricePerMillion
  const fallbackCost = calculateUsageCost(
    { inputTokens: 1_000_000, outputTokens: 500_000, cachedTokens: 200_000 },
    { inputPricePerMillion: 2, outputPricePerMillion: 8 },
  )
  assert.equal(fallbackCost, 6)
})

test('UsageStore persists records, aggregates by time/project/model, exports CSV/JSON, and survives session deletion', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sessionStore = new SessionStore(db)
  const usageStore = new UsageStore(db)

  const projectA = sessionStore.saveProject(null, '项目 Alpha', '/tmp/alpha')
  const projectB = sessionStore.saveProject(null, '项目 Beta', '/tmp/beta')
  sessionStore.create({
    id: 'sess-1', title: '对话 1', projectPath: null, projectId: projectA.id, updatedAt: 1000, modelRef: 'm-fast',
  }, [])

  const now = new Date(2026, 5, 15, 14, 0, 0).getTime()
  const dayMs = 24 * 60 * 60 * 1000

  // Today in project A with m-pro
  usageStore.record({
    sessionId: 'sess-1',
    projectId: projectA.id,
    modelRef: 'm-pro',
    modelName: 'Pro Model',
    source: 'chat',
    inputTokens: 10_000,
    outputTokens: 2_000,
    cachedTokens: 4_000,
    estimated: false,
    costUsd: 0.05,
    createdAt: now - 1000,
  })
  // 3 days ago in project B with m-fast (unpriced)
  usageStore.record({
    sessionId: 'sess-2',
    projectId: projectB.id,
    modelRef: 'm-fast',
    modelName: 'Fast Model',
    source: 'review',
    inputTokens: 5_000,
    outputTokens: 1_000,
    cachedTokens: 1_000,
    estimated: true,
    costUsd: null,
    createdAt: now - 3 * dayMs,
  })
  // 20 days ago in default chat with m-pro
  usageStore.record({
    sessionId: null,
    projectId: null,
    modelRef: 'm-pro',
    modelName: 'Pro Model',
    source: 'summary',
    inputTokens: 20_000,
    outputTokens: 4_000,
    cachedTokens: 0,
    estimated: false,
    costUsd: 0.12,
    createdAt: now - 20 * dayMs,
  })
  // 60 days ago (only in 'all')
  usageStore.record({
    sessionId: null,
    projectId: projectA.id,
    modelRef: 'm-old',
    modelName: 'Old Model',
    source: 'title',
    inputTokens: 1_000,
    outputTokens: 100,
    cachedTokens: 0,
    estimated: false,
    costUsd: 0.001,
    createdAt: now - 60 * dayMs,
  })

  // Deleting sess-1 MUST preserve usage records
  sessionStore.deleteSession('sess-1')

  const todayStats = usageStore.getStats('today', now)
  assert.equal(todayStats.summary.requestCount, 1)
  assert.equal(todayStats.summary.totalTokens, 12_000)
  assert.equal(todayStats.summary.cacheHitRate, 0.4)
  assert.equal(todayStats.summary.totalCostUsd, 0.05)
  assert.equal(todayStats.daily.length, 1)

  const weekStats = usageStore.getStats('7d', now)
  assert.equal(weekStats.summary.requestCount, 2)
  assert.equal(weekStats.summary.totalInputTokens, 15_000)
  assert.equal(weekStats.summary.totalOutputTokens, 3_000)
  assert.equal(weekStats.summary.totalCachedTokens, 5_000)
  assert.equal(weekStats.summary.estimatedRequestCount, 1)
  assert.equal(weekStats.summary.pricedRequestCount, 1)
  assert.equal(weekStats.summary.totalCostUsd, 0.05)
  assert.equal(weekStats.daily.length, 7)
  assert.equal(weekStats.byProject.length, 2)
  assert.equal(weekStats.byProject[0].projectName, '项目 Alpha')
  assert.equal(weekStats.byModel[0].modelName, 'Pro Model')

  const monthStats = usageStore.getStats('30d', now)
  assert.equal(monthStats.summary.requestCount, 3)
  assert.equal(monthStats.daily.length, 30)
  assert.ok(Math.abs((monthStats.summary.totalCostUsd ?? 0) - 0.17) < 1e-9)
  assert.ok(monthStats.byProject.some((p) => p.projectId === null && p.projectName === '默认会话'))

  const allStats = usageStore.getStats('all', now)
  assert.equal(allStats.summary.requestCount, 4)

  const csv = usageStore.exportRecords('7d', 'csv', now)
  assert.match(csv, /^id,created_at,session_id/)
  assert.equal(csv.split('\n').length, 3)

  const json = JSON.parse(usageStore.exportRecords('7d', 'json', now)) as Array<{ modelName: string }>
  assert.equal(json.length, 2)

  const deleted = usageStore.clearHistory()
  assert.equal(deleted, 4)
  assert.equal(usageStore.getStats('all', now).summary.requestCount, 0)
})

test('ModelConfigStore migrates and persists optional model pricing fields compatibly', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const secrets = useTestProtection(db)
  const store = new ModelConfigStore(db, secrets)
  const serviceId = await store.saveService({ id: null, name: 'Test', baseUrl: 'https://pricing.invalid/v1', apiKey: '' })
  const ref = store.saveModel({
    id: null,
    serviceId,
    modelId: 'priced-model',
    name: '计费模型',
    inputPricePerMillion: 1.25,
    outputPricePerMillion: 5.5,
    cachedInputPricePerMillion: 0.3,
  })

  const reopened = new ModelConfigStore(db, secrets)
  const model = reopened.getSettings().services[0].models[0]
  assert.equal(model.inputPricePerMillion, 1.25)
  assert.equal(model.outputPricePerMillion, 5.5)
  assert.equal(model.cachedInputPricePerMillion, 0.3)
  assert.equal(reopened.getModelMetadata(ref)?.outputPricePerMillion, 5.5)

  assert.throws(() => reopened.saveModel({ id: ref, serviceId, modelId: 'priced-model', inputPricePerMillion: -1 }), /非负/)

  // Clearing prices returns to unpriced state cleanly
  reopened.saveModel({
    id: ref,
    serviceId,
    modelId: 'priced-model',
    inputPricePerMillion: null,
    outputPricePerMillion: null,
    cachedInputPricePerMillion: null,
  })
  const cleared = reopened.getSettings().services[0].models[0]
  assert.equal('inputPricePerMillion' in cleared, false)
  assert.equal('outputPricePerMillion' in cleared, false)
  assert.equal('cachedInputPricePerMillion' in cleared, false)
})

test('Chat Completions collects real usage, retries without stream_options on incompatible servers, and estimates fallback usage', async (t) => {
  const encoder = new TextEncoder()
  const bodies: Array<Record<string, unknown>> = []
  let attempt = 0
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    bodies.push(body)
    attempt++
    if (attempt === 1) {
      // Non-streaming with real usage
      return Response.json({
        choices: [{ message: { content: '你好' } }],
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 40 } },
      })
    }
    if (attempt === 2) {
      // Streaming server rejects stream_options
      return new Response(JSON.stringify({ error: { message: 'unknown field stream_options' } }), { status: 400 })
    }
    if (attempt === 3) {
      // Retried streaming without stream_options, returns no usage => estimated fallback
      const payload = [
        'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '流式回复内容' }, finish_reason: 'stop' }] }),
        'data: [DONE]',
      ].join('\n\n') + '\n\n'
      return new Response(encoder.encode(payload), { headers: { 'content-type': 'text/event-stream' } })
    }
    // Streaming with real final usage chunk
    const payload = [
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '带计量的流式回复' }, finish_reason: 'stop' }] }),
      'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 300, completion_tokens: 55, total_tokens: 355, prompt_tokens_details: { cached_tokens: 100 } } }),
      'data: [DONE]',
    ].join('\n\n') + '\n\n'
    return new Response(encoder.encode(payload), { headers: { 'content-type': 'text/event-stream' } })
  })

  const nonStreamModel = createChatCompletionsModel({ baseUrl: 'https://usage.invalid/v1', modelId: 'm1', apiKey: null, stream: false })
  const reported: ModelUsage[] = []
  await nonStreamModel.reply(
    [{ id: 'u1', sessionId: 's', role: 'user', text: 'hello', createdAt: 1 }],
    { tools: [], signal: new AbortController().signal, onUsage: (u) => reported.push(u) },
  )
  assert.deepEqual(reported[0], { inputTokens: 120, outputTokens: 30, cachedTokens: 40, totalTokens: 150, estimated: false })

  const incompatibleStreamModel = createChatCompletionsModel({ baseUrl: 'https://usage.invalid/v1', modelId: 'm2', apiKey: null, stream: true })
  await incompatibleStreamModel.reply(
    [{ id: 'u2', sessionId: 's', role: 'user', text: 'stream test', createdAt: 2 }],
    { tools: [], signal: new AbortController().signal, onText: () => {}, onUsage: (u) => reported.push(u) },
  )
  assert.deepEqual(bodies[1].stream_options, { include_usage: true })
  assert.equal(bodies[2].stream_options, undefined)
  assert.equal(reported[1].estimated, true)
  assert.ok(reported[1].inputTokens > 0)
  assert.ok(reported[1].outputTokens > 0)

  const streamUsageModel = createChatCompletionsModel({ baseUrl: 'https://usage.invalid/v1', modelId: 'm3', apiKey: null, stream: true })
  await streamUsageModel.reply(
    [{ id: 'u3', sessionId: 's', role: 'user', text: 'stream usage', createdAt: 3 }],
    { tools: [], signal: new AbortController().signal, onText: () => {}, onUsage: (u) => reported.push(u) },
  )
  assert.deepEqual(reported[2], { inputTokens: 300, outputTokens: 55, cachedTokens: 100, totalTokens: 355, estimated: false })
})
