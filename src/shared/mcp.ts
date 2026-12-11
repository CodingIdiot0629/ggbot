export type McpConnection =
  | { transport: 'stdio'; command: string; args: string[]; cwd: string | null }
  | { transport: 'http'; url: string }

export interface McpService {
  id: string
  name: string
  enabled: boolean
  connection: McpConnection
  hasCredential: boolean
}

export interface McpServiceInput {
  id: string | null
  name: string
  enabled: boolean
  connection: McpConnection
  // Omitted keeps the current value. Null removes it.
  credential?: string | Record<string, string> | null
}

export interface McpAssociations {
  serviceIds: string[]
  inheritedServiceIds: string[]
}

export interface McpToolSource {
  service: string
  tool: string
}

export interface McpCatalogEndpoint {
  url: string
  bearer: 'required' | 'optional' | null
}

export interface McpCatalogEntry {
  name: string
  title: string
  version: string
  description: string
  endpoints: McpCatalogEndpoint[]
  unavailable: string | null
}

export interface McpCatalogPage {
  entries: McpCatalogEntry[]
  nextCursor: string | null
}

export interface McpCatalogSelection {
  name: string
  version: string
  url: string
}

export interface McpImportResult {
  service: McpService
  added: boolean
}

export type McpResult<T> = { value: T } | { error: string }

