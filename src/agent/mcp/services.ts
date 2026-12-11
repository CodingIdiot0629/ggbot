import { createHash } from 'node:crypto'
import type { SessionSummary } from '../../shared/chat.ts'
import type { McpImportResult } from '../../shared/mcp.ts'
import { McpError, type McpStore, type StoredMcpService } from '../../storage/mcp-store.ts'
import type { SessionStore } from '../../storage/session-store.ts'
import { withAbort } from '../permissions/abort.ts'
import { ToolRunError, type ExternalTool } from '../tools/tool-registry.ts'
import { connectMcp, launchDetails, type ConfirmMcpLaunch } from './connection.ts'
import { parseMcpInput } from './config.ts'
import { mcpSchemaValidator } from './schema.ts'

const idleMs = 5 * 60_000
type Connection = Awaited<ReturnType<typeof connectMcp>>

type AssociationStore = Pick<SessionStore, 'getMcpAssociations'>

interface Entry {
  service: StoredMcpService
  controller: AbortController
  opening: Promise<Connection>
  cwd?: string
  active: number
  idle?: ReturnType<typeof setTimeout>
}

function message(error: unknown): string {
  return error instanceof McpError ? error.message : '无法使用 MCP 服务，请检查连接配置。'
}

function modelName(serviceId: string, toolName: string): string {
  const label = toolName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 28)
  const hash = createHash('sha256').update(JSON.stringify([serviceId, toolName])).digest('hex').slice(0, 30)
  return 'mcp_' + label + '_' + hash
}

export class McpServices {
  readonly #store: McpStore
  readonly #sessions: AssociationStore
  readonly #connections = new Map<string, Map<string, Entry>>()
  readonly #approvedLaunches = new Map<string, Set<string>>()
  readonly #closing = new Set<Promise<void>>()
  readonly #shutdown = new AbortController()

  constructor(store: McpStore, sessions: AssociationStore) {
    this.#store = store
    this.#sessions = sessions
  }

  list() {
    return this.#store.list()
  }

  async save(input: unknown): Promise<string> {
    const { id } = await this.#store.save(parseMcpInput(input))
    this.#invalidate(id)
    return id
  }

  importEndpoint(name: string, url: string): McpImportResult {
    const input = parseMcpInput({ id: null, name, enabled: true, connection: { transport: 'http', url } })
    if (input.connection.transport !== 'http') throw new McpError('无法识别所选的远程 MCP 服务。')
    return this.#store.importEndpoint(input.name, input.connection)
  }

  setEnabled(id: string, enabled: boolean): void {
    if (!this.#store.get(id)) throw new McpError('找不到此 MCP 服务。')
    if (this.#store.setEnabled(id, enabled)) this.#invalidate(id)
  }

  test(input: unknown, confirm: ConfirmMcpLaunch, signal: AbortSignal): Promise<string[]> {
    const result = this.#test(input, confirm, signal)
    this.#track(result)
    return result
  }

  async #test(input: unknown, confirm: ConfirmMcpLaunch, signal: AbortSignal): Promise<string[]> {
    const config = parseMcpInput(input)
    const existing = this.#store.existing(config)
    const request = AbortSignal.any([signal, this.#shutdown.signal])
    const { connection: parameters } = config
    const launch = parameters.transport === 'stdio'
      ? await withAbort(request, () => launchDetails(config.name, parameters, null)) : undefined
    if (launch && !await withAbort(request, () => confirm(launch, request))) {
      throw new McpError('已取消本地 MCP 启动。')
    }
    if (existing && this.#store.get(existing.id)?.revision !== existing.revision) {
      throw new McpError('此服务已被修改，请重新打开配置。')
    }
    const credential = config.credential === undefined ? await this.#store.credential(existing?.secretId ?? null) : config.credential
    request.throwIfAborted()
    const connection = await connectMcp(config.connection, credential, launch, request)
    try {
      return (await connection.list(request)).map(({ name }) => connection.redact(name))
    } finally {
      await connection.close()
    }
  }

  async forTurn(session: SessionSummary, signal: AbortSignal, confirm?: ConfirmMcpLaunch, associationSessionId = session.id) {
    const associations = this.#sessions.getMcpAssociations('session', associationSessionId)
    const ids = new Set([...(associations?.serviceIds ?? []), ...(associations?.inheritedServiceIds ?? [])])
    const services = [...ids].map((id) => this.#store.get(id)).filter((service): service is StoredMcpService => service !== undefined && service.enabled)
    const revisions = new Map(services.map(({ id, revision }) => [id, revision]))
    const entries = this.#connections.get(session.id) ?? new Map<string, Entry>()
    if (services.length) this.#connections.set(session.id, entries)
    for (const [id, entry] of entries) {
      if (revisions.get(id) !== entry.service.revision) this.#release(entries, id)
    }
    const tools = new Map<string, ExternalTool>()
    const issues: string[] = []
    await Promise.all(services.map(async (service) => {
      const { id, name, revision } = service
      let entry: Entry | undefined
      try {
        const workspace = session.workspacePath ?? session.projectPath
        const { connection: parameters } = service
        const request = AbortSignal.any([signal, this.#shutdown.signal])
        const launch = parameters.transport === 'stdio'
          ? await withAbort(request, () => launchDetails(name, parameters, workspace)) : undefined
        signal.throwIfAborted()
        this.#checkService(service)
        entry = entries.get(id)
        if (entry && (entry.cwd !== launch?.cwd || (await entry.opening).closed)) {
          this.#release(entries, id)
          entry = undefined
        }
        if (!entry) {
          this.#checkService(service)
          const controller = new AbortController()
          const openingSignal = AbortSignal.any([request, controller.signal])
          const opening = (async () => {
            if (launch && !this.#approvedLaunches.get(id)?.has(launch.cwd)) {
              if (!confirm || !await withAbort(openingSignal, () => confirm(launch, openingSignal))) {
                throw new McpError('未确认启动本地 MCP 服务。')
              }
              this.#checkService(service)
              const approved = this.#approvedLaunches.get(id) ?? new Set<string>()
              approved.add(launch.cwd)
              this.#approvedLaunches.set(id, approved)
            }
            const credential = await this.#store.credential(service.secretId)
            this.#checkService(service)
            return connectMcp(parameters, credential, launch, openingSignal)
          })()
          entry = { service, controller, opening, cwd: launch?.cwd, active: 0 }
          entries.set(id, entry)
        }
        const current = entry
        const connection = await current.opening
        const remoteTools = await this.#use(entries, id, current, () =>
          connection.list(AbortSignal.any([signal, current.controller.signal])))
        this.#checkService(service)
        let invalidTool = false
        for (const tool of remoteTools) {
          try {
            const { name: toolName, inputSchema } = tool
            const alias = modelName(id, toolName)
            if (tools.has(alias) || connection.redact(toolName) !== toolName
              || connection.redact(JSON.stringify(inputSchema)) !== JSON.stringify(inputSchema)) throw new Error()
            const validate = mcpSchemaValidator.getValidator(inputSchema)
            const available = () => {
              this.#checkService({ id, revision })
              if (current.controller.signal.aborted || connection.closed) {
                throw new McpError('MCP 连接已释放，请在下一轮重新连接。')
              }
            }
            tools.set(alias, {
              definition: {
                name: alias,
                description: connection.redact(tool.description ?? ''),
                parameters: inputSchema,
              },
              source: { service: name, tool: toolName },
              label: name + ' · ' + toolName,
              permission: 'ask',
              validate: (args) => validate(args).valid,
              check: () => {
                try { available() } catch (error) { throw new ToolRunError(message(error)) }
              },
              run: (args, { signal }) => this.#use(entries, id, current, async () => {
                try {
                  available()
                  return await connection.call(tool, args, AbortSignal.any([signal, current.controller.signal]))
                } catch (error) {
                  throw new ToolRunError(message(error))
                }
              }),
            })
          } catch {
            invalidTool = true
          }
        }
        if (invalidTool) issues.push(name + ' · 部分工具的名称或输入结构无效。')
      } catch (error) {
        if (entry && entries.get(id) === entry) this.#release(entries, id)
        if (!signal.aborted) issues.push(name + ' · ' + message(error))
      }
    }))
    if (!entries.size && this.#connections.get(session.id) === entries) this.#connections.delete(session.id)
    signal.throwIfAborted()
    return {
      tools: new Map([...tools].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
      issues: issues.sort(),
    }
  }

  async #use<T>(entries: Map<string, Entry>, key: string, entry: Entry, operation: () => Promise<T>): Promise<T> {
    entry.active++
    clearTimeout(entry.idle)
    try {
      return await operation()
    } finally {
      if (--entry.active === 0 && entries.get(key) === entry) {
        entry.idle = setTimeout(() => this.#release(entries, key), idleMs).unref()
      }
    }
  }

  #checkService({ id, revision }: Pick<StoredMcpService, 'id' | 'revision'>): void {
    this.#shutdown.signal.throwIfAborted()
    const record = this.#store.get(id)
    if (!record?.enabled) throw new McpError('MCP 服务已停用。')
    if (record.revision !== revision) throw new McpError('MCP 服务配置已变更，请在下一轮重新连接。')
  }

  #track(operation: Promise<unknown>): void {
    const settled = operation.then(() => {}, () => {})
    this.#closing.add(settled)
    void settled.then(() => this.#closing.delete(settled))
  }

  #release(entries: Map<string, Entry>, key: string): void {
    const entry = entries.get(key)
    if (!entry) return
    entries.delete(key)
    clearTimeout(entry.idle)
    entry.controller.abort()
    this.#track(entry.opening.then((connection) => connection.close()))
  }

  #invalidate(id: string): void {
    this.#approvedLaunches.delete(id)
    for (const entries of this.#connections.values()) this.#release(entries, id)
  }

  closeSession(id: string): void {
    const entries = this.#connections.get(id)
    if (!entries) return
    for (const key of entries.keys()) this.#release(entries, key)
    this.#connections.delete(id)
  }

  async close(): Promise<void> {
    this.#shutdown.abort()
    for (const id of this.#connections.keys()) this.closeSession(id)
    await Promise.all(this.#closing)
  }
}

