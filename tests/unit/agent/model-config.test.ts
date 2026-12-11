import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { SafeStorage } from 'electron'
import { createChatCompletionsModel, normalizeModelBaseUrl } from '../../../src/agent/models/chat-completions.ts'
import { ModelConfigStore } from '../../../src/storage/model-config-store.ts'
import { SecretStore } from '../../../src/storage/secret-store.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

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

test('a model context window survives reopening and can be cleared', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const secrets = useTestProtection(db)
  const store = new ModelConfigStore(db, secrets)
  const serviceId = await store.saveService({ id: null, name: '', baseUrl: 'https://context.invalid', apiKey: '' })
  const model = { serviceId, modelId: 'small' }
  const id = store.saveModel({ ...model, id: null, contextWindow: 4300 })
  const reopened = new ModelConfigStore(db, secrets)
  assert.equal(reopened.getSettings().services[0].models[0].contextWindow, 4300)
  assert.equal(createChatCompletionsModel((await reopened.getConnection(id))!).contextWindow, 4300)
  assert.throws(() => reopened.saveModel({ ...model, id, contextWindow: 4.5 }), /正整数/)
  assert.throws(() => reopened.saveModel({ ...model, id, contextWindow: 1023 }), /1024/)
  reopened.saveModel({ ...model, id, name: '小窗口' })
  assert.equal((await reopened.getConnection(id))?.contextWindow, 4300)
  reopened.saveModel({ ...model, id, contextWindow: null })
  assert.equal((await reopened.getConnection(id))?.contextWindow, undefined)
})

test('model routing uses the selected reference and default order matches the displayed catalog', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const secrets = useTestProtection(db)
  const store = new ModelConfigStore(db, secrets)
  const first = await store.saveService({ id: null, name: '服务一', baseUrl: 'https://first.invalid/v1', apiKey: 'fixture-first' })
  const second = await store.saveService({ id: null, name: '', baseUrl: 'https://second.invalid/v1', apiKey: 'fixture-second' })
  assert.equal(store.getFirstModelRef(), null)

  const secondServiceModel = store.saveModel({ id: null, serviceId: second, modelId: 'shared' })
  const defaultModel = store.saveModel({ id: null, serviceId: first, modelId: 'shared' })
  const alternateModel = store.saveModel({ id: null, serviceId: first, modelId: 'other' })
  assert.equal(store.getFirstModelRef(), defaultModel)
  assert.throws(() => store.saveModel({ id: null, serviceId: first, modelId: 'shared' }), /已配置/)
  assert.throws(() => store.saveModel({ id: alternateModel, serviceId: second, modelId: 'foreign' }), /找不到/)

  assert.deepEqual(await store.getConnection(alternateModel), {
    baseUrl: 'https://first.invalid/v1', modelId: 'other', apiKey: 'fixture-first', reasoningLevels: [],
  })
  store.saveModel({ id: secondServiceModel, serviceId: second, modelId: 'renamed' })
  const reopened = new ModelConfigStore(db, secrets)
  assert.deepEqual(reopened.getSettings().services.map(({ models }) => models.map(({ modelId }) => modelId)), [
    ['shared', 'other'], ['renamed'],
  ])
  assert.deepEqual(await reopened.getConnection(secondServiceModel), {
    baseUrl: 'https://second.invalid/v1', modelId: 'renamed', apiKey: 'fixture-second', reasoningLevels: [],
  })

  await reopened.saveService({ id: second, name: '改名', baseUrl: 'https://second.invalid/v1', apiKey: '' })
  assert.equal((await reopened.getConnection(secondServiceModel))?.apiKey, 'fixture-second')
  await reopened.saveService({ id: second, name: '改名', baseUrl: 'https://second.invalid/v2', apiKey: '' })
  assert.equal((await reopened.getConnection(secondServiceModel))?.apiKey, 'fixture-second')
  await assert.rejects(reopened.saveService({
    id: second, name: '改名', baseUrl: 'https://replacement.invalid/v1', apiKey: '', clearApiKey: false,
  }), /更换服务来源/)
  await reopened.saveService({ id: second, name: '改名', baseUrl: 'https://replacement.invalid/v1', apiKey: '' })
  assert.equal((await reopened.getConnection(secondServiceModel))?.apiKey, null)
  assert.equal((await reopened.getConnection(defaultModel))?.apiKey, 'fixture-first')
  await reopened.saveService({ id: first, name: '', baseUrl: 'https://first.invalid/v1', apiKey: '', clearApiKey: true })
  assert.equal((await reopened.getConnection(defaultModel))?.apiKey, null)
})

test('remote HTTP cannot send a key, and provider errors redact it', async (t) => {
  const apiKey = 'fixture-redacted'
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(
    JSON.stringify({ error: { message: 'invalid reasoning_effort; ' + apiKey + ' ' + 'x'.repeat(800) } }), { status: 400 },
  ))
  const remote = createChatCompletionsModel({ baseUrl: 'http://remote.invalid/v1', modelId: 'model', apiKey })
  await assert.rejects(remote.reply([]), /HTTPS/)
  assert.equal(fetch.mock.callCount(), 0)

  const local = createChatCompletionsModel({ baseUrl: 'http://127.0.0.1:3000/v1', modelId: 'model', apiKey })
  await assert.rejects(local.reply([]), (error: Error) => {
    assert.match(error.message, /HTTP 400.*\ninvalid reasoning_effort/)
    assert.doesNotMatch(error.message, /fixture-redacted/)
    assert.ok(error.message.length < 500)
    return true
  })
})

test('query parameters and multipart text survive the Chat Completions adapter', async (t) => {
  const baseUrl = normalizeModelBaseUrl('https://resource.openai.azure.com/openai/deployments/demo/?api-version=2024-10-21')
  assert.ok(baseUrl)
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.pathname, '/openai/deployments/demo/chat/completions')
    assert.equal(url.searchParams.get('api-version'), '2024-10-21')
    assert.equal(new Headers(options.headers).get('api-key'), 'fixture')
    return Response.json({ choices: [{ message: { content: [
      { type: 'text', text: '第一段' }, { type: 'image_url', image_url: {} }, { type: 'text', text: '第二段' },
    ] } }] })
  })
  assert.equal(await createChatCompletionsModel({ baseUrl, modelId: 'demo', apiKey: 'fixture' }).reply([]), '第一段第二段')
})

test('streamed text and split tool arguments are assembled before dispatch', async (t) => {
  const encoder = new TextEncoder()
  const events = [
    { choices: [{ index: 0, delta: { content: '先查' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'get_session_message', arguments: '{"id":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"message"}' } }] }, finish_reason: 'tool_calls' }] },
  ]
  const encoded = encoder.encode(events.map((event) => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join('') + 'data: [DONE]\r\n\r\n')
  t.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
    assert.equal(JSON.parse(options.body as string).stream, true)
    return new Response(new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < encoded.length; offset += 7) controller.enqueue(encoded.subarray(offset, offset + 7))
        controller.close()
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  })
  const model = createChatCompletionsModel({ baseUrl: 'https://example.invalid', modelId: 'model', apiKey: null, stream: true })
  const deltas: string[] = []
  const reply = await model.reply([], { signal: new AbortController().signal, tools: [], onText: (text) => deltas.push(text) })
  assert.deepEqual(deltas, ['先查'])
  assert.deepEqual(reply, { text: '先查', calls: [{
    id: 'call', name: 'get_session_message', arguments: '{"id":"message"}',
  }] })
})

test('Chat Completions reserves local output budget without sending wire max_tokens and reports truncation reasons', async (t) => {
  const encoder = new TextEncoder()
  const streamResponse = (events: unknown[]) => new Response(
    encoder.encode(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n'),
    { headers: { 'content-type': 'text/event-stream' } },
  )
  const bodies: Record<string, unknown>[] = []
  const responses = [
    () => streamResponse([
      { choices: [{ index: 0, delta: { reasoning_content: '正在规划实现步骤' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
    ]),
    () => streamResponse([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"index.html"' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: null, function: { arguments: ',"content":"<html' } }] }, finish_reason: 'length' }] },
    ]),
    () => streamResponse([
      { choices: [{ index: 0, delta: { reasoning_content: '', tool_calls: [{ index: 0, id: 'call_2', type: 'function', function: { name: 'project_tree', arguments: '{' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: '', function: { arguments: '}' } }] }, finish_reason: 'tool_calls' }] },
    ]),
    () => Response.json({ choices: [{ message: { content: '', reasoning_content: '仅有思考' }, finish_reason: 'stop' }] }),
    () => Response.json({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }),
    () => Response.json({ choices: [{ message: { content: '' }, finish_reason: 'insufficient_system_resource' }] }),
  ]
  t.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
    bodies.push(JSON.parse(options.body as string))
    return responses.shift()!()
  })

  const model = createChatCompletionsModel({ baseUrl: 'https://example.invalid', modelId: 'deepseek-flash', apiKey: null, stream: true, contextWindow: 4096 })
  const options = { signal: new AbortController().signal, tools: [], maxOutputTokens: 2048, onText: () => {} }
  await assert.rejects(model.reply([], options), /长度上限.*思考过程/)
  assert.equal(bodies[0].max_tokens, undefined)
  assert.equal(bodies[0].max_completion_tokens, undefined)
  await assert.rejects(model.reply([], options), /长度上限.*工具调用/)
  assert.deepEqual(await model.reply([], options), {
    text: '', reasoningContent: '', calls: [{ id: 'call_2', name: 'project_tree', arguments: '{}' }],
  })
  await assert.rejects(model.reply([], { ...options, onText: undefined }), /只返回了思考过程/)
  await assert.rejects(model.reply([], { ...options, onText: undefined }), /内容安全策略/)
  await assert.rejects(model.reply([], { ...options, onText: undefined }), /资源不足/)
})

test('migration preserves the previous model and its credential reference without duplicating them', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const secrets = useTestProtection(db)
  const encrypted = await secrets.encrypt('fixture-legacy')
  secrets.insert('original-secret-id', encrypted)
  db.exec([
    'CREATE TABLE model_config (id INTEGER PRIMARY KEY CHECK (id = 1), base_url TEXT NOT NULL,',
    '  model_id TEXT NOT NULL, secret_id TEXT REFERENCES secrets(id)) STRICT;',
    "INSERT INTO model_config VALUES (1, 'https://legacy.invalid/v1', 'old-model', 'original-secret-id');",
  ].join(' '))

  const store = new ModelConfigStore(db, secrets)
  const { services } = store.getSettings()
  assert.equal(services.length, 1)
  assert.equal(services[0].hasApiKey, true)
  const modelRef = services[0].models[0].id
  assert.equal(store.getFirstModelRef(), modelRef)
  assert.deepEqual(await store.getConnection(modelRef), {
    baseUrl: 'https://legacy.invalid/v1', modelId: 'old-model', apiKey: 'fixture-legacy', reasoningLevels: [],
  })
  assert.equal(db.prepare('SELECT secret_id FROM model_services').get()?.secret_id, 'original-secret-id')

  assert.deepEqual(new ModelConfigStore(db, secrets).getSettings(), store.getSettings())
})

test('an older multi-model configuration gains display names and reasoning levels without changing the model ID', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const secrets = useTestProtection(db)
  const original = new ModelConfigStore(db, secrets)
  const serviceId = await original.saveService({ id: null, name: '测试', baseUrl: 'https://service.invalid/v1', apiKey: '' })
  const ref = original.saveModel({ id: null, serviceId, modelId: 'wire-id' })
  db.exec('ALTER TABLE service_models DROP COLUMN name')
  db.exec('ALTER TABLE service_models DROP COLUMN reasoning_levels')

  const store = new ModelConfigStore(db, secrets)
  assert.deepEqual(store.getSettings().services[0].models, [{ id: ref, modelId: 'wire-id', name: '', reasoningLevels: [] }])
  assert.equal(store.getFirstModelRef(), ref)

  store.saveModel({ id: ref, serviceId, modelId: 'wire-id', name: '工作模型' })
  assert.equal((await store.getConnection(ref))?.modelId, 'wire-id')
  store.saveModel({ id: ref, serviceId, modelId: 'updated-id' })
  assert.equal(new ModelConfigStore(db, secrets).getSettings().services[0].models[0].name, '工作模型')
  store.saveModel({ id: ref, serviceId, modelId: 'updated-id', name: '' })
  assert.equal(store.getSettings().services[0].models[0].name, '')
})

test('configured reasoning levels persist and the request uses only the selected effort value', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const secrets = useTestProtection(db)
  const store = new ModelConfigStore(db, secrets)
  const serviceId = await store.saveService({ id: null, name: '测试', baseUrl: 'https://service.invalid/v1', apiKey: '' })
  const modelId = 'wire-model'
  const levels = [{ name: '快速', effort: 'low' }, { name: '深度思考', effort: 'high' }]
  const ref = store.saveModel({ id: null, serviceId, modelId, reasoningLevels: levels })
  store.saveModel({ id: ref, serviceId, modelId, name: '工作模型' })

  const reopened = new ModelConfigStore(db, secrets)
  assert.deepEqual(reopened.getSettings().services[0].models[0].reasoningLevels, levels)
  const connection = await reopened.getConnection(ref)
  assert.ok(connection)
  assert.deepEqual(connection.reasoningLevels, levels)

  const bodies: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
    bodies.push(JSON.parse(options.body as string))
    return Response.json({ choices: [{ message: { content: 'ok' } }] })
  })
  await createChatCompletionsModel({ ...connection, reasoningEffort: connection.reasoningLevels[1].effort }).reply([])
  await createChatCompletionsModel(connection).reply([])
  assert.deepEqual(bodies, [
    { model: modelId, messages: [], stream: false, reasoning_effort: 'high' },
    { model: modelId, messages: [], stream: false },
  ])

  assert.throws(() => reopened.saveModel({ id: ref, serviceId, modelId, reasoningLevels: [levels[0], levels[0]] }), /不能重复/)
  assert.throws(() => reopened.saveModel({ id: ref, serviceId, modelId, reasoningLevels: [{ name: ' ', effort: 'high' }] }), /请填写/)
  assert.deepEqual((await reopened.getConnection(ref))?.reasoningLevels, levels)
  reopened.saveModel({ id: ref, serviceId, modelId, reasoningLevels: [] })
  assert.deepEqual((await reopened.getConnection(ref))?.reasoningLevels, [])
})

test('configuration deletion retains session references and removes just the deleted service credential', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const secrets = useTestProtection(db)
  const store = new ModelConfigStore(db, secrets)
  const first = await store.saveService({ id: null, name: '服务一', baseUrl: 'https://first.invalid/v1', apiKey: 'fixture-first' })
  const second = await store.saveService({ id: null, name: '服务二', baseUrl: 'https://second.invalid/v1', apiKey: 'fixture-second' })
  const sessionStore = new SessionStore(db)
  const current = store.saveModel({ id: null, serviceId: first, modelId: 'current' })
  const other = store.saveModel({ id: null, serviceId: first, modelId: 'other' })
  const surviving = store.saveModel({ id: null, serviceId: second, modelId: 'surviving' })
  const firstSecret = db.prepare('SELECT secret_id FROM model_services WHERE id = ?').get(first)?.secret_id
  assert.equal(typeof firstSecret, 'string')

  sessionStore.create({ id: 'chat-a', title: 'A', projectPath: null, updatedAt: 1, modelRef: current }, [])
  sessionStore.create({ id: 'chat-b', title: 'B', projectPath: null, updatedAt: 2, modelRef: surviving }, [])
  assert.throws(() => store.deleteModel(current, second), /找不到/)
  assert.equal(store.hasModel(current), true)
  store.deleteModel(other, first)
  assert.equal((await store.getConnection(current))?.apiKey, 'fixture-first')

  store.deleteModel(current, first)
  assert.equal(await store.getConnection(current), null)
  assert.equal(sessionStore.getModelRef('chat-a'), current)
  const replacement = store.saveModel({ id: null, serviceId: first, modelId: 'replacement' })
  store.saveModel({ id: null, serviceId: first, modelId: 'another' })
  sessionStore.setModelRef('chat-a', replacement)
  store.deleteService(first)
  const reopened = new ModelConfigStore(db, secrets)
  assert.equal(sessionStore.getModelRef('chat-a'), replacement)
  assert.equal(sessionStore.getModelRef('chat-b'), surviving)
  assert.deepEqual(reopened.getSettings().services.map(({ id }) => id), [second])
  assert.equal(reopened.hasModel(replacement), false)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM service_models').get()?.count, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM secrets').get()?.count, 1)
  assert.equal(db.prepare('SELECT id FROM secrets WHERE id = ?').get(firstSecret as string), undefined)
  assert.equal((await reopened.getConnection(surviving))?.apiKey, 'fixture-second')
})
