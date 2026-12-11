export interface ReasoningLevel {
  name: string
  effort: string
}

export interface ConfiguredModel {
  id: string
  modelId: string
  name: string
  reasoningLevels: ReasoningLevel[]
  contextWindow?: number
  inputPricePerMillion?: number
  outputPricePerMillion?: number
  cachedInputPricePerMillion?: number
}

export interface ModelService {
  id: string
  name: string
  baseUrl: string
  hasApiKey: boolean
  stream?: boolean
  models: ConfiguredModel[]
}

export interface ModelSettings {
  services: ModelService[]
}

export interface SaveModelServiceInput {
  id: string | null
  name: string
  baseUrl: string
  apiKey: string
  clearApiKey?: boolean
  stream?: boolean
}

export interface SaveModelInput {
  id: string | null
  serviceId: string
  modelId: string
  name?: string
  reasoningLevels?: ReasoningLevel[]
  contextWindow?: number | null
  inputPricePerMillion?: number | null
  outputPricePerMillion?: number | null
  cachedInputPricePerMillion?: number | null
}

export type ModelSettingsResult =
  | { settings: ModelSettings; id: string; error: null }
  | { settings: null; error: string }
