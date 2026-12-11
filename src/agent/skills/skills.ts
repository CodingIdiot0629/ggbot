import { createHash, randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { SessionSummary } from '../../shared/chat.ts'
import type { LibrarySkill, OnlineSkillOrigin } from '../../shared/skills.ts'
import type { SessionStore } from '../../storage/session-store.ts'
import { directoryWithin, readSkillMetadata, validSkillName } from './skill-files.ts'

export interface SkillCandidate {
  id: string
  name: string
  description: string
  source: 'workspace' | 'library'
  root: string
}

export class Skills {
  readonly #store: SessionStore
  readonly #libraryPath: string

  constructor(store: SessionStore, libraryPath: string) {
    this.#store = store
    this.#libraryPath = libraryPath
  }

  findByOrigin(origin: OnlineSkillOrigin): LibrarySkill | null {
    return this.#store.findLibrarySkillByOrigin(origin)
  }

  async importFolder(path: string, origin?: OnlineSkillOrigin): Promise<LibrarySkill> {
    const source = await realpath(path)
    const metadata = await readSkillMetadata(source)
    if (!origin && metadata.name !== basename(path)) throw new Error('Skill name must match its directory')
    const skill: LibrarySkill = { ...metadata, id: randomUUID(), tag: '', ...(origin && { origin }) }
    await mkdir(this.#libraryPath, { recursive: true })
    const destination = join(await realpath(this.#libraryPath), skill.id)
    await mkdir(destination)
    try {
      await cp(source, destination, {
        recursive: true,
        filter: async (path) => {
          const entry = await lstat(path)
          if (!entry.isDirectory() && !entry.isFile()) throw new Error('Skill contains an unsupported file')
          return true
        },
      })
      const copied = await readSkillMetadata(destination)
      Object.assign(skill, copied)
      this.#store.insertLibrarySkill(skill)
      return skill
    } catch (error) {
      await rm(destination, { recursive: true, force: true })
      const existing = origin && this.findByOrigin(origin)
      if (existing) return existing
      throw error
    }
  }

  async forTurn(session: SessionSummary): Promise<ReadonlyMap<string, SkillCandidate>> {
    // Capture associations before awaiting the filesystem so edits take effect on the next turn.
    const library = this.#store.listTurnLibrarySkills(session.id)
    const workspace = await discoverWorkspace(session.workspacePath ?? session.projectPath)
    const libraryRoot = library.length ? await realpath(this.#libraryPath).catch(() => null) : null
    const candidates = [...workspace]
    if (libraryRoot) {
      for (const { id, name, description } of library) {
        const root = await directoryWithin(libraryRoot, id).catch(() => null)
        if (root) candidates.push({ id, name, description, source: 'library', root })
      }
    }
    return new Map(candidates.map((skill) => [skill.id, skill]))
  }
}

async function discoverWorkspace(workspace: string | null): Promise<SkillCandidate[]> {
  if (!workspace) return []
  try {
    const root = await realpath(workspace)
    const directory = await directoryWithin(root, '.agents', 'skills')
    const entries = await readdir(directory, { withFileTypes: true })
    const candidates: SkillCandidate[] = []
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory() || !validSkillName.test(entry.name)) continue
      try {
        const skillRoot = await directoryWithin(directory, entry.name)
        const metadata = await readSkillMetadata(skillRoot)
        if (metadata.name !== entry.name) continue
        const id = 'workspace:' + createHash('sha256').update(skillRoot).digest('hex').slice(0, 24)
        candidates.push({ ...metadata, id, source: 'workspace', root: skillRoot })
      } catch {
        // Ignore malformed or unreadable entries without suppressing other Skills.
      }
    }
    return candidates
  } catch {
    return []
  }
}
