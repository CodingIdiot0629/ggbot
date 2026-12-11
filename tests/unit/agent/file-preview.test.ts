import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  listWorkspaceDirectory,
  maxPreviewTextBytes,
  readWorkspaceFilePreview,
} from '../../../src/desktop/main/workspace-files.ts'
import { highlightCodeLines } from '../../../src/shared/code-highlight.ts'
import type { ChatMessage } from '../../../src/shared/chat.ts'
import {
  extractStepFileTarget,
  formatFileSize,
  formatLineRange,
  parseFileReference,
  tokenizeMessageWithFiles,
} from '../../../src/shared/file-preview.ts'
import { extractProcessSteps } from '../../../src/shared/turn-steps.ts'

test('parseFileReference parses paths, line numbers, line ranges, and rejects URLs or traversal', () => {
  assert.deepEqual(parseFileReference('src/desktop/renderer/index.ts'), {
    path: 'src/desktop/renderer/index.ts',
  })
  assert.deepEqual(parseFileReference('./src\\app.ts:42-68'), {
    path: 'src/app.ts',
    startLine: 42,
    endLine: 68,
  })
  assert.deepEqual(parseFileReference('src/app.ts:68-42'), {
    path: 'src/app.ts',
    startLine: 42,
    endLine: 68,
  })
  assert.deepEqual(parseFileReference('src/app.ts:15:4'), {
    path: 'src/app.ts',
    startLine: 15,
  })
  assert.deepEqual(parseFileReference('src/app.ts#L10-L25'), {
    path: 'src/app.ts',
    startLine: 10,
    endLine: 25,
  })
  assert.deepEqual(parseFileReference('src/app.ts (L100+)'), {
    path: 'src/app.ts',
    startLine: 100,
  })
  assert.deepEqual(parseFileReference('file:///E:/repo/src/app.ts#L7'), {
    path: 'E:/repo/src/app.ts',
    startLine: 7,
  })

  assert.equal(parseFileReference('https://example.com/src/app.ts'), null)
  assert.equal(parseFileReference('mailto:user@example.com'), null)
  assert.equal(parseFileReference('../secret.txt'), null)
  assert.equal(parseFileReference('src/../secret.txt'), null)
  assert.equal(parseFileReference('v1.2.3', { strict: true }), null)
  assert.equal(parseFileReference('Node.js', { strict: true, requirePathOrKnown: true }), null)
})

test('tokenizeMessageWithFiles detects markdown links, inline code, and bare paths while preserving fences and URLs', () => {
  const input = [
    '请查看 [入口文件](src/desktop/renderer/index.ts#L10-L20)、`package.json` 以及 docs/开发顺序.md。',
    '访问 https://example.com/src/app.ts，基于 Node.js v0.1.0 运行。',
    '```ts',
    "import { foo } from 'src/not-a-link.ts'",
    '```',
    '另外见 src/shared/file-preview.ts:5-12。',
  ].join('\n')

  const segments = tokenizeMessageWithFiles(input)
  const files = segments.filter((segment) => segment.kind === 'file')

  assert.deepEqual(files, [
    {
      kind: 'file',
      label: '入口文件',
      target: { path: 'src/desktop/renderer/index.ts', startLine: 10, endLine: 20 },
    },
    {
      kind: 'file',
      label: 'package.json',
      inlineCode: true,
      target: { path: 'package.json' },
    },
    {
      kind: 'file',
      label: 'docs/开发顺序.md',
      target: { path: 'docs/开发顺序.md' },
    },
    {
      kind: 'file',
      label: 'src/shared/file-preview.ts:5-12',
      target: { path: 'src/shared/file-preview.ts', startLine: 5, endLine: 12 },
    },
  ])

  const textJoined = segments
    .filter((segment) => segment.kind === 'text')
    .map((segment) => segment.text)
    .join('')
  assert.match(textJoined, /https:\/\/example\.com\/src\/app\.ts/)
  assert.match(textJoined, /Node\.js v0\.1\.0/)
  assert.match(textJoined, /src\/not-a-link\.ts/)
})

test('extractStepFileTarget resolves live steps and preserves long paths from extractProcessSteps', () => {
  assert.deepEqual(
    extractStepFileTarget({
      label: '读取文件',
      detail: 'src/app.ts (L100+)',
      note: '第 100-149 行',
    }),
    { path: 'src/app.ts', startLine: 100, endLine: 149 },
  )

  const longPath = 'src/very/deeply/nested/module/directory/structure/with/a/long/name/preview-target.ts'
  const base = { sessionId: 's1', createdAt: 1 }
  const history: ChatMessage[] = [
    {
      ...base,
      id: 'tc1',
      role: 'tool_calls',
      text: '',
      data: {
        calls: [{
          id: 'c1',
          name: 'read_file',
          arguments: JSON.stringify({ path: longPath, startLine: 20, limit: 30 }),
        }],
      },
    },
    {
      ...base,
      id: 't1',
      role: 'tool',
      text: JSON.stringify({
        status: 'success',
        result: { path: longPath, startLine: 20, endLine: 49, totalLines: 200, hasMore: true },
      }),
      data: { callId: 'c1', status: 'success' },
    },
  ]

  const steps = extractProcessSteps(history)
  assert.equal(steps.length, 1)
  assert.deepEqual(extractStepFileTarget(steps[0]), {
    path: longPath,
    startLine: 20,
    endLine: 49,
  })
})

test('highlightCodeLines preserves multiline comment state and formats sizes and ranges', () => {
  const highlighted = highlightCodeLines([
    '/* start comment',
    'still comment */ const count = 42',
  ], 'ts')
  assert.deepEqual(highlighted[0], [{ kind: 'comment', text: '/* start comment' }])
  assert.equal(highlighted[1][0]?.kind, 'comment')
  assert.ok(highlighted[1].some((token) => token.kind === 'keyword' && token.text === 'const'))
  assert.ok(highlighted[1].some((token) => token.kind === 'number' && token.text === '42'))

  assert.equal(formatFileSize(512), '512 B')
  assert.equal(formatFileSize(2048), '2.0 KB')
  assert.equal(formatLineRange(10, 20), 'L10–L20')
  assert.equal(formatLineRange(10, 10), 'L10')
  assert.equal(formatLineRange(), '')
})

test('listWorkspaceDirectory and readWorkspaceFilePreview handle text, images, binaries, truncation, and containment', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ggbot-file-preview-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(root, '.gitignore'), 'ignored.log\n', 'utf8')
  await writeFile(join(root, 'ignored.log'), 'hidden by gitignore\n', 'utf8')
  await writeFile(join(root, '.env'), 'SECRET=1\n', 'utf8')
  await writeFile(join(root, 'src', 'index.ts'), 'export const answer = 42\r\nconsole.log(answer)\r\n', 'utf8')
  await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')
  await writeFile(join(root, 'bin.dat'), Buffer.from([0x89, 0x00, 0x01, 0x02]))
  // 1x1 transparent PNG
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  )
  await writeFile(join(root, 'pixel.png'), pngBytes)
  // Oversized UTF-8 text with multi-byte Chinese characters to exercise UTF-8 boundary trimming
  await writeFile(join(root, 'large.txt'), '中'.repeat(Math.ceil(maxPreviewTextBytes / 3) + 100), 'utf8')

  const defaultList = await listWorkspaceDirectory(root, '.')
  assert.equal(defaultList.error, null)
  assert.deepEqual(defaultList.entries, [
    { name: 'src', path: 'src', kind: 'directory' },
    { name: 'bin.dat', path: 'bin.dat', kind: 'file' },
    { name: 'large.txt', path: 'large.txt', kind: 'file' },
    { name: 'pixel.png', path: 'pixel.png', kind: 'file' },
  ])

  const allList = await listWorkspaceDirectory(root, '.', { showAll: true })
  assert.equal(allList.error, null)
  assert.ok(allList.entries.some((entry) => entry.name === '.env'))
  assert.ok(allList.entries.some((entry) => entry.name === 'ignored.log'))
  assert.ok(allList.entries.some((entry) => entry.name === 'node_modules' && entry.kind === 'directory'))

  const textRes = await readWorkspaceFilePreview(root, 'src/index.ts')
  assert.equal(textRes.error, null)
  assert.equal(textRes.file?.kind, 'text')
  if (textRes.file?.kind === 'text') {
    assert.equal(textRes.file.path, 'src/index.ts')
    assert.equal(textRes.file.extension, 'ts')
    assert.equal(textRes.file.totalLines, 3)
    assert.equal(textRes.file.content, 'export const answer = 42\nconsole.log(answer)\n')
    assert.equal(textRes.file.truncated, false)
  }

  const largeRes = await readWorkspaceFilePreview(root, 'large.txt')
  assert.equal(largeRes.error, null)
  assert.equal(largeRes.file?.kind, 'text')
  if (largeRes.file?.kind === 'text') {
    assert.equal(largeRes.file.truncated, true)
    assert.ok(largeRes.file.content.startsWith('中中中'))
    assert.ok(!largeRes.file.content.includes('\uFFFD'))
  }

  const imageRes = await readWorkspaceFilePreview(root, 'pixel.png')
  assert.equal(imageRes.error, null)
  assert.equal(imageRes.file?.kind, 'image')
  if (imageRes.file?.kind === 'image') {
    assert.equal(imageRes.file.mimeType, 'image/png')
    assert.ok(imageRes.file.dataUrl.startsWith('data:image/png;base64,'))
  }

  const binaryRes = await readWorkspaceFilePreview(root, 'bin.dat')
  assert.equal(binaryRes.error, null)
  assert.equal(binaryRes.file?.kind, 'binary')

  const dirRes = await readWorkspaceFilePreview(root, 'src')
  assert.equal(dirRes.file, null)
  assert.match(dirRes.error ?? '', /目录/)

  const escapeRes = await readWorkspaceFilePreview(root, '../outside.txt')
  assert.equal(escapeRes.file, null)
  assert.match(escapeRes.error ?? '', /工作区/)
})
