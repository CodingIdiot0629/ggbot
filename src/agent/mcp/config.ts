import { isAbsolute } from 'node:path'
import { record } from '../http-response.ts'
import type { McpServiceInput } from '../../shared/mcp.ts'
import { McpError } from '../../storage/mcp-store.ts'

function text(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0')
}

export function normalizeMcpUrl(value: unknown): string | null {
  try {
    if (!text(value, 4096)) return null
    const url = new URL(value.trim())
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]'
      || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)
    return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
      && !url.username && !url.password && !url.hash ? url.href : null
  } catch {
    return null
  }
}

export function parseMcpInput(input: unknown): McpServiceInput {
  const value = record(input)
  const connection = record(value?.connection)
  if (!value || (value.id !== null && (!text(value.id, 1024) || !value.id.trim()))
    || !text(value.name, 120) || !value.name.trim() || /[\r\n]/.test(value.name)
    || typeof value.enabled !== 'boolean' || !connection) {
    throw new McpError('请输入有效的 MCP 服务名称和配置。')
  }

  const { id, name, enabled, credential } = value
  const base = { id, name: name.trim(), enabled }
  if (connection.transport === 'stdio') {
    const { command, args, cwd } = connection
    if (!text(command, 4096) || !command.trim() || /[\r\n]/.test(command)
      || !Array.isArray(args) || args.length > 256 || !args.every((arg) => text(arg, 4096))
      || (cwd !== null && (!text(cwd, 4096) || !isAbsolute(cwd)))) {
      throw new McpError('请输入本地可执行文件、参数和有效的绝对启动目录。')
    }
    if (credential != null && (!record(credential) || Object.keys(credential).length > 128 ||
      !Object.entries(credential).every(([key, entry]) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) && text(entry, 8192)))) {
      throw new McpError('环境变量须为 JSON 对象，且每个值须为字符串。')
    }
    return { ...base, connection: { transport: 'stdio', command: command.trim(), args, cwd }, credential: credential as Record<string, string> | null | undefined }
  }

  if (connection.transport === 'http') {
    const url = normalizeMcpUrl(connection.url)
    if (!url) {
      throw new McpError('请输入 HTTPS MCP 端点。本机回环地址可使用 HTTP，凭据请填入 Token 字段。')
    }
    if (credential != null && (!text(credential, 8192) || !/^[A-Za-z0-9._~+/-]+=*$/.test(credential))) {
      throw new McpError('请输入有效的 Bearer Token。')
    }
    return { ...base, connection: { transport: 'http', url }, credential }
  }
  throw new McpError('请选择 MCP 传输方式。')
}

