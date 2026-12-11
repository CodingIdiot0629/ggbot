import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import { ToolRegistry } from '../../../src/agent/tools/tool-registry.ts'
import { McpServices } from '../../../src/agent/mcp/services.ts'
import type { McpServiceInput } from '../../../src/shared/mcp.ts'
import type { SessionConversation } from '../../../src/shared/chat.ts'
import { McpStore } from '../../../src/storage/mcp-store.ts'
import { SecretStore } from '../../../src/storage/secret-store.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'
import { respond } from '../../fixtures/mcp-peer.ts'

const fixture = fileURLToPath(new URL('../../fixtures/mcp-peer.ts', import.meta.url))
const signal = new AbortController().signal
const fixtureToken = 'test-only-mcp-token'
const localSecret = 'test-only-fixture-environment'

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ggbot-mcp-'))
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  const sessionStore = new SessionStore(db)
  const key = randomBytes(32)
  const safeStorage = {
    getSelectedStorageBackend: () => 'kwallet',
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    encryptString(value: string) {
      const iv = randomBytes(16)
      const cipher = createCipheriv('aes-256-ctr', key, iv)
      return Buffer.concat([iv, cipher.update(value), cipher.final()])
    },
    decryptString(value: Buffer) {
      const decipher = createDecipheriv('aes-256-ctr', key, value.subarray(0, 16))
      return Buffer.concat([decipher.update(value.subarray(16)), decipher.final()]).toString()
    },
    async encryptStringAsync(value: string) { return this.encryptString(value) },
    async decryptStringAsync(value: Buffer) { return { result: this.decryptString(value), shouldReEncrypt: false } },
  }
  const mcp = new McpServices(new McpStore(db, new SecretStore(db,
    safeStorage as ConstructorParameters<typeof SecretStore>[1])), sessionStore)
  const sessions = new Sessions(sessionStore)
  t.after(async () => {
    await mcp.close()
    db.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const pidFile = join(root, 'pids')
  const stdio: McpServiceInput = {
    id: null, name: 'Local tools', enabled: true,
    connection: { transport: 'stdio', command: process.execPath, args: [fixture, '--mcp-fixture', pidFile], cwd: root },
    credential: { FIXTURE_KEY: localSecret },
  }
  function createSession(projectId: string, mcpServiceIds?: string[]): SessionConversation {
    const session = sessions.recordUser({ sessionId: null, projectPath: null, projectId, text: 'start', mcpServiceIds })
    assert.ok(session)
    return session
  }
  return { db, root, pidFile, stdio, mcp, sessionStore, sessions, createSession }
}

async function streamableServer(t: TestContext, modern = false) {
  let calls = 0
  let closed = 0
  let initialized = 0
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer ' + fixtureToken) {
      response.writeHead(401).end()
      return
    }
    if (request.method === 'DELETE') {
      closed++
      response.writeHead(204).end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    const parts: Buffer[] = []
    for await (const chunk of request) parts.push(chunk)
    const message = JSON.parse(Buffer.concat(parts).toString())
    if (message.method === 'tools/call') calls++
    if (message.method === 'initialize') initialized++
    const result = respond(message, 'remote fixture', fixtureToken, modern)
    if (result === undefined) response.writeHead(202).end()
    else response.writeHead(200, {
      'Content-Type': 'application/json',
      ...(message.method === 'initialize' && { 'Mcp-Session-Id': 'mcp-fixture-session' }),
    }).end(JSON.stringify(result))
  })
  const { promise, resolve } = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', resolve)
  await promise
  t.after(() => {
    server.closeAllConnections()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const config: McpServiceInput = {
    id: null, name: 'Remote tools', enabled: true, credential: fixtureToken,
    connection: { transport: 'http', url: 'http://127.0.0.1:' + address.port + '/mcp' },
  }
  return { config, calls: () => calls, closed: () => closed, initialized: () => initialized }
}

async function childrenExited(pidFile: string) {
  const pids = (await readFile(pidFile, 'utf8')).trim().split('\n').map(Number)
  assert.ok(pids.length && pids.every(Number.isSafeInteger))
  const until = Date.now() + 3_000
  while (true) {
    const live = pids.filter((pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        return false
      }
    })
    if (!live.length) return
    assert.ok(Date.now() < until, 'Child processes still present: ' + live.join(', '))
    await delay(20)
  }
}

test('MCP connection tests confirm stdio, reap its children and close HTTP sessions', async (t) => {
  const { mcp, stdio, root, pidFile, db } = await setup(t)
  const remote = await streamableServer(t)
  assert.equal(stdio.connection.transport, 'stdio')
  let approvals = 0
  const expectedCwd = await realpath(root)
  await assert.rejects(mcp.test(stdio, async () => false, signal), /已取消/)
  await assert.rejects(readFile(pidFile), { code: 'ENOENT' })
  assert.deepEqual(await mcp.test(stdio, async (launch) => {
    approvals++
    assert.equal(launch.command, process.execPath)
    assert.equal(launch.cwd, expectedCwd)
    assert.deepEqual(launch.args, stdio.connection.transport === 'stdio' && stdio.connection.args)
    return true
  }, signal), ['echo'])
  assert.equal(approvals, 1)
  await childrenExited(pidFile)
  await assert.rejects(mcp.test({ ...stdio, connection: { ...stdio.connection, command: join(root, 'missing-command') } },
    async () => true, signal), /可执行文件/)
  assert.deepEqual(await mcp.test(remote.config, async () => assert.fail('HTTP must not start a process'), signal), ['echo'])
  assert.equal(remote.closed(), 1)
  const modern = await streamableServer(t, true)
  assert.deepEqual(await mcp.test(modern.config, async () => true, signal), ['echo'])
  assert.equal(modern.initialized(), 0)
  await assert.rejects(mcp.test({ ...remote.config, credential: 'invalid' }, async () => true, signal), /Bearer Token/)
  const id = await mcp.save(remote.config)
  assert.deepEqual(mcp.list(), [{ id, name: remote.config.name, enabled: true, connection: remote.config.connection, hasCredential: true }])
  const row = db.prepare('SELECT ciphertext FROM secrets').get()!
  assert.ok(!Buffer.from(row.ciphertext as Uint8Array).includes(fixtureToken))
  assert.deepEqual(await mcp.test({ ...remote.config, id, credential: undefined }, async () => true, signal), ['echo'])
  await mcp.save({ ...remote.config, id, credential: null })
  assert.equal(db.prepare('SELECT count(*) AS count FROM secrets').get()?.count, 0)
})

test('subagents discover MCP tools added since creation and report connection issues', async (t) => {
  const { mcp, root, sessionStore, sessions, createSession } = await setup(t)
  const remote = await streamableServer(t)
  const ready = await mcp.save(remote.config)
  const broken = await mcp.save({ ...remote.config, name: 'Broken fixture', credential: 'invalid' })
  const parent = createSession(sessionStore.saveProject(null, 'Fixture', root).id)
  const runtime = new AgentRuntime(sessions, undefined, undefined, mcp)
  const input = { sessionId: parent.id, projectPath: null, text: 'parent request' }
  const result = (session: SessionConversation, callId: string) => {
    const tool = session.messages.find((message) => message.role === 'tool' && message.data.callId === callId)
    assert.ok(tool)
    return JSON.parse(tool.text).result
  }
  const start = await runtime.send(input, {
    async reply(messages, options) {
      if (messages.at(-1)?.text === 'first child') {
        assert.ok(!options!.tools.some(({ name }) => name.startsWith('mcp_')))
        return 'done'
      }
      if (messages.at(-1)?.role === 'tool') return 'parent done'
      return { text: '', calls: [{ id: 'first', name: 'Agent', arguments: '{"description":"fixture","prompt":"first child"}' }] }
    },
  })
  const { agentId } = result(start.conversation!, 'first')
  sessionStore.saveMcpAssociations('session', parent.id, [ready, broken])
  const resumed = await runtime.send(input, {
    async reply(messages, options) {
      if (messages.at(-1)?.text === 'resume child') {
        assert.equal(options!.tools.filter(({ name }) => name.startsWith('mcp_')).length, 1)
        return 'found new MCP tool'
      }
      if (messages.at(-1)?.role === 'tool') return 'parent done'
      return { text: '', calls: [{ id: 'resume', name: 'AgentResume', arguments: JSON.stringify({ agentId, prompt: 'resume child' }) }] }
    },
  })
  const child = result(resumed.conversation!, 'resume')
  assert.equal(child.text, 'found new MCP tool')
  assert.match(child.mcpIssues[0], /Broken fixture/)
})

test('worktree subagents can discover stdio tools unavailable in the parent workspace', async (t) => {
  const { mcp, root, stdio, sessionStore, sessions, createSession } = await setup(t)
  const project = join(root, 'project')
  const worktree = join(root, 'worktree')
  await mkdir(project)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, windowsHide: true, stdio: 'pipe' })
  git('init', '-q')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture')
  git('worktree', 'add', '-q', '--detach', worktree)
  assert.equal(stdio.connection.transport, 'stdio')
  const service = await mcp.save({ ...stdio, connection: { ...stdio.connection, cwd: null } })
  const parent = createSession(sessionStore.saveProject(null, 'Fixture', project).id, [service])
  const childCwd = await realpath(worktree)
  const runtime = new AgentRuntime(sessions, undefined, undefined, mcp)
  const result = await runtime.send({ sessionId: parent.id, projectPath: null, text: 'parent request' }, {
    async reply(messages, options) {
      const toolNames = options!.tools.map(({ name }) => name)
      if (messages.at(-1)?.text === 'worktree child') {
        assert.equal(toolNames.filter((name) => name.startsWith('mcp_')).length, 1)
        return 'worktree MCP found'
      }
      assert.ok(!toolNames.some((name) => name.startsWith('mcp_')))
      if (messages.at(-1)?.role === 'tool') return 'parent done'
      return { text: '', calls: [{ id: 'start', name: 'Agent',
        arguments: JSON.stringify({ description: 'fixture', prompt: 'worktree child', workspace_path: worktree }) }] }
    },
  }, { confirmMcpLaunch: async ({ cwd }) => cwd === childCwd })
  const outcome = result.conversation!.messages.find((message) => message.role === 'tool' && message.data.callId === 'start')!
  assert.equal(JSON.parse(outcome.text).result.text, 'worktree MCP found')
})

test('MCP scopes, tool routing, validation and stop-after-approval work through the agent', async (t) => {
  const { mcp, stdio, root, pidFile, sessionStore, sessions, createSession } = await setup(t)
  const remote = await streamableServer(t)
  const localId = await mcp.save(stdio)
  const remoteId = await mcp.save(remote.config)
  const projectA = sessionStore.saveProject(null, 'A', root)
  const projectB = sessionStore.saveProject(null, 'B', join(root, 'B'))
  sessionStore.saveMcpAssociations('project', projectA.id, [localId])
  const first = createSession(projectA.id, [localId, remoteId, localId])
  const second = createSession(projectA.id)
  const third = createSession(projectB.id)
  assert.deepEqual(new Set(sessionStore.getMcpAssociations('session', first.id)?.serviceIds), new Set([localId, remoteId]))
  let launches = 0
  const confirmMcpLaunch = async () => { launches++; return true }
  const a = await mcp.forTurn(first, signal, confirmMcpLaunch)
  const b = await mcp.forTurn(second, signal, confirmMcpLaunch)
  assert.deepEqual(a.issues, [])
  assert.equal(a.tools.size, 2)
  const local = [...a.tools].find(([, { source }]) => source.service === stdio.name)?.[0]
  const http = [...a.tools].find(([, { source }]) => source.service === remote.config.name)?.[0]
  assert.ok(local && http)
  assert.notEqual(local, http)
  assert.deepEqual([...b.tools.keys()], [local])
  assert.equal((await mcp.forTurn(third, signal, confirmMcpLaunch)).tools.size, 0)
  assert.equal(launches, 1)
  sessionStore.saveMcpAssociations('project', projectA.id, [])
  assert.equal((await mcp.forTurn(second, signal, confirmMcpLaunch)).tools.size, 0)
  assert.deepEqual([...(await mcp.forTurn(first, signal, confirmMcpLaunch)).tools.keys()], [...a.tools.keys()])
  assert.equal(launches, 1)

  const runtime = new AgentRuntime(sessions, undefined, undefined, mcp)
  const input = { sessionId: first.id, projectPath: null, text: 'invoke fixture tools' }
  const args = JSON.stringify({ count: 2, labels: ['x'] })
  let approvals = 0
  let round = 0
  const result = await runtime.send(input, { async reply(_messages, options) {
    assert.deepEqual(options?.tools.filter(({ name }) => name.startsWith('mcp_')).map(({ name }) => name), [...a.tools.keys()])
    return round++ ? 'done' : {
      text: '', calls: [
        { id: 'local', name: local, arguments: args },
        { id: 'invalid', name: http, arguments: '{"count":"2","labels":["x"]}' },
        { id: 'remote', name: http, arguments: args },
      ],
    }
  } }, { confirmMcpLaunch, requestApproval: async () => { approvals++; return true } })
  assert.equal(result.error, null)
  assert.equal(approvals, 2)
  assert.equal(remote.calls(), 1)
  const messages = result.conversation?.messages ?? []
  const outcome = messages.filter((message) => message.role === 'tool')
  assert.deepEqual(outcome.map(({ data }) => data.status), ['success', 'error', 'success'])
  assert.equal(JSON.parse(outcome[0].text).result.structuredContent.server, 'local fixture')
  assert.equal(JSON.parse(outcome[2].text).result.structuredContent.server, 'remote fixture')
  assert.ok(!JSON.stringify(messages).includes(fixtureToken))
  assert.ok(!JSON.stringify(messages).includes(localSecret))
  assert.deepEqual(messages.find((message) => message.role === 'tool_calls')?.data.calls[0].mcp,
    { service: stdio.name, tool: 'echo' })

  const dispatcher = new ToolRegistry()
  const requestApproval = async () => {
    mcp.setEnabled(localId, false)
    return true
  }
  const context = { sessionId: first.id, signal, externalTools: a.tools, requestApproval }
  const oldCall = { id: 'old', name: local, arguments: args }
  const stopped = await dispatcher.dispatch(oldCall, context)
  assert.equal(stopped.status, 'error')
  assert.match(stopped.text, /已停用/)
  assert.equal((await dispatcher.dispatch(oldCall, context)).status, 'error')
  assert.equal((await dispatcher.dispatch({ id: 'still-available', name: http, arguments: args }, context)).status, 'success')
  assert.deepEqual([...(await mcp.forTurn(first, signal, confirmMcpLaunch)).tools.keys()], [http])
  await childrenExited(pidFile)
  mcp.setEnabled(localId, true)
  assert.equal((await dispatcher.dispatch(oldCall, context)).status, 'error')
  assert.deepEqual([...(await mcp.forTurn(first, signal, confirmMcpLaunch)).tools.keys()], [...a.tools.keys()])
  assert.equal(launches, 2)
  assert.equal(await mcp.save({ ...stdio, id: localId, name: 'Renamed Local', credential: undefined }), localId)
  const renamed = await mcp.forTurn(first, signal, confirmMcpLaunch)
  assert.equal(renamed.tools.get(local)?.source.service, 'Renamed Local')
})

