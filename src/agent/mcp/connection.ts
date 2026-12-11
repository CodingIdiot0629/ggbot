import { realpath, stat } from 'node:fs/promises'
import {
  Client, ProtocolError, SdkError, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport, type Tool,
  UnauthorizedError,
} from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import type { McpConnection, McpServiceInput } from '../../shared/mcp.ts'
import { McpError } from '../../storage/mcp-store.ts'
import { withAbort } from '../permissions/abort.ts'
import { mcpSchemaValidator } from './schema.ts'

const discoveryTimeout = 12_000
const toolTimeout = 60_000
type LocalConnection = Extract<McpConnection, { transport: 'stdio' }>

export interface McpLaunch {
  name: string
  command: string
  args: readonly string[]
  cwd: string
}
export type ConfirmMcpLaunch = (launch: McpLaunch, signal: AbortSignal) => Promise<boolean>

export async function launchDetails(
  name: string, connection: LocalConnection, workspace: string | null,
): Promise<McpLaunch> {
  try {
    const cwd = await realpath(connection.cwd ?? workspace ?? process.cwd())
    if (!(await stat(cwd)).isDirectory()) throw new Error()
    return { name, command: connection.command, args: connection.args, cwd }
  } catch {
    throw new McpError('找不到 MCP 启动目录，请检查目录或会话工作区。')
  }
}

function connectionError(error: unknown, local: boolean, signal: AbortSignal, calling = false): McpError {
  if (error instanceof McpError) return error
  if (signal.aborted || (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)) {
    return new McpError(calling ? 'MCP 调用超时，执行结果未知。' : 'MCP 连接或工具发现超时，请检查服务是否有响应。')
  }
  if (error instanceof UnauthorizedError || (error instanceof SdkHttpError && [401, 403].includes(error.status))) {
    return new McpError('MCP 服务拒绝访问，请检查 Bearer Token 及其权限。')
  }
  if (error instanceof SdkHttpError) {
    return new McpError('MCP 服务返回 HTTP ' + error.status + (calling ? '，执行结果未知。' : '，请检查 MCP 端点。'))
  }
  if (local && error instanceof Error && 'code' in error && ['ENOENT', 'EACCES'].includes(String(error.code))) {
    return new McpError('无法启动 MCP 命令，请检查可执行文件和运行权限。')
  }
  if (!calling && error instanceof SdkError && error.code === SdkErrorCode.InvalidResult) {
    return new McpError('MCP 服务响应格式无效，请检查服务与 MCP 协议的兼容性。')
  }
  if (calling) {
    if (error instanceof ProtocolError) return new McpError('MCP 服务拒绝了调用（协议错误 ' + error.code + '）。')
    return new McpError('MCP 调用连接中断或响应无效，执行结果未知。')
  }
  return new McpError(local ? 'MCP 子进程未能建立连接，请检查命令和参数。'
    : '无法连接 MCP 服务，请检查端点、网络和服务状态。')
}

export async function connectMcp(
  config: McpConnection, credential: McpServiceInput['credential'], launch: McpLaunch | undefined, signal: AbortSignal,
) {
  signal.throwIfAborted()
  const local = config.transport === 'stdio'
  const secrets = typeof credential === 'string' ? [credential] : Object.values(credential ?? {})
  const variants = [...new Set(secrets.filter(Boolean).flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]))]
    .sort((a, b) => b.length - a.length)
  const patterns = variants.map((secret) => {
    const escaped = secret.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
    return secret.length < 4 ? '(?<![\\w])' + escaped + '(?![\\w])' : escaped
  })
  const secretPattern = patterns.length ? new RegExp(patterns.join('|'), 'g') : undefined
  const redact = (value: string) => secretPattern ? value.replace(secretPattern, '[凭据已隐藏]') : value

  function sanitize<T>(value: T): T {
    if (!secretPattern) return value
    return JSON.parse(JSON.stringify(value, function (key, entry) {
      if (redact(key) !== key) return undefined
      return typeof entry === 'string' ? redact(entry) : entry
    }))
  }

  const transport = config.transport === 'http'
    ? new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { redirect: 'error', headers: typeof credential === 'string'
        ? { Authorization: 'Bearer ' + credential } : {} },
      // Fetch rejects all redirects under requestInit.redirect.
      redirectPolicy: 'follow',
    })
    : new StdioClientTransport({
      command: launch!.command, args: [...launch!.args], cwd: launch!.cwd, stderr: 'ignore',
      env: typeof credential === 'object' && credential !== null ? credential : undefined,
    })
  const client = new Client({ name: 'ggbot', version: '0.1.0' }, {
    versionNegotiation: { mode: 'auto', ...(local && { probe: { timeoutMs: 5_000 } }) },
    jsonSchemaValidator: mcpSchemaValidator,
  })
  let closed = false
  let spawnError: Error | undefined
  client.onerror = (error) => {
    if (local && 'code' in error && ['ENOENT', 'EACCES'].includes(String(error.code))) spawnError = error
  }
  let closing: Promise<void> | undefined
  client.onclose = () => { closed = true }

  function close(): Promise<void> {
    closed = true
    return closing ??= (async () => {
      try {
        if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
          await withAbort(AbortSignal.timeout(2_000), () => transport.terminateSession())
        }
      } catch {
        // Always release the client, including when the server cannot terminate the session.
      } finally {
        await client.close()
      }
    })()
  }

  const connecting = AbortSignal.any([signal, AbortSignal.timeout(discoveryTimeout)])
  try {
    await withAbort(connecting, () => client.connect(transport, { signal: connecting, timeout: discoveryTimeout }))
  } catch (error) {
    await close()
    signal.throwIfAborted()
    throw connectionError(spawnError ?? error, local, connecting)
  }

  return {
    get closed() { return closed },
    close,
    redact,
    async list(signal: AbortSignal) {
      const request = AbortSignal.any([signal, AbortSignal.timeout(discoveryTimeout)])
      try {
        if (!client.getServerCapabilities()?.tools) return []
        const { tools } = await client.listTools(undefined, { signal: request, timeout: discoveryTimeout })
        return tools
      } catch (error) {
        signal.throwIfAborted()
        throw connectionError(error, local, request)
      }
    },
    async call(tool: Tool, args: Record<string, unknown>, signal: AbortSignal) {
      let result
      try {
        result = await client.callTool({ name: tool.name, arguments: args }, { signal, timeout: toolTimeout, toolDefinition: tool })
      } catch (error) {
        signal.throwIfAborted()
        throw connectionError(error, local, signal, true)
      }
      const output = sanitize({
        content: result.content,
        ...(result.structuredContent !== undefined && { structuredContent: result.structuredContent }),
      })
      if (result.isError) {
        const message = output.content?.flatMap((item) => item.type === 'text' ? [item.text] : []).join('\n')
        throw new McpError(message ? 'MCP 工具执行失败。\n' + message : 'MCP 工具执行失败。')
      }
      return output
    },
  }
}

