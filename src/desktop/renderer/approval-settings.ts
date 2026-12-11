import { approvalModeCatalog, defaultApprovalMode, isApprovalMode, type ApprovalMode, type ApprovalSettings } from '../../shared/approval.ts'
import type { ModelOption } from './model-settings.ts'

export function setupApprovalSettings(onSettingsChange: (settings: ApprovalSettings) => void) {
  const form = document.querySelector<HTMLFormElement>('#approval-settings-form')!
  const fields = document.querySelector<HTMLFieldSetElement>('#approval-settings-fields')!
  const modeGroup = document.querySelector<HTMLElement>('#approval-default-modes')!
  const reviewerSelect = document.querySelector<HTMLSelectElement>('#approval-reviewer-model')!
  const feedback = document.querySelector<HTMLParagraphElement>('#approval-settings-feedback')!

  let settings: ApprovalSettings = { defaultMode: defaultApprovalMode, reviewerModelRef: null }
  let models: readonly ModelOption[] = []
  let loaded = false
  let saving = false

  function renderModeRadios(): void {
    modeGroup.replaceChildren(...approvalModeCatalog.map((item) => {
      const card = document.createElement('label')
      card.className = 'approval-mode-card'
      card.dataset.approvalMode = item.mode

      const radio = document.createElement('input')
      radio.type = 'radio'
      radio.name = 'approval-default-mode'
      radio.value = item.mode
      radio.checked = item.mode === settings.defaultMode

      const text = document.createElement('span')
      text.className = 'approval-mode-card-text'
      const title = document.createElement('strong')
      title.textContent = item.label
      const description = document.createElement('span')
      description.textContent = item.description
      text.append(title, description)

      card.append(radio, text)
      return card
    }))
  }

  function renderReviewerOptions(selectedRef = settings.reviewerModelRef): void {
    const options: HTMLOptionElement[] = []
    const follow = document.createElement('option')
    follow.value = ''
    follow.textContent = '跟随当前会话模型（默认）'
    options.push(follow)

    for (const model of models) {
      const option = document.createElement('option')
      option.value = model.id
      option.textContent = model.name + ' · ' + model.serviceName
      options.push(option)
    }

    if (selectedRef && !models.some(({ id }) => id === selectedRef)) {
      const missing = document.createElement('option')
      missing.value = selectedRef
      missing.textContent = '原代审模型已删除（请重新选择）'
      options.push(missing)
    }

    reviewerSelect.replaceChildren(...options)
    reviewerSelect.value = selectedRef ?? ''
  }

  function syncForm(): void {
    for (const radio of modeGroup.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
      radio.checked = radio.value === settings.defaultMode
    }
    renderReviewerOptions(settings.reviewerModelRef)
    fields.disabled = !loaded || saving
  }

  function setModels(nextModels: readonly ModelOption[]): void {
    const currentSelection = loaded ? (reviewerSelect.value || null) : settings.reviewerModelRef
    models = nextModels
    renderReviewerOptions(currentSelection)
  }

  async function load(): Promise<void> {
    feedback.textContent = loaded ? '' : '正在读取审批配置…'
    try {
      settings = await window.ggbot.getApprovalSettings()
      loaded = true
      feedback.textContent = ''
      syncForm()
      onSettingsChange(settings)
    } catch {
      feedback.textContent = '无法读取审批配置，请重试。'
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (!loaded || saving) return
    const checked = modeGroup.querySelector<HTMLInputElement>('input[name="approval-default-mode"]:checked')?.value
    const defaultMode: ApprovalMode = isApprovalMode(checked) ? checked : defaultApprovalMode
    const reviewerModelRef = reviewerSelect.value ? reviewerSelect.value : null
    saving = true
    fields.disabled = true
    feedback.textContent = '正在保存…'
    try {
      const result = await window.ggbot.saveApprovalSettings({ defaultMode, reviewerModelRef })
      if (result.error !== null) {
        feedback.textContent = result.error
        return
      }
      settings = result.settings
      feedback.textContent = '已保存审批配置。'
      syncForm()
      onSettingsChange(settings)
    } catch {
      feedback.textContent = '无法保存审批配置，请重试。'
    } finally {
      saving = false
      fields.disabled = !loaded
    }
  })

  renderModeRadios()
  renderReviewerOptions(null)
  fields.disabled = true

  return {
    load,
    show() {
      feedback.textContent = ''
      syncForm()
    },
    setModels,
    getSettings: () => settings,
  }
}
