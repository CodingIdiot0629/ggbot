import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { Ajv } from 'ajv'
import type { ChatMessage } from '../../shared/chat.ts'
import {
  isDiffReviewMode,
  isReviewNodeKind,
  relocateNodeTarget,
  type ReviewFileDiff,
  type ReviewNodeChangeKind,
  type ReviewRoute,
  type ReviewRouteAnchor,
  type ReviewRouteGroup,
  type ReviewRouteMode,
  type ReviewRouteNode,
  type TurnChangeSummary,
  type WorkspaceDiffScope,
} from '../../shared/review-route.ts'
import type { ChatModel } from '../models/model.ts'
import { ToolRegistry, ToolRunError, type ExternalTool, type ToolDefinition } from '../tools/tool-registry.ts'
import { maxReadBytes, normalizeLf, readUtf8File, resolveWorkspacePath } from '../tools/workspace-fs.ts'
import { registerWorkspaceTools, workspaceReadToolNames } from '../tools/workspace-tools.ts'

export const submitReviewRouteToolName = 'submit_review_route'

const maxGeneratorRounds = 14
const maxDiffCharsInPrompt = 12_000
const maxAssistantTextInPrompt = 3_000
const maxWorkspaceTreeCharsInPrompt = 3_200
const maxRecentContextCharsInPrompt = 1_400
const maxNodeSpanLines = 120
const maxCumulativeToolChars = 80_000

const readToolNameSet = new Set<string>(workspaceReadToolNames)

const submitRouteSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'overview', 'nodes'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 120, description: '审查或导览路线的简明标题' },
    overview: { type: 'string', minLength: 1, maxLength: 800, description: '1~3 句全局心智模型总结，先给读者鸟瞰图' },
    groups: {
      type: 'array',
      maxItems: 6,
      description: '可选阶段分组（节点较多时用于分阶段组织）',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 48 },
          title: { type: 'string', minLength: 1, maxLength: 80 },
          summary: { type: 'string', maxLength: 200 },
        },
      },
    },
    nodes: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      description: '按人类最佳理解顺序排列的路线节点，同一文件可在不同节点多次出现',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'kind', 'changeKind', 'path', 'startLine', 'endLine', 'explanation'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 48 },
          groupId: { type: 'string', minLength: 1, maxLength: 48 },
          title: { type: 'string', minLength: 1, maxLength: 100, description: '简短节点标题' },
          kind: {
            type: 'string',
            enum: ['entry', 'data_flow', 'core', 'state', 'ui', 'risk', 'test'],
            description: '节点角色分类',
          },
          changeKind: {
            type: 'string',
            enum: ['changed', 'context'],
            description: 'changed 表示本轮改动代码；context 表示未改动但理解必须看的上下文（模块导览模式填 context）',
          },
          path: { type: 'string', minLength: 1, maxLength: 512, description: '相对工作区根目录的 POSIX 文件路径' },
          startLine: { type: 'integer', minimum: 1, description: '文件内起始行号（1-based）' },
          endLine: { type: 'integer', minimum: 1, description: '文件内结束行号（1-based，包含该行）' },
          anchor: {
            type: 'object',
            additionalProperties: false,
            required: ['startText'],
            properties: {
              symbol: { type: 'string', maxLength: 120, description: '所在函数、类或方法名（可选）' },
              startText: { type: 'string', minLength: 1, maxLength: 200, description: '起始行的真实代码片段（用于校验与抗漂移）' },
              endText: { type: 'string', maxLength: 200, description: '结束行的真实代码片段（可选）' },
            },
          },
          explanation: { type: 'string', minLength: 1, maxLength: 600, description: '面向读者的 1~3 句导读说明：职责与设计意图' },
          transition: { type: 'string', maxLength: 240, description: '承上启下提示（除最后一个节点外强烈建议填写）：说明基于哪次调用、数据流或因果关系跳转到下一节点' },
          reviewChecklist: {
            type: 'array',
            maxItems: 5,
            items: { type: 'string', minLength: 1, maxLength: 200 },
            description: '审查模式下提醒用户重点核查的边界或风险点（可选）',
          },
        },
      },
    },
  },
}

interface RawSubmittedNode {
  id?: string
  groupId?: string
  title: string
  kind: ReviewRouteNode['kind']
  changeKind: ReviewNodeChangeKind
  path: string
  startLine: number
  endLine: number
  anchor?: ReviewRouteAnchor
  explanation: string
  transition?: string
  reviewChecklist?: string[]
}

interface RawSubmittedRoute {
  title: string
  overview: string
  groups?: ReviewRouteGroup[]
  nodes: RawSubmittedNode[]
}

const ajv = new Ajv({ strict: false, ownProperties: true, addUsedSchema: false, logger: false })
const validateRawRoute = ajv.compile<RawSubmittedRoute>(submitRouteSchema)

function trimAnchorSnippet(line: string | undefined): string {
  if (!line) return ''
  const trimmed = line.trim()
  if (!trimmed) return ''
  return Array.from(trimmed).slice(0, 140).join('')
}

function clampPromptText(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return chars.slice(0, maxChars).join('') + '\n…（内容过长已截断，请使用 read_file 查阅完整文件）'
}

async function readWorkspaceLines(
  workspacePath: string,
  rawPath: string,
  cache: Map<string, { relativePath: string; lines: string[] }>,
): Promise<{ relativePath: string; lines: string[] }> {
  const normalizedKey = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  const cached = cache.get(normalizedKey)
  if (cached) return cached

  const resolved = await resolveWorkspacePath(workspacePath, normalizedKey)
  const stat = await lstat(resolved.targetPath)
  if (!stat.isFile()) {
    throw new ToolRunError(`路径 "${rawPath}" 不是普通文件，请修正后重新提交。`)
  }
  const content = normalizeLf(await readUtf8File(resolved.targetPath, maxReadBytes))
  const lines = content === '' ? [] : content.split('\n')
  const entry = { relativePath: resolved.relativePath, lines }
  cache.set(normalizedKey, entry)
  cache.set(resolved.relativePath, entry)
  return entry
}

function normalizeComparablePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

function trimBlankLineRange(lines: readonly string[], startLine: number, endLine: number): { startLine: number; endLine: number } {
  let start = startLine
  let end = endLine
  while (start < end && !lines[start - 1]?.trim()) start++
  while (end > start && !lines[end - 1]?.trim()) end--
  return { startLine: start, endLine: end }
}

export async function groundSubmittedRoute(
  raw: RawSubmittedRoute,
  context: {
    sessionId: string
    workspacePath: string
    mode: ReviewRouteMode
    diffScope?: WorkspaceDiffScope
    sourceMessageId: string | null
    instruction?: string
    fileDiffs?: ReviewFileDiff[]
    changedPaths?: ReadonlySet<string>
  },
): Promise<{ route: ReviewRoute; relocatedCount: number }> {
  const fileCache = new Map<string, { relativePath: string; lines: string[] }>()
  const groupById = new Map<string, ReviewRouteGroup>()
  for (const group of raw.groups ?? []) {
    const id = group.id.trim()
    const title = group.title.trim()
    if (!id || !title || groupById.has(id)) continue
    groupById.set(id, {
      id,
      title,
      ...(group.summary?.trim() ? { summary: group.summary.trim() } : {}),
    })
  }

  const normalizedChangedPaths = context.changedPaths
    ? new Set([...context.changedPaths].map(normalizeComparablePath).filter(Boolean))
    : null

  const usedNodeIds = new Set<string>()
  const nodes: ReviewRouteNode[] = []
  let relocatedCount = 0

  for (let index = 0; index < raw.nodes.length; index++) {
    const item = raw.nodes[index]
    const file = await readWorkspaceLines(context.workspacePath, item.path, fileCache)
    const rawStart = Math.max(1, Math.trunc(item.startLine))
    const rawEnd = Math.max(1, Math.trunc(item.endLine))
    const orderedRawStart = Math.min(rawStart, rawEnd)
    const orderedRawEnd = Math.max(rawStart, rawEnd)

    if (file.lines.length > 0 && orderedRawStart > file.lines.length) {
      throw new ToolRunError(
        `节点「${item.title.trim() || `#${index + 1}`}」的起始行 ${orderedRawStart} 超出文件 ${file.relativePath} 总行数（${file.lines.length} 行），请先使用 read_file 核对后再提交。`,
      )
    }

    const totalLines = Math.max(1, file.lines.length)
    let startLine = Math.max(1, Math.min(totalLines, orderedRawStart))
    let endLine = Math.max(startLine, Math.min(totalLines, orderedRawEnd))

    const providedAnchor: ReviewRouteAnchor | undefined = item.anchor?.startText?.trim()
      ? {
          ...(item.anchor.symbol?.trim() ? { symbol: item.anchor.symbol.trim() } : {}),
          startText: item.anchor.startText.trim(),
          ...(item.anchor.endText?.trim() ? { endText: item.anchor.endText.trim() } : {}),
        }
      : undefined

    if (providedAnchor && file.lines.length > 0) {
      const relocated = relocateNodeTarget(file.lines, {
        target: { path: file.relativePath, startLine, endLine },
        anchor: providedAnchor,
      })
      if (relocated.status === 'stale') {
        const snippet = Array.from(providedAnchor.startText).slice(0, 60).join('')
        throw new ToolRunError(
          `节点「${item.title.trim() || `#${index + 1}`}」在 ${file.relativePath}（共 ${file.lines.length} 行）中找不到锚点代码 "${snippet}"，请先用 read_file 核实真实代码和行号后再提交。`,
        )
      }
      if (relocated.status === 'relocated') relocatedCount++
      startLine = relocated.startLine
      endLine = relocated.endLine
    }

    if (file.lines.length > 0) {
      const trimmed = trimBlankLineRange(file.lines, startLine, endLine)
      startLine = trimmed.startLine
      endLine = trimmed.endLine
    }

    const spanLines = endLine - startLine + 1
    if (file.lines.length > maxNodeSpanLines && spanLines > maxNodeSpanLines) {
      throw new ToolRunError(
        `节点「${item.title.trim() || `#${index + 1}`}」（${file.relativePath}:${startLine}-${endLine}）跨度达 ${spanLines} 行，超过单节点 ${maxNodeSpanLines} 行上限，请聚焦核心 5~60 行片段或拆分为多个递进节点。`,
      )
    }

    const prevNode = nodes.at(-1)
    if (prevNode
      && prevNode.target.path === file.relativePath
      && prevNode.target.startLine === startLine
      && prevNode.target.endLine === endLine) {
      throw new ToolRunError(
        `节点「${item.title.trim() || `#${index + 1}`}」与上一节点「${prevNode.title}」指向完全相同的代码区间（${file.relativePath}:${startLine}-${endLine}），请合并去重后再提交。`,
      )
    }

    const startSnippet = trimAnchorSnippet(file.lines[startLine - 1])
    const endSnippet = endLine > startLine ? trimAnchorSnippet(file.lines[endLine - 1]) : ''
    const groundedAnchor: ReviewRouteAnchor | undefined = startSnippet
      ? {
          ...(providedAnchor?.symbol ? { symbol: providedAnchor.symbol } : {}),
          startText: startSnippet,
          ...(endSnippet ? { endText: endSnippet } : {}),
        }
      : providedAnchor

    let nodeId = item.id?.trim() || `node-${index + 1}`
    if (usedNodeIds.has(nodeId)) {
      let suffix = index + 1
      while (usedNodeIds.has(`node-${suffix}`)) suffix++
      nodeId = `node-${suffix}`
    }
    usedNodeIds.add(nodeId)

    const checklist = (item.reviewChecklist ?? [])
      .map((entry) => entry.trim())
      .filter(Boolean)

    let changeKind: ReviewNodeChangeKind = context.mode === 'module_tour' ? 'context' : item.changeKind
    if (isDiffReviewMode(context.mode) && normalizedChangedPaths && normalizedChangedPaths.size > 0) {
      if (changeKind === 'changed' && !normalizedChangedPaths.has(normalizeComparablePath(file.relativePath))) {
        changeKind = 'context'
      }
    }

    const validGroupId = item.groupId && groupById.has(item.groupId.trim()) ? item.groupId.trim() : undefined

    nodes.push({
      id: nodeId,
      ...(validGroupId ? { groupId: validGroupId } : {}),
      title: item.title.trim(),
      kind: isReviewNodeKind(item.kind) ? item.kind : 'core',
      changeKind,
      target: {
        path: file.relativePath,
        startLine,
        endLine,
      },
      ...(groundedAnchor ? { anchor: groundedAnchor } : {}),
      explanation: item.explanation.trim(),
      ...(item.transition?.trim() ? { transition: item.transition.trim() } : {}),
      ...(checklist.length ? { reviewChecklist: checklist } : {}),
    })
  }

  if (isDiffReviewMode(context.mode) && normalizedChangedPaths && normalizedChangedPaths.size > 0) {
    const coversChangedFile = nodes.some((node) => normalizedChangedPaths.has(normalizeComparablePath(node.target.path)))
    if (!coversChangedFile) {
      const modeLabel = context.mode === 'workspace_diff' ? '工作区改动审查模式' : '改动审查模式'
      throw new ToolRunError(
        `当前为${modeLabel}，但提交的路线未包含实际改动的任何可审文件（${[...normalizedChangedPaths].slice(0, 6).join(', ')}），请纳入核心改动节点后再提交。`,
      )
    }
  }

  // Validate group contiguity and order groups by first appearance in reading order
  const orderedGroups: ReviewRouteGroup[] = []
  const closedGroupIds = new Set<string>()
  let activeGroupId: string | undefined
  for (const node of nodes) {
    if (node.groupId === activeGroupId) continue
    if (activeGroupId !== undefined) closedGroupIds.add(activeGroupId)
    if (node.groupId !== undefined) {
      if (closedGroupIds.has(node.groupId)) {
        const title = groupById.get(node.groupId)?.title ?? node.groupId
        throw new ToolRunError(
          `阶段分组「${title}」在路线节点顺序中被拆分成了不连续的多段。请保持同一阶段的节点在 nodes 中连续排列，以保证阅读顺序与分组一致。`,
        )
      }
      const group = groupById.get(node.groupId)
      if (group) orderedGroups.push(group)
    }
    activeGroupId = node.groupId
  }

  const now = Date.now()
  const route: ReviewRoute = {
    id: randomUUID(),
    sessionId: context.sessionId,
    sourceMessageId: context.sourceMessageId,
    mode: context.mode,
    ...(context.mode === 'workspace_diff' && context.diffScope ? { diffScope: context.diffScope } : {}),
    title: raw.title.trim(),
    overview: raw.overview.trim(),
    ...(context.instruction?.trim() ? { instruction: context.instruction.trim() } : {}),
    groups: orderedGroups,
    nodes,
    checkedNodeIds: [],
    comments: [],
    ...(context.fileDiffs?.length ? { fileDiffs: context.fileDiffs } : {}),
    createdAt: now,
    updatedAt: now,
  }
  return { route, relocatedCount }
}

function buildSystemInstructions(mode: ReviewRouteMode): string {
  const shared = [
    '你是资深代码审查导览架构师（code-guide），负责以「人类读者最顺滑的认知与调用链路径」编排代码审查/导览路线。',
    '核心原则：',
    '1. 遵循真实的因果链、执行流或数据流推进，让读者每一步都自然衔接上一步（禁止按文件目录字母序平铺，也不要生硬套用无关的分层）。',
    '2. 同一个文件可以且应该在路线中出现多次（例如先看入口/契约定义，绕去下游实现或调用方，再回到本文件核心汇编），但避免把纯 import 列表或短小样板代码拆成独立节点。',
    '3. 体量克制与聚焦：优先规划 4~12 个高质量节点（超过 5 个节点时建议用 groups 分成 2~4 个连续阶段，同一 groupId 的节点必须在 nodes 中连续排列）；每个节点聚焦 5~60 行核心代码，确保一屏可读、不超过 120 行。',
    '4. 高效且严谨地核实代码：优先在同一轮内并行批量调用只读工具（project_tree / find_files / search_files / read_file）减少往返轮次；必须通过 read_file 核实每个节点的真实路径、准确行号与起始行代码，禁止猜测行号或臆造代码。',
    '5. 强叙事衔接：除最后一个节点外，请为每个节点填写简洁具体的 transition（点明因哪次调用、状态传递或因果关系跳转到下一站）；每个节点都应提供 anchor.startText（起始行真实非空代码）和 anchor.symbol（所在函数/类/方法名）以防漂移。',
    `6. 分析完成后，必须调用 ${submitReviewRouteToolName} 提交结构化路线；路径必须使用相对工作区的 POSIX 路径。若提交后收到校验报错，请先用 read_file 核对报错指出的节点后再重提。`,
  ]
  if (mode === 'turn_review') {
    shared.push(
      '7. 当前为【改动审查模式】：以“变更意图 → 上下文契约/入口 → 核心实现改动 → 副作用/边界与测试”的顺滑顺序编排。不仅覆盖本轮核心改动（changeKind="changed"，仅限本轮实际改动过的文件），若理解改动必须先看某段未改动的入口/类型/调用方，应纳入路线并标记 changeKind="context"。对关键边界、状态流转或潜在风险节点补充简洁的 reviewChecklist。',
    )
  } else if (mode === 'workspace_diff') {
    shared.push(
      '7. 当前为【工作区改动审查模式】：审查来源为 Git 工作区累计改动（可能包含多轮开发、终端工具或其他 Agent 的修改）。请先基于 diff 与代码反推本次整体改动意图，再以“变更意图 → 上下文契约/入口 → 核心实现改动 → 副作用/边界与测试”的顺滑顺序编排。实际改动过且仍存在的文件标记 changeKind="changed"，理解改动必须看的未改动入口/调用方标记 changeKind="context"。若改动清单中包含已删除文件、二进制文件或已省略的锁文件，切勿将其路径作为节点 target（已删除文件在磁盘上不存在），仅在 overview 或相关调用方节点的 explanation/reviewChecklist 中说明其影响即可。对关键边界、状态流转或潜在风险节点补充简洁的 reviewChecklist。',
    )
  } else {
    shared.push(
      '7. 当前为【模块理解导览模式】：围绕用户指定的模块或问题，自主探索工作区并编排从宏观入口、主干调度到核心细节与持久化/界面落点的最佳理解路线；所有节点 changeKind 填 "context"。',
    )
  }
  return shared.join('\n')
}

function appendChangedFilesToPrompt(
  sections: string[],
  changes: TurnChangeSummary,
  headerPrefix: string,
): void {
  sections.push('', `【${headerPrefix}（共 ${changes.files.length} 个文件，约 ${changes.changedLines} 行变更）】`)
  let diffBudget = maxDiffCharsInPrompt
  for (const file of changes.files) {
    if (file.deleted) {
      sections.push(`- ${file.path} (已删除${file.changedLines > 0 ? `, 删除约 ${file.changedLines} 行` : ''})`)
      if (file.diff && diffBudget > 0) {
        const snippet = clampPromptText(file.diff, Math.min(diffBudget, 2000))
        diffBudget -= snippet.length
        sections.push('```diff', snippet, '```')
      }
      sections.push('  （文件已从工作区删除，切勿将其路径作为路线节点 target，仅在 overview 或相关调用方节点中说明影响）')
      continue
    }
    if (file.omittedReason === 'binary' || file.binary) {
      sections.push(`- ${file.path} (${file.created ? '新建' : '修改'} · 二进制文件，已省略 diff)`)
      continue
    }
    if (file.omittedReason === 'lockfile') {
      sections.push(`- ${file.path} (${file.created ? '新建' : '修改'} · 锁文件或生成文件，已省略 diff${file.changedLines > 0 ? `，约 ${file.changedLines} 行` : ''})`)
      continue
    }
    if (file.omittedReason === 'oversized') {
      sections.push(`- ${file.path} (${file.created ? '新建' : '修改'} · 文件较大已省略完整预读，如确需核查请按需 read_file 片段)`)
      continue
    }

    const rangeText = file.edits > 1
      ? '多次编辑，请以 read_file 当前行号为准'
      : file.ranges.length
        ? file.ranges.map((r) => (r.endLine > r.startLine ? `L${r.startLine}-L${r.endLine}` : `L${r.startLine}`)).join(', ')
        : '整文件'
    const gitStateHint = file.staged && file.unstaged
      ? ', 含已暂存与未暂存'
      : file.staged
        ? ', 已暂存'
        : ''
    sections.push(`- ${file.path} (${file.created ? '新建' : '修改'}${gitStateHint}, 改动约 ${file.changedLines} 行, 区间: ${rangeText})`)
    if (file.diff) {
      if (diffBudget > 0) {
        const snippet = clampPromptText(file.diff, Math.min(diffBudget, 3000))
        diffBudget -= snippet.length
        sections.push('```diff', snippet, '```')
      } else {
        sections.push('  （本文件 diff 因上下文预算省略，请使用 read_file 核查具体改动）')
      }
    } else if (file.created) {
      sections.push('  （新建文件，请使用 read_file 查阅完整内容并核对行号）')
    }
  }
}

function buildUserPrompt(options: {
  mode: ReviewRouteMode
  diffScope?: WorkspaceDiffScope
  changes?: TurnChangeSummary
  instruction?: string
  workspaceTree?: string
  recentContext?: string
}): string {
  if (options.mode === 'module_tour') {
    const sections = [
      '请分析当前工作区代码，围绕以下主题生成一条最适合人类循序渐进理解的代码导览路线：',
      '',
      `目标主题：${options.instruction?.trim() || '梳理本项目核心入口与主链路'}`,
    ]
    if (options.recentContext?.trim()) {
      sections.push('', '【当前会话最近讨论背景（仅供参考）】', clampPromptText(options.recentContext.trim(), maxRecentContextCharsInPrompt))
    }
    if (options.workspaceTree?.trim()) {
      sections.push('', '【工作区目录概览（已预读取，可直接定位关键模块）】', '```text', clampPromptText(options.workspaceTree.trim(), maxWorkspaceTreeCharsInPrompt), '```')
    }
    sections.push('', `请并行使用 search_files / read_file 等只读工具核实关键文件与精确行号，再调用 ${submitReviewRouteToolName} 提交路线。`)
    return sections.join('\n')
  }

  if (options.mode === 'workspace_diff') {
    const scopeDescription = options.diffScope === 'unstaged'
      ? 'Git 工作区未暂存改动（未 git add 的修改与新建未跟踪文件）'
      : 'Git 工作区全部未提交改动（相对 HEAD，含已暂存、未暂存与新建未跟踪文件）'
    const sections: string[] = [
      `请分析以下「${scopeDescription}」及其上下游上下文，生成一条最适合用户审查和理解的代码审查路线。`,
    ]
    if (options.instruction?.trim()) {
      sections.push('', `用户额外关注点：${options.instruction.trim()}`)
    }
    if (options.recentContext?.trim()) {
      sections.push(
        '',
        '【当前会话最近讨论背景（仅供参考，改动范围请以工作区实际 Git Diff 为准）】',
        clampPromptText(options.recentContext.trim(), maxRecentContextCharsInPrompt),
      )
    }
    if (options.changes && options.changes.files.length > 0) {
      appendChangedFilesToPrompt(sections, options.changes, '工作区实际改动清单')
    } else if (options.workspaceTree?.trim()) {
      sections.push('', '【工作区目录概览】', '```text', clampPromptText(options.workspaceTree.trim(), maxWorkspaceTreeCharsInPrompt), '```')
    }
    sections.push('', `请并行使用 read_file 等只读工具核对准确行号并补读必要的上下游调用上下文，完成后调用 ${submitReviewRouteToolName} 提交最终路线。`)
    return sections.join('\n')
  }

  const changes = options.changes
  const sections: string[] = [
    '请分析本轮代码改动及其上下游上下文，生成一条最适合用户审查和理解的代码审查路线。',
  ]
  if (options.instruction?.trim()) {
    sections.push('', `用户额外关注点：${options.instruction.trim()}`)
  }
  if (changes?.userText.trim()) {
    sections.push('', '【本轮用户需求】', clampPromptText(changes.userText.trim(), 1200))
  }
  if (changes?.assistantText.trim()) {
    sections.push('', '【本轮实现说明】', clampPromptText(changes.assistantText.trim(), maxAssistantTextInPrompt))
  }
  if (changes && changes.files.length > 0) {
    appendChangedFilesToPrompt(sections, changes, '本轮实际改动清单')
  } else {
    sections.push('', '【提示】本轮未提取到显式文件改动记录，请结合工作区代码与上述说明梳理最相关的审查路线。')
    if (options.workspaceTree?.trim()) {
      sections.push('', '【工作区目录概览】', '```text', clampPromptText(options.workspaceTree.trim(), maxWorkspaceTreeCharsInPrompt), '```')
    }
  }
  sections.push('', `请并行使用 read_file 等只读工具核对准确行号并补读必要的上下游调用上下文，完成后调用 ${submitReviewRouteToolName} 提交最终路线。`)
  return sections.join('\n')
}

function tryExtractJsonFromText(text: string): unknown | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = [fenced?.[1]?.trim(), text.trim()].filter((item): item is string => Boolean(item))
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      const firstBrace = candidate.indexOf('{')
      const lastBrace = candidate.lastIndexOf('}')
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          return JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
        } catch {
          // ignore
        }
      }
    }
  }
  return null
}

function formatAjvErrors(): string {
  const details = (validateRawRoute.errors ?? [])
    .slice(0, 4)
    .map((err) => `${err.instancePath || 'root'} ${err.message ?? 'invalid'}`)
    .join('; ')
  return details ? `路线结构不符合要求：${details}` : '路线结构不符合要求，请检查必填字段。'
}

function summarizeToolBatchProgress(round: number, calls: readonly { name: string; arguments: string }[]): string {
  const stepLabel = `第 ${round + 1} 步`
  if (calls.some((call) => call.name === submitReviewRouteToolName)) {
    return `${stepLabel} · 正在校验路线路径与代码锚点…`
  }
  const readPaths: string[] = []
  let searchQuery = ''
  let hasTree = false
  let hasFind = false
  for (const call of calls) {
    let args: Record<string, unknown> | null = null
    try {
      const parsed: unknown = JSON.parse(call.arguments)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>
    } catch {
      args = null
    }
    if (call.name === 'read_file' && typeof args?.path === 'string' && args.path.trim()) {
      const name = args.path.trim().replace(/\\/g, '/').split('/').at(-1) || args.path.trim()
      if (!readPaths.includes(name)) readPaths.push(name)
    } else if (call.name === 'search_files' && typeof args?.query === 'string' && !searchQuery) {
      searchQuery = Array.from(args.query.trim()).slice(0, 24).join('')
    } else if (call.name === 'project_tree') {
      hasTree = true
    } else if (call.name === 'find_files') {
      hasFind = true
    }
  }
  if (readPaths.length === 1) return `${stepLabel} · 正在阅读 ${readPaths[0]}`
  if (readPaths.length > 1) return `${stepLabel} · 正在并行阅读 ${readPaths.slice(0, 2).join('、')} 等 ${readPaths.length} 个文件`
  if (searchQuery) return `${stepLabel} · 正在搜索「${searchQuery}」相关代码`
  if (hasFind) return `${stepLabel} · 正在定位相关模块文件`
  if (hasTree) return `${stepLabel} · 正在梳理工作区目录结构`
  return `${stepLabel} · 正在分析代码上下文…`
}

function compactOldToolOutputs(messages: ChatMessage[]): void {
  const toolIndices: number[] = []
  let totalChars = 0
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role !== 'tool') continue
    toolIndices.push(i)
    totalChars += msg.text.length
  }
  if (totalChars <= maxCumulativeToolChars) return
  // Preserve the latest 4 tool outputs untouched; compact older oversized outputs first.
  const compactable = toolIndices.slice(0, Math.max(0, toolIndices.length - 4))
  for (const idx of compactable) {
    if (totalChars <= maxCumulativeToolChars) break
    const msg = messages[idx]
    if (msg.role !== 'tool' || msg.text.length <= 1500) continue
    const before = msg.text.length
    const shortened = Array.from(msg.text).slice(0, 1000).join('') + '\n…（较早的只读工具输出已折叠以节省上下文，如需精确行号可再次调用 read_file）'
    messages[idx] = { ...msg, text: shortened }
    totalChars -= before - shortened.length
  }
}

export interface GenerateReviewRouteOptions {
  sessionId: string
  workspacePath: string
  mode: ReviewRouteMode
  diffScope?: WorkspaceDiffScope
  model: ChatModel
  sourceMessageId?: string | null
  changes?: TurnChangeSummary
  instruction?: string
  recentContext?: string
  onProgress?: (detail: string) => void
  signal: AbortSignal
}

export async function generateReviewRoute(options: GenerateReviewRouteOptions): Promise<ReviewRoute> {
  const { sessionId, workspacePath, mode, diffScope, model, signal, onProgress } = options
  signal.throwIfAborted()

  const tools = new ToolRegistry()
  registerWorkspaceTools(tools)

  const diffMode = isDiffReviewMode(mode)

  const fileDiffs: ReviewFileDiff[] = (options.changes?.files ?? [])
    .filter((file) => !file.deleted && !file.binary && !file.omittedReason && (Boolean(file.diff) || file.created))
    .map((file) => ({
      path: file.path,
      diff: file.diff,
      ...(file.created ? { created: true } : {}),
      changedLines: file.changedLines,
    }))

  const reviewableFiles = (options.changes?.files ?? []).filter(
    (file) => !file.deleted && !file.binary && !file.omittedReason,
  )
  const fallbackExistingFiles = (options.changes?.files ?? []).filter(
    (file) => !file.deleted && !file.binary,
  )
  const changedPaths = new Set<string>(
    (reviewableFiles.length > 0 ? reviewableFiles : fallbackExistingFiles)
      .map((file) => normalizeComparablePath(file.path))
      .filter(Boolean),
  )

  let acceptedRoute: ReviewRoute | null = null

  const submitTool: ExternalTool = {
    definition: {
      name: submitReviewRouteToolName,
      description: '提交经过核实的结构化代码审查/导览路线。提交后将自动校验文件路径、行号范围、代码锚点与分组连续性。',
      parameters: submitRouteSchema,
    },
    source: { service: 'review-guide', tool: submitReviewRouteToolName },
    label: '提交代码审查路线',
    permission: 'allow',
    // Delegate schema validation to run() so Ajv field-level errors reach the model via ToolRunError.
    validate: () => true,
    check: () => {},
    async run(args) {
      if (!validateRawRoute(args)) {
        throw new ToolRunError(formatAjvErrors())
      }
      const { route, relocatedCount } = await groundSubmittedRoute(args, {
        sessionId,
        workspacePath,
        mode,
        diffScope,
        sourceMessageId: options.sourceMessageId ?? null,
        instruction: options.instruction,
        fileDiffs: diffMode ? fileDiffs : undefined,
        changedPaths: diffMode && changedPaths.size > 0 ? changedPaths : undefined,
      })
      acceptedRoute = route
      return {
        accepted: true,
        routeId: route.id,
        nodeCount: route.nodes.length,
        relocatedCount,
      }
    },
  }

  const allowedTools = new Set<string>([...workspaceReadToolNames, submitReviewRouteToolName])
  const toolDefinitions: ToolDefinition[] = [
    ...tools.definitions().filter(({ name }) => allowedTools.has(name)),
    submitTool.definition,
  ]
  const externalTools = new Map<string, ExternalTool>([[submitReviewRouteToolName, submitTool]])

  let workspaceTree = ''
  if (mode === 'module_tour' || (options.changes?.files.length ?? 0) === 0) {
    onProgress?.('正在梳理工作区目录概览…')
    try {
      const treeOutcome = await tools.dispatch(
        { id: 'prefetch-tree', name: 'project_tree', arguments: JSON.stringify({ maxDepth: 2, maxEntries: 80 }) },
        { sessionId, workspacePath, signal, allowedTools },
      )
      if (treeOutcome.status === 'success') {
        const parsed = JSON.parse(treeOutcome.text) as { result?: { tree?: unknown } }
        if (typeof parsed.result?.tree === 'string') {
          workspaceTree = parsed.result.tree
        }
      }
    } catch {
      // Ignore prefetch errors; the model can still call project_tree explicitly.
    }
  }

  const systemPrefix = buildSystemInstructions(mode)
  const messages: ChatMessage[] = [{
    id: randomUUID(),
    sessionId,
    role: 'user',
    text: buildUserPrompt({
      mode,
      diffScope,
      changes: options.changes,
      instruction: options.instruction,
      workspaceTree,
      recentContext: options.recentContext,
    }),
    createdAt: Date.now(),
  }]

  let nudged = false
  let budgetNudged = false

  for (let round = 0; round < maxGeneratorRounds; round++) {
    signal.throwIfAborted()
    compactOldToolOutputs(messages)
    onProgress?.(round === 0 ? '正在分析入口与规划路线…' : `第 ${round + 1} 步 · 正在整理分析与规划路线…`)
    const reply = await model.reply(messages, {
      tools: toolDefinitions,
      signal,
      context: {
        prefix: systemPrefix,
        summary: '',
        state: '',
        historyLength: 0,
      },
    })
    signal.throwIfAborted()

    if (typeof reply === 'string') {
      const extracted = tryExtractJsonFromText(reply)
      if (extracted && validateRawRoute(extracted)) {
        try {
          const { route } = await groundSubmittedRoute(extracted, {
            sessionId,
            workspacePath,
            mode,
            diffScope,
            sourceMessageId: options.sourceMessageId ?? null,
            instruction: options.instruction,
            fileDiffs: diffMode ? fileDiffs : undefined,
            changedPaths: diffMode && changedPaths.size > 0 ? changedPaths : undefined,
          })
          return route
        } catch (error) {
          if (!nudged) {
            nudged = true
            messages.push(
              { id: randomUUID(), sessionId, role: 'assistant', text: reply, createdAt: Date.now() },
              {
                id: randomUUID(),
                sessionId,
                role: 'user',
                text: `路线校验未通过（${error instanceof Error ? error.message : '路径或行号无效'}）。请先用 read_file 核对，再调用 ${submitReviewRouteToolName} 提交。`,
                createdAt: Date.now(),
              },
            )
            continue
          }
          throw error
        }
      }
      if (!nudged) {
        nudged = true
        messages.push(
          { id: randomUUID(), sessionId, role: 'assistant', text: reply, createdAt: Date.now() },
          {
            id: randomUUID(),
            sessionId,
            role: 'user',
            text: `请调用工具 ${submitReviewRouteToolName} 提交结构化审查路线，而不是只输出纯文本。`,
            createdAt: Date.now(),
          },
        )
        continue
      }
      throw new Error('模型未能提交有效的代码审查路线，请重试。')
    }

    messages.push({
      id: randomUUID(),
      sessionId,
      role: 'tool_calls',
      text: reply.text,
      data: {
        calls: reply.calls,
        ...(reply.reasoningContent !== undefined ? { reasoningContent: reply.reasoningContent } : {}),
      },
      createdAt: Date.now(),
    })

    onProgress?.(summarizeToolBatchProgress(round, reply.calls))

    const dispatchContext = {
      sessionId,
      workspacePath,
      externalTools,
      signal,
      allowedTools,
    }

    const readCallIndices: number[] = []
    const otherCallIndices: number[] = []
    reply.calls.forEach((call, idx) => {
      if (readToolNameSet.has(call.name)) readCallIndices.push(idx)
      else otherCallIndices.push(idx)
    })

    const outcomes = new Array<Awaited<ReturnType<ToolRegistry['dispatch']>>>(reply.calls.length)
    if (readCallIndices.length > 0) {
      const readResults = await Promise.all(
        readCallIndices.map((idx) => tools.dispatch(reply.calls[idx], dispatchContext)),
      )
      readCallIndices.forEach((idx, pos) => {
        outcomes[idx] = readResults[pos]
      })
    }
    for (const idx of otherCallIndices) {
      signal.throwIfAborted()
      outcomes[idx] = await tools.dispatch(reply.calls[idx], dispatchContext)
    }

    for (let idx = 0; idx < reply.calls.length; idx++) {
      const call = reply.calls[idx]
      const outcome = outcomes[idx]
      messages.push({
        id: randomUUID(),
        sessionId,
        role: 'tool',
        text: outcome.text,
        data: { callId: call.id, status: outcome.status },
        createdAt: Date.now(),
      })
    }

    if (acceptedRoute) {
      return acceptedRoute
    }

    if (!budgetNudged && round >= maxGeneratorRounds - 3) {
      budgetNudged = true
      messages.push({
        id: randomUUID(),
        sessionId,
        role: 'user',
        text: `提示：剩余分析步数仅剩最后 ${maxGeneratorRounds - round - 1} 轮，请基于已经读取并核实的代码，立即调用 ${submitReviewRouteToolName} 提交最终路线，无需再发散探索。`,
        createdAt: Date.now(),
      })
    }
  }

  throw new Error('生成代码审查路线超过最大分析步数，请缩小范围后重试。')
}
