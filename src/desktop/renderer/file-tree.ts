import type {
  FilePreviewTarget,
  WorkspaceFilesScope,
  WorkspaceTreeEntry,
} from '../../shared/file-preview.ts'

export interface FileTreeWorkspaceContext extends WorkspaceFilesScope {
  effectivePath: string | null
  label: string
}

export interface FileTreeController {
  setWorkspace(context: FileTreeWorkspaceContext): void
  setActiveFile(path: string | null): void
  refresh(): Promise<void>
  setActive(active: boolean): void
  isFilesTabActive(): boolean
}

interface DirectoryCacheEntry {
  entries: WorkspaceTreeEntry[]
  truncated: boolean
}

export function setupFileTree(callbacks: {
  onSelectFile(target: FilePreviewTarget): void
  onBindWorkspace(): void
}): FileTreeController {
  const workspaceLabel = document.querySelector<HTMLElement>('#file-tree-workspace')!
  const newFolderButton = document.querySelector<HTMLButtonElement>('#file-tree-new-folder')!
  const toggleAllButton = document.querySelector<HTMLButtonElement>('#file-tree-toggle-all')!
  const refreshButton = document.querySelector<HTMLButtonElement>('#file-tree-refresh')!
  const createForm = document.querySelector<HTMLFormElement>('#file-tree-create-form')!
  const createInput = document.querySelector<HTMLInputElement>('#file-tree-create-input')!
  const createCancelButton = document.querySelector<HTMLButtonElement>('#file-tree-create-cancel')!
  const createSubmitButton = document.querySelector<HTMLButtonElement>('#file-tree-create-submit')!
  const createErrorEl = document.querySelector<HTMLParagraphElement>('#file-tree-create-error')!
  const filterInput = document.querySelector<HTMLInputElement>('#file-tree-filter')!
  const emptyPanel = document.querySelector<HTMLElement>('#file-tree-empty')!
  const bindWorkspaceButton = document.querySelector<HTMLButtonElement>('#file-tree-bind-workspace')!
  const statusEl = document.querySelector<HTMLParagraphElement>('#file-tree-status')!
  const listEl = document.querySelector<HTMLUListElement>('#file-tree-list')!

  let context: FileTreeWorkspaceContext = {
    sessionId: null,
    projectId: null,
    workspacePath: null,
    effectivePath: null,
    label: '未绑定工作区',
  }
  let active = false
  let activeFilePath: string | null = null
  let selectedDirPath: string | null = null
  let creatingFolder = false
  let showAll = false
  let revision = 0
  let rootLoaded = false
  let rootError: string | null = null
  const cache = new Map<string, DirectoryCacheEntry>()
  const expanded = new Set<string>()
  const loadingDirs = new Set<string>()

  function setActive(next: boolean): void {
    active = next
    if (active && context.effectivePath && !rootLoaded && !loadingDirs.has('')) {
      void loadDirectory('')
    }
  }

  function setCreateFormOpen(open: boolean, initialPath = ''): void {
    createForm.hidden = !open
    newFolderButton.setAttribute('aria-expanded', String(open))
    createErrorEl.hidden = true
    createErrorEl.textContent = ''
    if (open) {
      createInput.value = initialPath
      createInput.focus()
      createInput.setSelectionRange(createInput.value.length, createInput.value.length)
    } else {
      createInput.value = ''
    }
  }

  function syncHeader(): void {
    const hasWorkspace = Boolean(context.effectivePath)
    workspaceLabel.textContent = hasWorkspace ? context.label : '未绑定工作区'
    workspaceLabel.title = context.effectivePath ?? ''
    newFolderButton.disabled = !hasWorkspace || creatingFolder
    refreshButton.disabled = !hasWorkspace
    toggleAllButton.disabled = !hasWorkspace
    toggleAllButton.setAttribute('aria-pressed', String(showAll))
    toggleAllButton.title = showAll ? '当前显示所有文件（点击隐藏忽略项）' : '显示隐藏与忽略的文件'
    filterInput.disabled = !hasWorkspace
    if (!hasWorkspace && !createForm.hidden) setCreateFormOpen(false)
  }

  async function loadDirectory(dirPath: string): Promise<void> {
    if (!context.effectivePath) return
    const currentRevision = revision
    loadingDirs.add(dirPath)
    if (dirPath === '') rootError = null
    renderTree()

    try {
      const result = await window.ggbot.listWorkspaceFiles({
        sessionId: context.sessionId,
        projectId: context.projectId,
        workspacePath: context.workspacePath,
        dirPath: dirPath || '.',
        showAll,
      })
      if (currentRevision !== revision) return
      if (result.error) {
        if (dirPath === '') rootError = result.error
        else statusEl.textContent = result.error
      } else {
        cache.set(dirPath, { entries: result.entries, truncated: result.truncated })
        if (dirPath === '') {
          rootLoaded = true
          rootError = null
        }
      }
    } catch {
      if (currentRevision !== revision) return
      if (dirPath === '') rootError = '无法读取工作区文件列表，请重试。'
    } finally {
      if (currentRevision === revision) {
        loadingDirs.delete(dirPath)
        renderTree()
      }
    }
  }

  function hasMatchingDescendant(dirPath: string, query: string): boolean {
    const cached = cache.get(dirPath)
    if (!cached) return false
    for (const entry of cached.entries) {
      if (entry.name.toLowerCase().includes(query) || entry.path.toLowerCase().includes(query)) return true
      if (entry.kind === 'directory' && hasMatchingDescendant(entry.path, query)) return true
    }
    return false
  }

  function buildDirectoryItems(dirPath: string, depth: number, query: string): HTMLLIElement[] {
    const cached = cache.get(dirPath)
    if (!cached) return []
    const items: HTMLLIElement[] = []

    for (const entry of cached.entries) {
      const nameMatch = !query || entry.name.toLowerCase().includes(query) || entry.path.toLowerCase().includes(query)
      const childMatch = entry.kind === 'directory' && query !== '' && hasMatchingDescendant(entry.path, query)
      if (!nameMatch && !childMatch) continue

      const item = document.createElement('li')
      item.className = 'file-tree-item'
      item.setAttribute('role', 'treeitem')

      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'file-tree-row'
      button.style.setProperty('--tree-depth', String(depth))
      button.title = entry.path

      if (entry.kind === 'directory') {
        const isExpanded = query !== '' ? childMatch || expanded.has(entry.path) : expanded.has(entry.path)
        item.setAttribute('aria-expanded', String(isExpanded))
        button.classList.add('file-tree-dir')
        button.setAttribute('aria-expanded', String(isExpanded))
        button.innerHTML = '<svg class="icon file-tree-caret" aria-hidden="true"><use href="#icon-chevron"/></svg>'
          + '<svg class="icon file-tree-icon" aria-hidden="true"><use href="#icon-folder"/></svg>'
          + '<span class="file-tree-name"></span>'
        button.querySelector('.file-tree-name')!.textContent = entry.name
        button.addEventListener('click', () => {
          selectedDirPath = entry.path
          if (expanded.has(entry.path)) {
            expanded.delete(entry.path)
            renderTree()
          } else {
            expanded.add(entry.path)
            if (!cache.has(entry.path) && !loadingDirs.has(entry.path)) {
              void loadDirectory(entry.path)
            } else {
              renderTree()
            }
          }
        })
        item.append(button)

        if (isExpanded) {
          if (loadingDirs.has(entry.path)) {
            const loadingRow = document.createElement('p')
            loadingRow.className = 'file-tree-subnote'
            loadingRow.style.setProperty('--tree-depth', String(depth + 1))
            loadingRow.textContent = '读取中…'
            item.append(loadingRow)
          } else if (cache.has(entry.path)) {
            const children = buildDirectoryItems(entry.path, depth + 1, nameMatch ? '' : query)
            if (children.length > 0) {
              const subList = document.createElement('ul')
              subList.className = 'file-tree-group'
              subList.setAttribute('role', 'group')
              subList.append(...children)
              item.append(subList)
            } else if (!query) {
              const emptyDir = document.createElement('p')
              emptyDir.className = 'file-tree-subnote'
              emptyDir.style.setProperty('--tree-depth', String(depth + 1))
              emptyDir.textContent = '空目录'
              item.append(emptyDir)
            }
          }
        }
      } else {
        const isActive = activeFilePath === entry.path
        button.classList.add('file-tree-file')
        if (isActive) button.setAttribute('aria-current', 'true')
        button.innerHTML = '<span class="file-tree-spacer" aria-hidden="true"></span>'
          + '<svg class="icon file-tree-icon" aria-hidden="true"><use href="#icon-file"/></svg>'
          + '<span class="file-tree-name"></span>'
        button.querySelector('.file-tree-name')!.textContent = entry.name
        button.addEventListener('click', () => {
          callbacks.onSelectFile({ path: entry.path })
        })
        item.append(button)
      }

      items.push(item)
    }

    if (cached.truncated && !query) {
      const note = document.createElement('li')
      note.className = 'file-tree-subnote'
      note.style.setProperty('--tree-depth', String(depth))
      note.textContent = '条目较多，已截断显示'
      items.push(note)
    }

    return items
  }

  function renderTree(): void {
    syncHeader()
    const hasWorkspace = Boolean(context.effectivePath)
    emptyPanel.hidden = hasWorkspace
    listEl.hidden = !hasWorkspace

    if (!hasWorkspace) {
      statusEl.hidden = true
      statusEl.textContent = ''
      listEl.replaceChildren()
      return
    }

    if (rootError) {
      statusEl.textContent = rootError
      statusEl.hidden = false
      listEl.replaceChildren()
      return
    }

    if (!rootLoaded && loadingDirs.has('')) {
      statusEl.textContent = '正在读取工作区文件…'
      statusEl.hidden = false
      listEl.replaceChildren()
      return
    }

    const query = filterInput.value.trim().toLowerCase()
    const items = buildDirectoryItems('', 0, query)
    listEl.replaceChildren(...items)

    if (rootLoaded && items.length === 0) {
      statusEl.textContent = query ? '未在已展开目录中找到匹配文件。' : '当前工作区为空。'
      statusEl.hidden = false
    } else {
      statusEl.textContent = ''
      statusEl.hidden = true
    }
  }

  async function refresh(): Promise<void> {
    if (!context.effectivePath) {
      renderTree()
      return
    }
    const toReload = ['', ...expanded]
    cache.clear()
    rootLoaded = false
    rootError = null
    loadingDirs.clear()
    const currentRevision = ++revision
    renderTree()

    for (const dir of toReload) {
      if (currentRevision !== revision) return
      await loadDirectory(dir)
    }
  }

  newFolderButton.addEventListener('click', () => {
    if (!context.effectivePath) return
    if (!createForm.hidden) {
      setCreateFormOpen(false)
      return
    }
    const prefix = selectedDirPath && expanded.has(selectedDirPath) ? `${selectedDirPath}/` : ''
    setCreateFormOpen(true, prefix)
  })
  createCancelButton.addEventListener('click', () => {
    setCreateFormOpen(false)
    newFolderButton.focus()
  })
  createInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      setCreateFormOpen(false)
      newFolderButton.focus()
    }
  })
  createForm.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (!context.effectivePath || creatingFolder) return
    const rawPath = createInput.value.trim()
    if (!rawPath) {
      createErrorEl.textContent = '请输入文件夹名称或路径。'
      createErrorEl.hidden = false
      createInput.focus()
      return
    }
    creatingFolder = true
    createSubmitButton.disabled = true
    createErrorEl.hidden = true
    syncHeader()
    try {
      const result = await window.ggbot.createWorkspaceDirectory({
        sessionId: context.sessionId,
        projectId: context.projectId,
        workspacePath: context.workspacePath,
        dirPath: rawPath,
        recursive: true,
      })
      if (result.error || !result.path) {
        createErrorEl.textContent = result.error ?? '创建文件夹失败，请重试。'
        createErrorEl.hidden = false
        createInput.focus()
        return
      }
      // Expand every ancestor so the created folder is visible immediately.
      const parts = result.path.split('/').filter(Boolean)
      for (let i = 1; i < parts.length; i++) {
        expanded.add(parts.slice(0, i).join('/'))
      }
      selectedDirPath = result.path
      setCreateFormOpen(false)
      await refresh()
    } catch {
      createErrorEl.textContent = '创建文件夹失败，请重试。'
      createErrorEl.hidden = false
      createInput.focus()
    } finally {
      creatingFolder = false
      createSubmitButton.disabled = false
      syncHeader()
    }
  })
  refreshButton.addEventListener('click', () => void refresh())
  toggleAllButton.addEventListener('click', () => {
    showAll = !showAll
    void refresh()
  })
  filterInput.addEventListener('input', () => renderTree())
  bindWorkspaceButton.addEventListener('click', () => callbacks.onBindWorkspace())

  renderTree()

  return {
    setWorkspace(nextContext: FileTreeWorkspaceContext): void {
      const sameWorkspace = context.effectivePath === nextContext.effectivePath
      context = nextContext
      if (!sameWorkspace) {
        revision++
        cache.clear()
        expanded.clear()
        loadingDirs.clear()
        selectedDirPath = null
        setCreateFormOpen(false)
        rootLoaded = false
        rootError = null
        filterInput.value = ''
        if (active && context.effectivePath) {
          void loadDirectory('')
          return
        }
      }
      renderTree()
    },
    setActiveFile(path: string | null): void {
      activeFilePath = path
      if (active) renderTree()
    },
    refresh,
    setActive,
    isFilesTabActive(): boolean {
      return active
    },
  }
}
