import type {
  ConfiguredModel, ModelService, ModelSettings, ModelSettingsResult, ReasoningLevel,
} from '../../shared/model-settings.ts'

export type ModelOption = Pick<ConfiguredModel, 'id' | 'name' | 'reasoningLevels'> & { serviceName: string }

interface DeleteTarget {
  service: ModelService
  model?: ConfiguredModel
}

function modelLabel(model: ConfiguredModel): string {
  return model.name || model.modelId
}

function serviceLabel(service: ModelService): string {
  if (service.name) return service.name
  try {
    return new URL(service.baseUrl).host
  } catch {
    return service.baseUrl
  }
}

export function setupModelSettings(onChange: () => void) {
  const content = document.querySelector<HTMLElement>('.settings-content')!
  const navigation = document.querySelector<HTMLAnchorElement>('#settings-model-nav')!
  const servicesView = document.querySelector<HTMLElement>('#model-services-view')!
  const servicesTitle = document.querySelector<HTMLElement>('#settings-title')!
  const servicesList = document.querySelector<HTMLUListElement>('#model-services-list')!
  const listFeedback = document.querySelector<HTMLParagraphElement>('#model-services-feedback')!
  const newService = document.querySelector<HTMLButtonElement>('#new-model-service')!
  const serviceDetail = document.querySelector<HTMLElement>('#model-service-detail')!
  const serviceTitle = document.querySelector<HTMLElement>('#model-service-title')!
  const backToServices = document.querySelector<HTMLButtonElement>('#back-to-model-services')!
  const serviceForm = document.querySelector<HTMLFormElement>('#model-service-form')!
  const serviceFields = document.querySelector<HTMLFieldSetElement>('#model-service-fields')!
  const nameInput = document.querySelector<HTMLInputElement>('#model-service-name')!
  const baseUrlInput = document.querySelector<HTMLInputElement>('#base-url')!
  const apiKeyInput = document.querySelector<HTMLInputElement>('#api-key')!
  const apiKeyStatus = document.querySelector<HTMLParagraphElement>('#api-key-status')!
  const clearKey = document.querySelector<HTMLInputElement>('#clear-api-key')!
  const clearKeyLabel = document.querySelector<HTMLLabelElement>('#clear-api-key-label')!
  const stream = document.querySelector<HTMLInputElement>('#model-service-stream')!
  const serviceFeedback = document.querySelector<HTMLParagraphElement>('#model-service-feedback')!

  const modelsSection = document.querySelector<HTMLElement>('#service-models')!
  const addModel = document.querySelector<HTMLButtonElement>('#add-service-model')!
  const modelsList = document.querySelector<HTMLUListElement>('#service-models-list')!
  const modelsFeedback = document.querySelector<HTMLParagraphElement>('#service-models-feedback')!

  const modelDialog = document.querySelector<HTMLDialogElement>('#model-editor-dialog')!
  const modelEditorTitle = document.querySelector<HTMLElement>('#model-editor-title')!
  const modelsForm = document.querySelector<HTMLFormElement>('#service-models-form')!
  const modelFields = document.querySelector<HTMLFieldSetElement>('#model-editor-fields')!
  const contextWindowInput = document.querySelector<HTMLInputElement>('#model-context-window')!
  const inputPriceInput = document.querySelector<HTMLInputElement>('#model-input-price')!
  const outputPriceInput = document.querySelector<HTMLInputElement>('#model-output-price')!
  const cachedPriceInput = document.querySelector<HTMLInputElement>('#model-cached-input-price')!
  const modelIdInput = document.querySelector<HTMLInputElement>('#model-id')!
  const modelNameInput = document.querySelector<HTMLInputElement>('#model-name')!
  const reasoningLevels = document.querySelector<HTMLElement>('#reasoning-levels')!
  const reasoningLevelTemplate = document.querySelector<HTMLTemplateElement>('#reasoning-level-template')!
  const addReasoningLevel = document.querySelector<HTMLButtonElement>('#add-reasoning-level')!
  const modelSubmit = document.querySelector<HTMLButtonElement>('#save-service-model')!
  const modelEditorFeedback = document.querySelector<HTMLParagraphElement>('#model-editor-feedback')!
  const closeEditor = document.querySelector<HTMLButtonElement>('#close-model-editor')!
  const cancelEdit = document.querySelector<HTMLButtonElement>('#cancel-model-edit')!

  const deleteDialog = document.querySelector<HTMLDialogElement>('#model-delete-dialog')!
  const deleteForm = document.querySelector<HTMLFormElement>('#model-delete-form')!
  const deleteFields = document.querySelector<HTMLFieldSetElement>('#model-delete-fields')!
  const deleteTitle = document.querySelector<HTMLElement>('#model-delete-title')!
  const deleteMessage = document.querySelector<HTMLParagraphElement>('#model-delete-message')!
  const deleteFeedback = document.querySelector<HTMLParagraphElement>('#model-delete-feedback')!
  const cancelDelete = document.querySelector<HTMLButtonElement>('#cancel-model-delete')!

  let settings: ModelSettings = { services: [] }
  let selectedServiceId: string | null = null
  let editingModelRef: string | null = null
  let deleteTarget: DeleteTarget | null = null
  let loaded = false
  let loadFailed = false
  let busy = false

  function getModelOptions(): ModelOption[] {
    const names = settings.services.map(serviceLabel)
    return settings.services.flatMap((service, index) => {
      const name = names[index]
      const serviceName = names.indexOf(name) === names.lastIndexOf(name) ? name : name + ' (' + (index + 1) + ')'
      return service.models.map((model) => ({
        id: model.id, name: modelLabel(model), serviceName, reasoningLevels: model.reasoningLevels,
      }))
    })
  }

  function setFeedback(element: HTMLParagraphElement, message = '', error = false): void {
    element.textContent = message
    element.classList.toggle('form-error', error)
  }

  function syncControls(): void {
    const disabled = !loaded || busy
    serviceFields.disabled = disabled
    modelFields.disabled = disabled
    deleteFields.disabled = disabled
    newService.disabled = disabled
    addModel.disabled = disabled
    for (const button of servicesList.querySelectorAll('button')) button.disabled = disabled
    for (const button of modelsList.querySelectorAll('button')) button.disabled = disabled
  }

  function appendReasoningLevel(level?: ReasoningLevel): void {
    const row = reasoningLevelTemplate.content.firstElementChild!.cloneNode(true) as HTMLElement
    const name = row.querySelector<HTMLInputElement>('[name="level-name"]')!
    const effort = row.querySelector<HTMLInputElement>('[name="level-effort"]')!
    name.value = level?.name ?? ''
    effort.value = level?.effort ?? ''
    row.querySelector('button')!.addEventListener('click', () => {
      row.remove()
      setFeedback(modelEditorFeedback)
      addReasoningLevel.focus()
    })
    reasoningLevels.append(row)
    if (!level) name.focus()
  }

  function openModelDialog(opener: HTMLButtonElement, model?: ConfiguredModel): void {
    if (busy || selectedServiceId === null || modelDialog.open) return
    editingModelRef = model?.id ?? null
    modelIdInput.value = model?.modelId ?? ''
    contextWindowInput.value = model?.contextWindow?.toString() ?? ''
    inputPriceInput.value = model?.inputPricePerMillion?.toString() ?? ''
    outputPriceInput.value = model?.outputPricePerMillion?.toString() ?? ''
    cachedPriceInput.value = model?.cachedInputPricePerMillion?.toString() ?? ''
    modelNameInput.value = model?.name ?? ''
    reasoningLevels.replaceChildren()
    for (const level of model?.reasoningLevels ?? []) appendReasoningLevel(level)
    modelEditorTitle.textContent = model ? '编辑模型' : '添加模型'
    modelSubmit.textContent = model ? '保存' : '添加'
    setFeedback(modelEditorFeedback)
    setFeedback(modelsFeedback)
    opener.focus({ preventScroll: true })
    modelDialog.showModal()
  }

  function closeModelDialog(): void {
    if (!modelDialog.open) return
    modelDialog.close()
    editingModelRef = null
    modelIdInput.value = ''
    contextWindowInput.value = ''
    inputPriceInput.value = ''
    outputPriceInput.value = ''
    cachedPriceInput.value = ''
    modelNameInput.value = ''
    reasoningLevels.replaceChildren()
    setFeedback(modelEditorFeedback)
  }

  function openDeleteDialog(opener: HTMLButtonElement, service: ModelService, model?: ConfiguredModel): void {
    if (busy || deleteDialog.open) return
    deleteTarget = { service, model }
    deleteTitle.textContent = model ? '删除模型' : '删除服务'

    let message: string
    if (model) {
      message = '将删除模型「' + modelLabel(model) + '」。'
    } else {
      const count = service.models.length
      const children = count > 0 ? '及其下的 ' + count + ' 个模型' : ''
      message = '将删除服务「' + serviceLabel(service) + '」' + children + '。'
      if (service.hasApiKey) message += '该服务保存的 API Key 也会移除。'
    }
    deleteMessage.textContent = message
    setFeedback(deleteFeedback)
    opener.focus({ preventScroll: true })
    deleteDialog.showModal()
  }

  function closeDeleteDialog(): void {
    if (!deleteDialog.open) return
    deleteDialog.close()
    deleteTarget = null
    setFeedback(deleteFeedback)
  }

  function renderModels(): void {
    const service = settings.services.find(({ id }) => id === selectedServiceId)
    modelsSection.hidden = !service
    if (!service) {
      modelsList.replaceChildren()
      return
    }
    modelsList.replaceChildren(...service.models.map((model) => {
      const item = document.createElement('li')
      item.className = 'service-model'
      const name = modelLabel(model)
      const label = document.createElement('span')
      label.textContent = name
      item.append(label)

      const actions = document.createElement('div')
      actions.className = 'model-config-actions'
      const edit = actionButton('编辑', name)
      edit.dataset.modelRef = model.id
      edit.setAttribute('aria-haspopup', 'dialog')
      edit.addEventListener('click', () => openModelDialog(edit, model))
      const test = actionButton('测试连接', name)
      test.addEventListener('click', async () => {
        if (busy) return
        busy = true
        syncControls()
        setFeedback(modelsFeedback, '正在测试「' + name + '」…')
        try {
          const error = await window.ggbot.testModel(model.id)
          if (selectedServiceId === service.id) setFeedback(modelsFeedback, error ?? '「' + name + '」连接成功。', error !== null)
        } catch {
          if (selectedServiceId === service.id) setFeedback(modelsFeedback, '无法测试连接，请重试。', true)
        } finally {
          busy = false
          syncControls()
        }
      })
      actions.append(test, edit, deleteButton(name, service, model))
      item.append(actions)
      return item
    }))
  }

  function fillServiceForm(service?: ModelService): void {
    serviceTitle.textContent = service ? serviceLabel(service) : '新增服务'
    nameInput.value = service?.name ?? ''
    baseUrlInput.value = service?.baseUrl ?? ''
    apiKeyInput.value = ''
    clearKey.checked = false
    clearKeyLabel.hidden = !service?.hasApiKey
    apiKeyInput.disabled = false
    stream.checked = service?.stream !== false
    apiKeyStatus.textContent = service?.hasApiKey
      ? '已配置。同一来源下修改路径会保留密钥。更换来源时请选择替换或清除。'
      : '服务无需验证身份时可留空。携带密钥的远程服务须使用 HTTPS。'
    setFeedback(serviceFeedback)
  }

  function openService(service?: ModelService): void {
    selectedServiceId = service?.id ?? null
    servicesView.hidden = true
    serviceDetail.hidden = false
    fillServiceForm(service)
    setFeedback(modelsFeedback)
    renderModels()
    syncControls()
    content.scrollTop = 0
    serviceTitle.focus({ preventScroll: true })
  }

  function actionButton(label: string, name: string, className = 'secondary-button'): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = className
    button.textContent = label
    button.setAttribute('aria-label', label + ' ' + name)
    return button
  }

  function deleteButton(name: string, service: ModelService, model?: ConfiguredModel): HTMLButtonElement {
    const button = actionButton('删除', name, 'danger-button')
    button.setAttribute('aria-haspopup', 'dialog')
    button.addEventListener('click', () => openDeleteDialog(button, service, model))
    return button
  }

  function renderServices(): void {
    servicesList.replaceChildren(...settings.services.map((service) => {
      const item = document.createElement('li')
      item.className = 'model-service-card'
      const name = serviceLabel(service)
      const link = document.createElement('button')
      link.type = 'button'
      link.className = 'model-service-link'
      link.dataset.serviceId = service.id
      link.textContent = name
      link.addEventListener('click', () => openService(service))

      const actions = document.createElement('div')
      actions.className = 'model-config-actions'
      const edit = actionButton('编辑', name)
      edit.addEventListener('click', () => openService(service))
      actions.append(edit, deleteButton(name, service))
      item.append(link, actions)
      return item
    }))

    if (!loaded) setFeedback(listFeedback, '正在读取模型配置…')
    else if (busy) setFeedback(listFeedback, '正在保存…')
    else if (loadFailed) setFeedback(listFeedback, '无法读取已保存的模型配置。', true)
    else setFeedback(listFeedback, settings.services.length === 0 ? '暂无模型服务。' : '')
    syncControls()
  }

  function show(restoreFocus = false): void {
    closeDeleteDialog()
    closeModelDialog()
    const previousId = selectedServiceId
    selectedServiceId = null
    apiKeyInput.value = ''
    serviceDetail.hidden = true
    servicesView.hidden = false
    renderServices()
    content.scrollTop = 0
    if (restoreFocus) {
      const previousCard = [...servicesList.querySelectorAll('button')]
        .find((card) => card.dataset.serviceId === previousId)
      const target = busy ? servicesTitle : previousCard ?? newService
      target.focus()
    }
  }

  async function load(): Promise<void> {
    try {
      settings = await window.ggbot.getModelSettings()
    } catch {
      loadFailed = true
    } finally {
      loaded = true
      renderServices()
      onChange()
    }
  }

  async function saveChanges(
    action: () => Promise<ModelSettingsResult>,
    apply: (id: string) => void,
    feedback: HTMLParagraphElement,
    message: string,
    savedFeedback = feedback,
    pending = '正在保存…',
  ): Promise<string | null> {
    if (!loaded || busy) return null
    const originalFocus = document.activeElement
    busy = true
    syncControls()
    setFeedback(feedback, pending)
    try {
      const result = await action()
      if (result.error !== null) {
        setFeedback(serviceDetail.hidden && !deleteDialog.open ? listFeedback : feedback, result.error, true)
        return null
      }
      settings = result.settings
      loadFailed = false
      if (serviceDetail.hidden) {
        renderServices()
        setFeedback(listFeedback, message)
      } else {
        apply(result.id)
        setFeedback(savedFeedback, message)
      }
      onChange()
      return result.id
    } catch {
      setFeedback(serviceDetail.hidden && !deleteDialog.open ? listFeedback : feedback, '操作失败，请重试。', true)
      return null
    } finally {
      busy = false
      syncControls()
      if (!serviceDetail.hidden && document.activeElement === document.body && originalFocus instanceof HTMLElement
        && (!modelDialog.contains(originalFocus) || modelDialog.open)
        && (!deleteDialog.contains(originalFocus) || deleteDialog.open)) {
        const target = originalFocus.isConnected ? originalFocus : addModel
        target.focus({ preventScroll: true })
      }
    }
  }

  newService.addEventListener('click', () => openService())
  backToServices.addEventListener('click', () => show(true))
  navigation.addEventListener('click', () => {
    if (!serviceDetail.hidden) show()
  })
  serviceForm.addEventListener('input', () => setFeedback(serviceFeedback))
  clearKey.addEventListener('change', () => {
    if (clearKey.checked) apiKeyInput.value = ''
    apiKeyInput.disabled = clearKey.checked
  })
  serviceForm.addEventListener('submit', (event) => {
    event.preventDefault()
    const input = {
      id: selectedServiceId,
      name: nameInput.value,
      baseUrl: baseUrlInput.value,
      apiKey: apiKeyInput.value,
      clearApiKey: clearKey.checked,
      stream: stream.checked,
    }
    void saveChanges(() => window.ggbot.saveModelService(input), (id) => {
      selectedServiceId = id
      fillServiceForm(settings.services.find((service) => service.id === id))
      renderModels()
    }, serviceFeedback, '服务已保存。')
  })
  cancelDelete.addEventListener('click', closeDeleteDialog)
  deleteDialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    if (!busy) closeDeleteDialog()
  })

  addModel.addEventListener('click', () => openModelDialog(addModel))
  closeEditor.addEventListener('click', closeModelDialog)
  cancelEdit.addEventListener('click', closeModelDialog)
  modelDialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    if (!busy) closeModelDialog()
  })
  modelsForm.addEventListener('input', () => setFeedback(modelEditorFeedback))
  addReasoningLevel.addEventListener('click', () => {
    setFeedback(modelEditorFeedback)
    appendReasoningLevel()
  })

  async function saveModel(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (selectedServiceId === null || !modelDialog.open) return
    const parseOptionalPrice = (el: HTMLInputElement): number | null => {
      const trimmed = el.value.trim()
      if (!trimmed) return null
      const parsed = Number(trimmed)
      return Number.isFinite(parsed) ? parsed : Number.NaN
    }
    const input = {
      id: editingModelRef,
      serviceId: selectedServiceId,
      modelId: modelIdInput.value,
      contextWindow: contextWindowInput.value ? contextWindowInput.valueAsNumber : null,
      inputPricePerMillion: parseOptionalPrice(inputPriceInput),
      outputPricePerMillion: parseOptionalPrice(outputPriceInput),
      cachedInputPricePerMillion: parseOptionalPrice(cachedPriceInput),
      name: modelNameInput.value,
      reasoningLevels: Array.from(reasoningLevels.children, (row) => ({
        name: row.querySelector<HTMLInputElement>('[name="level-name"]')!.value,
        effort: row.querySelector<HTMLInputElement>('[name="level-effort"]')!.value,
      })),
    }
    const saved = await saveChanges(() => window.ggbot.saveServiceModel(input), () => {
      renderModels()
      closeModelDialog()
    }, modelEditorFeedback, input.id ? '模型已更新。' : '模型已添加。', modelsFeedback)
    if (saved === null || serviceDetail.hidden) return

    const opener = input.id
      ? [...modelsList.querySelectorAll('button')].find((button) => button.dataset.modelRef === saved)
      : addModel
    opener?.focus({ preventScroll: true })
  }

  modelsForm.addEventListener('submit', (event) => void saveModel(event))

  async function confirmDelete(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (!deleteTarget) return
    const { service, model } = deleteTarget
    const action = model
      ? () => window.ggbot.deleteServiceModel(model.id, service.id)
      : () => window.ggbot.deleteModelService(service.id)
    const message = model ? (service.models.length > 1 ? '模型已删除。' : '') : '服务已删除。'

    const removed = await saveChanges(action, renderModels, deleteFeedback, message,
      model ? modelsFeedback : listFeedback, '正在删除…')

    if (removed === null) return
    closeDeleteDialog()
    if (model && !serviceDetail.hidden) addModel.focus({ preventScroll: true })
    else if (!servicesView.hidden) servicesTitle.focus({ preventScroll: true })
  }

  deleteForm.addEventListener('submit', (event) => void confirmDelete(event))

  function hide(): void {
    apiKeyInput.value = ''
    closeDeleteDialog()
    closeModelDialog()
  }

  return { load, show, hide, getModelOptions }
}
