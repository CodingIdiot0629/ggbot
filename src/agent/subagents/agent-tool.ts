import { ToolRunError, type ToolRegistry } from '../tools/tool-registry.ts'
import type { SubagentControls, SubagentRole } from './types.ts'

const field = (description: string) => ({ type: 'string' as const, minLength: 1, description })
const agentId = field('现有子 Agent 的 agentId')
const background = { type: 'boolean' as const, description: '后台执行，默认 false' }
export const agentToolNames = new Set(['Agent', 'AgentStatus', 'AgentSend', 'AgentCancel', 'AgentResume'])

function controls(value?: SubagentControls): SubagentControls {
  if (!value) throw new ToolRunError('请在父会话中管理委派任务。')
  return value
}

export function agentDescription(fork: boolean, roles: ReadonlyMap<string, SubagentRole>): string {
  const routing = fork ? '省略 subagent_type 会从当前上下文创建 Fork。'
    : roles.has('general-purpose') ? '省略 subagent_type 会启动通用普通子 Agent。' : '须指定已授权的 subagent_type。'
  const available = [...roles].map(([name, role]) => name + '（' + role.description + '）').join('、')
  return '委派独立的子任务。指定 subagent_type 启动普通子 Agent，并在 prompt 写明任务所需背景。'
    + routing + (available ? ' 可用类型：' + available : ' 当前没有可用的普通子 Agent 类型。')
    + ' 前台等待答复。后台先返回 agentId，结束后父会话会收到事件。'
}

export function registerAgentTools(tools: ToolRegistry): void {
  tools.register({
    definition: { name: 'Agent', description: '委派子任务。', parameters: {
      type: 'object', properties: {
        description: field('简短的任务描述'), prompt: field('子任务指令，要求答复包含完成情况、证据或改动及未完成事项'),
        subagent_type: field('普通子 Agent 类型'), run_in_background: background,
        workspace_path: field('可选，当前仓库已有的 Git worktree 的绝对路径'),
      }, required: ['description', 'prompt'], additionalProperties: false,
    } },
    label: '委派子任务', permission: 'allow', waitOnAbort: true,
    async run({ description, prompt, subagent_type, run_in_background, workspace_path }, { subagents, callId }) {
      return controls(subagents).start(callId, {
        description, prompt, subagentType: subagent_type?.trim(), background: run_in_background === 'true',
        workspacePath: workspace_path,
      })
    },
  })
  tools.register({
    definition: { name: 'AgentStatus', description: '按 agentId 查状态及记录。用 runs 列出历史运行，runId 读答复，messageId 读消息。用 nextOffset 翻页，nextAnswerOffset 用于按 runId 续读答复。', parameters: {
      type: 'object', properties: {
        agentId, messageId: field('选填，读取指定原始消息'),
        runId: field('选填，读取指定运行的完整答复'),
        runs: { type: 'boolean', description: '列出历史运行及其 runId' },
        callIndex: { type: 'integer', description: '与 messageId 一起使用，读取第几个调用的原始参数，从 0 开始', minimum: 0 },
        reasoning: { type: 'boolean', description: '与 messageId 一起使用，读取模型服务保存的推理字段' },
        offset: { type: 'integer', description: '起始记录位置，指定消息或运行时为字符偏移，默认 0', minimum: 0 },
      }, required: ['agentId'], additionalProperties: false,
    } },
    label: '回查子任务', permission: 'allow',
    async run({ agentId, messageId, runId, offset = '0', runs, callIndex, reasoning }, { subagents }) {
      return controls(subagents).inspect(agentId, { messageId, runId, offset: Number(offset), runs: runs === 'true',
        callIndex: callIndex === undefined ? undefined : Number(callIndex), reasoning: reasoning === 'true' })
    },
  })
  tools.register({
    definition: { name: 'AgentSend', description: '向排队或运行中的子 Agent 追加指令，在工具批次之间生效。', parameters: {
      type: 'object', properties: { agentId, prompt: field('补充指令') },
      required: ['agentId', 'prompt'], additionalProperties: false,
    } },
    label: '追加子任务指令', permission: 'allow',
    async run({ agentId, prompt }, { subagents }) {
      return controls(subagents).send(agentId, prompt)
    },
  })
  tools.register({
    definition: { name: 'AgentCancel', description: '按 agentId 取消子任务，保留已保存的记录。', parameters: {
      type: 'object', properties: { agentId }, required: ['agentId'], additionalProperties: false,
    } },
    label: '取消子任务', permission: 'allow',
    async run({ agentId }, { subagents }) { return controls(subagents).cancel(agentId) },
  })
  tools.register({
    definition: { name: 'AgentResume', description: '使用原 agentId 和已有记录显式续跑终态子任务。', parameters: {
      type: 'object', properties: { agentId, prompt: field('续跑指令'), run_in_background: background },
      required: ['agentId', 'prompt'], additionalProperties: false,
    } },
    label: '续跑子任务', permission: 'allow', waitOnAbort: true,
    async run({ agentId, prompt, run_in_background }, { subagents }) {
      return controls(subagents).resume(agentId, prompt, run_in_background === 'true')
    },
  })
}
