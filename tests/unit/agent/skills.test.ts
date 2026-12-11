import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { estimateRequest } from '../../../src/agent/context/budget.ts'
import type { ChatModel } from '../../../src/agent/models/model.ts'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import { Skills } from '../../../src/agent/skills/skills.ts'
import type { ChatMessage, ToolCall } from '../../../src/shared/chat.ts'
import { openDatabase } from '../../../src/storage/database.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

const body = 'WEEKLY_INTERNAL_BODY'
const asset = 'WEEKLY_INTERNAL_REFERENCE'
const request = { sessionId: null, projectPath: null, text: '写周报' }

async function makeSkill(root: string, name: string, content = body) {
  const path = join(root, name)
  await mkdir(join(path, 'references'), { recursive: true })
  await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: >-\n  Write a weekly report:\n  cover progress and risks.\n---\n${content}`)
  await writeFile(join(path, 'references', 'guide.md'), asset)
  return path
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ggbot-skills-'))
  const db = openDatabase(join(root, 'test.sqlite'))
  t.after(async () => {
    db.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const skills = new Skills(store, join(root, 'library'))
  const runtime = new AgentRuntime(sessions, undefined, skills)
  return { root, store, sessions, skills, runtime }
}

function read(id: string, skillId: string, path?: string, limit?: number, offset?: number): ToolCall {
  return { id, name: 'read_skill', arguments: JSON.stringify({ skillId, path, limit, offset }) }
}

test('ordinary and fork children use the worktree Skill scope and resume with refreshed candidates', async (t) => {
  const { root, runtime, sessions, store } = await fixture(t)
  const project = join(root, 'project')
  const worktree = join(root, 'worktree')
  await mkdir(project)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, windowsHide: true, stdio: 'pipe' })
  git('init', '-q')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture')
  git('worktree', 'add', '-q', '--detach', worktree)
  const canonicalWorktree = await realpath(worktree)
  const skillsDirectory = join(worktree, '.agents', 'skills')
  await makeSkill(skillsDirectory, 'worktree-skill')
  const call = (id: string, name: string, args: object) => ({ id, name, arguments: JSON.stringify(args) })
  const result = (messages: readonly ChatMessage[], id: string) => {
    const entry = messages.find((message) => message.role === 'tool' && message.data.callId === id)
    return entry && JSON.parse(entry.text)
  }
  const configuredProject = store.saveProject(null, '另一项目', join(root, 'another-project'))
  const existing = sessions.recordUser({ ...request, projectId: configuredProject.id, workspacePath: project })!
  const start = await runtime.send({ ...request, sessionId: existing.id }, {
    async reply(messages, options) {
      const prompt = messages.findLast(({ role }) => role === 'user')?.text
      if (prompt === 'ordinary' || prompt === 'fork') {
        assert.ok(options!.context!.prefix.includes(JSON.stringify(canonicalWorktree)))
        assert.ok(options!.tools.some(({ name }) => name === 'read_skill'))
        const skill = candidates(options!.context!.prefix).find(({ name }: { name: string }) => name === 'worktree-skill')
        assert.ok(skill)
        const saved = result(messages, 'skill-' + prompt)
        if (!saved) return { text: '', calls: [read('skill-' + prompt, skill.id)] }
        assert.equal(saved.result.text.includes(body), true)
        return 'worktree confirmed'
      }
      assert.ok(!options!.tools.some(({ name }) => name === 'read_skill'))
      if (result(messages, 'fork')) return 'done'
      return { text: '', calls: ['ordinary', 'fork'].map((name) => call(name, 'Agent', {
        description: name, prompt: name, workspace_path: worktree,
        ...(name === 'ordinary' && { subagent_type: 'general-purpose' }),
      })) }
    },
  }, { forkEnabled: true })
  assert.equal(start.error, null)
  const parent = start.conversation!
  for (const id of ['ordinary', 'fork']) assert.equal(result(parent.messages, id).result.text, 'worktree confirmed')
  const { agentId } = result(parent.messages, 'fork').result
  await makeSkill(skillsDirectory, 'new-skill')
  const resume = async (id: string) => runtime.send({ ...request, sessionId: parent.id, text: 'resume parent' }, {
    async reply(messages, options) {
      if (messages.findLast(({ role }) => role === 'user')?.text === 'resume child') {
        assert.ok(!options!.tools.some(({ name }) => name.startsWith('Agent')))
        assert.ok(candidates(options!.context!.prefix).some(({ name }: { name: string }) => name === 'new-skill'))
        return 'refreshed'
      }
      if (result(messages, id)) return 'done'
      return { text: '', calls: [call(id, 'AgentResume', { agentId, prompt: 'resume child' })] }
    },
  })
  const resumed = await resume('resumed')
  assert.equal(result(resumed.conversation!.messages, 'resumed').result.text, 'refreshed')
  assert.equal(dirname(await realpath(worktree)), await realpath(root))
  git('worktree', 'remove', '--force', worktree)
  const missing = await resume('missing')
  assert.match(result(missing.conversation!.messages, 'missing').error, /找不到.*Git worktree/)
})

function candidates(prefix: string) {
  return JSON.parse(prefix.split('\n').at(-1)!) as { id: string; name: string; description: string; source: string }[]
}

function toolText(messages: readonly ChatMessage[], callId: string) {
  const message = messages.find((entry) => entry.role === 'tool' && entry.data.callId === callId)
  assert.ok(message)
  return JSON.parse(message.text)
}

test('project and session associations merge by ID and changes apply on the next turn', async (t) => {
  const { root, store, skills, runtime } = await fixture(t)
  const base = await skills.importFolder(await makeSkill(join(root, 'imports'), 'weekly'))
  const extra = await skills.importFolder(await makeSkill(join(root, 'imports'), 'extras'))
  const workspace = join(root, 'one')
  const alternate = join(root, 'two')
  await makeSkill(join(workspace, '.agents', 'skills'), 'weekly')
  await makeSkill(join(alternate, '.agents', 'skills'), 'alternate')
  const project = store.saveProject(null, 'Project', workspace, [base.id])

  const first = await runtime.send({ ...request, projectId: project.id, skillIds: [base.id, extra.id] }, {
    async reply(_messages, options) {
      const available = candidates(options!.context!.prefix)
      assert.deepEqual(available.map(({ name, source }) => [name, source]), [
        ['weekly', 'workspace'], ['extras', 'library'], ['weekly', 'library'],
      ])
      assert.equal(available[2].id, base.id)
      assert.notEqual(available[0].id, base.id)
      assert.equal(available[0].description, 'Write a weekly report: cover progress and risks.')
      return '完成'
    },
  })
  assert.equal(first.error, null)
  const firstId = first.conversation!.id
  const preferences = store.getSessionSkills(firstId)!
  assert.deepEqual(preferences.inheritedSkillIds, [base.id])
  assert.deepEqual(new Set(preferences.skillIds), new Set([base.id, extra.id]))
  let round = 0
  const second = await runtime.send({ ...request, projectId: project.id }, {
    async reply(messages, options) {
      const available = candidates(options!.context!.prefix)
      assert.deepEqual(available.map(({ name }) => name), ['weekly', 'weekly'])
      if (++round === 1) {
        store.saveProject(project.id, project.name, alternate, [])
        return { text: '', calls: [read('private', extra.id), read('inherited', base.id)] }
      }
      assert.equal(toolText(messages, 'private').status, 'error')
      assert.equal(toolText(messages, 'inherited').result.text, body)
      return '完成'
    },
  })
  assert.equal(second.error, null)
  assert.deepEqual(store.getSessionSkills(firstId)?.inheritedSkillIds, [])
  assert.deepEqual(new Set(store.getSessionSkills(firstId)?.skillIds), new Set([base.id, extra.id]))

  assert.equal(store.updateLibrarySkill(base.id, 'Weekly report', 'Work/Reporting'), true)
  const switched = await runtime.send({ ...request, sessionId: firstId }, {
    async reply(_messages, options) {
      const available = candidates(options!.context!.prefix)
      assert.deepEqual(available.map(({ id, name }) => [id.startsWith('workspace:') ? 'local' : id, name]), [
        ['local', 'alternate'], [extra.id, 'extras'], [base.id, 'Weekly report'],
      ])
      return '完成'
    },
  })
  assert.equal(switched.error, null)

  const secondId = second.conversation!.id
  assert.equal(store.saveSessionSkills(secondId, { skillIds: [], workspacePath: workspace }), true)
  const override = await runtime.send({ ...request, sessionId: secondId }, {
    async reply(_messages, options) {
      assert.deepEqual(candidates(options!.context!.prefix).map(({ name }) => name), ['weekly'])
      assert.equal(options!.context!.state.includes(base.id), false)
      return '完成'
    },
  })
  assert.equal(override.error, null)
})

test('Skill text is paged under the turn budget and later turns can only recover its references', async (t) => {
  const { root, store, sessions, skills, runtime } = await fixture(t)
  const longBody = body + '险'.repeat(3000)
  const skill = await skills.importFolder(await makeSkill(root, 'weekly', longBody))
  const project = store.saveProject(null, 'Project', root, [skill.id])
  await writeFile(join(root, 'library', 'private.txt'), 'OUTSIDE_SKILL')
  await symlink(join(root, 'library'), join(root, 'library', skill.id, 'linked'), 'junction')
  let round = 0
  const model: ChatModel = {
    contextWindow: 7800,
    async reply(messages, options) {
      assert.ok(estimateRequest(messages, options!) + options!.maxOutputTokens! <= this.contextWindow!)
      if (++round === 1) return { text: '', calls: [
        read('body', skill.id, undefined, 4000),
        read('reference', skill.id, 'references/guide.md'),
        read('traversal', skill.id, '../private.txt'),
        read('linked', skill.id, 'linked/private.txt'),
      ] }
      const page = toolText(messages, 'body').result
      assert.ok(page.text.startsWith(body))
      assert.equal(page.nextOffset, Array.from(page.text).length)
      assert.ok(page.nextOffset < Array.from(longBody).length)
      assert.equal(toolText(messages, 'reference').result.text, asset)
      assert.equal(toolText(messages, 'traversal').status, 'error')
      assert.equal(toolText(messages, 'linked').status, 'error')
      if (round === 2) return { text: '', calls: [
        read('body-next', skill.id, undefined, 12, page.nextOffset),
      ] }
      assert.equal(toolText(messages, 'body-next').result.text, '险'.repeat(12))
      return '周报已写完'
    },
  }
  const first = await runtime.send({ ...request, projectId: project.id }, model)
  assert.equal(first.error, null)
  const sessionId = first.conversation!.id
  assert.doesNotMatch(JSON.stringify(sessions.get(sessionId)), new RegExp(body + '|' + asset + '|OUTSIDE_SKILL'))
  const restarted = new AgentRuntime(sessions, undefined, skills)
  let followup = 0
  const second = await restarted.send({ ...request, sessionId, text: '把风险放前面' }, {
    async reply(messages, options) {
      assert.match(options!.context!.state, new RegExp(skill.id))
      if (++followup === 1) {
        assert.doesNotMatch(JSON.stringify(messages), new RegExp(body + '|' + asset))
        assert.equal(toolText(messages, 'body').skillId, skill.id)
        assert.equal(toolText(messages, 'reference').path, 'references/guide.md')
        assert.equal(candidates(options!.context!.prefix)[0].id, skill.id)
        return { text: '', calls: [read('reload', skill.id, 'references/guide.md')] }
      }
      assert.equal(toolText(messages, 'reload').result.text, asset)
      return '已把风险放在前面'
    },
  })
  assert.equal(second.error, null)
  const unrelated = await restarted.send({ ...request, sessionId, text: '帮我翻译一句话' }, {
    async reply(messages, options) {
      assert.doesNotMatch(JSON.stringify(messages), new RegExp(body + '|' + asset))
      assert.equal(toolText(messages, 'reload').path, 'references/guide.md')
      assert.equal(candidates(options!.context!.prefix)[0].id, skill.id)
      return '请发来原句'
    },
  })
  assert.equal(unrelated.error, null)
})
