export type ProjectAction = 'skill' | 'mcp' | 'edit' | 'delete'

const menu = document.querySelector<HTMLElement>('#project-menu')!
const actions = [
  ['skill', document.querySelector<HTMLButtonElement>('#project-menu-skill')!],
  ['mcp', document.querySelector<HTMLButtonElement>('#project-menu-mcp')!],
  ['edit', document.querySelector<HTMLButtonElement>('#project-menu-edit')!],
  ['delete', document.querySelector<HTMLButtonElement>('#project-menu-delete')!],
] as const

let invoker: HTMLButtonElement | null = null
let onSelect: ((action: ProjectAction, trigger: HTMLButtonElement) => void) | null = null

export function isProjectMenuOpen(): boolean {
  return menu.matches(':popover-open')
}

export function closeProjectMenu(): void {
  if (isProjectMenuOpen()) menu.hidePopover()
}

export function toggleProjectMenu(
  trigger: HTMLButtonElement,
  select: (action: ProjectAction, trigger: HTMLButtonElement) => void,
): void {
  const wasOpen = invoker === trigger && isProjectMenuOpen()
  closeProjectMenu()
  if (wasOpen) return

  invoker = trigger
  onSelect = select
  trigger.setAttribute('aria-expanded', 'true')
  menu.showPopover({ source: trigger })
  actions[0][1].focus()
}

menu.addEventListener('beforetoggle', (event) => {
  if (event.newState === 'closed') {
    invoker?.setAttribute('aria-expanded', 'false')
    invoker = null
    onSelect = null
  }
})

for (const [action, button] of actions) {
  button.addEventListener('click', () => {
    const select = onSelect
    const trigger = invoker
    closeProjectMenu()
    if (trigger && select) {
      trigger.focus()
      select(action, trigger)
    }
  })
}

menu.addEventListener('keydown', (event) => {
  const current = actions.findIndex(([, button]) => button === document.activeElement)
  const step = event.key === 'ArrowDown' ? 1 : -1
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    actions[(current + step + actions.length) % actions.length][1].focus()
  }
})
