import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ClawHub } from '../../../src/agent/skills/clawhub.ts'
import { SkillHub } from '../../../src/agent/skills/skillhub.ts'
import { Skills } from '../../../src/agent/skills/skills.ts'
import { openDatabase } from '../../../src/storage/database.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

// The ZIPs contain a weekly Skill, the same Skill in a GitHub source tree, and an invalid relative path.
const hostedZip = 'UEsDBBQAAAAIAMGphl3vpi2ZRAAAAEQAAAAIAAAAU0tJTEwubWTS1dXlykvMTbVSKE9Nzc6p5EpJLU4uyiwoyczPs1IIB4sp5OWXpBZz6erqcoUXZZakKiRCFSsUpRbkF5UAAAAA//8DAFBLAwQUAAAACADBqYZdoVCu+hYAAAAOAAAAEwAAAHJlZmVyZW5jZXMvZ3VpZGUubWQKSk1LLUrNS05VKEmtKAEAAAD//wMAUEsBAhQAFAAAAAgAwamGXe+mLZlEAAAARAAAAAgAAAAAAAAAAAAAAAAAAAAAAFNLSUxMLm1kUEsBAhQAFAAAAAgAwamGXaFQrvoWAAAADgAAABMAAAAAAAAAAAAAAAAAagAAAHJlZmVyZW5jZXMvZ3VpZGUubWRQSwUGAAAAAAIAAgB3AAAAsQAAAAAA'
const githubZip = 'UEsDBBQAAAAIAMGphl3vpi2ZRAAAAEQAAAAhAAAAb3duZXItcmVwby9za2lsbHMvd2Vla2x5L1NLSUxMLm1k0tXV5cpLzE21UihPTc3OqeRKSS1OLsosKMnMz7NSCAeLKeTll6QWc+nq6nKFF2WWpCokQhUrFKUW5BeVAAAAAP//AwBQSwMEFAAAAAgAwamGXaFQrvoWAAAADgAAACwAAABvd25lci1yZXBvL3NraWxscy93ZWVrbHkvcmVmZXJlbmNlcy9ndWlkZS5tZApKTUstSs1LTlUoSa0oAQAAAP//AwBQSwMEFAAAAAgAwamGXeVjEEgQAAAACAAAABQAAABvd25lci1yZXBvL1JFQURNRS5tZHKtSM4pTUlNAQAAAP//AwBQSwECFAAUAAAACADBqYZd76YtmUQAAABEAAAAIQAAAAAAAAAAAAAAAAAAAAAAb3duZXItcmVwby9za2lsbHMvd2Vla2x5L1NLSUxMLm1kUEsBAhQAFAAAAAgAwamGXaFQrvoWAAAADgAAACwAAAAAAAAAAAAAAAAAgwAAAG93bmVyLXJlcG8vc2tpbGxzL3dlZWtseS9yZWZlcmVuY2VzL2d1aWRlLm1kUEsBAhQAFAAAAAgAwamGXeVjEEgQAAAACAAAABQAAAAAAAAAAAAAAAAA4wAAAG93bmVyLXJlcG8vUkVBRE1FLm1kUEsFBgAAAAADAAMA6wAAACUBAAAAAA=='
const invalidZip = 'UEsDBBQAAAAIAMGphl3vpi2ZRAAAAEQAAAAIAAAAU0tJTEwubWTS1dXlykvMTbVSKE9Nzc6p5EpJLU4uyiwoyczPs1IIB4sp5OWXpBZz6erqcoUXZZakKiRCFSsUpRbkF5UAAAAA//8DAFBLAwQUAAAACADBqYZdkRwshRQAAAAMAAAADgAAAC4uL291dHNpZGUudHh08swrS8zJTFEoSCzJAAAAAP//AwBQSwECFAAUAAAACADBqYZd76YtmUQAAABEAAAACAAAAAAAAAAAAAAAAAAAAAAAU0tJTEwubWRQSwECFAAUAAAACADBqYZdkRwshRQAAAAMAAAADgAAAAAAAAAAAAAAAABqAAAALi4vb3V0c2lkZS50eHRQSwUGAAAAAAIAAgByAAAAqgAAAAAA'

function zip(base64: string): Response {
  return new Response(Buffer.from(base64, 'base64'), { headers: { 'content-type': 'application/zip' } })
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ggbot-clawhub-test-'))
  const db = openDatabase(join(root, 'test.sqlite'))
  const store = new SessionStore(db)
  const library = join(root, 'library')
  t.after(async () => {
    db.close()
    await rm(root, { recursive: true, force: true })
  })
  return { root, library, store, skills: new Skills(store, library) }
}

test('ClawHub preserves publisher identity and only imports one copy per revision', async (t) => {
  const { library, store, skills } = await fixture(t)
  const request = t.mock.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://clawhub.ai')
    const publisher = url.searchParams.get('ownerHandle')
    if (url.pathname === '/api/v1/search') {
      assert.equal(url.searchParams.get('nonSuspiciousOnly'), 'true')
      assert.equal(url.searchParams.get('q'), 'weekly')
      return Response.json({
        results: [
          { slug: 'weekly', ownerHandle: 'first', displayName: 'Weekly', version: null },
          { slug: 'weekly', owner: { handle: 'second' }, displayName: 'Another Weekly', version: '1.0.0' },
        ],
      })
    }
    if (url.pathname === '/api/v1/skills/weekly') {
      assert.equal(publisher, 'first')
      return Response.json({ owner: { handle: publisher }, skill: { slug: 'weekly' }, latestVersion: { version: '1.0.0' } })
    }
    assert.equal(url.pathname, '/api/v1/download')
    assert.equal(url.searchParams.get('slug'), 'weekly')
    assert.equal(url.searchParams.get('version'), '1.0.0')
    assert.ok(publisher === 'first' || publisher === 'second')
    return zip(hostedZip)
  })
  const registry = new ClawHub(skills, request)
  const [first, second] = await registry.search(' weekly ')
  assert.deepEqual([first.owner, second.owner], ['first', 'second'])
  assert.deepEqual(await registry.search('weekly'), [first, second])
  assert.equal(request.mock.callCount(), 1)
  const install = () => registry.install(first.owner, first.slug, first.version)
  const [one, duplicate] = await Promise.all([install(), install()])
  assert.equal(one.id, duplicate.id)
  assert.equal(request.mock.callCount(), 3)
  const another = await registry.install(second.owner, second.slug, second.version)
  assert.notEqual(one.id, another.id)
  assert.equal(another.origin?.owner, 'second')
  assert.deepEqual(await install(), one)
  assert.equal(request.mock.callCount(), 5)
  assert.ok(store.listLibrarySkills().some((entry) => entry.origin?.revision === 'version:1.0.0' && entry.origin.owner === 'first'))
  assert.equal((await registry.search('weekly'))[1].installed, true)
  assert.equal(await readFile(join(library, one.id, 'references', 'guide.md'), 'utf8'), 'Reference text')
})

test('ClawHub imports only the requested Skill directory from a pinned GitHub archive', async (t) => {
  const { skills, library } = await fixture(t)
  const commit = 'a'.repeat(40)
  const registry = new ClawHub(skills, async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/v1/skills/weekly') {
      return Response.json({ owner: { handle: 'owner' }, skill: { slug: 'weekly' }, latestVersion: null })
    }
    if (url.pathname === '/api/v1/download') {
      assert.equal(url.searchParams.get('ownerHandle'), 'owner')
      return Response.json({ sourceRef: 'public-github', repo: 'owner/repo', commit, path: 'skills/weekly' })
    }
    assert.equal(url.href, 'https://codeload.github.com/owner/repo/zip/' + commit)
    return zip(githubZip)
  })
  const record = await registry.install('owner', 'weekly', null)
  assert.equal(record.origin?.revision, 'git:' + commit)
  assert.deepEqual((await readdir(join(library, record.id))).sort(), ['SKILL.md', 'references'])
  assert.deepEqual(await registry.install('owner', 'weekly', null), record)
})

test('ClawHub rejects mismatched publishers and invalid archives before adding a library record', async (t) => {
  const { skills, store } = await fixture(t)
  const registry = new ClawHub(skills, async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/v1/skills/weekly') {
      return Response.json({ owner: { handle: 'different' }, skill: { slug: 'weekly' } })
    }
    assert.equal(url.searchParams.get('version'), '1.0.0')
    return zip(invalidZip)
  })
  await assert.rejects(registry.install('owner', 'weekly', null), /作者/)
  await assert.rejects(registry.install('owner', 'weekly', '1.0.0'), /无法导入下载包/)
  assert.deepEqual(store.listLibrarySkills(), [])
})

test('ClawHub honors the retry delay after a rate limit response', async (t) => {
  const { skills } = await fixture(t)
  const request = t.mock.fn(async () => new Response(null, { status: 429, headers: { 'retry-after': '60' } }))
  const registry = new ClawHub(skills, request)
  await assert.rejects(registry.search('weekly'), /过于频繁/)
  await assert.rejects(registry.search('daily'), /过于频繁/)
  assert.equal(request.mock.callCount(), 1)
})

test('ClawHub browses by sort and follows continuation cursors across short pages', async (t) => {
  const { skills } = await fixture(t)
  const request = t.mock.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input))
    assert.equal(url.pathname, '/api/v1/skills')
    assert.equal(url.searchParams.get('nonSuspiciousOnly'), 'true')
    if (url.searchParams.get('sort') === 'downloads') {
      assert.equal(url.searchParams.get('cursor'), null)
      return Response.json({ items: [], nextCursor: 'page-two+/=' })
    }
    assert.equal(url.searchParams.get('sort'), 'recommended')
    if (!url.searchParams.has('cursor')) {
      return Response.json({
        items: [{ slug: 'weekly', ownerHandle: 'first', latestVersion: { version: '1.2.3' } }],
        nextCursor: 'page-two+/=',
      })
    }
    assert.equal(url.searchParams.get('cursor'), 'page-two+/=')
    return Response.json({ items: [{ slug: 'daily', owner: { handle: 'second' }, latestVersion: null }], nextCursor: null })
  })
  const registry = new ClawHub(skills, request)
  const first = await registry.browse('recommended', null)
  assert.equal(first.items[0].version, '1.2.3')
  assert.equal(first.nextCursor, 'page-two+/=')
  assert.deepEqual(await registry.browse('recommended', null), first)
  const second = await registry.browse('recommended', first.nextCursor)
  assert.equal(second.items[0].slug, 'daily')
  assert.equal(second.nextCursor, null)
  const popular = await registry.browse('downloads', null)
  assert.deepEqual(popular, { items: [], nextCursor: 'page-two+/=' })
  assert.equal(request.mock.callCount(), 3)
})

test('ClawHub reads the official taxonomy and scopes both rankings and search to a category', async (t) => {
  const { skills } = await fixture(t)
  const entry = {
    slug: 'weekly', ownerHandle: 'first', displayName: 'Weekly',
    categories: ['research', 'automation'], stats: { downloads: 12_000 },
  }
  const request = t.mock.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/-/categories')) {
      return Response.json({ categories: [{ slug: 'research', label: 'Research' }, { slug: 'automation', label: 'Automation' }] })
    }
    assert.equal(url.searchParams.get('category'), 'research')
    if (url.pathname === '/api/v1/search') {
      assert.equal(url.searchParams.get('q'), 'weekly')
      return Response.json({ results: [entry] })
    }
    assert.equal(url.pathname, '/api/v1/skills')
    assert.equal(url.searchParams.get('sort'), 'trending')
    return Response.json({ items: [entry], nextCursor: null })
  })
  const registry = new ClawHub(skills, request)
  const categories = await registry.categories()
  assert.deepEqual(categories.map(({ slug }) => slug), ['research', 'automation'])
  assert.deepEqual(await registry.categories(), categories)
  const hot = await registry.browse('trending', null, categories[0].slug)
  assert.deepEqual(hot.items[0].categories, ['research', 'automation'])
  assert.equal(hot.items[0].downloads, 12_000)
  assert.deepEqual(await registry.search('weekly', categories[0].slug), hot.items)
  await assert.rejects(registry.browse('downloads', null, '/invalid'), /分类/)
  assert.equal(request.mock.callCount(), 3)
})

test('Tencent SkillHub reads Chinese categories and summaries and paginates within a category', async (t) => {
  const { skills } = await fixture(t)
  const registry = new SkillHub(skills, async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.skillhub.cn')
    assert.equal(new Headers(init?.headers).has('authorization'), false)
    if (url.pathname === '/api/v1/categories') {
      return Response.json({ items: [
        { key: 'office-efficiency', name: '办公效率', active: true },
        { key: 'inactive', name: '停用类别', active: false },
      ] })
    }
    assert.equal(url.pathname, '/api/skills')
    assert.equal(url.searchParams.get('category'), 'office-efficiency')
    assert.equal(url.searchParams.get('pageSize'), '20')
    const page = url.searchParams.get('page')
    const keyword = url.searchParams.get('keyword')
    assert.equal(url.searchParams.get('sortBy'), keyword ? 'score' : 'downloads')
    return Response.json({ code: 0, data: {
      total: 21,
      skills: [{
        slug: page === '2' ? 'daily' : 'weekly', ownerName: 'u_writer', version: '1.0.0',
        name: '周报', description_zh: '中文介绍', description: 'English summary',
        category: 'office-efficiency', downloads: 200,
      }],
    } })
  })
  assert.deepEqual(await registry.categories(), [{ slug: 'office-efficiency', label: '办公效率' }])
  const first = await registry.browse('downloads', null, 'office-efficiency')
  assert.equal(first.items[0].summary, '中文介绍')
  assert.equal(first.nextCursor, '2')
  const second = await registry.browse('downloads', first.nextCursor, 'office-efficiency')
  assert.equal(second.items[0].slug, 'daily')
  assert.equal(second.nextCursor, null)
  assert.equal((await registry.search('周报', 'office-efficiency'))[0].name, '周报')
})

test('Tencent SkillHub follows its ZIP redirect, pins versions and deduplicates separately from ClawHub', async (t) => {
  const { skills, library, store } = await fixture(t)
  store.insertLibrarySkill({
    id: 'existing-clawhub', name: 'Weekly', description: 'Example', tag: '',
    origin: { provider: 'clawhub', owner: 'writer', slug: 'weekly', version: '1.0.0', revision: 'version:1.0.0' },
  })
  const redirect = 'https://skillhub-1388575217.cos.accelerate.myqcloud.com/sample.zip'
  const request = t.mock.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.origin === 'https://api.skillhub.cn') {
      assert.equal(url.pathname, '/api/v1/download')
      assert.equal(url.searchParams.get('slug'), 'weekly')
      assert.equal(url.searchParams.get('version'), '1.0.0')
      assert.equal(init?.redirect, 'manual')
      return new Response(null, { status: 302, headers: { location: redirect } })
    }
    assert.equal(url.href, redirect)
    assert.equal(init?.redirect, 'error')
    return zip(hostedZip)
  })
  const registry = new SkillHub(skills, request)
  const install = () => registry.install('writer', 'weekly', '1.0.0')
  const [first, second] = await Promise.all([install(), install()])
  assert.equal(first.origin?.provider, 'skillhub')
  assert.equal(first.id, second.id)
  assert.equal((await install()).id, first.id)
  assert.equal(request.mock.callCount(), 2)
  assert.deepEqual(new Set(store.listLibrarySkills().map(({ origin }) => origin?.provider)), new Set(['skillhub', 'clawhub']))
  assert.equal(await readFile(join(library, first.id, 'references', 'guide.md'), 'utf8'), 'Reference text')
})

test('Tencent SkillHub rejects unrecognized ZIP redirects before fetching their target', async (t) => {
  const { skills, store } = await fixture(t)
  const request = t.mock.fn(async () => new Response(null, {
    status: 302, headers: { location: 'https://example.test/archive.zip' },
  }))
  const registry = new SkillHub(skills, request)
  await assert.rejects(registry.install('writer', 'weekly', '1.0.0'), /下载地址/)
  assert.equal(request.mock.callCount(), 1)
  assert.deepEqual(store.listLibrarySkills(), [])
})
