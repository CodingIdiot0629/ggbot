import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import {
  workspaceReadToolNames,
  workspaceToolNames,
  workspaceWriteToolNames,
} from '../../../src/agent/tools/workspace-tools.ts'
import type { ChatMessage, ToolCall } from '../../../src/shared/chat.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

function call(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: JSON.stringify(args) }
}

function toolOutcome(messages: readonly ChatMessage[], callId: string) {
  const entry = messages.find((message) => message.role === 'tool' && message.data.callId === callId)
  assert.ok(entry, 'missing tool message for ' + callId)
  return JSON.parse(entry.text) as { status: string; result?: Record<string, unknown>; error?: string }
}

async function setupWorkspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ggbot-workspace-tools-'))
  const workspace = join(root, 'repo')
  const outside = join(root, 'outside')
  await mkdir(join(workspace, 'src', 'core'), { recursive: true })
  await mkdir(join(workspace, 'src', 'ignored-dir'), { recursive: true })
  await mkdir(join(workspace, 'node_modules', 'pkg'), { recursive: true })
  await mkdir(join(workspace, '.git', 'objects'), { recursive: true })
  await mkdir(join(workspace, '.github'), { recursive: true })
  await mkdir(outside, { recursive: true })

  await writeFile(join(workspace, '.gitignore'), '*.log\n!keep.log\nsrc/ignored-dir/\n')
  await writeFile(join(workspace, 'keep.log'), 'important log\n')
  await writeFile(join(workspace, 'debug.log'), 'ignored log\n')
  await writeFile(join(workspace, 'package.json'), '{"name":"demo"}\n')
  await writeFile(join(workspace, '.github', 'ci.yml'), 'name: ci\n')
  await writeFile(join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(join(workspace, 'node_modules', 'pkg', 'index.js'), 'export const pkg = true\n')
  await writeFile(join(workspace, 'src', 'ignored-dir', 'secret.ts'), 'export const secret = 1\n')
  await writeFile(join(workspace, 'src', 'index.ts'), 'import { greet } from "./core/greet.ts"\nconsole.log(greet("ggbot"))\n')
  await writeFile(join(workspace, 'src', 'core', 'greet.ts'), 'export function greet(name: string) {\r\n  return "hello " + name + " hello"\r\n}\r\n')
  await writeFile(join(workspace, 'src', 'core', 'binary.bin'), Buffer.from([0, 1, 2, 3, 255]))
  await writeFile(join(outside, 'secret.txt'), 'OUTSIDE_SECRET\n')

  const db = new DatabaseSync(':memory:')
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const runtime = new AgentRuntime(sessions)
  t.after(async () => {
    await runtime.close()
    db.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  return { root, workspace, outside, store, sessions, runtime }
}

test('workspace tools are exposed only when a workspace is bound and explore subagents stay read-only', async (t) => {
  const { workspace, runtime } = await setupWorkspace(t)

  const withoutWorkspace = await runtime.send({ sessionId: null, projectPath: null, text: 'hello' }, {
    async reply(_messages, options) {
      for (const name of workspaceToolNames) {
        assert.ok(!options!.tools.some((tool) => tool.name === name), 'unexpected tool without workspace: ' + name)
      }
      return 'no workspace'
    },
  })
  assert.equal(withoutWorkspace.error, null)

  let parentRound = 0
  let childRound = 0
  const withWorkspace = await runtime.send({ sessionId: null, projectPath: workspace, text: 'explore project' }, {
    async reply(messages, options) {
      const prompt = messages.findLast(({ role }) => role === 'user')?.text
      if (prompt === 'inspect repo') {
        for (const name of workspaceReadToolNames) {
          assert.ok(options!.tools.some((tool) => tool.name === name), 'explore should have ' + name)
        }
        for (const name of workspaceWriteToolNames) {
          assert.ok(!options!.tools.some((tool) => tool.name === name), 'explore should not have ' + name)
        }
        if (++childRound === 1) {
          return {
            text: '',
            calls: [
              call('tree', 'project_tree', { maxDepth: 2 }),
              call('blocked-write', 'write_file', { path: 'x.txt', content: 'nope' }),
            ],
          }
        }
        assert.equal(toolOutcome(messages, 'tree').status, 'success')
        assert.equal(toolOutcome(messages, 'blocked-write').status, 'denied')
        return 'explored safely'
      }

      for (const name of workspaceToolNames) {
        assert.ok(options!.tools.some((tool) => tool.name === name), 'workspace session should have ' + name)
      }
      if (++parentRound === 1) {
        return {
          text: '',
          calls: [call('delegate', 'Agent', { description: 'explore', prompt: 'inspect repo', subagent_type: 'explore' })],
        }
      }
      assert.equal(toolOutcome(messages, 'delegate').result?.text, 'explored safely')
      return 'done'
    },
  })
  assert.equal(withWorkspace.error, null)
})

test('project_tree respects gitignore, default ignores, hidden toggle, depth and entry limits', async (t) => {
  const { workspace, runtime } = await setupWorkspace(t)
  let round = 0
  const result = await runtime.send({ sessionId: null, projectPath: workspace, text: 'show tree' }, {
    async reply(messages) {
      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('default', 'project_tree', {}),
            call('shallow', 'project_tree', { maxDepth: 1 }),
            call('capped', 'project_tree', { maxEntries: 3 }),
            call('hidden', 'project_tree', { includeHidden: true, respectGitignore: false }),
          ],
        }
      }
      const def = toolOutcome(messages, 'default').result!
      const defTree = def.tree as string
      assert.match(defTree, /src\//)
      assert.match(defTree, /greet\.ts/)
      assert.match(defTree, /keep\.log/)
      assert.doesNotMatch(defTree, /debug\.log|ignored-dir|node_modules|\.git|\.github/)

      const shallow = toolOutcome(messages, 'shallow').result!
      assert.match(shallow.tree as string, /src\/ \(\.\.\.\)/)

      const capped = toolOutcome(messages, 'capped').result!
      assert.equal(capped.truncated, true)
      assert.equal(capped.shownEntries, 3)

      const hidden = toolOutcome(messages, 'hidden').result!
      const hiddenTree = hidden.tree as string
      assert.match(hiddenTree, /\.github\//)
      assert.match(hiddenTree, /debug\.log/)
      assert.doesNotMatch(hiddenTree, /\.git\//)
      return 'tree ok'
    },
  })
  assert.equal(result.error, null)
})

test('find_files and search_files locate files and matches while honoring gitignore and skipping binaries', async (t) => {
  const { workspace, runtime } = await setupWorkspace(t)
  let round = 0
  const result = await runtime.send({ sessionId: null, projectPath: workspace, text: 'search code' }, {
    async reply(messages) {
      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('glob-ts', 'find_files', { pattern: '**/*.ts' }),
            call('grep-lit', 'search_files', { query: 'greet', filePattern: '*.ts', contextLines: 1 }),
            call('grep-regex', 'search_files', { query: 'export\\s+function\\s+\\w+', regex: true, caseSensitive: true }),
            call('grep-bad', 'search_files', { query: '[unclosed', regex: true }),
          ],
        }
      }
      const globTs = toolOutcome(messages, 'glob-ts').result!
      assert.deepEqual(globTs.files, ['src/core/greet.ts', 'src/index.ts'])

      const lit = toolOutcome(messages, 'grep-lit').result!
      const litMatches = lit.matches as { file: string; line: number; text: string; after?: string[] }[]
      assert.ok(litMatches.some((match) => match.file === 'src/core/greet.ts' && match.line === 1 && match.after?.length === 1))
      assert.ok(!litMatches.some((match) => match.file.includes('ignored-dir') || match.file.includes('binary.bin')))

      const rx = toolOutcome(messages, 'grep-regex').result!
      assert.equal(rx.matchCount, 1)
      assert.equal((rx.matches as { file: string }[])[0].file, 'src/core/greet.ts')

      const bad = toolOutcome(messages, 'grep-bad')
      assert.equal(bad.status, 'error')
      assert.match(bad.error ?? '', /正则表达式无效/)
      assert.match(bad.error ?? '', /Unterminated character class/)
      return 'search ok'
    },
  })
  assert.equal(result.error, null)
})

test('workspace tools expose integer bounds in schema, clamp oversized limits, and explain regex syntax errors', async (t) => {
  const { workspace, runtime } = await setupWorkspace(t)
  await writeFile(
    join(workspace, 'src', 'core', 'long.txt'),
    Array.from({ length: 30 }, (_, index) => `line-${index + 1}${index === 14 ? ' TARGET' : ''}`).join('\n') + '\n',
  )
  let round = 0
  const result = await runtime.send({ sessionId: null, projectPath: workspace, text: 'check bounds' }, {
    async reply(messages, options) {
      const searchTool = options!.tools.find((tool) => tool.name === 'search_files')
      const searchProps = (searchTool?.parameters as { properties?: Record<string, Record<string, unknown>> })?.properties
      assert.equal(searchProps?.contextLines?.minimum, 0)
      assert.equal(searchProps?.contextLines?.maximum, 10)
      assert.equal(searchProps?.maxMatches?.minimum, 1)
      assert.equal(searchProps?.maxMatches?.maximum, 200)

      const readTool = options!.tools.find((tool) => tool.name === 'read_file')
      const readProps = (readTool?.parameters as { properties?: Record<string, Record<string, unknown>> })?.properties
      assert.equal(readProps?.startLine?.minimum, 1)
      assert.equal(readProps?.limit?.minimum, 1)
      assert.equal(readProps?.limit?.maximum, 1000)

      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('ctx-8', 'search_files', { path: 'src/core/long.txt', query: 'TARGET', contextLines: 8 }),
            call('ctx-clamped', 'search_files', { path: 'src/core/long.txt', query: 'TARGET', contextLines: 25, maxMatches: 500 }),
            call('ctx-neg', 'search_files', { path: 'src/core/long.txt', query: 'TARGET', contextLines: -1 }),
            call('bad-group', 'search_files', { path: 'src/core/long.txt', query: 'Resolve(string|byte\\[\\] Bytes', regex: true }),
            call('tree-clamped', 'project_tree', { maxDepth: 20, maxEntries: 5000 }),
            call('read-clamped', 'read_file', { path: 'src/core/long.txt', limit: 2000 }),
          ],
        }
      }

      const ctx8 = toolOutcome(messages, 'ctx-8')
      assert.equal(ctx8.status, 'success')
      assert.equal(ctx8.result?.contextLines, 8)
      const ctx8Match = (ctx8.result?.matches as { before?: string[]; after?: string[] }[])[0]
      assert.equal(ctx8Match.before?.length, 8)
      assert.equal(ctx8Match.after?.length, 8)

      const ctxClamped = toolOutcome(messages, 'ctx-clamped')
      assert.equal(ctxClamped.status, 'success')
      assert.equal(ctxClamped.result?.contextLines, 10)
      const clampedMatch = (ctxClamped.result?.matches as { before?: string[]; after?: string[] }[])[0]
      assert.equal(clampedMatch.before?.length, 10)
      assert.equal(clampedMatch.after?.length, 10)

      const ctxNeg = toolOutcome(messages, 'ctx-neg')
      assert.equal(ctxNeg.status, 'error')
      assert.match(ctxNeg.error ?? '', /contextLines须为 0 至 10 之间的整数/)

      const badGroup = toolOutcome(messages, 'bad-group')
      assert.equal(badGroup.status, 'error')
      assert.match(badGroup.error ?? '', /正则表达式无效/)
      assert.match(badGroup.error ?? '', /Unterminated group/)
      assert.match(badGroup.error ?? '', /关闭 regex/)

      const treeClamped = toolOutcome(messages, 'tree-clamped')
      assert.equal(treeClamped.status, 'success')
      assert.equal(treeClamped.result?.maxDepth, 8)
      assert.equal(treeClamped.result?.maxEntries, 1000)

      const readClamped = toolOutcome(messages, 'read-clamped')
      assert.equal(readClamped.status, 'success')
      assert.equal(readClamped.result?.endLine, 31)
      return 'bounds ok'
    },
  })
  assert.equal(result.error, null)
})

test('read_file pages lines, edit_file requires approval and preserves CRLF, and write_file creates and diffs', async (t) => {
  const { workspace, runtime } = await setupWorkspace(t)
  const approvals: { callId: string; label: string }[] = []
  let round = 0

  const result = await runtime.send({ sessionId: null, projectPath: workspace, text: 'read and edit' }, {
    async reply(messages) {
      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('read-1', 'read_file', { path: 'src/core/greet.ts', startLine: 1, limit: 2 }),
            call('read-bin', 'read_file', { path: 'src/core/binary.bin' }),
            call('edit-denied', 'edit_file', { path: 'src/core/greet.ts', oldText: 'hello', newText: 'hi', replaceAll: true }),
            call('edit-ambiguous', 'edit_file', { path: 'src/core/greet.ts', oldText: 'hello', newText: 'hi' }),
            call('edit-ok', 'edit_file', { path: 'src/core/greet.ts', oldText: 'hello', newText: 'hi', replaceAll: true }),
            call('write-new', 'write_file', { path: 'notes/new/readme.md', content: 'line1\nline2\n' }),
          ],
        }
      }
      if (round === 2) {
        const read1 = toolOutcome(messages, 'read-1').result!
        assert.equal(read1.totalLines, 4)
        assert.equal(read1.hasMore, true)
        assert.equal(read1.nextStartLine, 3)
        assert.match(read1.content as string, /^1: export function greet/)

        assert.equal(toolOutcome(messages, 'read-bin').status, 'error')
        assert.equal(toolOutcome(messages, 'edit-denied').status, 'denied')

        const amb = toolOutcome(messages, 'edit-ambiguous')
        assert.equal(amb.status, 'error')
        assert.match(amb.error ?? '', /匹配了 2 次/)

        const edited = toolOutcome(messages, 'edit-ok').result!
        assert.equal(edited.replacements, 2)
        assert.match(edited.diff as string, /-  return "hello " \+ name \+ " hello"/)
        assert.match(edited.diff as string, /\+  return "hi " \+ name \+ " hi"/)

        const created = toolOutcome(messages, 'write-new').result!
        assert.equal(created.created, true)
        assert.equal(created.path, 'notes/new/readme.md')

        return {
          text: '',
          calls: [
            call('write-update', 'write_file', { path: 'notes/new/readme.md', content: 'line1\nupdated\n' }),
            call('edit-delete', 'edit_file', { path: 'notes/new/readme.md', oldText: 'updated\n', newText: '' }),
          ],
        }
      }
      const updated = toolOutcome(messages, 'write-update').result!
      assert.equal(updated.created, false)
      assert.match(updated.diff as string, /-line2/)
      assert.match(updated.diff as string, /\+updated/)
      assert.equal(toolOutcome(messages, 'edit-delete').status, 'success')
      return 'edited ok'
    },
  }, {
    requestApproval: async ({ callId, label }) => {
      approvals.push({ callId, label })
      return callId !== 'edit-denied'
    },
  })

  assert.equal(result.error, null)
  assert.deepEqual(approvals.map(({ callId }) => callId), [
    'edit-denied', 'edit-ambiguous', 'edit-ok', 'write-new', 'write-update', 'edit-delete',
  ])
  const diskGreet = await readFile(join(workspace, 'src', 'core', 'greet.ts'), 'utf8')
  assert.equal(diskGreet, 'export function greet(name: string) {\r\n  return "hi " + name + " hi"\r\n}\r\n')
  const diskNotes = await readFile(join(workspace, 'notes', 'new', 'readme.md'), 'utf8')
  assert.equal(diskNotes, 'line1\n')
})

test('workspace tools block path traversal and symlink escapes outside the workspace', async (t) => {
  const { workspace, outside, runtime } = await setupWorkspace(t)
  await symlink(outside, join(workspace, 'linked-out'), 'junction')
  let round = 0
  const result = await runtime.send({ sessionId: null, projectPath: workspace, text: 'escape checks' }, {
    async reply(messages) {
      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('read-traversal', 'read_file', { path: '../outside/secret.txt' }),
            call('read-symlink', 'read_file', { path: 'linked-out/secret.txt' }),
            call('write-traversal', 'write_file', { path: '../outside/pwn.txt', content: 'x' }),
            call('write-symlink', 'write_file', { path: 'linked-out/nested/pwn.txt', content: 'x' }),
            call('tree-traversal', 'project_tree', { path: '../outside' }),
          ],
        }
      }
      for (const id of ['read-traversal', 'read-symlink', 'write-traversal', 'write-symlink', 'tree-traversal']) {
        assert.equal(toolOutcome(messages, id).status, 'error', id + ' should fail')
      }
      return 'blocked ok'
    },
  }, {
    requestApproval: async () => true,
  })
  assert.equal(result.error, null)
  assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'OUTSIDE_SECRET\n')
})
