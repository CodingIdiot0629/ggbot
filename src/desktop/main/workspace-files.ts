import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { ToolRunError } from '../../agent/tools/tool-registry.ts'
import {
  normalizeLf,
  resolveWorkspacePath,
  toPosixRelative,
  WorkspaceIgnore,
} from '../../agent/tools/workspace-fs.ts'
import { maxPdfBytes, maxPdfPageLimit, readPdfDocument } from '../../agent/tools/workspace-pdf.ts'
import type {
  CreateWorkspaceDirectoryResult,
  FilePreviewResult,
  WorkspaceDirectoryResult,
  WorkspaceTreeEntry,
} from '../../shared/file-preview.ts'

export const maxPreviewTextBytes = 512 * 1024
export const maxPreviewImageBytes = 10 * 1024 * 1024
export const maxPreviewPdfChars = 200_000
export const defaultDirectoryEntryLimit = 500

const imageMimeTypes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
}

function getFileExtension(name: string): string {
  const ext = extname(name).slice(1).toLowerCase()
  return ext
}

function decodeUtf8Prefix(slice: Buffer, truncated: boolean): string | null {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const maxTrim = truncated ? Math.min(3, slice.length) : 0
  for (let trim = 0; trim <= maxTrim; trim++) {
    try {
      return decoder.decode(trim === 0 ? slice : slice.subarray(0, slice.length - trim))
    } catch {
      // Retry with one fewer trailing byte in case truncation split a multi-byte character.
    }
  }
  return null
}

async function readHandleBytes(
  handle: Awaited<ReturnType<typeof open>>,
  byteLength: number,
): Promise<Buffer> {
  if (byteLength <= 0) return Buffer.alloc(0)
  const buffer = Buffer.alloc(byteLength)
  let offset = 0
  while (offset < byteLength) {
    const { bytesRead } = await handle.read(buffer, offset, byteLength - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return offset === byteLength ? buffer : buffer.subarray(0, offset)
}

export async function listWorkspaceDirectory(
  workspacePath: string | undefined,
  dirPath = '.',
  options: { showAll?: boolean; limit?: number } = {},
): Promise<WorkspaceDirectoryResult> {
  const limit = Math.max(1, Math.min(2000, options.limit ?? defaultDirectoryEntryLimit))
  try {
    const resolved = await resolveWorkspacePath(workspacePath, dirPath || '.')
    const stat = await lstat(resolved.targetPath)
    if (!stat.isDirectory()) {
      return {
        rootPath: resolved.canonicalRoot,
        dirPath: resolved.relativePath === '.' ? '' : resolved.relativePath,
        entries: [],
        truncated: false,
        error: '指定路径不是目录。',
      }
    }

    const showAll = options.showAll === true
    const matcher = new WorkspaceIgnore(resolved.canonicalRoot, {
      respectGitignore: !showAll,
      includeHidden: showAll,
    })

    const rawEntries = await readdir(resolved.targetPath, { withFileTypes: true })
    const visible: WorkspaceTreeEntry[] = []

    for (const entry of rawEntries) {
      if (entry.isSymbolicLink()) continue
      const isDirectory = entry.isDirectory()
      if (!isDirectory && !entry.isFile()) continue
      const fullPath = join(resolved.targetPath, entry.name)
      const relPosix = toPosixRelative(resolved.canonicalRoot, fullPath)
      if (await matcher.isIgnored(relPosix, isDirectory)) continue
      visible.push({
        name: entry.name,
        path: relPosix,
        kind: isDirectory ? 'directory' : 'file',
      })
    }

    visible.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    const truncated = visible.length > limit
    return {
      rootPath: resolved.canonicalRoot,
      dirPath: resolved.relativePath === '.' ? '' : resolved.relativePath,
      entries: truncated ? visible.slice(0, limit) : visible,
      truncated,
      error: null,
    }
  } catch (error) {
    return {
      rootPath: workspacePath ?? '',
      dirPath: dirPath === '.' ? '' : dirPath,
      entries: [],
      truncated: false,
      error: error instanceof ToolRunError ? error.message : '无法读取工作区目录，请重试。',
    }
  }
}

export async function readWorkspaceFilePreview(
  workspacePath: string | undefined,
  filePath: string,
): Promise<FilePreviewResult> {
  try {
    if (!filePath || !filePath.trim()) {
      return { file: null, error: '请指定要预览的文件路径。' }
    }
    const resolved = await resolveWorkspacePath(workspacePath, filePath)
    const stat = await lstat(resolved.targetPath)
    if (stat.isDirectory()) {
      return { file: null, error: '目标路径是目录，无法按文件预览。' }
    }
    if (!stat.isFile()) {
      return { file: null, error: '目标路径不是普通文件。' }
    }

    const name = basename(resolved.targetPath)
    const extension = getFileExtension(name)
    const imageMime = imageMimeTypes[extension]

    if (extension === 'pdf') {
      if (stat.size > maxPdfBytes) {
        return {
          file: {
            kind: 'binary',
            path: resolved.relativePath,
            name,
            extension,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            reason: `PDF 体积超过预览上限（${Math.round(maxPdfBytes / (1024 * 1024))} MB）。`,
          },
          error: null,
        }
      }
      const pdf = await readPdfDocument(resolved.targetPath, {
        startPage: 1,
        limit: maxPdfPageLimit,
        includeFormFields: true,
        maxOutputChars: maxPreviewPdfChars,
      })
      return {
        file: {
          kind: 'pdf',
          path: resolved.relativePath,
          name,
          extension,
          size: pdf.size,
          mtimeMs: pdf.mtimeMs,
          pageCount: pdf.pageCount,
          metadata: pdf.metadata,
          pages: pdf.pages,
          ...(pdf.formFields ? { formFields: pdf.formFields } : {}),
          truncated: pdf.hasMore || pdf.pages.some((page) => page.truncated === true),
        },
        error: null,
      }
    }

    const handle = await open(resolved.targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const fdStat = await handle.stat()
      if (!fdStat.isFile()) {
        return { file: null, error: '目标路径不是普通文件。' }
      }

      if (imageMime) {
        if (fdStat.size > maxPreviewImageBytes) {
          return {
            file: {
              kind: 'binary',
              path: resolved.relativePath,
              name,
              extension,
              size: fdStat.size,
              mtimeMs: fdStat.mtimeMs,
              reason: `图片体积超过预览上限（${Math.round(maxPreviewImageBytes / (1024 * 1024))} MB）。`,
            },
            error: null,
          }
        }
        const bytes = await readHandleBytes(handle, fdStat.size)
        return {
          file: {
            kind: 'image',
            path: resolved.relativePath,
            name,
            extension,
            size: fdStat.size,
            mtimeMs: fdStat.mtimeMs,
            mimeType: imageMime,
            dataUrl: `data:${imageMime};base64,${bytes.toString('base64')}`,
          },
          error: null,
        }
      }

      const truncated = fdStat.size > maxPreviewTextBytes
      const bytesToRead = truncated ? maxPreviewTextBytes : fdStat.size
      const slice = await readHandleBytes(handle, bytesToRead)

      if (slice.includes(0)) {
        return {
          file: {
            kind: 'binary',
            path: resolved.relativePath,
            name,
            extension,
            size: fdStat.size,
            mtimeMs: fdStat.mtimeMs,
            reason: '该文件是二进制文件，暂不支持文本预览。',
          },
          error: null,
        }
      }

      const decoded = decodeUtf8Prefix(slice, truncated)
      if (decoded === null) {
        return {
          file: {
            kind: 'binary',
            path: resolved.relativePath,
            name,
            extension,
            size: fdStat.size,
            mtimeMs: fdStat.mtimeMs,
            reason: '该文件不是有效的 UTF-8 文本文件，暂不支持直接预览。',
          },
          error: null,
        }
      }

      const content = normalizeLf(decoded)
      const totalLines = content === '' ? 0 : content.split('\n').length
      return {
        file: {
          kind: 'text',
          path: resolved.relativePath,
          name,
          extension,
          size: fdStat.size,
          mtimeMs: fdStat.mtimeMs,
          totalLines,
          content,
          truncated,
        },
        error: null,
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    return {
      file: null,
      error: error instanceof ToolRunError ? error.message : '无法读取该文件，请检查路径或权限。',
    }
  }
}

export async function createWorkspaceDirectory(
  workspacePath: string | undefined,
  dirPath: string,
  options: { recursive?: boolean } = {},
): Promise<CreateWorkspaceDirectoryResult> {
  try {
    const trimmed = dirPath.trim()
    if (!trimmed || trimmed === '.' || trimmed === '/') {
      return { path: null, created: false, alreadyExists: false, error: '请输入要创建的文件夹名称或路径。' }
    }
    const recursive = options.recursive !== false
    const resolved = await resolveWorkspacePath(workspacePath, trimmed, {
      allowMissing: true,
      rejectSymlinkTarget: true,
    })

    if (resolved.exists) {
      const stat = await lstat(resolved.targetPath)
      if (!stat.isDirectory()) {
        return { path: null, created: false, alreadyExists: false, error: '目标路径已存在且是文件，无法创建同名文件夹。' }
      }
      return { path: resolved.relativePath, created: false, alreadyExists: true, error: null }
    }

    if (!recursive) {
      const parent = dirname(resolved.targetPath)
      try {
        if (!(await lstat(parent)).isDirectory()) {
          return { path: null, created: false, alreadyExists: false, error: '父目录不存在。' }
        }
      } catch {
        return { path: null, created: false, alreadyExists: false, error: '父目录不存在。' }
      }
    }

    await mkdir(resolved.targetPath, { recursive })
    return { path: resolved.relativePath, created: true, alreadyExists: false, error: null }
  } catch (error) {
    return {
      path: null,
      created: false,
      alreadyExists: false,
      error: error instanceof ToolRunError ? error.message : '创建文件夹失败，请检查路径或权限。',
    }
  }
}
