import { defaultArchitectEditorConfig, type ArchitectEditorConfig } from '../../shared/architect-editor.ts'
import type { ModelOption } from './model-settings.ts'

export interface ArchitectEditorPickerController {
  setModels(options: readonly ModelOption[]): void
  sync(config: ArchitectEditorConfig | undefined, currentModelRef: string | null, disabled: boolean): void
  setEnabled(enabled: boolean): void
  summary(): string
  close(): void
}

function populateEffortSelect(
  wrap: HTMLElement,
  select: HTMLSelectElement,
  model: ModelOption | undefined,
  selectedEffort: string | undefined,
): void {
  const levels = model?.reasoningLevels ?? []
  if (!levels.length) {
    wrap.hidden = true
    select.replaceChildren()
    return
  }
  wrap.hidden = false
  select.replaceChildren(...levels.map((level) => {
    const option = document.createElement('option')
    option.value = level.effort
    option.textContent = level.name
    return option
  }))
  const matched = selectedEffort && levels.some((level) => level.effort === selectedEffort)
    ? selectedEffort
    : levels[0].effort
  select.value = matched
}

export function setupArchitectEditorPicker(
  onChange: (config: ArchitectEditorConfig) => void,
): ArchitectEditorPickerController {
  const enabledCheckbox = document.querySelector<HTMLInputElement>('#collab-enabled')!
  const fieldsWrap = document.querySelector<HTMLElement>('#collab-fields')!
  const archSelect = document.querySelector<HTMLSelectElement>('#collab-architect-model')!
  const archEffortWrap = document.querySelector<HTMLElement>('#collab-architect-effort-wrap')!
  const archEffortSelect = document.querySelector<HTMLSelectElement>('#collab-architect-effort')!
  const editorSelect = document.querySelector<HTMLSelectElement>('#collab-editor-model')!
  const editorEffortWrap = document.querySelector<HTMLElement>('#collab-editor-effort-wrap')!
  const editorEffortSelect = document.querySelector<HTMLSelectElement>('#collab-editor-effort')!
  const reviewCheckbox = document.querySelector<HTMLInputElement>('#collab-review-after-edit')!

  let modelOptions: ModelOption[] = []
  let modelMap = new Map<string, ModelOption>()
  let currentConfig: ArchitectEditorConfig = defaultArchitectEditorConfig()
  let sessionModelRef: string | null = null
  let isSyncing = false

  function close(): void {}

  function formatOptionLabel(model: ModelOption): string {
    return `${model.name} · ${model.serviceName}`
  }

  function shortModelName(modelRef: string | null): string {
    if (!modelRef) return '当前模型'
    return modelMap.get(modelRef)?.name ?? '未选择'
  }

  function rebuildModelSelects(): void {
    const archOptions: HTMLOptionElement[] = []
    const inheritOpt = document.createElement('option')
    inheritOpt.value = ''
    inheritOpt.textContent = '沿用当前会话模型'
    archOptions.push(inheritOpt)
    for (const model of modelOptions) {
      const opt = document.createElement('option')
      opt.value = model.id
      opt.textContent = formatOptionLabel(model)
      archOptions.push(opt)
    }
    archSelect.replaceChildren(...archOptions)

    const editorOptions: HTMLOptionElement[] = []
    if (modelOptions.length === 0) {
      const emptyOpt = document.createElement('option')
      emptyOpt.value = ''
      emptyOpt.textContent = '请先配置模型'
      editorOptions.push(emptyOpt)
    } else {
      for (const model of modelOptions) {
        const opt = document.createElement('option')
        opt.value = model.id
        opt.textContent = formatOptionLabel(model)
        editorOptions.push(opt)
      }
    }
    editorSelect.replaceChildren(...editorOptions)
  }

  function defaultEditorModelRef(): string | null {
    if (!modelOptions.length) return null
    const alternate = modelOptions.find((model) => model.id !== sessionModelRef)
    return (alternate ?? modelOptions[0]).id
  }

  function renderFields(): void {
    isSyncing = true
    try {
      enabledCheckbox.checked = currentConfig.enabled
      reviewCheckbox.checked = currentConfig.reviewAfterEdit

      const archValue = currentConfig.architectModelRef && modelMap.has(currentConfig.architectModelRef)
        ? currentConfig.architectModelRef
        : ''
      archSelect.value = archValue
      const archModel = archValue ? modelMap.get(archValue) : undefined
      populateEffortSelect(archEffortWrap, archEffortSelect, archModel, currentConfig.architectReasoningEffort)

      const editorValue = currentConfig.editorModelRef && modelMap.has(currentConfig.editorModelRef)
        ? currentConfig.editorModelRef
        : (defaultEditorModelRef() ?? '')
      editorSelect.value = editorValue
      const editorModel = editorValue ? modelMap.get(editorValue) : undefined
      populateEffortSelect(editorEffortWrap, editorEffortSelect, editorModel, currentConfig.editorReasoningEffort)

      fieldsWrap.classList.toggle('is-muted', !currentConfig.enabled)
    } finally {
      isSyncing = false
    }
  }

  function emitChange(): void {
    if (isSyncing) return
    const archRef = archSelect.value.trim() || null
    const archModel = archRef ? modelMap.get(archRef) : undefined
    const archEffort = archModel?.reasoningLevels.length ? archEffortSelect.value || undefined : undefined

    const editorRef = editorSelect.value.trim() || defaultEditorModelRef()
    const editorModel = editorRef ? modelMap.get(editorRef) : undefined
    const editorEffort = editorModel?.reasoningLevels.length ? editorEffortSelect.value || undefined : undefined

    currentConfig = {
      enabled: enabledCheckbox.checked,
      architectModelRef: archRef,
      ...(archEffort ? { architectReasoningEffort: archEffort } : {}),
      editorModelRef: editorRef,
      ...(editorEffort ? { editorReasoningEffort: editorEffort } : {}),
      reviewAfterEdit: reviewCheckbox.checked,
    }
    renderFields()
    onChange(currentConfig)
  }

  enabledCheckbox.addEventListener('change', emitChange)
  archSelect.addEventListener('change', () => {
    const model = archSelect.value ? modelMap.get(archSelect.value) : undefined
    populateEffortSelect(archEffortWrap, archEffortSelect, model, undefined)
    emitChange()
  })
  archEffortSelect.addEventListener('change', emitChange)
  editorSelect.addEventListener('change', () => {
    const model = editorSelect.value ? modelMap.get(editorSelect.value) : undefined
    populateEffortSelect(editorEffortWrap, editorEffortSelect, model, undefined)
    emitChange()
  })
  editorEffortSelect.addEventListener('change', emitChange)
  reviewCheckbox.addEventListener('change', emitChange)

  function setModels(options: readonly ModelOption[]): void {
    modelOptions = [...options]
    modelMap = new Map(options.map((model) => [model.id, model]))
    rebuildModelSelects()
    renderFields()
  }

  function sync(config: ArchitectEditorConfig | undefined, currentModelRef: string | null, disabled: boolean): void {
    sessionModelRef = currentModelRef
    currentConfig = config
      ? { ...config }
      : {
          ...defaultArchitectEditorConfig(),
          editorModelRef: defaultEditorModelRef(),
        }
    renderFields()

    const lock = disabled || modelOptions.length === 0
    for (const control of [enabledCheckbox, archSelect, archEffortSelect, editorSelect, editorEffortSelect, reviewCheckbox]) {
      control.disabled = lock
    }
  }

  function setEnabled(enabled: boolean): void {
    if (enabledCheckbox.disabled || enabledCheckbox.checked === enabled) return
    enabledCheckbox.checked = enabled
    emitChange()
  }

  function summary(): string {
    const archName = shortModelName(currentConfig.architectModelRef ?? sessionModelRef)
    const editName = shortModelName(currentConfig.editorModelRef ?? sessionModelRef)
    return `架构师(${archName}) → 执笔人(${editName})${currentConfig.reviewAfterEdit ? ' · 自动终审' : ''}`
  }

  return { setModels, sync, setEnabled, summary, close }
}
