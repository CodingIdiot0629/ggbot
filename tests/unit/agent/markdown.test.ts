import assert from 'node:assert/strict'
import { test } from 'node:test'
import { highlightCodeLines } from '../../../src/shared/code-highlight.ts'
import { parseMarkdown, sanitizeExternalUrl, type MarkdownInline } from '../../../src/shared/markdown.ts'

function collectInline(nodes: readonly MarkdownInline[]): MarkdownInline[] {
  const result: MarkdownInline[] = []
  for (const node of nodes) {
    result.push(node)
    if ('children' in node && Array.isArray(node.children)) {
      result.push(...collectInline(node.children))
    }
  }
  return result
}

test('parseMarkdown renders headings, rules, inline code, tables, and clickable file paths together', () => {
  const source = [
    '# Spectra 上下文管理逻辑梳理',
    '',
    '核心结论：逻辑收敛在 `src/ContextManager.cs`（静态类 `ContextManager`），详见 ContextManager.cs:55。',
    '',
    '---',
    '',
    '## 1. 唯一入口：`ContextManager.Build(...)`',
    '',
    '| 调用点 | 用途 | 行数 |',
    '| :--- | :---: | ---: |',
    '| [入口](src/ContextManager.cs#L55-L80) | **主组装** | 26 |',
    '| `README.md` | ~~旧文档~~ *说明* | 10 |',
  ].join('\n')

  const blocks = parseMarkdown(source)
  assert.equal(blocks[0]?.type, 'heading')
  if (blocks[0]?.type === 'heading') {
    assert.equal(blocks[0].level, 1)
    assert.deepEqual(blocks[0].children, [{ type: 'text', text: 'Spectra 上下文管理逻辑梳理' }])
  }

  assert.equal(blocks[1]?.type, 'paragraph')
  if (blocks[1]?.type === 'paragraph') {
    const fileLinks = blocks[1].children.filter((n) => n.type === 'file_link')
    assert.deepEqual(fileLinks, [
      {
        type: 'file_link',
        label: 'src/ContextManager.cs',
        inlineCode: true,
        target: { path: 'src/ContextManager.cs' },
      },
      {
        type: 'file_link',
        label: 'ContextManager.cs:55',
        target: { path: 'ContextManager.cs', startLine: 55 },
      },
    ])
    const inlineCodes = blocks[1].children.filter((n) => n.type === 'code_inline')
    assert.deepEqual(inlineCodes, [{ type: 'code_inline', code: 'ContextManager' }])
  }

  assert.deepEqual(blocks[2], { type: 'hr' })

  assert.equal(blocks[3]?.type, 'heading')
  if (blocks[3]?.type === 'heading') {
    assert.equal(blocks[3].level, 2)
    assert.ok(blocks[3].children.some((n) => n.type === 'code_inline' && n.code === 'ContextManager.Build(...)'))
  }

  assert.equal(blocks[4]?.type, 'table')
  if (blocks[4]?.type === 'table') {
    assert.equal(blocks[4].headers.length, 3)
    assert.deepEqual(blocks[4].headers.map((h) => h.align), ['left', 'center', 'right'])
    assert.equal(blocks[4].rows.length, 2)
    assert.deepEqual(blocks[4].rows[0][0].children, [{
      type: 'file_link',
      label: '入口',
      target: { path: 'src/ContextManager.cs', startLine: 55, endLine: 80 },
    }])
    assert.deepEqual(blocks[4].rows[0][1].children, [{
      type: 'strong',
      children: [{ type: 'text', text: '主组装' }],
    }])
    assert.deepEqual(blocks[4].rows[1][0].children, [{
      type: 'file_link',
      label: 'README.md',
      inlineCode: true,
      target: { path: 'README.md' },
    }])
    const styled = collectInline(blocks[4].rows[1][1].children)
    assert.ok(styled.some((n) => n.type === 'del'))
    assert.ok(styled.some((n) => n.type === 'em'))
  }
})

test('parseMarkdown preserves raw Markdown source inside fenced markdown blocks including nested fences', () => {
  const source = [
    '下面是你要的 Markdown 原文：',
    '',
    '````markdown',
    '# 标题',
    '',
    '见 `src/ContextManager.cs` 和 | 表头 |',
    '',
    '```ts',
    'export const ok = true',
    '```',
    '````',
  ].join('\n')

  const blocks = parseMarkdown(source)
  assert.equal(blocks.length, 2)
  assert.equal(blocks[1]?.type, 'code_block')
  if (blocks[1]?.type === 'code_block') {
    assert.equal(blocks[1].language, 'markdown')
    assert.equal(
      blocks[1].code,
      ['# 标题', '', '见 `src/ContextManager.cs` 和 | 表头 |', '', '```ts', 'export const ok = true', '```'].join('\n'),
    )
  }

  // Highlighting supports full language names used in Markdown fences
  const mdHighlighted = highlightCodeLines(['# 标题', '> 引用', '正文'], 'markdown')
  assert.equal(mdHighlighted[0]?.[0]?.kind, 'keyword')
  assert.equal(mdHighlighted[1]?.[0]?.kind, 'comment')
  const csHighlighted = highlightCodeLines(['public class ContextManager {}'], 'csharp')
  assert.ok(csHighlighted[0]?.some((tok) => tok.kind === 'keyword' && tok.text === 'public'))
})

test('parseMarkdown supports lists, task checkboxes, blockquotes, and line breaks', () => {
  const source = [
    '> 第一行',
    '> 第二行',
    '',
    '- [x] 已完成任务',
    '- [ ] 待办任务',
    '',
    '3. 从三开始',
    '4. 第四项',
  ].join('\n')

  const blocks = parseMarkdown(source)
  assert.equal(blocks[0]?.type, 'blockquote')
  if (blocks[0]?.type === 'blockquote') {
    assert.equal(blocks[0].children[0]?.type, 'paragraph')
    if (blocks[0].children[0]?.type === 'paragraph') {
      assert.ok(blocks[0].children[0].children.some((n) => n.type === 'break'))
    }
  }

  assert.equal(blocks[1]?.type, 'list')
  if (blocks[1]?.type === 'list') {
    assert.equal(blocks[1].ordered, false)
    assert.equal(blocks[1].items[0]?.checked, true)
    assert.equal(blocks[1].items[1]?.checked, false)
  }

  assert.equal(blocks[2]?.type, 'list')
  if (blocks[2]?.type === 'list') {
    assert.equal(blocks[2].ordered, true)
    assert.equal(blocks[2].start, 3)
  }
})

test('parseMarkdown blocks raw HTML XSS, neutralizes unsafe URLs, and avoids fuzzy linkifying filenames', () => {
  const source = [
    '<script>alert(1)</script><img src=x onerror=alert(1)>',
    '',
    '[恶意链接](javascript:alert(1)) 与 [官网](https://example.com/docs) 与 https://github.com/org/repo',
    '',
    '检查 README.md、app.rs 和 index.ts，以及 ![png](data:image/png;base64,AAAA) 和 ![svg](data:image/svg+xml;base64,PHN2Zz4=)。',
  ].join('\n')

  const blocks = parseMarkdown(source)
  assert.equal(blocks[0]?.type, 'paragraph')
  if (blocks[0]?.type === 'paragraph') {
    assert.deepEqual(blocks[0].children, [{ type: 'text', text: '<script>alert(1)</script><img src=x onerror=alert(1)>' }])
  }

  assert.equal(blocks[1]?.type, 'paragraph')
  if (blocks[1]?.type === 'paragraph') {
    const links = blocks[1].children.filter((n) => n.type === 'link')
    assert.equal(links.length, 2)
    assert.equal(links[0]?.type === 'link' ? links[0].href : '', 'https://example.com/docs')
    assert.equal(links[1]?.type === 'link' ? links[1].href : '', 'https://github.com/org/repo')
    assert.ok(blocks[1].children.some((n) => n.type === 'text' && n.text.includes('恶意链接')))
  }

  assert.equal(blocks[2]?.type, 'paragraph')
  if (blocks[2]?.type === 'paragraph') {
    // Filenames with TLDs (.md, .rs, .ts) must not be turned into http:// links
    assert.equal(blocks[2].children.some((n) => n.type === 'link'), false)
    assert.ok(blocks[2].children.some((n) => n.type === 'file_link' && n.target.path === 'README.md'))
    const images = blocks[2].children.filter((n) => n.type === 'image')
    assert.equal(images.length, 1)
    assert.equal(images[0]?.type === 'image' ? images[0].safeDataUrl : null, true)
    // SVG data URI is rejected by markdown-it and left as plain text
    assert.ok(blocks[2].children.some((n) => n.type === 'text' && n.text.includes('data:image/svg+xml')))
  }

  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), null)
  assert.equal(sanitizeExternalUrl('file:///C:/Windows/win.ini'), null)
  assert.equal(sanitizeExternalUrl('https://example.com/path?a=1'), 'https://example.com/path?a=1')
  assert.equal(sanitizeExternalUrl('mailto:dev@example.com'), 'mailto:dev@example.com')
})

test('parseMarkdown handles incomplete streaming fences and partial tables gracefully', () => {
  const streamingFence = '正在分析：\n\n```typescript\nconst a = 1\nconst b = 2'
  const blocks = parseMarkdown(streamingFence, { detectFiles: false })
  assert.equal(blocks.length, 2)
  assert.equal(blocks[1]?.type, 'code_block')
  if (blocks[1]?.type === 'code_block') {
    assert.equal(blocks[1].language, 'typescript')
    assert.equal(blocks[1].code, 'const a = 1\nconst b = 2')
  }

  const partialTable = '| 调用点 | 用途 |\n|---|---|'
  const tableBlocks = parseMarkdown(partialTable, { detectFiles: false })
  assert.equal(tableBlocks[0]?.type, 'table')
})
