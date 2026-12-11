import type { BackgroundSubagent, SessionConversation, SubagentResult } from '../../shared/chat.ts'
import type { SubagentStore } from '../../storage/subagent-store.ts'
import { ToolRunError } from '../tools/tool-registry.ts'
import { webToolNames } from '../tools/web-tools.ts'
import { workspaceReadToolNames } from '../tools/workspace-tools.ts'
import type { SubagentLookup, SubagentRecord, SubagentRole, SubagentRun } from './types.ts'

const generalPurpose = 'general-purpose'
const defaultRoles: Readonly<Record<string, SubagentRole>> = {
  [generalPurpose]: { description: '通用任务', instructions: '独立完成委派任务。' },
  explore: {
    description: '只读探索工作区代码、可用 Skill、会话资料与公开网页以查找证据',
    instructions: '只读查阅工作区目录与文件、任务提供的资料、可用 Skill、公开网页和本子任务的会话记录，返回证据及原始引用。',
    tools: ['get_session_message', 'search_session_messages', 'read_skill', ...workspaceReadToolNames, ...webToolNames],
  },
  'code-guide': {
    description: '只读分析工作区代码并按人类理解顺序规划代码审查与导览路线',
    instructions: '只读查阅工作区目录与代码，以读者视角遵循真实的调用链与因果流梳理最佳理解路径（禁止按目录字母序平铺），给出精确文件路径、行号范围、关键职责说明与每步之间的承接关系。',
    tools: [...workspaceReadToolNames],
  },
}

interface Job {
  parentId: string
  description: string
  run: SubagentRun
  execute: () => Promise<SubagentResult>
  controller: AbortController
  signal: AbortSignal
  accepting: boolean
  done: ReturnType<typeof Promise.withResolvers<SubagentResult>>
}

export class Subagents {
  readonly #store: SubagentStore
  readonly #notify: (parentId: string) => void
  readonly #onBackgroundChange?: () => void
  readonly #limit: number
  readonly #jobs = new Map<string, Job>()
  readonly #unpersisted = new Map<string, { run: SubagentRun; parentId: string; result: SubagentResult }>()
  readonly #queue: Job[] = []
  readonly #roles: ReadonlyMap<string, SubagentRole>
  #running = 0
  #scheduled = false
  #closed = false

  constructor(store: SubagentStore, notify: (parentId: string) => void, concurrency = 2, roles?: Readonly<Record<string, SubagentRole>>,
    onBackgroundChange?: () => void) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('Invalid subagent concurrency')
    this.#store = store
    this.#notify = notify
    this.#onBackgroundChange = onBackgroundChange
    this.#limit = concurrency
    this.#roles = new Map(Object.entries({ ...defaultRoles, ...roles }))
    this.#store.interruptUnfinished()
  }

  roles(allowed?: ReadonlySet<string>): ReadonlyMap<string, SubagentRole> {
    return allowed ? new Map([...this.#roles].filter(([name]) => allowed.has(name))) : this.#roles
  }

  getRole(roles: ReadonlyMap<string, SubagentRole>, name = generalPurpose): [string, SubagentRole] {
    const role = roles.get(name)
    if (!role) throw new ToolRunError('子 Agent 类型无效或未获授权。')
    return [name, role]
  }

  get(parentId: string, agentId: string): SubagentRecord {
    const record = this.#store.get(parentId, agentId)
    if (!record) throw new ToolRunError('当前父会话找不到该子 Agent。')
    return record
  }

  #metadata(parentId: string, agentId: string) {
    const metadata = this.#store.metadata(parentId, agentId)
    if (!metadata) throw new ToolRunError('当前父会话找不到该子 Agent。')
    return metadata
  }

  inspect(parentId: string, agentId: string, { messageId, offset, runId: requestedRun, runs, callIndex, reasoning }: SubagentLookup) {
    const { type, description, callId } = this.#metadata(parentId, agentId)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new ToolRunError('无效的读取位置。')
    if ((messageId && requestedRun) || (runs && (messageId || requestedRun))) {
      throw new ToolRunError('请选择按消息、按运行读取，或列出历史运行。')
    }
    if (callIndex !== undefined && (!messageId || !Number.isSafeInteger(callIndex) || callIndex < 0)) {
      throw new ToolRunError('请指定消息 ID 和有效的工具调用下标。')
    }
    if (reasoning && (!messageId || callIndex !== undefined)) throw new ToolRunError('请指定要读取推理字段的消息 ID。')
    this.retrySettlements(parentId)
    const latest = this.#store.latest(agentId, requestedRun)
    if (!latest) throw new ToolRunError('找不到该子 Agent 的运行记录。')
    const { id: runId, status, result } = latest
    const points = Array.from(result?.text ?? '')
    const start = requestedRun ? offset : 0
    const resultEnd = start + (requestedRun ? 3000 : 1600)
    const meta = { agentId, runId, type, description, callId, status,
      messageId: result?.messageId, error: result?.error, mcpIssues: result?.mcpIssues }
    const truncated = resultEnd < points.length
    const preview = { ...meta, ...(result && { text: points.slice(start, resultEnd).join('') }),
      ...(truncated && { truncated: true }) }
    if (requestedRun) return { ...preview, offset, ...(truncated && { nextOffset: resultEnd }) }
    if (runs) {
      const runs = this.#store.runPage(agentId, offset, 9)
      return { ...meta, offset, runs: runs.slice(0, 8), ...(runs.length > 8 && { nextOffset: offset + 8 }) }
    }
    if (messageId) {
      const message = this.#store.message(agentId, messageId)
      if (!message) throw new ToolRunError('子 Agent 记录中找不到该消息。')
      if (reasoning) {
        const content = message.role === 'tool_calls' ? message.data.reasoningContent : undefined
        if (content === undefined) throw new ToolRunError('该消息未保存推理字段。')
        const points = Array.from(content)
        const end = offset + 3000
        return { agentId, messageId, offset, reasoningContent: points.slice(offset, end).join(''),
          ...(end < points.length && { nextOffset: end }) }
      }
      if (callIndex !== undefined) {
        const call = message.role === 'tool_calls' ? message.data.calls[callIndex] : undefined
        if (!call) throw new ToolRunError('消息中找不到该工具调用。')
        const { arguments: args, ...info } = call
        const points = Array.from(args)
        const end = offset + 3000
        return { agentId, messageId, offset, callIndex, call: { ...info, arguments: points.slice(offset, end).join('') },
          ...(end < points.length && { nextOffset: end }) }
      }
      const points = Array.from(message.text)
      const end = offset + 3000
      const page = { ...message, text: points.slice(offset, end).join('') }
      return { ...meta, offset, message: page.role === 'tool_calls'
        ? { ...page, data: { callCount: page.data.calls.length,
          ...(page.data.reasoningContent !== undefined && { hasReasoning: true }),
          calls: page.data.calls.slice(0, 8).map(({ id, name }) => ({ id, name })) } }
        : page,
        ...(end < points.length && { nextOffset: end }) }
    }
    const messages = this.#store.messagePage(agentId, offset, 9)
    return { ...preview, offset, messages: messages.slice(0, 8).map((message) => ({
      id: message.id, role: message.role, text: Array.from(message.text).slice(0, 250).join(''),
      ...(message.role === 'tool_calls' && { callCount: message.data.calls.length,
        calls: message.data.calls.slice(0, 8).map(({ id, name }) => ({ id, name })) }),
      ...(message.role === 'tool' && { callId: message.data.callId, status: message.data.status }),
    })), ...(messages.length > 8 && { nextOffset: offset + 8 }), ...(truncated && { nextAnswerOffset: resultEnd }) }
  }

  send(parentId: string, agentId: string, prompt: string) {
    this.#metadata(parentId, agentId)
    const job = this.#jobs.get(agentId)
    const status = this.#store.latest(agentId)?.status
    if (!job?.accepting || job.signal.aborted || (status !== 'queued' && status !== 'running')) {
      throw new ToolRunError('子 Agent 已停止，可使用 AgentResume 续跑。')
    }
    this.#store.queueInstruction(agentId, prompt)
    return { agentId, status }
  }

  async cancel(parentId: string, agentId: string) {
    this.#metadata(parentId, agentId)
    this.retrySettlements(parentId)
    const job = this.#jobs.get(agentId)
    if (!job) {
      const run = this.#store.latest(agentId)!
      return { agentId, status: run.status }
    }
    if (job.accepting) this.#cancel(job)
    const { status } = await job.done.promise
    return { agentId, status }
  }

  seal(run: SubagentRun): void {
    const job = this.#jobs.get(run.agentId)
    if (job?.run.id === run.id) job.accepting = false
  }

  #cancel(job: Job) {
    job.controller.abort()
    const index = this.#queue.indexOf(job)
    if (index >= 0) {
      this.#queue.splice(index, 1)
      this.#settle(job, { agentId: job.run.agentId, status: 'cancelled', text: '' })
    }
  }

  start(record: SubagentRecord, prompt: string, background: boolean, parentSignal: AbortSignal,
    execute: (run: SubagentRun, signal: AbortSignal) => Promise<SubagentResult>) {
    this.#check(parentSignal)
    return this.#submit(record, this.#store.create(record, prompt, background), parentSignal, execute)
  }

  resume(record: SubagentRecord, prompt: string, background: boolean, parentSignal: AbortSignal,
    execute: (run: SubagentRun, signal: AbortSignal) => Promise<SubagentResult>) {
    this.#check(parentSignal)
    if (this.#jobs.has(record.id)) throw new ToolRunError('子 Agent 正在执行。')
    this.retrySettlements(record.parentId)
    if (this.#unpersisted.has(record.id)) throw new ToolRunError('子 Agent 的终态尚未保存，暂时无法续跑。')
    return this.#submit(record, this.#store.begin(record.id, prompt, background), parentSignal, execute)
  }

  #check(parentSignal: AbortSignal) {
    parentSignal.throwIfAborted()
    if (this.#closed) throw new ToolRunError('应用正在退出。')
  }

  #submit(record: SubagentRecord, run: SubagentRun, parentSignal: AbortSignal,
    execute: (run: SubagentRun, signal: AbortSignal) => Promise<SubagentResult>) {
    const controller = new AbortController()
    const signal = run.background ? controller.signal : AbortSignal.any([controller.signal, parentSignal])
    const job: Job = {
      parentId: record.parentId, description: record.description, run, controller, signal, accepting: true,
      execute: () => execute(run, signal), done: Promise.withResolvers(),
    }
    this.#jobs.set(record.id, job)
    if (!run.background) {
      void this.#execute(job)
      return job.done.promise
    }
    this.#queue.push(job)
    this.#onBackgroundChange?.()
    this.#schedule()
    return { agentId: run.agentId, runId: run.id, status: run.status }
  }

  #schedule() {
    if (this.#scheduled || this.#closed || !this.#queue.length) return
    this.#scheduled = true
    setImmediate(() => {
      this.#scheduled = false
      while (!this.#closed && this.#running < this.#limit && this.#queue.length) {
        const job = this.#queue.shift()!
        this.#running++
        void this.#execute(job).finally(() => {
          this.#running--
          this.#schedule()
        })
      }
    })
  }

  async #execute(job: Job) {
    const { run } = job
    let result: SubagentResult
    try {
      this.#store.start(run.id)
      run.status = 'running'
      if (run.background) this.#onBackgroundChange?.()
      result = await job.execute()
    } catch {
      result = { agentId: run.agentId, status: job.signal.aborted ? 'cancelled' : 'failed',
        text: '', ...(!job.signal.aborted && { error: '子 Agent 执行失败。' }) }
    }
    this.#settle(job, result)
  }

  #settle(job: Job, result: SubagentResult) {
    result = { ...result, runId: job.run.id }
    try {
      this.#store.finish(job.run.id, result)
    } catch (error) {
      console.error('无法保存子 Agent 的终态。', error)
      this.#unpersisted.set(job.run.agentId, { run: job.run, parentId: job.parentId, result })
      result = { ...result, status: 'failed', error: '子 Agent 终态保存失败。' }
    }
    this.#jobs.delete(job.run.agentId)
    job.done.resolve(result)
    if (job.run.background) {
      this.#onBackgroundChange?.()
      this.#notify(job.parentId)
    }
  }

  retrySettlements(parentId?: string): void {
    for (const [agentId, pending] of this.#unpersisted) {
      if (parentId !== undefined && pending.parentId !== parentId) continue
      try {
        this.#store.finish(pending.run.id, pending.result)
        this.#unpersisted.delete(agentId)
      } catch {
        // Keep the original result available for a subsequent retry.
      }
    }
  }

  hasWork(parentId: string) {
    return [...this.#jobs.values()].some((job) => job.parentId === parentId)
  }

  backgroundWork(): BackgroundSubagent[] {
    return [...this.#jobs.values()].filter(({ run }) => run.background)
      .map(({ parentId, description, run }) => ({ agentId: run.agentId, parentId, description,
        status: run.status === 'queued' ? 'queued' : 'running' }))
  }

  async cancelBackground(parentId: string, agentId: string): Promise<boolean> {
    const job = this.#jobs.get(agentId)
    if (!job?.run.background || job.parentId !== parentId) return false
    if (job.accepting) this.#cancel(job)
    await job.done.promise
    return true
  }

  async close() {
    this.#closed = true
    const jobs = [...this.#jobs.values()]
    for (const job of jobs) this.#cancel(job)
    await Promise.all(jobs.map((job) => job.done.promise))
    this.retrySettlements()
  }
}

export function partialReply(conversation: SessionConversation, start: number, preview: string): Pick<SubagentResult, 'text' | 'messageId'> {
  if (preview.trim()) return { text: preview }
  const saved = conversation.messages.slice(start).findLast((message) =>
    (message.role === 'assistant' || message.role === 'tool_calls') && message.text.trim())
  return saved ? { text: saved.text, messageId: saved.id } : { text: '' }
}
