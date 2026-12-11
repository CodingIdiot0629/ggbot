import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { architectReadOnlyToolNames } from '../../../src/agent/runtime/architect-editor.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import {
  extractHtmlContent,
  isPrivateOrReservedIp,
  isProxyFakeIp,
  validatePublicUrl,
  type HostLookup,
} from '../../../src/agent/tools/web-network.ts'
import {
  parseBingHtml,
  parseDuckDuckGoHtml,
  webToolNames,
  type WebToolsOptions,
} from '../../../src/agent/tools/web-tools.ts'
import type { ChatMessage, ToolCall } from '../../../src/shared/chat.ts'
import { describeToolCall, summarizeToolOutcome } from '../../../src/shared/turn-steps.ts'
import { SessionStore } from '../../../src/storage/session-store.ts'

function call(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, name, arguments: JSON.stringify(args) }
}

function toolOutcome(messages: readonly ChatMessage[], callId: string) {
  const entry = messages.find((message) => message.role === 'tool' && message.data.callId === callId)
  assert.ok(entry, 'missing tool message for ' + callId)
  return JSON.parse(entry.text) as { status: string; result?: Record<string, unknown>; error?: string }
}

const publicLookup: HostLookup = async () => [{ address: '93.184.216.34', family: 4 }]

function createRuntime(t: TestContext, webTools: WebToolsOptions = {}) {
  const db = new DatabaseSync(':memory:')
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const runtime = new AgentRuntime(sessions, undefined, undefined, undefined, {
    webTools: { lookup: publicLookup, env: {}, ...webTools },
  })
  t.after(async () => {
    await runtime.close()
    db.close()
  })
  return { runtime, sessions, store }
}

test('web tools are exposed without a workspace, in explore subagents, and in architect read-only mode', async (t) => {
  const { runtime } = createRuntime(t)

  for (const name of webToolNames) {
    assert.ok(architectReadOnlyToolNames.has(name), 'architect should include ' + name)
  }

  let parentRound = 0
  let childRound = 0
  const result = await runtime.send({ sessionId: null, projectPath: null, text: 'research online' }, {
    async reply(messages, options) {
      const prompt = messages.findLast(({ role }) => role === 'user')?.text
      if (prompt === 'search docs') {
        for (const name of webToolNames) {
          assert.ok(options!.tools.some((tool) => tool.name === name), 'explore subagent should have ' + name)
        }
        if (++childRound === 1) return 'child ok'
      }

      for (const name of webToolNames) {
        assert.ok(options!.tools.some((tool) => tool.name === name), 'session without workspace should have ' + name)
      }
      if (++parentRound === 1) {
        return {
          text: '',
          calls: [call('delegate', 'Agent', { description: 'web explore', prompt: 'search docs', subagent_type: 'explore' })],
        }
      }
      assert.equal(toolOutcome(messages, 'delegate').result?.text, 'child ok')
      return 'done'
    },
  })
  assert.equal(result.error, null)
})

test('web_search parses Bing HTML with redirect unwrapping, domain filter, recency, and maxResults clamping', async (t) => {
  const seenUrls: string[] = []
  const encodedTarget = 'a1' + Buffer.from('https://nodejs.org/en/learn', 'utf8').toString('base64url')
  const bingHtml = `
    <html><body><ol id="b_results">
      <li class="b_algo">
        <h2><a href="https://www.bing.com/ck/a?u=${encodedTarget}&amp;ntb=1">Node.js <strong>Learn</strong></a></h2>
        <div class="b_caption"><p>Official Node.js guides &amp; tutorials.</p></div>
      </li>
      <li class="b_algo">
        <h2><a href="https://nodejs.org/en/learn">Duplicate Node.js Learn</a></h2>
        <div class="b_caption"><p>Duplicate entry should be dropped.</p></div>
      </li>
      <li class="b_algo">
        <h2><a href="https://nodejs.org/api/test.html">Node.js Test Runner</a></h2>
        <p class="b_lineclamp2">Built-in test runner documentation.</p>
      </li>
    </ol></body></html>
  `
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    seenUrls.push(url)
    return new Response(bingHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }

  const { runtime } = createRuntime(t, { fetch: mockFetch })
  let round = 0
  const result = await runtime.send({ sessionId: null, projectPath: null, text: 'search node docs' }, {
    async reply(messages) {
      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('s1', 'web_search', {
              query: 'node test runner',
              domain: 'https://nodejs.org/api/',
              recency: 'week',
              maxResults: 99,
            }),
          ],
        }
      }
      const outcome = toolOutcome(messages, 's1')
      assert.equal(outcome.status, 'success')
      assert.equal(outcome.result?.provider, 'bing')
      assert.equal(outcome.result?.domain, 'nodejs.org')
      assert.equal(outcome.result?.recency, 'week')
      assert.equal(outcome.result?.count, 2)
      const items = outcome.result?.results as Array<{ rank: number; title: string; url: string; snippet: string }>
      assert.deepEqual(items, [
        {
          rank: 1,
          title: 'Node.js Learn',
          url: 'https://nodejs.org/en/learn',
          snippet: 'Official Node.js guides & tutorials.',
        },
        {
          rank: 2,
          title: 'Node.js Test Runner',
          url: 'https://nodejs.org/api/test.html',
          snippet: 'Built-in test runner documentation.',
        },
      ])
      return 'found'
    },
  })
  assert.equal(result.error, null)
  assert.equal(seenUrls.length, 1)
  const reqUrl = new URL(seenUrls[0])
  assert.equal(reqUrl.hostname, 'www.bing.com')
  assert.equal(reqUrl.searchParams.get('q'), 'node test runner site:nodejs.org')
  assert.equal(reqUrl.searchParams.get('filters'), 'ex1:"ez2"')
})

test('web_search falls back from Bing challenge/failure to DuckDuckGo HTML and unwraps uddg links', async (t) => {
  const seenHosts: string[] = []
  const ddgHtml = `
    <html><body>
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://typescriptlang.org/docs/')}&amp;rut=abc">TypeScript Docs</a>
        <a class="result__snippet">Typed JavaScript at Any Scale.</a>
      </div>
    </body></html>
  `
  const mockFetch: typeof fetch = async (input) => {
    const url = new URL(String(input))
    seenHosts.push(url.hostname)
    if (url.hostname.includes('bing.com')) {
      return new Response('<html><div class="g-recaptcha">captcha</div></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }
    return new Response(ddgHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }

  const { runtime } = createRuntime(t, { fetch: mockFetch })
  let round = 0
  const result = await runtime.send({ sessionId: null, projectPath: null, text: 'search ts' }, {
    async reply(messages) {
      if (++round === 1) {
        return { text: '', calls: [call('s1', 'web_search', { query: 'typescript docs', recency: 'month' })] }
      }
      const outcome = toolOutcome(messages, 's1')
      assert.equal(outcome.status, 'success')
      assert.equal(outcome.result?.provider, 'duckduckgo')
      assert.equal(outcome.result?.count, 1)
      const items = outcome.result?.results as Array<{ title: string; url: string; snippet: string }>
      assert.equal(items[0].url, 'https://typescriptlang.org/docs/')
      assert.equal(items[0].title, 'TypeScript Docs')
      assert.equal(items[0].snippet, 'Typed JavaScript at Any Scale.')
      return 'fallback ok'
    },
  })
  assert.equal(result.error, null)
  assert.deepEqual(seenHosts, ['www.bing.com', 'html.duckduckgo.com'])
})

test('web_search supports Tavily, Brave, and SearXNG when configured via env', async (t) => {
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url === 'https://api.tavily.com/search') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      assert.equal(body.api_key, 'tvly-secret')
      assert.deepEqual(body.include_domains, ['example.com'])
      return new Response(JSON.stringify({
        results: [{ title: 'Tavily Hit', url: 'https://example.com/a', content: 'Snippet from Tavily' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.startsWith('https://api.search.brave.com/')) {
      assert.equal((init?.headers as Record<string, string>)['X-Subscription-Token'], 'brave-secret')
      return new Response(JSON.stringify({
        web: { results: [{ title: 'Brave Hit', url: 'https://example.com/b', description: 'Snippet from Brave' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.startsWith('http://localhost:8080/search')) {
      return new Response(JSON.stringify({
        results: [{ title: 'SearXNG Hit', url: 'https://example.com/c', content: 'Snippet from SearXNG' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error('unexpected url: ' + url)
  }

  for (const [label, env, expectedProvider, expectedUrl] of [
    ['tavily', { TAVILY_API_KEY: 'tvly-secret' }, 'tavily', 'https://example.com/a'],
    ['brave', { BRAVE_API_KEY: 'brave-secret' }, 'brave', 'https://example.com/b'],
    ['searxng', { SEARXNG_BASE_URL: 'http://localhost:8080' }, 'searxng', 'https://example.com/c'],
  ] as const) {
    const { runtime } = createRuntime(t, { fetch: mockFetch, env })
    let round = 0
    const res = await runtime.send({ sessionId: null, projectPath: null, text: label }, {
      async reply(messages) {
        if (++round === 1) {
          return { text: '', calls: [call('q', 'web_search', { query: 'demo', domain: 'example.com' })] }
        }
        const outcome = toolOutcome(messages, 'q')
        assert.equal(outcome.status, 'success')
        assert.equal(outcome.result?.provider, expectedProvider)
        const items = outcome.result?.results as Array<{ url: string }>
        assert.equal(items[0].url, expectedUrl)
        return 'ok'
      },
    })
    assert.equal(res.error, null)
  }
})

test('web_fetch extracts HTML markdown, handles redirects, pagination, JSON, raw mode, and rejects binaries', async (t) => {
  const longParagraph = '甲乙丙丁戊己庚辛壬癸'.repeat(80) // 800 Chinese chars
  const articleHtml = `<!doctype html>
    <html>
      <head>
        <title>示例文档 &amp; 指南</title>
        <meta name="description" content="用于测试网页抓取与正文提取">
        <style>body { color: red; }</style>
      </head>
      <body>
        <nav>忽略的导航栏</nav>
        <main>
          <h1>快速开始</h1>
          <p>访问 <a href="/docs/install">安装指南</a> 开始使用。</p>
          <pre><code>const x = 1 &lt; 2;\nconsole.log(x);</code></pre>
          <p>${longParagraph}</p>
        </main>
        <script>console.log("should be removed")</script>
      </body>
    </html>`

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url === 'https://docs.example.com/start') {
      return new Response(null, { status: 302, headers: { location: '/v2/guide' } })
    }
    if (url === 'https://docs.example.com/v2/guide') {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    if (url === 'https://api.example.com/data.json') {
      return new Response('{"ok":true,"items":[1,2]}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url === 'https://cdn.example.com/logo.png') {
      return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } })
    }
    if (url === 'https://docs.example.com/404') {
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
    }
    return new Response('unexpected', { status: 500 })
  }

  const { runtime } = createRuntime(t, { fetch: mockFetch })
  let round = 0
  const result = await runtime.send({ sessionId: null, projectPath: null, text: 'fetch docs' }, {
    async reply(messages) {
      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('f-page1', 'web_fetch', { url: 'https://docs.example.com/start', maxChars: 500 }),
            call('f-raw', 'web_fetch', { url: 'https://docs.example.com/v2/guide', raw: true, maxChars: 500 }),
            call('f-json', 'web_fetch', { url: 'https://api.example.com/data.json' }),
            call('f-bin', 'web_fetch', { url: 'https://cdn.example.com/logo.png' }),
            call('f-404', 'web_fetch', { url: 'https://docs.example.com/404' }),
          ],
        }
      }
      if (round === 2) {
        const p1 = toolOutcome(messages, 'f-page1')
        assert.equal(p1.status, 'success')
        assert.equal(p1.result?.finalUrl, 'https://docs.example.com/v2/guide')
        assert.equal(p1.result?.title, '示例文档 & 指南')
        assert.equal(p1.result?.description, '用于测试网页抓取与正文提取')
        assert.equal(p1.result?.hasMore, true)
        const content = String(p1.result?.content)
        assert.ok(content.includes('# 快速开始'))
        assert.ok(content.includes('[安装指南](https://docs.example.com/docs/install)'))
        assert.ok(content.includes('const x = 1 < 2;'))
        assert.ok(!content.includes('忽略的导航栏'))
        assert.ok(!content.includes('should be removed'))

        const rawOut = toolOutcome(messages, 'f-raw')
        assert.equal(rawOut.status, 'success')
        assert.ok(String(rawOut.result?.content).includes('<!doctype html>'))

        const jsonOut = toolOutcome(messages, 'f-json')
        assert.equal(jsonOut.status, 'success')
        assert.equal(jsonOut.result?.content, '{\n  "ok": true,\n  "items": [\n    1,\n    2\n  ]\n}')

        const binOut = toolOutcome(messages, 'f-bin')
        assert.equal(binOut.status, 'error')
        assert.match(binOut.error ?? '', /image\/png/)

        const err404 = toolOutcome(messages, 'f-404')
        assert.equal(err404.status, 'error')
        assert.match(err404.error ?? '', /HTTP 404/)

        return {
          text: '',
          calls: [
            call('f-page2', 'web_fetch', {
              url: 'https://docs.example.com/v2/guide',
              startChar: Number(p1.result?.nextStartChar),
              maxChars: 2000,
            }),
          ],
        }
      }
      const p2 = toolOutcome(messages, 'f-page2')
      assert.equal(p2.status, 'success')
      assert.equal(p2.result?.hasMore, false)
      assert.equal(p2.result?.endChar, p2.result?.totalChars)
      return 'all fetched'
    },
  })
  assert.equal(result.error, null)
})

test('web_fetch enforces SSRF protections on direct URLs, DNS resolution, and redirect hops', async (t) => {
  // Unit checks for private/reserved IP detection
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.1', '192.168.1.1', '169.254.169.254', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateOrReservedIp(ip), true, 'should block ' + ip)
  }
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false)
  assert.equal(isPrivateOrReservedIp('2606:2800:220:1:248:1893:25c8:1946'), false)

  // Direct invalid / private URLs rejected before fetch
  const blockedUrls = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@example.com/secret',
    'http://localhost:3000/',
    'http://127.0.0.1:8080/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]:8080/',
    'http://myserver.local/api',
    'http://intranet/secret',
  ]
  for (const url of blockedUrls) {
    await assert.rejects(() => validatePublicUrl(url, { lookup: publicLookup }), /安全限制|不支持的协议|凭据/)
  }

  // DNS rebinding / private A-record rejected
  await assert.rejects(
    () => validatePublicUrl('https://rebind.example.com/', {
      lookup: async () => [{ address: '10.0.0.42', family: 4 }],
    }),
    /安全限制/,
  )

  // Redirect from public host to private IP rejected
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url === 'https://public.example.com/redirect') {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9222/json' } })
    }
    throw new Error('fetch should not have been called for ' + url)
  }
  const { runtime } = createRuntime(t, { fetch: mockFetch })
  let round = 0
  const res = await runtime.send({ sessionId: null, projectPath: null, text: 'try ssrf' }, {
    async reply(messages) {
      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('ssrf-direct', 'web_fetch', { url: 'http://192.168.1.1/' }),
            call('ssrf-redir', 'web_fetch', { url: 'https://public.example.com/redirect' }),
          ],
        }
      }
      assert.equal(toolOutcome(messages, 'ssrf-direct').status, 'error')
      assert.match(toolOutcome(messages, 'ssrf-direct').error ?? '', /安全限制/)
      assert.equal(toolOutcome(messages, 'ssrf-redir').status, 'error')
      assert.match(toolOutcome(messages, 'ssrf-redir').error ?? '', /安全限制/)
      return 'blocked safely'
    },
  })
  assert.equal(res.error, null)
})

test('validatePublicUrl and web_fetch allow TUN Fake-IP DNS resolution while blocking literal Fake-IPs and local TUN gateways', async (t) => {
  assert.equal(isProxyFakeIp('198.18.0.176'), true)
  assert.equal(isProxyFakeIp('198.19.12.34'), true)
  assert.equal(isProxyFakeIp('::ffff:198.18.0.176'), true)
  assert.equal(isProxyFakeIp('fc00::176'), true)

  for (const nonFake of ['198.18.0.0', '198.18.255.255', '198.19.255.255', 'fc00::', 'fc00::1', 'fdfe:dcba:9876::1', '10.0.0.1', '127.0.0.1']) {
    assert.equal(isProxyFakeIp(nonFake), false, 'should not treat as Fake-IP: ' + nonFake)
  }

  // Domain resolving to Clash / Mihomo / sing-box Fake-IPv4 and Fake-IPv6 passes validation
  const parsed = await validatePublicUrl('https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/', {
    lookup: async () => [
      { address: '198.18.0.176', family: 4 },
      { address: 'fc00::176', family: 6 },
    ],
    localAddresses: ['198.18.0.0', '198.18.0.1', 'fdfe:dcba:9876::1', 'fdfe:dcba:9876::2'],
  })
  assert.equal(parsed.href, 'https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/')

  // Direct literal Fake-IP URLs remain blocked (never treated as domain Fake-IP)
  for (const literalUrl of ['http://198.18.0.176/', 'https://198.18.0.1/', 'http://[fc00::176]/']) {
    await assert.rejects(() => validatePublicUrl(literalUrl, { lookup: publicLookup, localAddresses: [] }), /安全限制/)
  }

  // Domain resolving to a local TUN adapter / local DNS IP (e.g. 198.18.0.1) or RFC 4193 fd00::/8 ULA is blocked
  for (const blockedResolved of [
    [{ address: '198.18.0.1', family: 4 }],
    [{ address: '::ffff:198.18.0.1', family: 6 }],
    [{ address: '198.18.0.0', family: 4 }],
    [{ address: 'fc00::1', family: 6 }],
    [{ address: 'fdfe:dcba:9876::2', family: 6 }],
    [{ address: '198.18.0.176', family: 4 }, { address: '127.0.0.1', family: 4 }],
  ]) {
    await assert.rejects(
      () => validatePublicUrl('https://rebind.example.com/', {
        lookup: async () => blockedResolved,
        localAddresses: ['198.18.0.0', '198.18.0.1:53'],
      }),
      /安全限制/,
    )
  }

  // End-to-end web_fetch with Fake-IP lookup and YAML/Markdown content
  const fakeIpLookup: HostLookup = async () => [{ address: '198.18.0.177', family: 4 }]
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url === 'https://raw.githubusercontent.com/demo/repo/main/spec.yaml') {
      return new Response('openapi: 3.1.0\ninfo:\n  title: Demo\n', {
        status: 200,
        headers: { 'content-type': 'application/yaml; charset=utf-8' },
      })
    }
    throw new Error('unexpected url: ' + url)
  }
  const { runtime } = createRuntime(t, { lookup: fakeIpLookup, localAddresses: ['198.18.0.0', '198.18.0.1'], fetch: mockFetch })
  let round = 0
  const res = await runtime.send({ sessionId: null, projectPath: null, text: 'fetch raw spec' }, {
    async reply(messages) {
      if (++round === 1) {
        return { text: '', calls: [call('f-fakeip', 'web_fetch', { url: 'https://raw.githubusercontent.com/demo/repo/main/spec.yaml' })] }
      }
      const outcome = toolOutcome(messages, 'f-fakeip')
      assert.equal(outcome.status, 'success')
      assert.match(String(outcome.result?.content), /openapi: 3\.1\.0/)
      return 'done'
    },
  })
  assert.equal(res.error, null)
})

test('HTML and parser helpers handle entities, empty challenges, and turn step summaries', () => {
  const extracted = extractHtmlContent(
    '<html><head><title>A &amp; B</title></head><body><p>Hello &#x1F600; &mdash; world</p></body></html>',
  )
  assert.equal(extracted.title, 'A & B')
  assert.equal(extracted.content, 'Hello 😀 — world')

  assert.throws(() => parseBingHtml('<div class="cf-turnstile">verify</div>', 5))
  assert.throws(() => parseDuckDuckGoHtml('<div class="anomaly-modal">bots</div>', 5))

  const searchCall = call('c-search', 'web_search', { query: 'electron ipc', domain: 'electronjs.org' })
  const searchStep = describeToolCall(searchCall)
  assert.equal(searchStep.label, '联网搜索')
  assert.equal(searchStep.detail, '“electron ipc” · electronjs.org')
  assert.equal(
    summarizeToolOutcome(searchCall, 'success', JSON.stringify({ status: 'success', result: { count: 4 } })).note,
    '4 条结果',
  )

  const fetchCall = call('c-fetch', 'web_fetch', { url: 'https://electronjs.org/docs', startChar: 16000 })
  const fetchStep = describeToolCall(fetchCall)
  assert.equal(fetchStep.label, '读取网页')
  assert.equal(fetchStep.detail, 'https://electronjs.org/docs (第 16000+ 字)')
  assert.equal(
    summarizeToolOutcome(
      fetchCall,
      'success',
      JSON.stringify({
        status: 'success',
        result: { title: 'Electron Docs', startChar: 16000, endChar: 20000, totalChars: 20000, hasMore: false },
      }),
    ).note,
    '第 16000-20000 / 20000 字',
  )
})
