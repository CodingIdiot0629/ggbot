export interface LibrarySkill {
  id: string
  name: string
  description: string
  tag: string
  origin?: OnlineSkillOrigin
}

export const onlineSkillProviders = { clawhub: 'ClawHub', skillhub: '腾讯 SkillHub' } as const
export type OnlineSkillProvider = keyof typeof onlineSkillProviders

export interface OnlineSkillOrigin {
  provider: OnlineSkillProvider
  owner: string
  slug: string
  version: string | null
  revision: string
}

export interface OnlineSkill {
  slug: string
  name: string
  summary: string
  owner: string
  version: string | null
  installed: boolean
  categories: string[]
  downloads: number | null
}

export type OnlineSkillResult<T> = { value: T } | { error: string }

export type OnlineSkillSort = 'recommended' | 'trending' | 'downloads' | 'updated'

export interface OnlineSkillCategory {
  slug: string
  label: string
}

export interface OnlineSkillPage {
  items: OnlineSkill[]
  nextCursor: string | null
}

export interface SessionSkills {
  skillIds: string[]
  workspacePath: string | null
}

export interface SessionSkillSettings extends SessionSkills {
  inheritedSkillIds: string[]
}

export interface SkillReference {
  skillId: string
  path: string
}
