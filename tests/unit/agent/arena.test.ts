import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { ArenaEngine } from '../../../src/agent/arena/arena-engine.ts'
import { inspectGitWorkspace } from '../../../src/agent/arena/arena-worktree.ts'
import type { ChatModel } from '../../../src/agent/models/model.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import {
  computeDiffStats,
  deriveArenaRunStatus,
  formatCompetitorDisplayName,
  mergeArenaFileList,
  type ArenaFileDiff,
  type ArenaRun,
} from '../../../src/shared/arena.ts'
import type { ChatMessage, ToolCall } from '../../../src/shared/chat.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

const execFileAsync = promisify(execFile)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return stdout.trim()
}

async function createGitRepo(t: TestContext): Promise<{ repoDir: string; arenaBaseDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'ggbot-arena-test-'))
  const repoDir = join(root, 'repo')
  const arenaBaseDir = join(root, 'arena-worktrees')
  t.after(() => rm(root, { recursive: true, force: true }))

  await execFileAsync('git', ['init', repoDir], { windowsHide: true })
  await git(repoDir, 'config', 'user.name', 'Test User')
  await git(repoDir, 'config', 'user.email', 'test@example.com')
  await git(repoDir, 'config', 'commit.gpgsign', 'false')

  await writeFile(join(repoDir, 'app.ts'), [
    'export function add(a: number, b: number): number {',
    '  return a + b',
    '}',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(repoDir, 'README.md'), '# Demo\n', 'utf8')
  await git(repoDir, 'add', '-A')
  await git(repoDir, 'commit', '-m', 'initial commit')

  return { repoDir, arenaBaseDir }
}

function setupArena(t: TestContext, arenaBaseDir: string) {
  const db = new DatabaseSync(':memory:')
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const updates: ArenaRun[] = []
  const engine = new ArenaEngine(store.arenas, {
    baseRootDir: arenaBaseDir,
    onUpdate: (run) => updates.push(run),
  })
  t.after(async () => {
    await engine.dispose()
    db.close()
  })
  return { db, store, sessions, engine, updates }
}

const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
  id,
  name,
  arguments: JSON.stringify(args),
})

const hasResult = (messages: readonly ChatMessage[], callId: string) =>
  messages.some((m) => m.role === 'tool' && m.data.callId === callId)

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

test('shared Arena helpers merge files, compute stats, hide blind model names, and derive status', () => {
  const filesA: ArenaFileDiff[] = [
    { path: 'app.ts', status: 'modified', additions: 3, deletions: 1, diff: '--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-old\n+new1\n+new2\n+new3' },
    { path: 'only-a.ts', status: 'added', additions: 5, deletions: 0, diff: '' },
  ]
  const filesB: ArenaFileDiff[] = [
    { path: 'app.ts', status: 'modified', additions: 2, deletions: 2, diff: '' },
    { path: 'only-b.ts', status: 'added', additions: 4, deletions: 0, diff: '' },
  ]

  const statsA = computeDiffStats(filesA)
  assert.deepEqual(statsA, {
    filesChanged: 2,
    filesAdded: 1,
    filesModified: 1,
    filesDeleted: 0,
    additions: 8,
    deletions: 1,
  })

  const merged = mergeArenaFileList(filesA, filesB)
  assert.deepEqual(
    merged.map((entry) => [entry.path, entry.presence]),
    [
      ['app.ts', 'both'],
      ['only-a.ts', 'only_a'],
      ['only-b.ts', 'only_b'],
    ],
  )

  const blindRun = {
    blindMode: true,
    revealed: false,
    competitors: {
      a: { modelLabel: 'Model-Alpha' },
      b: { modelLabel: 'Model-Beta' },
    },
  } as unknown as ArenaRun
  assert.equal(formatCompetitorDisplayName(blindRun, 'a'), '方案 A')
  assert.equal(formatCompetitorDisplayName({ ...blindRun, revealed: true }, 'a'), '方案 A · Model-Alpha')
  assert.equal(formatCompetitorDisplayName({ ...blindRun, blindMode: false }, 'b'), '方案 B · Model-Beta')

  assert.equal(deriveArenaRunStatus('running', 'completed', 'running'), 'running')
  assert.equal(deriveArenaRunStatus('completed', 'failed', 'running'), 'completed')
  assert.equal(deriveArenaRunStatus('cancelled', 'cancelled', 'running'), 'cancelled')
  assert.equal(deriveArenaRunStatus('completed', 'completed', 'adopted'), 'adopted')
})

test('Arena isolates two parallel worktrees, collects modified + new file diffs, checks conflicts, adopts cleanly without commit, and removes worktrees', async (t) => {
  const { repoDir, arenaBaseDir } = await createGitRepo(t)
  const { sessions, engine } = setupArena(t, arenaBaseDir)
  const session = sessions.createEmptySession({ title: '赛马测试', workspacePath: repoDir })

  // Non-git folder check
  const nonGitDir = await mkdtemp(join(tmpdir(), 'ggbot-non-git-'))
  t.after(() => rm(nonGitDir, { recursive: true, force: true }))
  const nonGitCheck = await inspectGitWorkspace(nonGitDir)
  assert.equal(nonGitCheck.valid, false)

  // Both competitors modify app.ts differently AND create different new files in parallel
  const modelA: ChatModel = {
    async reply(messages) {
      if (!hasResult(messages, 'a-edit')) {
        return {
          text: '方案 A 实施',
          calls: [
            call('a-edit', 'edit_file', { path: 'app.ts', oldText: 'return a + b', newText: 'return a + b // impl-A' }),
            call('a-new', 'write_file', { path: 'extra-a.ts', content: 'export const fromA = true\n' }),
            // Attempt path traversal out of worktree -> must be denied by resolveWorkspacePath
            call('a-escape', 'write_file', { path: '../escape.txt', content: 'nope' }),
          ],
        }
      }
      const escapeRes = messages.find((m) => m.role === 'tool' && m.data.callId === 'a-escape')
      assert.ok(escapeRes && escapeRes.role === 'tool')
      assert.equal(escapeRes.data.status, 'error')
      return '方案 A 已完成：更新 app.ts 并新增 extra-a.ts'
    },
  }

  const modelB: ChatModel = {
    async reply(messages) {
      if (!hasResult(messages, 'b-edit')) {
        return {
          text: '方案 B 实施',
          calls: [
            call('b-edit', 'edit_file', { path: 'app.ts', oldText: 'return a + b', newText: 'return Math.trunc(a + b) // impl-B' }),
            call('b-new', 'write_file', { path: 'extra-b.ts', content: 'export const fromB = 42\n' }),
          ],
        }
      }
      return '方案 B 已完成：更新 app.ts 并新增 extra-b.ts'
    },
  }

  const started = await engine.startRun({
    sessionId: session.id,
    workspacePath: repoDir,
    prompt: '为 add 函数补充注释并新增辅助模块',
    blindMode: true,
    includeUncommitted: false,
    slotA: { modelRef: 'm-a', modelLabel: 'Alpha-Model', model: modelA },
    slotB: { modelRef: 'm-b', modelLabel: 'Beta-Model', model: modelB },
  })
  assert.equal(started.error, null)
  assert.ok(started.run)

  const completed = await engine.waitForRun(started.run.id)
  assert.ok(completed)
  assert.equal(completed.status, 'completed')
  assert.equal(completed.revealed, false)
  assert.equal(completed.competitors.a.status, 'completed')
  assert.equal(completed.competitors.b.status, 'completed')

  // Verify isolation: main workspace is completely untouched!
  assert.equal(await git(repoDir, 'status', '--porcelain'), '')
  assert.equal(await pathExists(join(repoDir, 'extra-a.ts')), false)
  assert.equal(await pathExists(join(repoDir, 'extra-b.ts')), false)

  // Verify diff collection includes modified + untracked new files for both slots
  assert.deepEqual(completed.competitors.a.files.map((f) => [f.path, f.status]), [
    ['app.ts', 'modified'],
    ['extra-a.ts', 'added'],
  ])
  assert.deepEqual(completed.competitors.b.files.map((f) => [f.path, f.status]), [
    ['app.ts', 'modified'],
    ['extra-b.ts', 'added'],
  ])
  assert.ok(completed.competitors.a.stats.additions >= 2)
  assert.ok(completed.competitors.b.files[1].diff.includes('export const fromB = 42'))

  const wtAPath = completed.competitors.a.worktreePath!
  const wtBPath = completed.competitors.b.worktreePath!
  assert.equal(await pathExists(wtAPath), true)
  assert.equal(await pathExists(wtBPath), true)

  // Conflict pre-flight check: dirty main workspace must block adoption without overwriting
  await writeFile(join(repoDir, 'README.md'), '# User dirty edit\n', 'utf8')
  const blockedAdopt = await engine.adoptRun(completed.id, 'b')
  assert.ok(blockedAdopt.error)
  assert.match(blockedAdopt.error, /未提交/)
  // Worktrees remain available and main workspace keeps user's dirty edit untouched
  assert.equal(await readFile(join(repoDir, 'README.md'), 'utf8'), '# User dirty edit\n')
  assert.equal(await pathExists(wtBPath), true)

  // Restore main workspace to clean state, then adopt solution B
  await writeFile(join(repoDir, 'README.md'), '# Demo\n', 'utf8')
  const headBefore = await git(repoDir, 'rev-parse', 'HEAD')
  const adopted = await engine.adoptRun(completed.id, 'b')
  assert.equal(adopted.error, null)
  assert.equal(adopted.run?.status, 'adopted')
  assert.equal(adopted.run?.winnerSlot, 'b')
  assert.equal(adopted.run?.revealed, true)

  // Winning changes applied to main workspace without auto-commit
  const headAfter = await git(repoDir, 'rev-parse', 'HEAD')
  assert.equal(headAfter, headBefore)
  assert.match(await readFile(join(repoDir, 'app.ts'), 'utf8'), /impl-B/)
  assert.equal(await readFile(join(repoDir, 'extra-b.ts'), 'utf8'), 'export const fromB = 42\n')
  assert.equal(await pathExists(join(repoDir, 'extra-a.ts')), false)

  // Both temporary worktrees are removed and git worktree list has only the main repo
  assert.equal(await pathExists(wtAPath), false)
  assert.equal(await pathExists(wtBPath), false)
  const wtList = await git(repoDir, 'worktree', 'list', '--porcelain')
  const wtCount = wtList.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length
  assert.equal(wtCount, 1)
})

test('Arena supports includeUncommitted baseline and clean discardRun cleanup', async (t) => {
  const { repoDir, arenaBaseDir } = await createGitRepo(t)
  const { sessions, engine } = setupArena(t, arenaBaseDir)
  const session = sessions.createEmptySession({ title: '未提交起跑测试', workspacePath: repoDir })

  // User has uncommitted change in main workspace
  await writeFile(join(repoDir, 'README.md'), '# Demo with uncommitted local note\n', 'utf8')

  const modelA: ChatModel = {
    async reply(messages) {
      if (!hasResult(messages, 'a-read')) {
        return { text: '', calls: [call('a-read', 'read_file', { path: 'README.md' })] }
      }
      if (!hasResult(messages, 'a-edit')) {
        const readRes = messages.find((m) => m.role === 'tool' && m.data.callId === 'a-read')
        assert.ok(readRes && readRes.role === 'tool' && readRes.text.includes('uncommitted local note'))
        return {
          text: '',
          calls: [call('a-edit', 'edit_file', { path: 'app.ts', oldText: 'return a + b', newText: 'return a + b + 0' })],
        }
      }
      return '完成'
    },
  }
  const modelB: ChatModel = {
    async reply() {
      return '无需修改'
    },
  }

  const started = await engine.startRun({
    sessionId: session.id,
    workspacePath: repoDir,
    prompt: '基于未提交改动起跑',
    blindMode: false,
    includeUncommitted: true,
    slotA: { modelRef: 'a', modelLabel: 'A', model: modelA },
    slotB: { modelRef: 'b', modelLabel: 'B', model: modelB },
  })
  assert.equal(started.error, null)
  const done = await engine.waitForRun(started.run!.id)
  assert.ok(done)
  // Diff for A only contains app.ts (NOT the user's pre-existing README.md uncommitted edit!)
  assert.deepEqual(done.competitors.a.files.map((f) => f.path), ['app.ts'])
  assert.equal(done.competitors.b.files.length, 0)

  const wtAPath = done.competitors.a.worktreePath!
  const wtBPath = done.competitors.b.worktreePath!
  const discarded = await engine.discardRun(done.id)
  assert.equal(discarded.error, null)
  assert.equal(discarded.run?.status, 'discarded')
  assert.equal(await pathExists(wtAPath), false)
  assert.equal(await pathExists(wtBPath), false)
  // User's uncommitted edit in main workspace is 100% preserved!
  assert.equal(await readFile(join(repoDir, 'README.md'), 'utf8'), '# Demo with uncommitted local note\n')
})

test('Arena supports Architect shared read-only planning followed by dual parallel editors and blind Judge review', async (t) => {
  const { repoDir, arenaBaseDir } = await createGitRepo(t)
  const { sessions, engine } = setupArena(t, arenaBaseDir)
  const session = sessions.createEmptySession({ title: '主模型统筹赛马测试', workspacePath: repoDir })

  const eventsOrder: string[] = []
  let judgePromptSeen = ''
  let slotASawPlan = false
  let slotBSawPlan = false

  const architectModel: ChatModel = {
    async reply(messages, options) {
      const firstUser = messages.find((m) => m.role === 'user')?.text ?? ''
      if (firstUser.includes('方案 A 变更 Diff')) {
        eventsOrder.push('judge')
        judgePromptSeen = firstUser
        assert.equal(options?.tools.length, 0)
        return 'RECOMMEND: A\n方案 A 严格遵循统一规划并添加了清晰的边界校验，推荐采纳方案 A。'
      }
      // Planning stage: strictly read-only tools!
      const toolNames = (options?.tools ?? []).map((tool) => tool.name)
      assert.ok(toolNames.includes('read_file'))
      assert.ok(!toolNames.includes('edit_file'))
      assert.ok(!toolNames.includes('write_file'))
      if (!hasResult(messages, 'arch-read')) {
        eventsOrder.push('architect-read')
        return { text: '', calls: [call('arch-read', 'read_file', { path: 'app.ts' })] }
      }
      eventsOrder.push('architect-plan')
      return 'SHARED-PLAN-777: 在 app.ts 中保留 add 签名，并在注释中注明整数加法语义。'
    },
  }

  const editorA: ChatModel = {
    async reply(messages) {
      const prompt = messages.find((m) => m.role === 'user')?.text ?? ''
      if (prompt.includes('SHARED-PLAN-777')) slotASawPlan = true
      if (!hasResult(messages, 'a-edit')) {
        eventsOrder.push('editor-a')
        return {
          text: '',
          calls: [call('a-edit', 'edit_file', { path: 'app.ts', oldText: 'return a + b', newText: '// integer sum\n  return a + b' })],
        }
      }
      return '方案 A 已按统一规划完成修改。'
    },
  }

  const editorB: ChatModel = {
    async reply(messages) {
      const prompt = messages.find((m) => m.role === 'user')?.text ?? ''
      if (prompt.includes('SHARED-PLAN-777')) slotBSawPlan = true
      if (!hasResult(messages, 'b-edit')) {
        eventsOrder.push('editor-b')
        return {
          text: '',
          calls: [call('b-edit', 'edit_file', { path: 'app.ts', oldText: 'return a + b', newText: 'return a + b // quick' })],
        }
      }
      return '方案 B 已完成修改。'
    },
  }

  const started = await engine.startRun({
    sessionId: session.id,
    workspacePath: repoDir,
    prompt: '为 app.ts 补充注释说明',
    blindMode: true,
    includeUncommitted: false,
    slotA: { modelRef: 'm-a', modelLabel: 'SecretModelAlpha', model: editorA },
    slotB: { modelRef: 'm-b', modelLabel: 'SecretModelBeta', model: editorB },
    architect: {
      modelRef: 'm-arch',
      modelLabel: 'Architect-Ultra',
      model: architectModel,
      judgeAfterRun: true,
    },
  })
  assert.equal(started.error, null)
  const done = await engine.waitForRun(started.run!.id)
  assert.ok(done)
  assert.equal(done.status, 'completed')
  assert.equal(slotASawPlan, true)
  assert.equal(slotBSawPlan, true)

  // Architect ran first, then both editors, then Judge last
  assert.equal(eventsOrder[0], 'architect-read')
  assert.equal(eventsOrder[1], 'architect-plan')
  assert.equal(eventsOrder.at(-1), 'judge')

  // Judge received both diffs anonymously without leaking real model names
  assert.match(judgePromptSeen, /integer sum/)
  assert.match(judgePromptSeen, /quick/)
  assert.ok(!judgePromptSeen.includes('SecretModelAlpha'))
  assert.ok(!judgePromptSeen.includes('SecretModelBeta'))

  assert.equal(done.architect?.status, 'judged')
  assert.match(done.architect?.planText ?? '', /SHARED-PLAN-777/)
  assert.equal(done.architect?.judge?.recommendedSlot, 'a')
  assert.match(done.architect?.judge?.summary ?? '', /RECOMMEND: A/)

  // Adopting recommended slot A works cleanly and cleans up worktrees
  const adopted = await engine.adoptRun(done.id, 'a')
  assert.equal(adopted.error, null)
  assert.equal(adopted.run?.winnerSlot, 'a')
  assert.match(await readFile(join(repoDir, 'app.ts'), 'utf8'), /integer sum/)
})
