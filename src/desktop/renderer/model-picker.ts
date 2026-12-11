import type { ReasoningLevel } from '../../shared/model-settings.ts'
import type { ModelOption } from './model-settings.ts'

export function setupModelPicker(selectModel: (modelRef: string, effort?: string) => void) {
  const trigger = document.querySelector<HTMLButtonElement>('#composer-model')!
  const nameLabel = document.querySelector<HTMLElement>('#composer-model-name')!
  const effortLabel = document.querySelector<HTMLElement>('#composer-model-effort')!
  const menu = document.querySelector<HTMLElement>('#composer-model-menu')!
  const modelList = document.querySelector<HTMLElement>('#composer-model-list')!
  const effortList = document.querySelector<HTMLElement>('#composer-effort-list')!
  let selectedModel: ModelOption | undefined
  let selectedLevel: ReasoningLevel | undefined
  let previewedModel: ModelOption | undefined
  let expandedButton: HTMLButtonElement | undefined

  function close(): void {
    if (menu.matches(':popover-open')) menu.hidePopover()
  }

  function choose(model: ModelOption, effort?: string): void {
    close()
    trigger.focus()
    selectModel(model.id, effort)
  }

  function preview(model?: ModelOption, disclosure?: HTMLButtonElement): void {
    if (model === previewedModel) return
    expandedButton?.setAttribute('aria-expanded', 'false')
    disclosure?.setAttribute('aria-expanded', 'true')
    expandedButton = disclosure
    previewedModel = model
    effortList.hidden = model === undefined
    if (!model) {
      effortList.replaceChildren()
      return
    }
    effortList.replaceChildren(...model.reasoningLevels.map(({ name, effort }) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'composer-effort-option'
      button.textContent = name
      button.title = name
      button.setAttribute('aria-pressed', String(selectedModel?.id === model.id && selectedLevel?.effort === effort))
      button.addEventListener('click', () => choose(model, effort))
      return button
    }))
    effortList.scrollTop = 0
  }

  function renderModel(model: ModelOption): HTMLElement {
    const row = document.createElement('div')
    row.className = 'composer-model-row'
    const option = document.createElement('button')
    option.type = 'button'
    option.className = 'composer-model-option'
    option.value = model.id
    option.textContent = model.name + ' · ' + model.serviceName
    option.title = option.textContent
    option.addEventListener('click', () => choose(model))
    row.append(option)

    let disclosure: HTMLButtonElement | undefined
    if (model.reasoningLevels.length) {
      disclosure = document.createElement('button')
      disclosure.type = 'button'
      disclosure.className = 'composer-effort-trigger'
      disclosure.textContent = '›'
      disclosure.setAttribute('aria-label', model.name + '的思考档位')
      disclosure.setAttribute('aria-controls', effortList.id)
      disclosure.setAttribute('aria-expanded', 'false')
      disclosure.addEventListener('click', () => {
        preview(model, disclosure)
        const target = effortList.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? effortList.querySelector('button')
        target?.focus()
      })
      row.append(disclosure)
    }

    function previewRow(): void {
      if (disclosure) preview(model, disclosure)
      else preview()
    }
    row.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'mouse') previewRow()
    })
    row.addEventListener('focusin', previewRow)
    return row
  }

  function setOptions(options: readonly ModelOption[]): void {
    close()
    const rows = options.reduce((count, model) => Math.max(count, model.reasoningLevels.length), options.length)
    menu.style.setProperty('--model-menu-rows', String(rows))
    modelList.replaceChildren(...options.map(renderModel))
  }

  function sync(model: ModelOption | undefined, level: ReasoningLevel | undefined, disabled: boolean, hidden: boolean): void {
    selectedModel = model
    selectedLevel = level
    nameLabel.textContent = nameLabel.title = model ? model.name + ' · ' + model.serviceName : '选择模型'
    effortLabel.textContent = effortLabel.title = level?.name ?? ''
    effortLabel.hidden = level === undefined
    trigger.disabled = disabled
    trigger.hidden = hidden
    if (disabled || hidden) close()
  }

  menu.addEventListener('beforetoggle', (event) => {
    if (event.newState === 'closed') {
      preview()
      return
    }
    for (const button of modelList.querySelectorAll<HTMLButtonElement>('.composer-model-option')) {
      button.setAttribute('aria-current', String(button.value === selectedModel?.id))
    }
  })
  menu.addEventListener('pointerleave', (event) => {
    const focused = document.activeElement
    if (event.pointerType === 'mouse' && !(menu.contains(focused) && focused?.matches(':focus-visible'))) preview()
  })

  return { setOptions, sync, close, focus: () => trigger.focus() }
}
