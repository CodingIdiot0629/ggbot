import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

interface Request {
  id?: string | number
  method: string
  params?: { name?: string; arguments?: { count?: number; labels?: string[] } }
}

const tool = {
  name: 'echo',
  description: 'Echo values from the fixture',
  inputSchema: {
    type: 'object',
    properties: { count: { type: 'integer', minimum: 1 }, labels: { type: 'array', items: { type: 'string' } } },
    required: ['count', 'labels'],
    additionalProperties: false,
  },
}

export function respond({ id, method, params }: Request, server: string, secret?: string, modern = false) {
  if (id === undefined) return undefined
  const base = { jsonrpc: '2.0', id }
  const info = { name: server, version: '1.0.0' }
  if (method === 'server/discover' && modern) {
    return { ...base, result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } }
  }
  if (method === 'initialize') {
    return { ...base, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: info } }
  }
  if (method === 'tools/list') {
    return { ...base, result: { tools: [tool], ...(modern && { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }) } }
  }
  if (method === 'tools/call' && params?.name === tool.name) {
    const details = { server, ...params.arguments, ...(secret && { secret }) }
    return { ...base, result: { content: [{ type: 'text', text: JSON.stringify(details) }], structuredContent: details, ...(modern && { resultType: 'complete' }) } }
  }
  return { ...base, error: { code: -32601, message: 'Method not found' } }
}

if (process.argv[2] === '--mcp-fixture') {
  appendFileSync(process.argv[3], process.pid + '\n')
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on('line', (line) => {
    const result = respond(JSON.parse(line), 'local fixture', process.env.FIXTURE_KEY)
    if (result) process.stdout.write(JSON.stringify(result) + '\n')
  })
}

