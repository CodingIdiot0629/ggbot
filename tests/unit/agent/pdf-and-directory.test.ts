import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { assessHighRisk } from '../../../src/agent/permissions/approval-policy.ts'
import { AgentRuntime } from '../../../src/agent/runtime/agent-runtime.ts'
import { Sessions } from '../../../src/agent/sessions/sessions.ts'
import {
  createWorkspaceDirectory,
  readWorkspaceFilePreview,
} from '../../../src/desktop/main/workspace-files.ts'
import type { ChatMessage, ToolCall } from '../../../src/shared/chat.ts'
import {
  extractStepFileTarget,
  parseFileReference,
  tokenizeMessageWithFiles,
} from '../../../src/shared/file-preview.ts'
import {
  describeToolCall,
  extractProcessSteps,
  summarizeToolOutcome,
} from '../../../src/shared/turn-steps.ts'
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
  const root = await mkdtemp(join(tmpdir(), 'ggbot-pdf-dir-'))
  const workspace = join(root, 'repo')
  const outside = join(root, 'outside')
  await mkdir(join(workspace, 'docs'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(workspace, 'existing.txt'), 'hello\n', 'utf8')
  await writeFile(join(workspace, 'docs', 'fake.pdf'), 'not a real pdf\n', 'utf8')

  const db = new DatabaseSync(':memory:')
  const store = new SessionStore(db)
  const sessions = new Sessions(store)
  const runtime = new AgentRuntime(sessions)
  t.after(async () => {
    await runtime.close()
    db.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  return { root, workspace, outside, runtime }
}

async function createSampleFormPdf(filePath: string): Promise<void> {
  const pdfDoc = await PDFDocument.create()
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const page = pdfDoc.addPage([595, 842])
  page.drawText('Application Form 2025', { x: 50, y: 780, size: 18, font })
  const form = pdfDoc.getForm()
  const nameField = form.createTextField('applicant_name')
  nameField.setText('Alice')
  nameField.addToPage(page, { x: 50, y: 720, width: 200, height: 24 })

  const agreeField = form.createCheckBox('agree_terms')
  agreeField.addToPage(page, { x: 50, y: 680, width: 18, height: 18 })

  const roleField = form.createDropdown('role')
  roleField.addOptions(['Engineer', 'Designer', 'Manager'])
  roleField.select('Engineer')
  roleField.addToPage(page, { x: 50, y: 630, width: 180, height: 24 })

  pdfDoc.setTitle('Sample Form')
  pdfDoc.setAuthor('Tester')
  await writeFile(filePath, await pdfDoc.save())
}

test('create_directory creates nested folders, handles idempotency/conflicts, enforces approval and workspace containment', async (t) => {
  const { workspace, outside, runtime } = await setupWorkspace(t)
  await symlink(outside, join(workspace, 'linked-out'), 'junction')
  const approvals: string[] = []
  let round = 0

  const result = await runtime.send({ sessionId: null, projectPath: workspace, text: 'create dirs' }, {
    async reply(messages) {
      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('mk-nested', 'create_directory', { path: 'assets/reports/2026' }),
            call('mk-again', 'create_directory', { path: 'assets/reports/2026' }),
            call('mk-conflict', 'create_directory', { path: 'existing.txt' }),
            call('mk-no-rec-fail', 'create_directory', { path: 'missing-parent/child', recursive: false }),
            call('mk-no-rec-ok', 'create_directory', { path: 'docs/sub', recursive: false }),
            call('mk-denied', 'create_directory', { path: 'denied-dir' }),
            call('mk-escape', 'create_directory', { path: '../outside/pwn' }),
            call('mk-symlink', 'create_directory', { path: 'linked-out/pwn' }),
          ],
        }
      }

      const nested = toolOutcome(messages, 'mk-nested')
      assert.equal(nested.status, 'success')
      assert.equal(nested.result?.path, 'assets/reports/2026')
      assert.equal(nested.result?.created, true)
      assert.equal(nested.result?.alreadyExists, false)

      const again = toolOutcome(messages, 'mk-again')
      assert.equal(again.status, 'success')
      assert.equal(again.result?.created, false)
      assert.equal(again.result?.alreadyExists, true)

      const conflict = toolOutcome(messages, 'mk-conflict')
      assert.equal(conflict.status, 'error')
      assert.match(conflict.error ?? '', /是文件/)

      const noRecFail = toolOutcome(messages, 'mk-no-rec-fail')
      assert.equal(noRecFail.status, 'error')
      assert.match(noRecFail.error ?? '', /父目录不存在/)

      const noRecOk = toolOutcome(messages, 'mk-no-rec-ok')
      assert.equal(noRecOk.status, 'success')
      assert.equal(noRecOk.result?.created, true)

      assert.equal(toolOutcome(messages, 'mk-denied').status, 'denied')
      assert.equal(toolOutcome(messages, 'mk-escape').status, 'error')
      assert.equal(toolOutcome(messages, 'mk-symlink').status, 'error')
      return 'dirs ok'
    },
  }, {
    requestApproval: async ({ callId }) => {
      approvals.push(callId)
      return callId !== 'mk-denied'
    },
  })

  assert.equal(result.error, null)
  assert.equal(approvals.length, 8)
  assert.ok((await lstat(join(workspace, 'assets', 'reports', '2026'))).isDirectory())
  assert.ok((await lstat(join(workspace, 'docs', 'sub'))).isDirectory())
  await assert.rejects(() => lstat(join(workspace, 'denied-dir')))
  await assert.rejects(() => lstat(join(outside, 'pwn')))
})

test('edit_pdf and read_pdf support creating, reading, Chinese text, pagination, text replacement, page ops, merging, and forms', async (t) => {
  const { workspace, outside, runtime } = await setupWorkspace(t)
  await createSampleFormPdf(join(workspace, 'docs', 'form.pdf'))

  // Create a second small PDF to test merge_pdf
  const extraDoc = await PDFDocument.create()
  const extraFont = await extraDoc.embedFont(StandardFonts.Helvetica)
  const extraPage = extraDoc.addPage([595, 842])
  extraPage.drawText('Appendix Page Content', { x: 50, y: 760, size: 16, font: extraFont })
  await writeFile(join(workspace, 'docs', 'appendix.pdf'), await extraDoc.save())

  let round = 0
  const result = await runtime.send({ sessionId: null, projectPath: workspace, text: 'work with pdfs' }, {
    async reply(messages) {
      if (++round === 1) {
        return {
          text: '',
          calls: [
            call('create-pdf', 'edit_pdf', {
              path: 'out/report.pdf',
              createIfMissing: true,
              operations: [
                { type: 'set_metadata', title: '年度报告 2025', author: 'ggbot', subject: '测试文档', keywords: ['pdf', '测试'] },
                { type: 'add_page', size: 'A4', text: '项目总结报告\n年份: 2025\nHello World' },
                { type: 'add_page', size: 'A4', text: '第二页详细内容\nSecond page details' },
                { type: 'add_page', size: 'A4', text: '第三页待删除内容' },
                { type: 'add_text', page: 1, text: '备注：已审核', x: 50, y: 650, fontSize: 12, color: '#1d4ed8' },
                { type: 'add_watermark', text: 'INTERNAL', pages: [1, 2], opacity: 0.2, rotate: 30 },
              ],
            }),
            call('read-form', 'read_pdf', { path: 'docs/form.pdf' }),
            call('read-file-hint', 'read_file', { path: 'docs/form.pdf' }),
            call('read-invalid', 'read_pdf', { path: 'docs/fake.pdf' }),
          ],
        }
      }

      if (round === 2) {
        const created = toolOutcome(messages, 'create-pdf')
        assert.equal(created.status, 'success')
        assert.equal(created.result?.path, 'out/report.pdf')
        assert.equal(created.result?.created, true)
        assert.equal(created.result?.pageCount, 3)

        const formRead = toolOutcome(messages, 'read-form')
        assert.equal(formRead.status, 'success')
        assert.equal(formRead.result?.pageCount, 1)
        const fields = formRead.result?.formFields as Array<{ name: string; type: string; value?: unknown; options?: string[] }>
        assert.ok(fields.some((f) => f.name === 'applicant_name' && f.type === 'text' && f.value === 'Alice'))
        assert.ok(fields.some((f) => f.name === 'agree_terms' && f.type === 'checkbox' && f.value === false))
        assert.ok(fields.some((f) => f.name === 'role' && f.type === 'dropdown' && f.options?.includes('Manager')))

        const hint = toolOutcome(messages, 'read-file-hint')
        assert.equal(hint.status, 'error')
        assert.match(hint.error ?? '', /read_pdf/)

        const invalid = toolOutcome(messages, 'read-invalid')
        assert.equal(invalid.status, 'error')
        assert.match(invalid.error ?? '', /有效的 PDF/)

        return {
          text: '',
          calls: [
            call('read-page-1', 'read_pdf', { path: 'out/report.pdf', startPage: 1, limit: 1 }),
            call('modify-report', 'edit_pdf', {
              path: 'out/report.pdf',
              outputPath: 'out/report-v2.pdf',
              operations: [
                { type: 'replace_text', page: 1, oldText: '2025', newText: '2026' },
                { type: 'delete_pages', pages: [3] },
                { type: 'rotate_pages', pages: [2], angle: 90 },
                { type: 'merge_pdf', sourcePath: 'docs/appendix.pdf' },
                { type: 'reorder_pages', order: [1, 3, 2] },
                { type: 'draw_rect', page: 1, x: 40, y: 40, width: 100, height: 20, color: '#eeeeee', borderColor: '#333333' },
              ],
            }),
            call('fill-form', 'edit_pdf', {
              path: 'docs/form.pdf',
              outputPath: 'out/form-filled.pdf',
              operations: [
                {
                  type: 'fill_form',
                  fields: {
                    applicant_name: 'Bob',
                    agree_terms: true,
                    role: 'Manager',
                  },
                },
              ],
            }),
            call('escape-output', 'edit_pdf', {
              path: 'docs/form.pdf',
              outputPath: '../outside/escaped.pdf',
              operations: [{ type: 'set_metadata', title: 'bad' }],
            }),
            call('escape-merge', 'edit_pdf', {
              path: 'docs/form.pdf',
              operations: [{ type: 'merge_pdf', sourcePath: '../outside/other.pdf' }],
            }),
          ],
        }
      }

      if (round === 3) {
        const page1 = toolOutcome(messages, 'read-page-1')
        assert.equal(page1.status, 'success')
        assert.equal(page1.result?.pageCount, 3)
        assert.equal(page1.result?.hasMore, true)
        assert.equal(page1.result?.nextStartPage, 2)
        const meta = page1.result?.metadata as { title?: string; author?: string }
        assert.equal(meta.title, '年度报告 2025')
        assert.equal(meta.author, 'ggbot')
        const p1Text = (page1.result?.pages as Array<{ text: string }>)[0].text
        assert.match(p1Text, /项目总结报告/)
        assert.match(p1Text, /2025/)
        assert.match(p1Text, /备注：已审核/)

        const mod = toolOutcome(messages, 'modify-report')
        assert.equal(mod.status, 'success')
        assert.equal(mod.result?.path, 'out/report-v2.pdf')
        assert.equal(mod.result?.pageCount, 3)

        const filled = toolOutcome(messages, 'fill-form')
        assert.equal(filled.status, 'success')
        assert.equal(filled.result?.path, 'out/form-filled.pdf')

        assert.equal(toolOutcome(messages, 'escape-output').status, 'error')
        assert.equal(toolOutcome(messages, 'escape-merge').status, 'error')

        return {
          text: '',
          calls: [
            call('verify-v2', 'read_pdf', { path: 'out/report-v2.pdf' }),
            call('verify-form', 'read_pdf', { path: 'out/form-filled.pdf' }),
          ],
        }
      }

      const v2 = toolOutcome(messages, 'verify-v2')
      assert.equal(v2.status, 'success')
      assert.equal(v2.result?.pageCount, 3)
      const v2Pages = v2.result?.pages as Array<{ pageNumber: number; rotation: number; text: string }>
      assert.match(v2Pages[0].text, /2026/)
      assert.match(v2Pages[1].text, /Appendix Page Content/)
      assert.match(v2Pages[2].text, /Second page details/)
      assert.equal(v2Pages[2].rotation, 90)

      const verifiedForm = toolOutcome(messages, 'verify-form')
      assert.equal(verifiedForm.status, 'success')
      const updatedFields = verifiedForm.result?.formFields as Array<{ name: string; value?: unknown }>
      assert.ok(updatedFields.some((f) => f.name === 'applicant_name' && f.value === 'Bob'))
      assert.ok(updatedFields.some((f) => f.name === 'agree_terms' && f.value === true))
      assert.ok(updatedFields.some((f) => f.name === 'role' && Array.isArray(f.value) && f.value.includes('Manager')))
      return 'pdf ok'
    },
  }, {
    requestApproval: async () => true,
  })

  assert.equal(result.error, null)
  await assert.rejects(() => lstat(join(outside, 'escaped.pdf')))
})

test('desktop workspace helpers, approval policy, file-preview parsing, and turn-steps support PDF and directory creation', async (t) => {
  const { workspace } = await setupWorkspace(t)
  await createSampleFormPdf(join(workspace, 'docs', 'form.pdf'))

  // Desktop createWorkspaceDirectory
  const created = await createWorkspaceDirectory(workspace, 'specs/v1')
  assert.equal(created.error, null)
  assert.equal(created.path, 'specs/v1')
  assert.equal(created.created, true)
  assert.ok((await lstat(join(workspace, 'specs', 'v1'))).isDirectory())

  const duplicate = await createWorkspaceDirectory(workspace, 'specs/v1')
  assert.equal(duplicate.error, null)
  assert.equal(duplicate.created, false)
  assert.equal(duplicate.alreadyExists, true)

  const fileConflict = await createWorkspaceDirectory(workspace, 'existing.txt')
  assert.equal(fileConflict.path, null)
  assert.match(fileConflict.error ?? '', /是文件/)

  const escapeDir = await createWorkspaceDirectory(workspace, '../outside-dir')
  assert.equal(escapeDir.path, null)
  assert.match(escapeDir.error ?? '', /工作区/)

  // Desktop readWorkspaceFilePreview for PDF
  const pdfPreview = await readWorkspaceFilePreview(workspace, 'docs/form.pdf')
  assert.equal(pdfPreview.error, null)
  assert.equal(pdfPreview.file?.kind, 'pdf')
  if (pdfPreview.file?.kind === 'pdf') {
    assert.equal(pdfPreview.file.pageCount, 1)
    assert.equal(pdfPreview.file.metadata.title, 'Sample Form')
    assert.match(pdfPreview.file.pages[0].text, /Application Form 2025/)
    assert.ok((pdfPreview.file.formFields?.length ?? 0) >= 3)
  }

  // Approval risk assessment catches nested sourcePath and outputPath escapes
  const nestedRisk = assessHighRisk({
    toolName: 'edit_pdf',
    label: '修改工作区 PDF',
    workspacePath: workspace,
    arguments: JSON.stringify({
      path: 'docs/form.pdf',
      operations: [{ type: 'merge_pdf', sourcePath: '../outside/secret.pdf' }],
    }),
  })
  assert.equal(nestedRisk.highRisk, true)

  const outputRisk = assessHighRisk({
    toolName: 'edit_pdf',
    label: '修改工作区 PDF',
    workspacePath: workspace,
    arguments: JSON.stringify({
      path: 'docs/form.pdf',
      outputPath: '../outside/out.pdf',
      operations: [{ type: 'set_metadata', title: 'x' }],
    }),
  })
  assert.equal(outputRisk.highRisk, true)

  // File reference parsing & tokenization for .pdf
  assert.deepEqual(parseFileReference('docs/report.pdf', { strict: true }), { path: 'docs/report.pdf' })
  assert.deepEqual(parseFileReference('docs/report.pdf (P3+)', { strict: true }), { path: 'docs/report.pdf' })
  const segments = tokenizeMessageWithFiles('请查看 `docs/form.pdf` 或报告 report.pdf。')
  assert.ok(segments.some((s) => s.kind === 'file' && s.target.path === 'docs/form.pdf'))

  // Turn step presentation for create_directory, read_pdf, edit_pdf
  const dirCall: ToolCall = { id: 'c-dir', name: 'create_directory', arguments: JSON.stringify({ path: 'specs/v1' }) }
  assert.equal(describeToolCall(dirCall).label, '创建文件夹')
  assert.equal(summarizeToolOutcome(dirCall, 'success', JSON.stringify({ status: 'success', result: { path: 'specs/v1', created: true } })).note, '已创建')

  const pdfReadCall: ToolCall = { id: 'c-read', name: 'read_pdf', arguments: JSON.stringify({ path: 'docs/form.pdf', startPage: 2 }) }
  assert.deepEqual(describeToolCall(pdfReadCall), {
    id: 'c-read',
    kind: 'tool',
    label: '读取 PDF',
    detail: 'docs/form.pdf (P2+)',
    status: 'running',
  })

  const pdfEditCall: ToolCall = {
    id: 'c-edit',
    name: 'edit_pdf',
    arguments: JSON.stringify({ path: 'docs/form.pdf', outputPath: 'out/new.pdf', operations: [{ type: 'set_metadata', title: 'T' }] }),
  }
  const base = { sessionId: 's1', createdAt: 1 }
  const steps = extractProcessSteps([
    { ...base, id: 'tc1', role: 'tool_calls', text: '', data: { calls: [pdfEditCall] } },
    {
      ...base,
      id: 't1',
      role: 'tool',
      text: JSON.stringify({
        status: 'success',
        result: { path: 'out/new.pdf', created: true, pageCount: 2, appliedOperations: ['更新元数据(title)'] },
      }),
      data: { callId: 'c-edit', status: 'success' },
    },
  ])
  assert.equal(steps.length, 1)
  assert.equal(steps[0].label, '创建 PDF')
  assert.equal(steps[0].note, '1 项改动 · 2 页')
  assert.deepEqual(extractStepFileTarget(steps[0]), { path: 'out/new.pdf' })
})
