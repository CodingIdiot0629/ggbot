import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { parseDocument } from 'yaml'

export const skillManifest = 'SKILL.md'
export const validSkillName = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/
const frontmatter = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/
const manifestLimit = 48 * 1024
const fileLimit = 2 * 1024 * 1024

export async function directoryWithin(root: string, ...segments: string[]): Promise<string> {
  const path = await entryWithin(root, segments)
  if (!(await lstat(path)).isDirectory()) throw new Error('Expected a directory')
  return path
}

async function entryWithin(root: string, segments: readonly string[]): Promise<string> {
  let path = root
  for (const segment of segments) {
    path = join(path, segment)
    if ((await lstat(path)).isSymbolicLink()) throw new Error('Skill paths cannot contain symbolic links')
  }
  const canonical = await realpath(path)
  const route = relative(root, canonical)
  if (!route || route === '..' || route.startsWith('..' + sep) || isAbsolute(route)) {
    throw new Error('Skill path is outside its directory')
  }
  return canonical
}

async function readText(root: string, path: string, headerOnly = false): Promise<string> {
  const parts = path.split('/')
  if (parts.some((part) => !part || part === '.' || /[. ]$|[\\:\0-\x1f]/.test(part))) {
    throw new Error('Invalid Skill path')
  }
  const filePath = await entryWithin(root, parts)
  if (!(await lstat(filePath)).isFile()) throw new Error('Expected a file')
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || (!headerOnly && stat.size > fileLimit)) throw new Error('Skill file is too large')
    const buffer = Buffer.alloc(Math.min(stat.size, headerOnly ? manifestLimit : fileLimit))
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length),
      { stream: headerOnly && length < stat.size })
    if (text.includes('\0')) throw new Error('Expected a text file')
    return text
  } finally {
    await handle.close()
  }
}

export async function readSkillMetadata(root: string) {
  const match = frontmatter.exec(await readText(root, skillManifest, true))
  if (!match) throw new Error('Missing Skill frontmatter')
  const document = parseDocument(match[1])
  if (document.errors.length) throw new Error('Invalid Skill frontmatter')
  const name = document.get('name')
  const description = document.get('description')
  if (typeof name !== 'string' || !validSkillName.test(name)
    || typeof description !== 'string' || !description.trim() || Array.from(description.trim()).length > 1024) {
    throw new Error('Invalid Skill metadata')
  }
  return { name, description: description.trim() }
}

export async function readSkillText(root: string, path: string): Promise<string> {
  const text = await readText(root, path)
  if (path !== skillManifest) return text
  const match = frontmatter.exec(text)
  if (!match) throw new Error('Missing Skill frontmatter')
  return text.slice(match[0].length)
}
