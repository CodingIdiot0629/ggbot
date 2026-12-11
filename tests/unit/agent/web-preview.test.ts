import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  appendConsoleError,
  formatComputedStylesSummary,
  formatElementLabel,
  formatWebAnnotationsPrompt,
  isAllowedPreviewUrl,
  normalizePreviewUrl,
  trimConsoleErrorMessage,
  WEB_PREVIEW_MAX_URL_LENGTH,
  type WebPreviewAnnotation,
  type WebPreviewConsoleError,
} from '../../../src/shared/web-preview.ts'

test('normalizePreviewUrl auto-prepends http:// for local/bare hosts and preserves http/https URLs', () => {
  assert.deepEqual(normalizePreviewUrl('localhost:3000'), {
    url: 'http://localhost:3000/',
    error: null,
  })
  assert.deepEqual(normalizePreviewUrl('127.0.0.1:5173/dashboard?tab=1#top'), {
    url: 'http://127.0.0.1:5173/dashboard?tab=1#top',
    error: null,
  })
  assert.deepEqual(normalizePreviewUrl('[::1]:8080/health'), {
    url: 'http://[::1]:8080/health',
    error: null,
  })
  assert.deepEqual(normalizePreviewUrl('https://example.com/docs/intro'), {
    url: 'https://example.com/docs/intro',
    error: null,
  })
  assert.deepEqual(normalizePreviewUrl('  example.org/app  '), {
    url: 'http://example.org/app',
    error: null,
  })
})

test('normalizePreviewUrl rejects dangerous protocols, control characters, and malformed input', () => {
  const rejected = [
    '',
    '   ',
    'file:///etc/passwd',
    'file://C:/Windows/win.ini',
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'blob:https://example.com/123',
    'about:blank',
    'chrome://settings',
    'ftp://files.example.com/pub',
    'mailto:test@example.com',
    '//example.com/protocol-relative',
    'http://localhost:3000/\nheader',
    'http://example.com/' + 'a'.repeat(WEB_PREVIEW_MAX_URL_LENGTH),
  ]

  for (const input of rejected) {
    const result = normalizePreviewUrl(input)
    assert.equal(result.url, null, `expected rejection for: ${input}`)
    assert.ok(result.error && result.error.length > 0, `expected friendly error for: ${input}`)
  }

  assert.equal(isAllowedPreviewUrl('http://localhost:5173/'), true)
  assert.equal(isAllowedPreviewUrl('https://example.com/'), true)
  assert.equal(isAllowedPreviewUrl('file:///tmp/a.html'), false)
  assert.equal(isAllowedPreviewUrl('javascript:alert(1)'), false)
  assert.equal(isAllowedPreviewUrl('data:text/plain,hi'), false)
})

test('trimConsoleErrorMessage and appendConsoleError clamp length and retain only recent entries', () => {
  const longMessage = 'Error:   ' + 'x'.repeat(500)
  const trimmed = trimConsoleErrorMessage(longMessage, 40)
  assert.equal(Array.from(trimmed).length, 40)
  assert.ok(trimmed.endsWith('…'))
  assert.ok(!trimmed.includes('   '))

  let list: WebPreviewConsoleError[] = []
  list = appendConsoleError(list, {
    id: 'empty',
    kind: 'console',
    message: '   ',
    timestamp: 1,
  }, 3)
  assert.equal(list.length, 0)

  for (let i = 1; i <= 5; i++) {
    list = appendConsoleError(list, {
      id: `e${i}`,
      kind: 'console',
      message: `failure #${i}`,
      timestamp: i,
    }, 3)
  }
  assert.equal(list.length, 3)
  assert.deepEqual(list.map((item) => item.id), ['e3', 'e4', 'e5'])
})

test('formatElementLabel and formatComputedStylesSummary produce concise element summaries', () => {
  assert.equal(
    formatElementLabel({
      tagName: 'BUTTON',
      classes: ['primary', 'lg', 'extra'],
      componentName: 'SubmitButton',
    }),
    '<SubmitButton> button.primary.lg',
  )
  assert.equal(
    formatElementLabel({
      tagName: 'div',
      id: 'hero',
      classes: ['ignored-when-id-present'],
    }),
    'div#hero',
  )
  assert.equal(
    formatComputedStylesSummary({
      display: 'flex',
      position: 'relative',
      fontSize: '14px',
      color: 'rgb(255, 255, 255)',
      padding: '8px 12px',
    }),
    'display: flex; position: relative; font-size: 14px; color: rgb(255, 255, 255); padding: 8px 12px',
  )
})

test('formatWebAnnotationsPrompt generates structured markdown and handles empty and error-attached states', () => {
  assert.equal(formatWebAnnotationsPrompt({ annotations: [] }), '')

  const blankOnly: WebPreviewAnnotation[] = [{
    id: 'a0',
    comment: '   ',
    createdAt: 1,
    updatedAt: 1,
    selection: {
      pageUrl: 'http://localhost:5173/',
      pageTitle: 'Demo App',
      viewport: { width: 1280, height: 800 },
      selector: '#btn',
      tagName: 'button',
      boundingRect: { x: 10, y: 20, width: 96, height: 36 },
      styles: {},
    },
  }]
  assert.equal(formatWebAnnotationsPrompt({ annotations: blankOnly }), '')

  const annotations: WebPreviewAnnotation[] = [{
    id: 'a1',
    comment: '把按钮圆角改为 8px，主色更亮一些',
    createdAt: 100,
    updatedAt: 100,
    selection: {
      pageUrl: 'http://localhost:5173/checkout',
      pageTitle: '结算页',
      viewport: { width: 1280, height: 720 },
      selector: '[data-testid="pay-btn"]',
      tagName: 'button',
      classes: ['primary'],
      textSummary: '立即支付',
      boundingRect: { x: 420, y: 560, width: 120, height: 40 },
      styles: {
        display: 'inline-flex',
        fontSize: '14px',
        backgroundColor: 'rgb(20, 40, 60)',
        borderRadius: '4px',
      },
      componentName: 'CheckoutButton',
      framework: 'react',
    },
  }]

  const errors: WebPreviewConsoleError[] = [
    {
      id: 'err1',
      kind: 'console',
      message: 'TypeError: Cannot read properties of undefined',
      source: 'http://localhost:5173/src/Checkout.tsx',
      lineNumber: 42,
      timestamp: 200,
    },
    {
      id: 'err2',
      kind: 'network',
      message: 'POST http://localhost:5173/api/pay 返回 HTTP 500',
      statusCode: 500,
      source: 'http://localhost:5173/api/pay',
      timestamp: 201,
    },
  ]

  const withoutErrors = formatWebAnnotationsPrompt({
    pageUrl: 'http://localhost:5173/checkout',
    pageTitle: '结算页',
    annotations,
    consoleErrors: errors,
    includeConsoleErrors: false,
  })
  assert.match(withoutErrors, /http:\/\/localhost:5173\/checkout/)
  assert.match(withoutErrors, /1280×720/)
  assert.match(withoutErrors, /<CheckoutButton> button\.primary/)
  assert.match(withoutErrors, /\[data-testid="pay-btn"\]/)
  assert.match(withoutErrors, /CheckoutButton \(React\)/)
  assert.match(withoutErrors, /立即支付/)
  assert.match(withoutErrors, /x=420, y=560, 120×40/)
  assert.match(withoutErrors, /把按钮圆角改为 8px，主色更亮一些/)
  assert.doesNotMatch(withoutErrors, /近期页面报错/)

  const withErrors = formatWebAnnotationsPrompt({
    pageUrl: 'http://localhost:5173/checkout',
    pageTitle: '结算页',
    annotations,
    consoleErrors: errors,
    includeConsoleErrors: true,
  })
  assert.match(withErrors, /近期页面报错（最近 2 条）/)
  assert.match(withErrors, /\[console\.error\] TypeError: Cannot read properties of undefined/)
  assert.match(withErrors, /Checkout\.tsx:42/)
  assert.match(withErrors, /\[请求失败\].*HTTP 500/)

  const errorsOnly = formatWebAnnotationsPrompt({
    pageUrl: 'http://localhost:5173/checkout',
    pageTitle: '结算页',
    annotations: [],
    consoleErrors: errors,
    includeConsoleErrors: true,
  })
  assert.match(errorsOnly, /排查并修复/)
  assert.match(errorsOnly, /近期页面报错（最近 2 条）/)
})
