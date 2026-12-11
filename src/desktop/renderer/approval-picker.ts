import { approvalModeCatalog, approvalModeMeta, type ApprovalMode } from '../../shared/approval.ts'

export function setupApprovalPicker(selectMode: (mode: ApprovalMode) => void) {
  const trigger = document.querySelector<HTMLButtonElement>('#composer-approval')!
  const label = document.querySelector<HTMLElement>('#composer-approval-label')!
  const menu = document.querySelector<HTMLElement>('#composer-approval-menu')!
  const warning = document.querySelector<HTMLParagraphElement>('#composer-approval-warning')!
  let selectedMode: ApprovalMode = 'human_in_loop'

  function close(): void {
    if (menu.matches(':popover-open')) menu.hidePopover()
  }

  function renderOptions(): void {
    menu.replaceChildren(...approvalModeCatalog.map((item) => {
      const option = document.createElement('button')
      option.type = 'button'
      option.className = 'composer-approval-option'
      option.dataset.approvalMode = item.mode
      option.setAttribute('aria-current', String(item.mode === selectedMode))

      const title = document.createElement('strong')
      title.textContent = item.label
      const description = document.createElement('span')
      description.textContent = item.description
      option.append(title, description)
      option.addEventListener('click', () => {
        close()
        trigger.focus()
        if (item.mode !== selectedMode) selectMode(item.mode)
      })
      return option
    }))
  }

  function sync(mode: ApprovalMode, disabled: boolean): void {
    selectedMode = mode
    const meta = approvalModeMeta(mode)
    label.textContent = meta.shortLabel
    trigger.dataset.approvalMode = mode
    trigger.title = '审批模式：' + meta.label + ' — ' + meta.description
    trigger.disabled = disabled
    warning.hidden = mode !== 'full_access'
    if (disabled) close()
  }

  menu.addEventListener('beforetoggle', (event) => {
    if (event.newState !== 'open') return
    for (const option of menu.querySelectorAll<HTMLButtonElement>('.composer-approval-option')) {
      option.setAttribute('aria-current', String(option.dataset.approvalMode === selectedMode))
    }
  })

  renderOptions()
  return { sync, close, focus: () => trigger.focus() }
}
