import type { ToolApprovalRecord } from '../../shared/approval.ts'
import type { ChatMessage, ToolCall, ToolStatus } from '../../shared/chat.ts'
import type { McpToolSource } from '../../shared/mcp.ts'
import { withAbort } from '../permissions/abort.ts'
import { authorizeTool, type ApprovalContext, type RequestApproval, type ToolPermission } from '../permissions/permissions.ts'
import type { SkillCandidate } from '../skills/skills.ts'
import type { SubagentControls } from '../subagents/types.ts'

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

interface BuiltinParameters {
  type: 'object'
  properties: Record<string,
    | { type: 'string'; description: string; minLength: number; enum?: readonly string[] }
    | { type: 'integer'; description: string; minimum?: number; maximum?: number }
    | { type: 'number'; description: string; minimum?: number; maximum?: number }
    | { type: 'boolean'; description: string }
    | { type: 'array'; description: string; items: Record<string, unknown>; minItems?: number; maxItems?: number }
    | { type: 'object'; description: string; properties?: Record<string, unknown>; additionalProperties?: boolean | Record<string, unknown> }>
  required: string[]
  additionalProperties: false
}

interface Tool {
  definition: ToolDefinition & { parameters: BuiltinParameters }
  label: string
  permission: ToolPermission
  waitOnAbort?: boolean
  run(args: Readonly<Record<string, string>>, context: ToolContext & { callId: string }): Promise<unknown>
}

export interface ExternalTool {
  definition: ToolDefinition
  source: McpToolSource
  label: string
  permission: ToolPermission
  validate(args: Record<string, unknown>): boolean
  check(): void
  run(args: Record<string, unknown>, context: ToolContext): Promise<unknown>
}

interface ToolContext {
  sessionId: string
  workspacePath?: string
  skills?: ReadonlyMap<string, SkillCandidate>
  externalTools?: ReadonlyMap<string, ExternalTool>
  signal: AbortSignal
  requestApproval?: RequestApproval
  approval?: ApprovalContext
  allowedTools?: ReadonlySet<string>
  history?: () => readonly ChatMessage[]
  subagents?: SubagentControls
}

export interface ToolOutcome {
  status: ToolStatus
  text: string
  approval?: ToolApprovalRecord
}

export class ToolRunError extends Error {}

export function toolError(status: Exclude<ToolStatus, 'success'>, error: string, approval?: ToolApprovalRecord): ToolOutcome {
  return { status, text: JSON.stringify({ status, error }), ...(approval ? { approval } : {}) }
}

function argumentsObject(raw: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object')
  return value as Record<string, unknown>
}

function builtinArguments(
  value: Record<string, unknown>,
  schema: BuiltinParameters,
): { parsed: Record<string, string>; approvalArgs: Record<string, unknown> } {
  for (const key of schema.required) {
    if (!Object.hasOwn(value, key)) throw new Error('Missing required argument')
  }
  const parsed: [string, string][] = []
  const approvalArgs: [string, unknown][] = []
  for (const [key, arg] of Object.entries(value)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error('Unknown argument')
    const property = schema.properties[key]
    if (property.type === 'integer') {
      const number = typeof arg === 'string' && /^-?\d+$/.test(arg.trim()) ? Number(arg) : arg
      if (!Number.isSafeInteger(number)) throw new Error('Invalid argument')
      parsed.push([key, String(number)])
      approvalArgs.push([key, String(number)])
    } else if (property.type === 'number') {
      const number = typeof arg === 'string' && arg.trim() !== '' ? Number(arg) : arg
      if (typeof number !== 'number' || !Number.isFinite(number)) throw new Error('Invalid argument')
      parsed.push([key, String(number)])
      approvalArgs.push([key, String(number)])
    } else if (property.type === 'boolean') {
      if (typeof arg !== 'boolean') throw new Error('Invalid argument')
      parsed.push([key, String(arg)])
      approvalArgs.push([key, String(arg)])
    } else if (property.type === 'string') {
      if (typeof arg !== 'string' || arg.trim().length < property.minLength) throw new Error('Invalid argument')
      if (property.enum && !property.enum.includes(arg)) throw new Error('Invalid argument')
      parsed.push([key, arg])
      approvalArgs.push([key, arg])
    } else if (property.type === 'array') {
      if (!Array.isArray(arg)) throw new Error('Invalid argument')
      if (property.minItems !== undefined && arg.length < property.minItems) throw new Error('Invalid argument')
      if (property.maxItems !== undefined && arg.length > property.maxItems) throw new Error('Invalid argument')
      parsed.push([key, JSON.stringify(arg)])
      approvalArgs.push([key, arg])
    } else if (property.type === 'object') {
      if (!arg || typeof arg !== 'object' || Array.isArray(arg)) throw new Error('Invalid argument')
      parsed.push([key, JSON.stringify(arg)])
      approvalArgs.push([key, arg])
    }
  }
  return {
    parsed: Object.fromEntries(parsed),
    approvalArgs: Object.fromEntries(approvalArgs),
  }
}

export class ToolRegistry {
  readonly #tools = new Map<string, Tool>()

  register(tool: Tool): void {
    const { name } = tool.definition
    if (this.#tools.has(name)) throw new Error('Tool already registered: ' + name)
    this.#tools.set(name, tool)
  }

  definitions(): ToolDefinition[] {
    return [...this.#tools.values()].map(({ definition }) => definition)
  }

  async dispatch(call: ToolCall, context: ToolContext): Promise<ToolOutcome> {
    const { signal, requestApproval } = context
    signal.throwIfAborted()
    const tool = this.#tools.get(call.name) ?? context.externalTools?.get(call.name)
    if (!tool) return toolError('error', '找不到该工具。')
    if (context.allowedTools && !context.allowedTools.has(call.name)) return toolError('denied', '当前任务没有该工具权限。')
    const external = 'validate' in tool
    let approval: ToolApprovalRecord | undefined
    try {
      if (external) tool.check()
      let parameters: Record<string, unknown>
      let run: () => Promise<unknown>
      try {
        const args = argumentsObject(call.arguments)
        if (external) {
          if (!tool.validate(args)) throw new Error('Invalid argument')
          parameters = args
          run = () => tool.run(args, context)
        } else {
          const { parsed, approvalArgs } = builtinArguments(args, tool.definition.parameters)
          parameters = approvalArgs
          run = () => tool.run(parsed, { ...context, callId: call.id })
        }
      } catch {
        return toolError('error', '工具参数无效，请按工具定义提供参数。')
      }
      const authorized = await authorizeTool(tool.permission, {
        callId: call.id, toolName: call.name, label: tool.label, arguments: JSON.stringify(parameters),
      }, signal, requestApproval, {
        ...context.approval,
        workspacePath: context.approval?.workspacePath ?? context.workspacePath,
        toolName: call.name,
        mcp: external ? tool.source : undefined,
      })
      approval = authorized.record
      signal.throwIfAborted()
      if (!authorized.approved) return toolError('denied', '工具调用未获批准。', approval)
      if (!external && tool.waitOnAbort) {
        const result = await run()
        const state = result && typeof result === 'object' && 'status' in result ? result.status : undefined
        const status = signal.aborted || state === 'cancelled' ? 'cancelled' : state === 'failed' ? 'error' : 'success'
        return { status, text: JSON.stringify({ status, result }), ...(approval ? { approval } : {}) }
      }
      const result = await withAbort(signal, run)
      signal.throwIfAborted()
      return { status: 'success', text: JSON.stringify({ status: 'success', result }), ...(approval ? { approval } : {}) }
    } catch (error) {
      signal.throwIfAborted()
      return toolError('error', error instanceof ToolRunError ? error.message : '工具调用失败。', approval)
    }
  }
}
