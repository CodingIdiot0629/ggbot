import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { McpConnection, McpImportResult, McpService, McpServiceInput } from '../shared/mcp.ts'
import { transact } from './database.ts'
import type { SecretStore } from './secret-store.ts'

export class McpError extends Error {}

export interface StoredMcpService extends Omit<McpService, 'hasCredential'> {
  secretId: string | null
  revision: number
}

export function createMcpTables(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS mcp_services (' +
    'id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, connection TEXT NOT NULL, ' +
    'secret_id TEXT, revision INTEGER NOT NULL) STRICT;')
  for (const scope of ['project', 'session']) {
    db.exec('CREATE TABLE IF NOT EXISTS ' + scope + '_mcp (' +
      scope + '_id TEXT NOT NULL REFERENCES ' + scope + 's(id) ON DELETE CASCADE, ' +
      'service_id TEXT NOT NULL REFERENCES mcp_services(id) ON DELETE CASCADE, ' +
      'PRIMARY KEY (' + scope + '_id, service_id)) STRICT;')
  }
}

function readService(row: Record<string, unknown>): StoredMcpService {
  return {
    id: row.id as string, name: row.name as string, enabled: row.enabled === 1,
    connection: JSON.parse(row.connection as string), secretId: row.secret_id as string | null,
    revision: row.revision as number,
  }
}

function publicService({ secretId, revision: _revision, ...record }: StoredMcpService): McpService {
  return { ...record, hasCredential: secretId !== null }
}

type McpSecrets = Pick<SecretStore, 'encrypt' | 'insert' | 'delete' | 'read'>

export class McpStore {
  readonly #db: DatabaseSync
  readonly #secrets: McpSecrets

  constructor(db: DatabaseSync, secrets: McpSecrets) {
    this.#db = db
    this.#secrets = secrets
  }

  list(): McpService[] {
    return this.#db.prepare('SELECT * FROM mcp_services ORDER BY name COLLATE NOCASE, id')
      .all().map((row) => publicService(readService(row)))
  }

  get(id: string): StoredMcpService | undefined {
    const row = this.#db.prepare('SELECT * FROM mcp_services WHERE id = ?').get(id)
    return row && readService(row)
  }

  existing(input: McpServiceInput): StoredMcpService | undefined {
    const existing = input.id === null ? undefined : this.get(input.id)
    if (input.id !== null && !existing) throw new McpError('找不到此 MCP 服务。')
    if (input.credential === undefined && existing?.secretId &&
      JSON.stringify(existing.connection) !== JSON.stringify(input.connection)) {
      throw new McpError('连接参数已更改。请重新填写凭据或移除已保存的凭据。')
    }
    return existing
  }

  async save(input: McpServiceInput): Promise<StoredMcpService> {
    const existing = this.existing(input)
    const { credential } = input
    const id = existing?.id ?? randomUUID()
    const secretId = credential === undefined ? existing?.secretId ?? null : credential === null ? null : randomUUID()
    let ciphertext: Buffer | undefined
    if (credential != null) {
      try {
        ciphertext = await this.#secrets.encrypt(JSON.stringify(credential))
      } catch {
        throw new McpError('无法保存凭据，请检查系统凭据存储。')
      }
    }
    return transact(this.#db, () => {
      if (this.get(id)?.revision !== existing?.revision) {
        throw new McpError('此服务已被修改，请重新打开配置。')
      }
      const revision = (existing?.revision ?? 0) + 1
      if (ciphertext && secretId) this.#secrets.insert(secretId, ciphertext)
      const service = { id, name: input.name, enabled: input.enabled, connection: input.connection, secretId, revision }
      this.#write(service)
      if (existing?.secretId && existing.secretId !== secretId) this.#secrets.delete(existing.secretId)
      return service
    })
  }

  importEndpoint(name: string, connection: Extract<McpConnection, { transport: 'http' }>): McpImportResult {
    return transact(this.#db, () => {
      const row = this.#db.prepare('SELECT * FROM mcp_services WHERE connection = ? ORDER BY rowid LIMIT 1')
        .get(JSON.stringify(connection))
      if (row) return { service: publicService(readService(row)), added: false }
      const service = { id: randomUUID(), name, enabled: true, connection, secretId: null, revision: 1 }
      this.#write(service)
      return { service: publicService(service), added: true }
    })
  }

  #write({ id, name, enabled, connection, secretId, revision }: StoredMcpService): void {
    this.#db.prepare('INSERT INTO mcp_services VALUES (?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled, ' +
      'connection = excluded.connection, secret_id = excluded.secret_id, revision = excluded.revision')
      .run(id, name, Number(enabled), JSON.stringify(connection), secretId, revision)
  }

  setEnabled(id: string, enabled: boolean): boolean {
    return this.#db.prepare('UPDATE mcp_services SET enabled = ?, revision = revision + 1 WHERE id = ? AND enabled <> ?')
      .run(Number(enabled), id, Number(enabled)).changes !== 0
  }

  async credential(secretId: string | null): Promise<McpServiceInput['credential']> {
    if (!secretId) return undefined
    try {
      return JSON.parse(await this.#secrets.read(secretId))
    } catch {
      throw new McpError('无法读取凭据，请检查系统凭据存储或重新保存凭据。')
    }
  }
}

