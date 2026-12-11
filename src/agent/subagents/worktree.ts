import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { ToolRunError } from '../tools/tool-registry.ts'

const git = promisify(execFile)

export async function subagentWorktree(path: string, workspace: string | null, signal: AbortSignal): Promise<string> {
  if (!workspace || !isAbsolute(path) || path.includes('\0')) throw new ToolRunError('请使用当前仓库已有的 Git worktree 绝对路径。')
  const info = async (cwd: string) => {
    const { stdout } = await git('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], {
      cwd, signal, windowsHide: true,
    })
    return Promise.all(stdout.trimEnd().split(/\r?\n/).map((entry) => realpath(entry)))
  }
  try {
    const [requested, [root, common], [, parentCommon]] = await Promise.all([realpath(path), info(path), info(workspace)])
    if (requested === root && common && common === parentCommon) return root
  } catch {
    signal.throwIfAborted()
  }
  throw new ToolRunError('找不到当前仓库中与指定路径匹配的 Git worktree。')
}
