import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fromBufferPromise } from 'yauzl'
import type { LibrarySkill, OnlineSkillOrigin } from '../../shared/skills.ts'
import { OnlineSkillError } from './online-skill-http.ts'
import type { Skills } from './skills.ts'

export const archiveDownloadLimit = 32 * 1024 * 1024
const extractedLimit = 64 * 1024 * 1024

function safePart(part: string): boolean {
  return !!part && !/[. ]$|[<>:"\\|?*\x00-\x1f]/.test(part)
    && !/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part)
}

export async function importSkillArchive(
  skills: Skills, bytes: Buffer, origin: OnlineSkillOrigin, repositoryPath?: string,
): Promise<LibrarySkill> {
  const temporary = await mkdtemp(join(tmpdir(), 'ggbot-skill-download-'))
  try {
    await extractSkillArchive(bytes, temporary, repositoryPath)
    return await skills.importFolder(temporary, origin)
  } catch {
    throw new OnlineSkillError('无法导入下载包。请确认此条目包含有效的 SKILL.md 和支持的文件。')
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function extractSkillArchive(bytes: Buffer, directory: string, repositoryPath?: string): Promise<void> {
  const zip = await fromBufferPromise(bytes, { strictFileNames: true })
  const seen = new Set<string>()
  let extractedBytes = 0
  try {
    if (zip.entryCount > 30_000) throw new Error('Too many archive entries')
    for await (const entry of zip.eachEntry()) {
      const isDirectory = entry.fileName.endsWith('/')
      let path = isDirectory ? entry.fileName.slice(0, -1) : entry.fileName
      if (repositoryPath !== undefined) {
        path = path.slice(path.indexOf('/') + 1)
        if (entry.fileName.indexOf('/') < 0) continue
        if (repositoryPath) {
          if (!path.startsWith(repositoryPath + '/')) continue
          path = path.slice(repositoryPath.length + 1)
        }
      }
      if (!path) continue
      const parts = path.split('/')
      if (!parts.every(safePart)) throw new Error('Invalid path in Skill archive')
      const unixType = (entry.externalFileAttributes >>> 16) & 0o170000
      if (unixType && unixType !== (isDirectory ? 0o040000 : 0o100000)) throw new Error('Unsupported archive entry type')
      if (isDirectory) continue
      const key = path.toLowerCase()
      if (seen.has(key)) throw new Error('Duplicate path in Skill archive')
      seen.add(key)
      extractedBytes += entry.uncompressedSize
      if (seen.size > 2_000 || extractedBytes > extractedLimit) throw new Error('Skill archive is too large')
      const destination = join(directory, ...parts)
      await mkdir(dirname(destination), { recursive: true })
      await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(destination, { flags: 'wx' }))
    }
  } finally {
    zip.close()
  }
}
