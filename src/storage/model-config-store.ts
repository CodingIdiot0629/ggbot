import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { permitsModelApiKey } from '../agent/models/chat-completions.ts'
import type {
  ConfiguredModel, ModelService, ModelSettings, ReasoningLevel, SaveModelInput, SaveModelServiceInput,
} from '../shared/model-settings.ts'
import { transact } from './database.ts'
import type { SecretStore } from './secret-store.ts'

interface StoredService {
  id: string
  name: string
  baseUrl: string
  secretId: string | null
  streaming: number
}

interface StoredModel extends Omit<
  ConfiguredModel,
  'reasoningLevels' | 'contextWindow' | 'inputPricePerMillion' | 'outputPricePerMillion' | 'cachedInputPricePerMillion'
> {
  serviceId: string
  reasoningLevels: string
  contextWindow: number | null
  inputPricePerMillion: number | null
  outputPricePerMillion: number | null
  cachedInputPricePerMillion: number | null
}

function validatePrice(value: number | null | undefined, label: string): void {
  if (value === undefined || value === null) return
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000) {
    throw new ModelConfigError(label + '必须是非负数字。')
  }
}

export class ModelConfigError extends Error {}

function serializeReasoningLevels(input: unknown): string {
  if (!Array.isArray(input)) throw new ModelConfigError('无法识别思考档位配置。')
  const efforts = new Set<string>()
  const levels: ReasoningLevel[] = []
  for (const level of input) {
    const name = typeof level?.name === 'string' ? level.name.trim() : ''
    const effort = typeof level?.effort === 'string' ? level.effort.trim() : ''
    if (!name || !effort) throw new ModelConfigError('请填写每个档位的名称和实际参数。')
    if (efforts.has(effort)) throw new ModelConfigError('同一个模型的档位参数不能重复。')
    efforts.add(effort)
    levels.push({ name, effort })
  }
  return JSON.stringify(levels)
}

export class ModelConfigStore {
  readonly #db: DatabaseSync
  readonly #secrets: SecretStore

  constructor(db: DatabaseSync, secrets: SecretStore) {
    this.#db = db
    this.#secrets = secrets
    db.exec([
      'CREATE TABLE IF NOT EXISTS model_services (',
      '  id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL,',
      '  secret_id TEXT UNIQUE REFERENCES secrets(id)',
      ') STRICT;',
      'CREATE TABLE IF NOT EXISTS service_models (',
      '  id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES model_services(id),',
      "  model_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', reasoning_levels TEXT NOT NULL DEFAULT '[]',",
      '  UNIQUE (service_id, model_id)',
      ') STRICT;',
    ].join('\n'))
    if (!db.prepare("SELECT 1 FROM pragma_table_info('model_services') WHERE name = 'streaming'").get()) {
      db.exec('ALTER TABLE model_services ADD COLUMN streaming INTEGER NOT NULL DEFAULT 1 CHECK (streaming IN (0, 1))')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('service_models') WHERE name = 'name'").get()) {
      db.exec("ALTER TABLE service_models ADD COLUMN name TEXT NOT NULL DEFAULT ''")
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('service_models') WHERE name = 'reasoning_levels'").get()) {
      db.exec("ALTER TABLE service_models ADD COLUMN reasoning_levels TEXT NOT NULL DEFAULT '[]'")
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('service_models') WHERE name = 'context_window'").get()) {
      db.exec('ALTER TABLE service_models ADD COLUMN context_window INTEGER')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('service_models') WHERE name = 'input_price_per_million'").get()) {
      db.exec('ALTER TABLE service_models ADD COLUMN input_price_per_million REAL')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('service_models') WHERE name = 'output_price_per_million'").get()) {
      db.exec('ALTER TABLE service_models ADD COLUMN output_price_per_million REAL')
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('service_models') WHERE name = 'cached_input_price_per_million'").get()) {
      db.exec('ALTER TABLE service_models ADD COLUMN cached_input_price_per_million REAL')
    }
    this.#migrateSingleModel()
  }

  getSettings(): ModelSettings {
    const rows = this.#db.prepare(
      'SELECT id, name, base_url AS baseUrl, secret_id AS secretId, streaming FROM model_services ORDER BY rowid',
    ).all() as unknown as StoredService[]
    const services = new Map<string, ModelService>()
    for (const { id, name, baseUrl, secretId, streaming } of rows) {
      services.set(id, { id, name, baseUrl, hasApiKey: secretId !== null, stream: streaming === 1, models: [] })
    }
    const models = this.#db.prepare([
      'SELECT id, service_id AS serviceId, model_id AS modelId, name, reasoning_levels AS reasoningLevels,',
      'context_window AS contextWindow, input_price_per_million AS inputPricePerMillion,',
      'output_price_per_million AS outputPricePerMillion, cached_input_price_per_million AS cachedInputPricePerMillion',
      'FROM service_models ORDER BY rowid',
    ].join(' ')).all() as unknown as StoredModel[]
    for (const { serviceId, reasoningLevels, contextWindow, inputPricePerMillion, outputPricePerMillion, cachedInputPricePerMillion, ...model } of models) {
      services.get(serviceId)?.models.push({
        ...model,
        reasoningLevels: JSON.parse(reasoningLevels),
        ...(contextWindow === null ? {} : { contextWindow }),
        ...(inputPricePerMillion === null ? {} : { inputPricePerMillion }),
        ...(outputPricePerMillion === null ? {} : { outputPricePerMillion }),
        ...(cachedInputPricePerMillion === null ? {} : { cachedInputPricePerMillion }),
      })
    }
    return { services: [...services.values()] }
  }

  getModelMetadata(modelRef: string): {
    modelId: string
    name: string
    contextWindow?: number
    inputPricePerMillion?: number
    outputPricePerMillion?: number
    cachedInputPricePerMillion?: number
  } | null {
    const row = this.#db.prepare([
      'SELECT model_id AS modelId, name, context_window AS contextWindow,',
      'input_price_per_million AS inputPricePerMillion, output_price_per_million AS outputPricePerMillion,',
      'cached_input_price_per_million AS cachedInputPricePerMillion',
      'FROM service_models WHERE id = ?',
    ].join(' ')).get(modelRef) as {
      modelId: string
      name: string
      contextWindow: number | null
      inputPricePerMillion: number | null
      outputPricePerMillion: number | null
      cachedInputPricePerMillion: number | null
    } | undefined
    if (!row) return null
    return {
      modelId: row.modelId,
      name: row.name || row.modelId,
      ...(row.contextWindow === null ? {} : { contextWindow: row.contextWindow }),
      ...(row.inputPricePerMillion === null ? {} : { inputPricePerMillion: row.inputPricePerMillion }),
      ...(row.outputPricePerMillion === null ? {} : { outputPricePerMillion: row.outputPricePerMillion }),
      ...(row.cachedInputPricePerMillion === null ? {} : { cachedInputPricePerMillion: row.cachedInputPricePerMillion }),
    }
  }

  getFirstModelRef(): string | null {
    const model = this.#db.prepare([
      'SELECT m.id FROM model_services s JOIN service_models m ON m.service_id = s.id',
      'ORDER BY s.rowid, m.rowid LIMIT 1',
    ].join(' ')).get()
    return (model?.id as string | undefined) ?? null
  }

  hasModel(id: string): boolean {
    return this.getReasoningLevels(id) !== null
  }

  getReasoningLevels(id: string): ReasoningLevel[] | null {
    const model = this.#db.prepare(`SELECT m.reasoning_levels FROM service_models m
      JOIN model_services s ON s.id = m.service_id WHERE m.id = ?`).get(id)
    return model ? JSON.parse(model.reasoning_levels as string) : null
  }

  async getConnection(modelRef: string): Promise<{
    baseUrl: string
    modelId: string
    apiKey: string | null
    reasoningLevels: ReasoningLevel[]
    contextWindow?: number
    stream?: boolean
  } | null> {
    const model = this.#db.prepare([
      'SELECT s.base_url AS baseUrl, m.model_id AS modelId, s.secret_id AS secretId, m.reasoning_levels AS reasoningLevels, m.context_window AS contextWindow, s.streaming',
      'FROM service_models m JOIN model_services s ON s.id = m.service_id WHERE m.id = ?',
    ].join(' ')).get(modelRef) as Pick<StoredService, 'baseUrl' | 'secretId' | 'streaming'> & Pick<StoredModel, 'modelId' | 'reasoningLevels' | 'contextWindow'> | undefined
    if (!model) return null
    const apiKey = model.secretId === null ? null : await this.#secrets.read(model.secretId)
    return { baseUrl: model.baseUrl, modelId: model.modelId, apiKey, reasoningLevels: JSON.parse(model.reasoningLevels),
      ...(model.streaming === 0 ? { stream: false } : {}),
      ...(model.contextWindow === null ? {} : { contextWindow: model.contextWindow }) }
  }

  async saveService({ id, name, baseUrl, apiKey, clearApiKey, stream }: SaveModelServiceInput): Promise<string> {
    if (clearApiKey && apiKey) throw new ModelConfigError('请选择清除已保存的 API Key，或填写一个新 Key。')
    if (apiKey && !permitsModelApiKey(new URL(baseUrl))) throw new ModelConfigError('携带 API Key 的远程服务必须使用 HTTPS。')
    const ciphertext = apiKey ? await this.#secrets.encrypt(apiKey) : null

    return transact(this.#db, () => {
      const previous = id === null ? null : this.#getService(id)
      const serviceId = id ?? randomUUID()
      const sameOrigin = !previous || new URL(previous.baseUrl).origin === new URL(baseUrl).origin
      if (previous?.secretId && !sameOrigin && !ciphertext && clearApiKey === false) {
        throw new ModelConfigError('更换服务来源时，请填写新的 API Key，或勾选清除已保存的 Key。')
      }
      let secretId = !clearApiKey && previous?.secretId && sameOrigin
        ? previous.secretId : null
      if (secretId && !permitsModelApiKey(new URL(baseUrl))) {
        throw new ModelConfigError('请改用 HTTPS，或清除该服务的 API Key。')
      }
      if (ciphertext) {
        secretId = randomUUID()
        this.#secrets.insert(secretId, ciphertext)
      }

      if (previous) {
        this.#db.prepare('UPDATE model_services SET name = ?, base_url = ?, secret_id = ?, streaming = ? WHERE id = ?')
          .run(name, baseUrl, secretId, stream === undefined ? previous.streaming : Number(stream), serviceId)
      } else {
        this.#insertService(serviceId, name, baseUrl, secretId, stream)
      }
      if (previous?.secretId && previous.secretId !== secretId) this.#secrets.delete(previous.secretId)
      return serviceId
    })
  }

  saveModel({
    id, serviceId, modelId, name, reasoningLevels, contextWindow,
    inputPricePerMillion, outputPricePerMillion, cachedInputPricePerMillion,
  }: SaveModelInput): string {
    if (contextWindow != null && (!Number.isSafeInteger(contextWindow) || contextWindow < 1024)) {
      throw new ModelConfigError('上下文窗口必须是至少 1024 的正整数。')
    }
    validatePrice(inputPricePerMillion, '输入单价')
    validatePrice(outputPricePerMillion, '输出单价')
    validatePrice(cachedInputPricePerMillion, '缓存命中输入单价')
    const levels = reasoningLevels === undefined ? null : serializeReasoningLevels(reasoningLevels)
    return transact(this.#db, () => {
      this.#getService(serviceId)
      const duplicate = this.#db.prepare(
        'SELECT id FROM service_models WHERE service_id = ? AND model_id = ?',
      ).get(serviceId, modelId)
      if (duplicate && duplicate.id !== id) throw new ModelConfigError('该服务已配置此模型 ID。')

      if (id === null) {
        const modelRef = randomUUID()
        this.#insertModel(modelRef, serviceId, modelId, name ?? '', levels ?? '[]')
        if (contextWindow != null) this.#db.prepare('UPDATE service_models SET context_window = ? WHERE id = ?').run(contextWindow, modelRef)
        if (inputPricePerMillion != null) {
          this.#db.prepare('UPDATE service_models SET input_price_per_million = ? WHERE id = ?').run(inputPricePerMillion, modelRef)
        }
        if (outputPricePerMillion != null) {
          this.#db.prepare('UPDATE service_models SET output_price_per_million = ? WHERE id = ?').run(outputPricePerMillion, modelRef)
        }
        if (cachedInputPricePerMillion != null) {
          this.#db.prepare('UPDATE service_models SET cached_input_price_per_million = ? WHERE id = ?').run(cachedInputPricePerMillion, modelRef)
        }
        return modelRef
      }

      const updated = this.#db.prepare([
        'UPDATE service_models SET model_id = ?, name = COALESCE(?, name),',
        'reasoning_levels = COALESCE(?, reasoning_levels) WHERE id = ? AND service_id = ?',
      ].join(' ')).run(modelId, name ?? null, levels, id, serviceId)
      if (updated.changes === 0) throw new ModelConfigError('找不到此服务下的模型。')
      if (contextWindow !== undefined) this.#db.prepare('UPDATE service_models SET context_window = ? WHERE id = ?').run(contextWindow, id)
      if (inputPricePerMillion !== undefined) {
        this.#db.prepare('UPDATE service_models SET input_price_per_million = ? WHERE id = ?').run(inputPricePerMillion, id)
      }
      if (outputPricePerMillion !== undefined) {
        this.#db.prepare('UPDATE service_models SET output_price_per_million = ? WHERE id = ?').run(outputPricePerMillion, id)
      }
      if (cachedInputPricePerMillion !== undefined) {
        this.#db.prepare('UPDATE service_models SET cached_input_price_per_million = ? WHERE id = ?').run(cachedInputPricePerMillion, id)
      }
      return id
    })
  }

  deleteModel(id: string, serviceId: string): string {
    return transact(this.#db, () => {
      const deleted = this.#db.prepare('DELETE FROM service_models WHERE id = ? AND service_id = ?').run(id, serviceId)
      if (deleted.changes === 0) throw new ModelConfigError('找不到此服务下的模型。')
      return id
    })
  }

  deleteService(id: string): string {
    return transact(this.#db, () => {
      const service = this.#getService(id)
      this.#db.prepare('DELETE FROM service_models WHERE service_id = ?').run(id)
      this.#db.prepare('DELETE FROM model_services WHERE id = ?').run(id)
      if (service.secretId) this.#secrets.delete(service.secretId)
      return id
    })
  }

  #getService(id: string): StoredService {
    const service = this.#db.prepare(
      'SELECT id, name, base_url AS baseUrl, secret_id AS secretId, streaming FROM model_services WHERE id = ?',
    ).get(id) as StoredService | undefined
    if (!service) throw new ModelConfigError('找不到此模型服务。')
    return service
  }

  #insertService(id: string, name: string, baseUrl: string, secretId: string | null, stream = true): void {
    this.#db.prepare('INSERT INTO model_services (id, name, base_url, secret_id, streaming) VALUES (?, ?, ?, ?, ?)')
      .run(id, name, baseUrl, secretId, Number(stream))
  }

  #insertModel(id: string, serviceId: string, modelId: string, name = '', reasoningLevels = '[]'): void {
    this.#db.prepare('INSERT INTO service_models (id, service_id, model_id, name, reasoning_levels) VALUES (?, ?, ?, ?, ?)')
      .run(id, serviceId, modelId, name, reasoningLevels)
  }

  #migrateSingleModel(): void {
    if (!this.#db.prepare("SELECT name FROM sqlite_schema WHERE name = 'model_config' AND type = 'table'").get()) return

    transact(this.#db, () => {
      const previous = this.#db.prepare('SELECT base_url, model_id, secret_id FROM model_config WHERE id = 1').get()
      if (previous) {
        const serviceId = randomUUID()
        const modelRef = randomUUID()
        const secret = this.#db.prepare('SELECT id FROM secrets WHERE id = ?').get(previous.secret_id as string | null)
        this.#insertService(serviceId, '', previous.base_url as string, (secret?.id as string | undefined) ?? null)
        this.#insertModel(modelRef, serviceId, previous.model_id as string)
      }
      this.#db.exec('DROP TABLE model_config')
    })
  }
}
