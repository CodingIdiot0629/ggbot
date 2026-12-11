import type { SkillReference } from '../../shared/skills.ts'
import { ToolRunError, type ToolRegistry } from '../tools/tool-registry.ts'
import { readSkillText, skillManifest } from './skill-files.ts'

export const readSkillTool = 'read_skill'

export interface SkillPage extends SkillReference {
  text: string
  offset: number
  nextOffset?: number
}

export function skillPage(text: string): SkillPage | undefined {
  const { result } = JSON.parse(text)
  if (typeof result?.skillId === 'string' && typeof result.path === 'string'
    && typeof result.offset === 'number' && typeof result.text === 'string') return result
  return undefined
}

export function registerSkillTool(tools: ToolRegistry): void {
  tools.register({
    definition: {
      name: readSkillTool,
      description: '按本轮候选 ID 读取 Skill 正文或其目录内的文本资料。用 nextOffset 继续读取。',
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'string', description: '本轮候选 Skill ID', minLength: 1 },
          path: { type: 'string', description: 'Skill 根目录下的相对路径，使用 /，省略则读取 SKILL.md 正文', minLength: 1 },
          offset: { type: 'integer', description: '起始字符位置，默认 0', minimum: 0 },
          limit: { type: 'integer', description: '读取字符数，范围 1 至 4000，默认 1600', minimum: 1, maximum: 4000 },
        },
        required: ['skillId'],
        additionalProperties: false,
      },
    },
    label: '读取 Skill',
    permission: 'allow',
    async run({ skillId, path = skillManifest, offset = '0', limit = '1600' }, { skills, signal }): Promise<SkillPage> {
      const skill = skills?.get(skillId)
      if (!skill) throw new ToolRunError('该 Skill 不在本轮候选中。')
      const start = Number(offset)
      const length = Number(limit)
      if (start < 0 || length < 1 || length > 4000) throw new ToolRunError('无效的读取范围。')
      path = path.replace(/^\.\//, '')
      try {
        const text = await readSkillText(skill.root, path)
        signal.throwIfAborted()
        const points = Array.from(text)
        const end = start + length
        return {
          skillId, path, offset: start, text: points.slice(start, end).join(''),
          ...(end < points.length ? { nextOffset: end } : {}),
        }
      } catch {
        throw new ToolRunError('无法读取该 Skill 的文本资料，请检查相对路径。')
      }
    },
  })
}
