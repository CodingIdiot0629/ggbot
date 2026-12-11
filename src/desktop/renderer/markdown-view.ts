import { highlightCodeLines } from '../../shared/code-highlight.ts'
import { formatLineRange, type FilePreviewTarget } from '../../shared/file-preview.ts'
import {
  parseMarkdown,
  type MarkdownBlock,
  type MarkdownInline,
  type MarkdownTableCell,
} from '../../shared/markdown.ts'

export interface RenderMarkdownOptions {
  detectFiles?: boolean
  onPreviewFile?(target: FilePreviewTarget): void
  onOpenUrl?(url: string): void
  onCopyText?(text: string, label: string): Promise<boolean> | boolean | void
}

function flashButtonLabel(button: HTMLButtonElement, nextLabel: string, restoreLabel: string): void {
  button.textContent = nextLabel
  button.dataset.copied = 'true'
  window.setTimeout(() => {
    button.textContent = restoreLabel
    delete button.dataset.copied
  }, 1500)
}

function copyCodeBlock(
  code: string,
  button: HTMLButtonElement,
  onCopyText?: RenderMarkdownOptions['onCopyText'],
): void {
  const handleResult = (ok: boolean | void) => {
    if (ok !== false) flashButtonLabel(button, '已复制', '复制')
  }
  if (onCopyText) {
    void Promise.resolve(onCopyText(code, '代码')).then(handleResult, () => {})
    return
  }
  void navigator.clipboard.writeText(code).then(
    () => flashButtonLabel(button, '已复制', '复制'),
    () => {},
  )
}

function renderInlineNodes(nodes: readonly MarkdownInline[], options: RenderMarkdownOptions): DocumentFragment {
  const fragment = document.createDocumentFragment()

  for (const node of nodes) {
    switch (node.type) {
      case 'text': {
        fragment.append(document.createTextNode(node.text))
        break
      }

      case 'code_inline': {
        const code = document.createElement('code')
        code.className = 'md-inline-code'
        code.textContent = node.code
        fragment.append(code)
        break
      }

      case 'file_link': {
        if (options.onPreviewFile) {
          const button = document.createElement('button')
          button.type = 'button'
          button.className = node.inlineCode ? 'inline-file-link inline-file-code' : 'inline-file-link'
          button.textContent = node.label
          const range = formatLineRange(node.target.startLine, node.target.endLine)
          button.title = `预览 ${node.target.path}${range ? ` (${range})` : ''}`
          const onPreview = options.onPreviewFile
          const target = node.target
          button.addEventListener('click', () => onPreview(target))
          fragment.append(button)
        } else if (node.inlineCode) {
          const code = document.createElement('code')
          code.className = 'md-inline-code'
          code.textContent = node.label
          fragment.append(code)
        } else {
          fragment.append(document.createTextNode(node.label))
        }
        break
      }

      case 'link': {
        const anchor = document.createElement('a')
        anchor.className = 'md-link'
        anchor.href = node.href
        anchor.rel = 'noopener noreferrer'
        anchor.title = node.title || node.href
        anchor.append(renderInlineNodes(node.children, options))
        const href = node.href
        anchor.addEventListener('click', (event) => {
          event.preventDefault()
          options.onOpenUrl?.(href)
        })
        fragment.append(anchor)
        break
      }

      case 'strong': {
        const strong = document.createElement('strong')
        strong.append(renderInlineNodes(node.children, options))
        fragment.append(strong)
        break
      }

      case 'em': {
        const em = document.createElement('em')
        em.append(renderInlineNodes(node.children, options))
        fragment.append(em)
        break
      }

      case 'del': {
        const del = document.createElement('del')
        del.append(renderInlineNodes(node.children, options))
        fragment.append(del)
        break
      }

      case 'break': {
        fragment.append(document.createElement('br'))
        break
      }

      case 'image': {
        if (node.safeDataUrl) {
          const img = document.createElement('img')
          img.className = 'md-image'
          img.src = node.src
          img.alt = node.alt
          if (node.title) img.title = node.title
          fragment.append(img)
        } else if (node.safeHref) {
          const anchor = document.createElement('a')
          anchor.className = 'md-link'
          anchor.href = node.safeHref
          anchor.rel = 'noopener noreferrer'
          anchor.title = node.title || node.safeHref
          anchor.textContent = node.alt ? `[图片: ${node.alt}]` : node.safeHref
          const href = node.safeHref
          anchor.addEventListener('click', (event) => {
            event.preventDefault()
            options.onOpenUrl?.(href)
          })
          fragment.append(anchor)
        } else {
          fragment.append(document.createTextNode(node.alt ? `[图片: ${node.alt}]` : ''))
        }
        break
      }
    }
  }

  return fragment
}

function renderCodeBlock(
  block: Extract<MarkdownBlock, { type: 'code_block' }>,
  options: RenderMarkdownOptions,
): HTMLDivElement {
  const wrapper = document.createElement('div')
  wrapper.className = 'md-code-block'

  const header = document.createElement('div')
  header.className = 'md-code-header'

  const lang = document.createElement('span')
  lang.className = 'md-code-lang'
  lang.textContent = block.language || 'text'

  const copyButton = document.createElement('button')
  copyButton.type = 'button'
  copyButton.className = 'md-code-copy'
  copyButton.textContent = '复制'
  copyButton.title = '复制代码块内容'
  copyButton.addEventListener('click', () => copyCodeBlock(block.code, copyButton, options.onCopyText))

  header.append(lang, copyButton)

  const pre = document.createElement('pre')
  pre.className = 'md-code-pre'
  const codeEl = document.createElement('code')

  const lines = block.code.split('\n')
  const highlighted = highlightCodeLines(lines, block.language)
  const codeFragment = document.createDocumentFragment()
  for (let i = 0; i < highlighted.length; i++) {
    if (i > 0) codeFragment.append(document.createTextNode('\n'))
    for (const token of highlighted[i]) {
      if (token.kind === 'plain') {
        codeFragment.append(document.createTextNode(token.text))
      } else {
        const span = document.createElement('span')
        span.className = 'tok-' + token.kind
        span.textContent = token.text
        codeFragment.append(span)
      }
    }
  }

  codeEl.append(codeFragment)
  pre.append(codeEl)
  wrapper.append(header, pre)
  return wrapper
}

function renderTableCell(
  tag: 'th' | 'td',
  cell: MarkdownTableCell,
  options: RenderMarkdownOptions,
): HTMLTableCellElement {
  const el = document.createElement(tag)
  if (cell.align) el.style.textAlign = cell.align
  el.append(renderInlineNodes(cell.children, options))
  return el
}

function renderBlockNodes(blocks: readonly MarkdownBlock[], options: RenderMarkdownOptions): DocumentFragment {
  const fragment = document.createDocumentFragment()

  for (const block of blocks) {
    switch (block.type) {
      case 'heading': {
        const heading = document.createElement(`h${block.level}`)
        heading.className = `md-heading md-h${block.level}`
        heading.append(renderInlineNodes(block.children, options))
        fragment.append(heading)
        break
      }

      case 'paragraph': {
        const p = document.createElement('p')
        p.className = 'md-paragraph'
        p.append(renderInlineNodes(block.children, options))
        fragment.append(p)
        break
      }

      case 'blockquote': {
        const quote = document.createElement('blockquote')
        quote.className = 'md-blockquote'
        quote.append(renderBlockNodes(block.children, options))
        fragment.append(quote)
        break
      }

      case 'list': {
        const list = document.createElement(block.ordered ? 'ol' : 'ul')
        list.className = block.tight ? 'md-list md-list-tight' : 'md-list'
        if (block.ordered && block.start !== undefined) {
          (list as HTMLOListElement).start = block.start
        }
        for (const item of block.items) {
          const li = document.createElement('li')
          li.className = item.checked !== undefined ? 'md-list-item md-task-item' : 'md-list-item'
          if (item.checked !== undefined) {
            const checkbox = document.createElement('input')
            checkbox.type = 'checkbox'
            checkbox.className = 'md-task-checkbox'
            checkbox.checked = item.checked
            checkbox.disabled = true
            checkbox.setAttribute('aria-label', item.checked ? '已完成' : '未完成')
            li.append(checkbox)
          }
          li.append(renderBlockNodes(item.children, options))
          list.append(li)
        }
        fragment.append(list)
        break
      }

      case 'code_block': {
        fragment.append(renderCodeBlock(block, options))
        break
      }

      case 'table': {
        const wrap = document.createElement('div')
        wrap.className = 'md-table-wrap'
        const table = document.createElement('table')
        table.className = 'md-table'

        if (block.headers.length > 0) {
          const thead = document.createElement('thead')
          const tr = document.createElement('tr')
          for (const cell of block.headers) {
            tr.append(renderTableCell('th', cell, options))
          }
          thead.append(tr)
          table.append(thead)
        }

        if (block.rows.length > 0) {
          const tbody = document.createElement('tbody')
          for (const row of block.rows) {
            const tr = document.createElement('tr')
            for (const cell of row) {
              tr.append(renderTableCell('td', cell, options))
            }
            tbody.append(tr)
          }
          table.append(tbody)
        }

        wrap.append(table)
        fragment.append(wrap)
        break
      }

      case 'hr': {
        const hr = document.createElement('hr')
        hr.className = 'md-hr'
        fragment.append(hr)
        break
      }
    }
  }

  return fragment
}

export function renderMarkdownInto(
  container: HTMLElement,
  source: string,
  options: RenderMarkdownOptions = {},
): void {
  const blocks = parseMarkdown(source, {
    detectFiles: options.detectFiles ?? Boolean(options.onPreviewFile),
  })
  container.replaceChildren(renderBlockNodes(blocks, options))
}
