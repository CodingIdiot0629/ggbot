import { BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'
import { McpRegistry } from '../../agent/mcp/registry.ts'
import type { ConfirmMcpLaunch } from '../../agent/mcp/connection.ts'
import type { McpServices } from '../../agent/mcp/services.ts'
import type { McpResult } from '../../shared/mcp.ts'
import { McpError } from '../../storage/mcp-store.ts'
import type { SessionStore } from '../../storage/session-store.ts'
import { chatChannels } from '../ipc-contracts.ts'

export function confirmMcpLaunch(sender: WebContents): ConfirmMcpLaunch {
  return async ({ name, command, args, cwd }, signal) => {
    const window = sender.isDestroyed() ? null : BrowserWindow.fromWebContents(sender)
    if (!window || signal.aborted) return false
    const result = await dialog.showMessageBox(window, {
      type: 'question', title: '启动本地 MCP 服务', message: '允许启动「' + name + '」？',
      detail: '可执行文件  ' + command + '\n参数  ' + JSON.stringify(args) + '\n启动目录  ' + cwd,
      buttons: ['取消', '启动'], defaultId: 0, cancelId: 0, noLink: true, signal,
    })
    return !signal.aborted && result.response === 1
  }
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !!value.trim()
}

async function reply<T>(operation: () => T | Promise<T>): Promise<McpResult<T>> {
  try {
    return { value: await operation() }
  } catch (error) {
    return { error: error instanceof McpError ? error.message : '无法完成 MCP 操作，请检查设置后重试。' }
  }
}

export function registerMcpHandlers(services: McpServices, sessions: SessionStore): void {
  const registry = new McpRegistry()
  ipcMain.handle(chatChannels.listMcpServices, () => services.list())
  ipcMain.handle(chatChannels.browseMcpCatalog, (_event, query: unknown, cursor: unknown) =>
    reply(() => registry.browse(query, cursor)))
  ipcMain.handle(chatChannels.importMcpCatalogService, (_event, selection: unknown) => reply(async () => {
    const { title, endpoint } = await registry.resolve(selection)
    return services.importEndpoint(title, endpoint.url)
  }))
  ipcMain.handle(chatChannels.saveMcpService, (_event, input: unknown) => reply(() => services.save(input)))
  ipcMain.handle(chatChannels.enableMcpService, (_event, serviceId: unknown, enabled: unknown) => reply(() => {
    if (!id(serviceId) || typeof enabled !== 'boolean') throw new McpError('无法识别 MCP 服务。')
    services.setEnabled(serviceId, enabled)
    return null
  }))
  ipcMain.handle(chatChannels.testMcpService, ({ sender }, input: unknown) => reply(async () => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    sender.once('destroyed', abort)
    try {
      return await services.test(input, confirmMcpLaunch(sender), controller.signal)
    } finally {
      sender.off('destroyed', abort)
    }
  }))
  ipcMain.handle(chatChannels.getMcpAssociations, (_event, scope: unknown, scopeId: unknown) => {
    if ((scope !== 'project' && scope !== 'session') || !id(scopeId)) throw new McpError('无法识别项目或会话。')
    return sessions.getMcpAssociations(scope, scopeId)
  })
  ipcMain.handle(chatChannels.saveMcpAssociations, (_event, scope: unknown, scopeId: unknown, serviceIds: unknown) => reply(() => {
    if ((scope !== 'project' && scope !== 'session') || !id(scopeId) || !Array.isArray(serviceIds) || !serviceIds.every(id)) {
      throw new McpError('无法识别项目、会话或 MCP 服务。')
    }
    if (!sessions.saveMcpAssociations(scope, scopeId, serviceIds)) throw new McpError('找不到此项目或会话。')
    return null
  }))
}

