import { onlineSkillProviders, type LibrarySkill, type SessionSkills } from '../../shared/skills.ts'
import type { ProjectRecord } from '../../shared/chat.ts'
import type { Conversation } from './conversation.ts'

function button(label: string): HTMLButtonElement {
  const node = document.createElement('button')
  node.type = 'button'
  node.className = 'secondary-button'
  node.textContent = label
  return node
}

export function setupSkillPicker(root: HTMLElement, scope: 'project' | 'session' | 'library') {
  const managingLibrary = scope === 'library'
  const tools = document.createElement('div')
  tools.className = 'skill-actions'
  const search = document.createElement('input')
  search.type = 'search'
  search.placeholder = '搜索 Skill 名称'
  search.setAttribute('aria-label', search.placeholder)
  const tags = document.createElement('select')
  tags.setAttribute('aria-label', '按标签筛选')
  const importSkill = button('导入 Skill')
  const rows = document.createElement('div')
  rows.className = 'skill-rows'
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  tools.append(search, tags)
  if (managingLibrary) tools.append(importSkill)
  root.classList.add('skill-picker')
  if (!managingLibrary) {
    const heading = document.createElement('h3')
    heading.textContent = scope === 'project' ? '项目 Skill' : '系统 Skill 库'
    root.append(heading)
  }
  root.append(tools, status, rows)
  let library: LibrarySkill[] = []
  let selected = new Set<string>()
  let inherited = new Set<string>()
  let revision = 0
  let ready = false

  function renderRows(): void {
    const query = search.value.trim().toLocaleLowerCase()
    const tag = tags.value
    const visible = library.filter((skill) => skill.name.toLocaleLowerCase().includes(query)
      && (!tag || skill.tag === tag || skill.tag.startsWith(tag + '/')))
    rows.replaceChildren(...visible.map((skill) => {
      const row = document.createElement('div')
      row.className = 'skill-row'
      const detail = document.createElement('span')
      const name = document.createElement('strong')
      name.textContent = skill.name
      const info = document.createElement('small')
      const origin = skill.origin
      const inheritedFromProject = scope === 'session' && inherited.has(skill.id)
      info.textContent = [inheritedFromProject && '继承自项目', skill.tag,
        managingLibrary && origin && onlineSkillProviders[origin.provider] + ' · ' + origin.owner + '/' + origin.slug
          + ' · ' + (origin.version ?? origin.revision.slice(4, 12)),
        skill.description]
        .filter(Boolean).join(' · ')
      detail.append(name, info)
      if (managingLibrary) {
        const edit = button('编辑')
        edit.setAttribute('aria-label', '编辑 ' + skill.name)
        edit.addEventListener('click', () => {
          const current = revision
          openLibraryEditor(skill, (record) => {
            if (current !== revision) return
            Object.assign(skill, record)
            renderLibrary()
          })
        })
        row.append(detail, edit)
        return row
      }
      const label = document.createElement('label')
      const check = document.createElement('input')
      check.type = 'checkbox'
      const ownAssociation = selected.has(skill.id)
      const action = inheritedFromProject ? '继承自项目' : scope === 'session' ? '本会话新增' : '关联到项目'
      check.setAttribute('aria-label', action + ' ' + skill.name)
      check.checked = inheritedFromProject || ownAssociation
      check.disabled = inheritedFromProject
      if (inheritedFromProject) {
        if (ownAssociation) {
          const ownLabel = document.createElement('small')
          ownLabel.textContent = '本会话也关联'
          detail.append(ownLabel)
        }
      } else {
        check.addEventListener('change', () => {
          if (check.checked) selected.add(skill.id)
          else selected.delete(skill.id)
        })
      }
      label.append(check, detail)
      row.append(label)
      return row
    }))
    const emptyMessage = managingLibrary ? '库中还没有 Skill。' : '库中还没有 Skill。请在「设置 → 系统 Skill 库」中导入。'
    status.textContent = visible.length ? '' : library.length ? '没有匹配的 Skill。' : emptyMessage
    status.hidden = !!visible.length
  }

  function renderLibrary(): void {
    library.sort((left, right) => left.name.localeCompare(right.name))
    const value = tags.value
    const paths = new Set<string>()
    for (const { tag } of library) {
      const parts = tag ? tag.split('/') : []
      for (let depth = 1; depth <= parts.length; depth++) paths.add(parts.slice(0, depth).join('/'))
    }
    tags.replaceChildren(new Option('全部标签', ''), ...[...paths].sort().map((path) => {
      const parts = path.split('/')
      return new Option('\u00a0\u00a0'.repeat(parts.length - 1) + parts.at(-1), path)
    }))
    if (paths.has(value)) tags.value = value
    renderRows()
  }

  search.addEventListener('input', renderRows)
  tags.addEventListener('change', renderRows)
  importSkill.addEventListener('click', async () => {
    const current = revision
    importSkill.disabled = true
    try {
      const skill = await window.ggbot.importLibrarySkill()
      if (!skill || current !== revision) return
      library.push(skill)
      search.value = ''
      tags.value = ''
      renderLibrary()
    } catch {
      if (current !== revision) return
      status.textContent = '无法导入 Skill。请检查文件夹中的 SKILL.md 及其名称和描述。'
      status.hidden = false
    } finally {
      if (current === revision) importSkill.disabled = false
    }
  })

  return {
    focus: () => search.focus(),
    value: () => ready ? [...selected] : undefined,
    upsert(skill: LibrarySkill): void {
      const index = library.findIndex(({ id }) => id === skill.id)
      if (index === -1) library.push(skill)
      else library[index] = skill
      if (ready) renderLibrary()
    },
    async load(own?: Promise<string[]>, base?: Promise<string[]>): Promise<boolean> {
      const current = ++revision
      ready = false
      search.value = ''
      tags.replaceChildren()
      rows.replaceChildren()
      search.disabled = tags.disabled = importSkill.disabled = true
      status.hidden = false
      status.textContent = '正在读取 Skill 库…'
      try {
        const [records, ownIds, baseIds] = await Promise.all([window.ggbot.listLibrarySkills(), own, base])
        if (current !== revision) return false
        library = records
        selected = new Set(ownIds)
        inherited = new Set(baseIds)
        renderLibrary()
        search.disabled = tags.disabled = importSkill.disabled = false
        ready = true
        return true
      } catch {
        if (current !== revision) return false
        status.textContent = managingLibrary ? '无法读取 Skill 库，请切换页面后重试。' : '无法读取 Skill 库，请重新打开此窗口。'
        return false
      }
    },
  }
}

const libraryDialog = document.querySelector<HTMLDialogElement>('#library-skill-dialog')!
const libraryForm = libraryDialog.querySelector('form')!
const libraryName = libraryForm.querySelector<HTMLInputElement>('[name="skill-name"]')!
const libraryTag = libraryForm.querySelector<HTMLInputElement>('[name="skill-tag"]')!
const libraryError = libraryForm.querySelector('p')!
const librarySave = libraryForm.querySelector<HTMLButtonElement>('[type="submit"]')!
let libraryEdit: { skill: LibrarySkill; onSave: (record: Pick<LibrarySkill, 'name' | 'tag'>) => void } | undefined

function openLibraryEditor(skill: LibrarySkill, onSave: NonNullable<typeof libraryEdit>['onSave']): void {
  libraryEdit = { skill, onSave }
  libraryName.value = skill.name
  libraryTag.value = skill.tag
  libraryError.hidden = true
  libraryDialog.showModal()
  libraryName.select()
}

libraryForm.querySelector('[data-close]')!.addEventListener('click', () => {
  if (!librarySave.disabled) libraryDialog.close()
})
libraryDialog.addEventListener('cancel', (event) => {
  if (librarySave.disabled) event.preventDefault()
})
libraryDialog.addEventListener('close', () => { if (!libraryDialog.open) libraryEdit = undefined })
libraryForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!libraryEdit || librarySave.disabled) return
  const { skill, onSave } = libraryEdit
  const name = libraryName.value.trim()
  const tag = libraryTag.value.split('/').map((part) => part.trim()).join('/')
  librarySave.disabled = true
  libraryError.hidden = true
  try {
    if (!await window.ggbot.updateLibrarySkill(skill.id, name, tag)) throw new Error()
    onSave({ name, tag })
    libraryDialog.close()
  } catch {
    libraryError.textContent = '无法保存。请输入名称，标签层级之间使用 /。'
    libraryError.hidden = false
  } finally {
    librarySave.disabled = false
  }
})

const sessionDialog = document.querySelector<HTMLDialogElement>('#session-skills-dialog')!
const sessionForm = sessionDialog.querySelector('form')!
const sessionPicker = setupSkillPicker(sessionForm.querySelector('[data-skill-picker]')!, 'session')
const workspace = sessionForm.querySelector<HTMLElement>('[data-workspace]')!
const pick = sessionForm.querySelector<HTMLButtonElement>('[data-pick]')!
const reset = sessionForm.querySelector<HTMLButtonElement>('[data-reset]')!
const sessionError = sessionForm.querySelector<HTMLParagraphElement>('[data-error]')!
const sessionSave = sessionForm.querySelector<HTMLButtonElement>('[type="submit"]')!
let sessionEdit: {
  chat: Conversation
  project?: ProjectRecord
  workspacePath: string | null
  onSaved?: () => void
} | undefined
let choosing = false
let saving = false

function syncSessionEditor(): void {
  workspace.textContent = sessionEdit?.workspacePath ?? sessionEdit?.project?.path ?? '未绑定工作区'
  pick.disabled = saving || choosing || !sessionPicker.value()
  reset.disabled = pick.disabled || !sessionEdit?.workspacePath
  sessionSave.disabled = pick.disabled
}

export async function openSessionSkillEditor(
  chat: Conversation,
  project?: ProjectRecord,
  onSaved?: () => void,
): Promise<void> {
  const edit = { chat, project, workspacePath: null as string | null, onSaved }
  sessionEdit = edit
  sessionError.hidden = true
  const prefs = chat.id ? window.ggbot.getSessionSkills(chat.id)
    : Promise.resolve(project && window.ggbot.listProjectSkillIds(project.id)).then((ids) => ({
      ...(chat.draftSkills ?? { skillIds: [], workspacePath: null }),
      inheritedSkillIds: ids ?? [],
    }))
  const loaded = sessionPicker.load(prefs.then((value) => {
    if (!value) throw new Error()
    edit.workspacePath = value.workspacePath
    return value.skillIds
  }), prefs.then((value) => value?.inheritedSkillIds ?? []))
  syncSessionEditor()
  sessionDialog.showModal()
  await loaded
  if (sessionEdit === edit) syncSessionEditor()
}

for (const close of sessionForm.querySelectorAll('[data-close]')) {
  close.addEventListener('click', () => { if (!choosing && !saving) sessionDialog.close() })
}
sessionDialog.addEventListener('cancel', (event) => {
  if (choosing || saving) event.preventDefault()
})
sessionDialog.addEventListener('close', () => { if (!sessionDialog.open) sessionEdit = undefined })

pick.addEventListener('click', async () => {
  if (!sessionEdit) return
  const edit = sessionEdit
  choosing = true
  sessionError.hidden = true
  syncSessionEditor()
  try {
    const folder = await window.ggbot.pickProjectFolder('workspace')
    if (folder) edit.workspacePath = folder.path
  } catch {
    sessionError.textContent = '无法打开工作区文件夹选择器。'
    sessionError.hidden = false
  } finally {
    choosing = false
    syncSessionEditor()
  }
})

reset.addEventListener('click', () => {
  if (!sessionEdit) return
  sessionEdit.workspacePath = null
  syncSessionEditor()
})

sessionForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const skillIds = sessionPicker.value()
  if (!sessionEdit || sessionSave.disabled || !skillIds) return
  const { chat, project, workspacePath, onSaved } = sessionEdit
  const config: SessionSkills = { skillIds, workspacePath }
  saving = true
  sessionError.hidden = true
  syncSessionEditor()
  try {
    if (chat.id === null) {
      chat.draftSkills = config
    } else {
      if (!await window.ggbot.saveSessionSkills(chat.id, config)) throw new Error()
      chat.workspacePath = workspacePath ?? project?.path ?? null
    }
    sessionDialog.close()
    onSaved?.()
  } catch {
    sessionError.textContent = '无法保存会话配置，请重试。'
    sessionError.hidden = false
  } finally {
    saving = false
    syncSessionEditor()
  }
})
