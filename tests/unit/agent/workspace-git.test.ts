import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import {
  commitGitChanges,
  discardGitFiles,
  initGitRepo,
  inspectGitStatus,
  normalizeSafeRepoPath,
  parseGitPorcelainZ,
  readGitFileDiff,
  stageGitFiles,
  switchGitBranch,
  unstageGitFiles,
} from '../../../src/agent/git/workspace-git.ts'

const execFileAsync = promisify(execFile)

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return stdout
}

async function createTempDir(t: TestContext, prefix = 'ggbot-git-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function configureTestGitIdentity(dir: string): Promise<void> {
  await runGit(dir, ['config', 'user.name', 'ggbot-test'])
  await runGit(dir, ['config', 'user.email', 'ggbot-test@example.com'])
}

test('normalizeSafeRepoPath validates relative repository paths safely', () => {
  assert.equal(normalizeSafeRepoPath('src/index.ts'), 'src/index.ts')
  assert.equal(normalizeSafeRepoPath('./src\\nested\\中文.ts'), 'src/nested/中文.ts')
  assert.equal(normalizeSafeRepoPath('../outside.ts'), null)
  assert.equal(normalizeSafeRepoPath('/abs/path.ts'), null)
  assert.equal(normalizeSafeRepoPath('C:/windows/path.ts'), null)
  assert.equal(normalizeSafeRepoPath('.git/config'), null)
  assert.equal(normalizeSafeRepoPath(''), null)
  assert.equal(normalizeSafeRepoPath('bad\0path'), null)
})

test('parseGitPorcelainZ handles normal, untracked, and renamed entries', () => {
  const raw = 'M  src/a.ts\0?? docs/新文件.md\0R  src/new.ts\0src/old.ts\0MM src/both.ts\0'
  const entries = parseGitPorcelainZ(raw)
  assert.deepEqual(entries, [
    { x: 'M', y: ' ', repoPath: 'src/a.ts' },
    { x: '?', y: '?', repoPath: 'docs/新文件.md' },
    { x: 'R', y: ' ', repoPath: 'src/new.ts', origRepoPath: 'src/old.ts' },
    { x: 'M', y: 'M', repoPath: 'src/both.ts' },
  ])
})

test('inspectGitStatus detects non-repo and initGitRepo initializes repo cleanly', async (t) => {
  const dir = await createTempDir(t)
  await writeFile(join(dir, 'README.md'), '# hello\n', 'utf8')

  const before = await inspectGitStatus(dir)
  assert.equal(before.state, 'not_repo')

  const initRes = await initGitRepo(dir, false)
  assert.equal(initRes.ok, true)
  assert.equal(initRes.status?.state, 'ready')
  assert.equal(initRes.status?.hasHead, false)
  assert.equal(initRes.status?.untracked.length, 1)
  assert.equal(initRes.status?.untracked[0]?.repoPath, 'README.md')

  // Unstaging on unborn repo (no HEAD yet) works without failing.
  const stageRes = await stageGitFiles(dir, ['README.md'])
  assert.equal(stageRes.ok, true)
  assert.equal(stageRes.status?.staged.length, 1)
  assert.equal(stageRes.status?.untracked.length, 0)

  const unstageRes = await unstageGitFiles(dir, ['README.md'])
  assert.equal(unstageRes.ok, true)
  assert.equal(unstageRes.status?.staged.length, 0)
  assert.equal(unstageRes.status?.untracked.length, 1)

  // Commit with auto-stage creates initial HEAD commit.
  await configureTestGitIdentity(dir)
  const commitRes = await commitGitChanges(dir, 'feat: initial commit', true)
  assert.equal(commitRes.ok, true)
  assert.equal(commitRes.status?.hasHead, true)
  assert.equal(commitRes.status?.totalChanges, 0)
  assert.equal(commitRes.status?.recentCommits.length, 1)
  assert.equal(commitRes.status?.recentCommits[0]?.subject, 'feat: initial commit')
})

test('stage, unstage, diff, discard, and branch switching workflow', async (t) => {
  const dir = await createTempDir(t)
  await writeFile(join(dir, 'app.ts'), 'export const value = 1\n', 'utf8')
  await runGit(dir, ['init'])
  await configureTestGitIdentity(dir)
  await runGit(dir, ['add', '-A'])
  await runGit(dir, ['commit', '-m', 'chore: init'])

  // Modify tracked file and add untracked file.
  await writeFile(join(dir, 'app.ts'), 'export const value = 2\n', 'utf8')
  await writeFile(join(dir, 'notes.txt'), 'draft line\n', 'utf8')

  const status1 = await inspectGitStatus(dir)
  assert.equal(status1.state, 'ready')
  assert.equal(status1.totalChanges, 2)
  assert.equal(status1.unstaged.length, 1)
  assert.equal(status1.untracked.length, 1)

  // Read diffs for unstaged and untracked files.
  const unstagedDiff = await readGitFileDiff(dir, 'app.ts', 'unstaged')
  assert.equal(unstagedDiff.error, null)
  assert.match(unstagedDiff.diff, /-export const value = 1/)
  assert.match(unstagedDiff.diff, /\+export const value = 2/)

  const untrackedDiff = await readGitFileDiff(dir, 'notes.txt', 'untracked')
  assert.equal(untrackedDiff.error, null)
  assert.equal(untrackedDiff.created, true)
  assert.match(untrackedDiff.diff, /\+draft line/)

  // Stage app.ts only, verify staged diff, then unstage.
  const staged = await stageGitFiles(dir, ['app.ts'])
  assert.equal(staged.ok, true)
  assert.equal(staged.status?.staged.length, 1)
  assert.equal(staged.status?.unstaged.length, 0)

  const stagedDiff = await readGitFileDiff(dir, 'app.ts', 'staged')
  assert.equal(stagedDiff.error, null)
  assert.match(stagedDiff.diff, /\+export const value = 2/)

  const unstaged = await unstageGitFiles(dir, ['app.ts'])
  assert.equal(unstaged.ok, true)
  assert.equal(unstaged.status?.staged.length, 0)
  assert.equal(unstaged.status?.unstaged.length, 1)

  // Discard tracked modification and delete untracked file.
  const discardTracked = await discardGitFiles(dir, ['app.ts'], false)
  assert.equal(discardTracked.ok, true)
  assert.equal((await readFile(join(dir, 'app.ts'), 'utf8')).replace(/\r\n/g, '\n'), 'export const value = 1\n')

  const discardUntracked = await discardGitFiles(dir, ['notes.txt'], true)
  assert.equal(discardUntracked.ok, true)
  await assert.rejects(() => stat(join(dir, 'notes.txt')))
  assert.equal(discardUntracked.status?.totalChanges, 0)

  // Branch creation and switching.
  const initialBranch = discardUntracked.status?.branch
  assert.ok(initialBranch)

  const badBranch = await switchGitBranch(dir, 'invalid branch name', true)
  assert.equal(badBranch.ok, false)

  const created = await switchGitBranch(dir, 'feat/git-panel', true)
  assert.equal(created.ok, true)
  assert.equal(created.status?.branch, 'feat/git-panel')
  assert.ok(created.status?.branches.some((b) => b.name === 'feat/git-panel' && b.current))

  const switchedBack = await switchGitBranch(dir, initialBranch, false)
  assert.equal(switchedBack.ok, true)
  assert.equal(switchedBack.status?.branch, initialBranch)
})

test('subfolder workspace maps workspacePath accurately and handles deleted file diff', async (t) => {
  const root = await createTempDir(t)
  const sub = join(root, 'packages', 'web')
  await mkdir(sub, { recursive: true })
  await writeFile(join(root, 'root.txt'), 'root\n', 'utf8')
  await writeFile(join(sub, 'page.ts'), 'export const page = true\n', 'utf8')

  await runGit(root, ['init'])
  await configureTestGitIdentity(root)
  await runGit(root, ['add', '-A'])
  await runGit(root, ['commit', '-m', 'chore: init'])

  await rm(join(sub, 'page.ts'))
  await writeFile(join(root, 'root.txt'), 'root updated\n', 'utf8')

  const status = await inspectGitStatus(sub)
  assert.equal(status.state, 'ready')
  const pageEntry = status.unstaged.find((item) => item.repoPath === 'packages/web/page.ts')
  const rootEntry = status.unstaged.find((item) => item.repoPath === 'root.txt')
  assert.ok(pageEntry)
  assert.equal(pageEntry.workspacePath, 'page.ts')
  assert.equal(pageEntry.displayPath, 'page.ts')
  assert.equal(pageEntry.kind, 'deleted')
  assert.ok(rootEntry)
  assert.equal(rootEntry.workspacePath, null)
  assert.equal(rootEntry.displayPath, 'root.txt')

  const delDiff = await readGitFileDiff(sub, 'packages/web/page.ts', 'unstaged')
  assert.equal(delDiff.error, null)
  assert.equal(delDiff.deleted, true)
  assert.match(delDiff.diff, /-export const page = true/)
})
