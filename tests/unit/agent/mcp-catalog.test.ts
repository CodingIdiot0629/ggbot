import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { McpRegistry } from '../../../src/agent/mcp/registry.ts'
import { McpServices } from '../../../src/agent/mcp/services.ts'
import { McpStore } from '../../../src/storage/mcp-store.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

const metadata = 'io.modelcontextprotocol.registry/official'
const origin = 'https://registry.modelcontextprotocol.io'
const name = 'io.github.example/weather'
const version = '2026.12.01-preview+3'
const url = 'https://mcp.example.com/weather'
const alternate = 'https://mcp.example.com/weather-beta'

function entry(slug: string, fields: Record<string, unknown>, status = 'active') {
  return {
    server: { name: slug, version, description: 'A registry fixture', ...fields },
    _meta: { [metadata]: { status, isLatest: true } },
  }
}

const weather = entry(name, {
  title: 'Weather tools',
  remotes: [
    { type: 'streamable-http', url: 'https://MCP.example.com:443/weather' },
    {
      type: 'streamable-http', url: alternate, headers: [
        { name: 'Authorization', isRequired: true, value: 'Bearer {token}' },
        { name: 'X-Region', isRequired: false, default: 'example' },
      ],
    },
    { type: 'streamable-http', url, headers: [] },
    { type: 'sse', url: 'https://mcp.example.com/events' },
    { type: 'streamable-http', url: 'https://{tenant}.example.com/mcp' },
    { type: 'streamable-http', url: 'http://localhost:12345/mcp' },
    { type: 'streamable-http', url: 'https://user:pass@example.com/mcp' },
    {
      type: 'streamable-http', url: 'https://mcp.example.com/custom',
      headers: [{ name: 'X-API-Key', isRequired: true }],
    },
  ],
})
const packaged = entry('io.github.example/files', { packages: [{ registryType: 'npm', identifier: 'example' }] })
const retired = entry('io.github.example/retired', weather.server, 'deprecated')

test('official MCP catalog uses cursor search and exposes the importable endpoints', async () => {
  const requests: URL[] = []
  const registry = new McpRegistry(async (input, options) => {
    assert.equal(options?.redirect, 'error')
    const request = new URL(String(input))
    requests.push(request)
    assert.equal(request.origin, origin)
    assert.equal(request.pathname, '/v0.1/servers')
    assert.equal(request.searchParams.get('search'), '天气服务')
    assert.equal(request.searchParams.get('version'), 'latest')
    assert.equal(request.searchParams.get('limit'), '24')
    if (request.searchParams.has('cursor')) {
      assert.equal(request.searchParams.get('cursor'), 'cursor+/=:demo')
      return Response.json({ servers: [packaged], metadata: { nextCursor: 'cursor+/=:demo' } })
    }
    return Response.json({ servers: [weather, retired, {}], metadata: { nextCursor: 'cursor+/=:demo' } })
  })

  await assert.rejects(registry.browse('中文', null), /至少需要 3 个字符/)
  assert.equal(requests.length, 0)
  const page = await registry.browse('  天气服务  ', null)
  assert.deepEqual(page.entries, [{
    name, version, title: 'Weather tools', description: 'A registry fixture', unavailable: null,
    endpoints: [{ url, bearer: null }, { url: alternate, bearer: 'required' }],
  }])
  assert.equal(page.nextCursor, 'cursor+/=:demo')
  const next = await registry.browse('天气服务', page.nextCursor)
  assert.equal(next.entries[0].endpoints.length, 0)
  assert.match(next.entries[0].unavailable ?? '', /手动配置/)
  assert.equal(next.nextCursor, null)
})

test('a registry endpoint can be imported once and reused for project and session settings', async (t) => {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  const sessionStore = new SessionStore(db)
  const secretValues = new Map<string, Buffer>()
  let credentialReads = 0
  const store = new McpStore(db, {
    async encrypt(value) { return Buffer.from(value) },
    insert(id, data) { secretValues.set(id, data) },
    delete(id) { secretValues.delete(id) },
    async read(id) {
      credentialReads++
      return secretValues.get(id)!.toString()
    },
  })
  const services = new McpServices(store, sessionStore)
  t.after(async () => { await services.close(); db.close() })

  const registry = new McpRegistry(async (input) => {
    const request = new URL(String(input))
    assert.equal(request.origin, origin)
    assert.equal(request.pathname, '/v0.1/servers/' + encodeURIComponent(name) + '/versions/' + encodeURIComponent(version))
    return Response.json(weather)
  })
  await assert.rejects(registry.resolve({ name, version, url: 'https://other.example.com/mcp' }), /端点已变更/)
  await assert.rejects(registry.resolve({ name, version: '..', url }), /无法识别/)
  const add = async () => {
    const { title, endpoint } = await registry.resolve({ name, version, url: alternate })
    return services.importEndpoint(title, endpoint.url)
  }
  const results = await Promise.all([add(), add()])
  assert.equal(results.filter(({ added }) => added).length, 1)
  const [service] = services.list()
  assert.equal(services.list().length, 1)
  assert.ok(results.every((result) => result.service.id === service.id))
  assert.deepEqual(service.connection, { transport: 'http', url: alternate })
  assert.equal(service.name, 'Weather tools')
  assert.equal(service.enabled, true)

  await services.save({ ...service, name: 'My weather', credential: 'fixture-bearer' })
  services.setEnabled(service.id, false)
  const repeated = await add()
  assert.equal(repeated.added, false)
  assert.deepEqual(repeated.service, { ...service, name: 'My weather', enabled: false, hasCredential: true })
  assert.equal(credentialReads, 0)
  assert.equal(secretValues.size, 1)

  const project = sessionStore.saveProject(null, 'Weather project', '/weather-project')
  assert.ok(sessionStore.saveMcpAssociations('project', project.id, [service.id]))
  assert.ok(sessionStore.create({
    id: 'session', title: 'Weather conversation', projectId: project.id,
    projectPath: null, updatedAt: 1, modelRef: null,
  }, []))
  assert.deepEqual(sessionStore.getMcpAssociations('session', 'session'), {
    serviceIds: [], inheritedServiceIds: [service.id],
  })
})
