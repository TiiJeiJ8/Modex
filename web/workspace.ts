import type { Catalog, HostRequest, Thread, View, Workspace } from './host.js'
import type { DraftAnnotation } from './types/draft.js'
import type { Message, Resource, Turn } from './types/message.js'
import type { MenuItem, MenuPoint, Toast } from './sidebar.js'

interface ProjectOptions {
  request: HostRequest
  open: (id: string, action: 'open' | 'previewArchive') => unknown
  create: (path?: string, pinned?: boolean) => unknown
  redraw: () => void
  labels: Record<string, string>
  toast: Toast
  archive: (id: string, archived: boolean) => unknown
  archiveProject: (name: string, threads: Thread[]) => unknown
  refresh: () => unknown
  rename: (thread: Thread) => unknown
  remove: (thread: Thread) => unknown
  forkThread: (id: string, choose?: boolean) => unknown
}
interface MessageOptions {
  locate: (turnId: string, itemId: string) => unknown
  compose: (text: string | undefined, attachments?: Resource[], annotations?: DraftAnnotation[]) => unknown
  edit: (turnId: string, item: Message) => unknown
  fork: (turnId: string) => unknown
  toast: Toast
}

import { t, countLabel, locale, chatTitle } from './i18n.js'
import { copyText } from './compat.js'
import { local } from './storage.js'
import { sidebar } from './sidebar.js'
import { disclose } from './disclosure.js'
import { assetLink, element, indexAssets } from './transcript.js'
import { tabs } from './workspace-ui.js'
export { taskBoard } from './task-board.js'
import { patches } from './review.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const pinKey = 'modex.pinned'
const unreadKey = 'modex.unread'
const finishedKey = 'modex.finishedTurns'
const projectPinKey = 'modex.pinnedProjects'
const assignmentKey = 'modex.threadProjects'
const aliasPrefix = 'modex.projectName.'

function assignments(): Map<string, string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(assignmentKey) ?? 'null')
    if (Array.isArray(value)) return new Map(value.filter((item): item is [string, string] =>
      Array.isArray(item) && item.length === 2 && item.every(part => typeof part === 'string')))
  } catch {}
  return new Map()
}

export function applyProjectNames(catalog: Catalog) {
  const assigned = assignments()
  const names = new Map<string, string>()
  for (const group of catalog.workspaces ?? []) {
    group.originalName ??= group.name
    group.name = local.get(aliasPrefix + group.path) || group.originalName
    names.set(group.path, group.name)
  }
  for (const thread of [...catalog.threads, ...(catalog.archived ?? [])]) {
    thread.originalWorkspace ??= thread.workspace ?? ''
    const path = assigned.get(thread.id)
    thread.workspace = path === '' || names.has(path ?? '') ? path : thread.originalWorkspace
    thread.project = names.get(thread.workspace ?? '') ?? t('单独会话')
  }
}

const activeStates = ['active', 'approval', 'waiting', 'conflict']

function savedIds(key: string) {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Array.isArray(stored)) return new Set(stored.filter(id => typeof id === 'string'))
  } catch {}
  return new Set<string>()
}

function toggleSaved(key: string, id: string, toast: Toast) {
  const ids = savedIds(key)
  if (!ids.delete(id)) ids.add(id)
  try {
    localStorage.setItem(key, JSON.stringify([...ids]))
  } catch {
    toast(t('设备存储空间不足，保存失败。'))
  }
}

function iconButton(icon: string, label: string, click: (event: MouseEvent) => void) {
  const button = element('button', null, 'icon')
  button.append(element('i', null, icon))
  button.title = label
  button.setAttribute('aria-label', label)
  button.onclick = click
  return button
}

function contextMenu(row: HTMLElement, button: HTMLElement, open: (point?: MenuPoint) => void) {
  let press: { point: MenuPoint, id: number, timer: ReturnType<typeof setTimeout> } | undefined
  let suppressClick = false
  function cancel() {
    clearTimeout(press?.timer)
    press = undefined
  }
  function hold() {
    if (!press || !button.isConnected) return
    const point = press.point
    cancel()
    suppressClick = true
    open(point)
  }
  button.addEventListener('pointerdown', event => {
    cancel()
    suppressClick = false
    if (event.pointerType !== 'touch' || !event.isPrimary) return
    const point = { left: event.clientX, bottom: event.clientY }
    press = { point, id: event.pointerId, timer: setTimeout(hold, 520) }
  })
  button.addEventListener('pointermove', event => {
    if (press?.id !== event.pointerId) return
    if (Math.hypot(event.clientX - press.point.left, event.clientY - press.point.bottom) > 10) cancel()
  })
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'dragstart']) {
    button.addEventListener(type, cancel)
  }
  button.addEventListener('click', event => {
    if (!suppressClick || event.detail === 0) return
    event.preventDefault()
    event.stopImmediatePropagation()
    suppressClick = false
  }, true)
  row.oncontextmenu = event => {
    event.preventDefault()
    if (press) return hold()
    if (suppressClick && (!('pointerType' in event) || event.pointerType !== 'mouse')) return
    open(event.clientX || event.clientY ? { left: event.clientX, bottom: event.clientY } : undefined)
  }
}

export function projectTree({ request, open, create, redraw, labels, toast, archive, archiveProject, refresh, rename, remove, forkThread }: ProjectOptions) {
  const expanded = new Set<string>()
  const pageSize = 5
  const limits = new Map<string, number>()
  const list = byId('threads')
  const pin = byId('pin-thread')
  let filter = ''
  let selected: View | undefined
  const side = sidebar({ request, redraw, toast, iconButton, expanded })
  let projectsOpen = true
  let pinnedOpen = true
  let recent = false
  let desktopPins = new Set<string>()
  let previousList: string | undefined
  const running = new Set<string>()
  const observed = new Map<string, { status: string | undefined, updated: number | undefined }>()
  const initialIssues = new Map<string, { status: string | undefined, updated: number | undefined }>()
  let initialized = false
  let workspaces: Workspace[] = []

  function reset() {
    filter = ''
    selected = undefined
    recent = false
    previousList = undefined
    running.clear()
    observed.clear()
    initialIssues.clear()
    initialized = false
    side.reset()
    expanded.clear()
    limits.clear()
    desktopPins.clear()
  }

  function togglePin(id: string) {
    if (desktopPins.has(id)) return toast(t('此会话由 Codex Desktop 置顶，请在桌面端取消。'))
    toggleSaved(pinKey, id, toast)
    redraw()
  }
  function pinNew(id: string) {
    pinnedOpen = true
    if (!desktopPins.has(id) && !savedIds(pinKey).has(id)) toggleSaved(pinKey, id, toast)
  }

  function moveThread(thread: Thread, workspace: Workspace) {
    const assigned = assignments()
    if (thread.originalWorkspace === workspace.path) assigned.delete(thread.id)
    else assigned.set(thread.id, workspace.path)
    try { localStorage.setItem(assignmentKey, JSON.stringify([...assigned])) }
    catch { return toast(t('无法保存会话分组。')) }
    expanded.add(workspace.path)
    redraw()
    toast(t('已移至本机分组「') + workspace.name + t('」，运行目录仍为 ') + thread.cwd, 'success')
  }
  pin.onclick = () => {
    byId<HTMLDetailsElement>('info').open = false
    if (selected) togglePin(selected.id)
  }
  window.addEventListener('storage', event => {
    if ([pinKey, projectPinKey, assignmentKey, unreadKey].includes(event.key ?? '') || event.key?.startsWith(aliasPrefix)) redraw()
  })
  const more = byId('more-shortcuts')
  const extras = byId('extra-shortcuts')
  more.onclick = () => {
    const show = more.getAttribute('aria-expanded') !== 'true'
    more.setAttribute('aria-expanded', String(show))
    disclose([extras], show)
  }
  const filters = ['loaded', 'past', 'archived']
  for (const id of filters) {
    byId(id).onclick = () => {
      filter = filter === id ? '' : id
      redraw()
      if (filter === 'archived') refresh()
    }
  }
  byId('clear-filters').onclick = () => {
    filter = ''
    byId<HTMLInputElement>('search').value = ''
    redraw()
  }

  function markRead(id: string) {
    if (savedIds(unreadKey).has(id)) toggleSaved(unreadKey, id, toast)
  }

  function threadStatus(thread: Thread) {
    return selected?.id === thread.id ? selected.status ?? 'unknown' : thread.status ?? 'unknown'
  }

  function threadIssue(thread: Thread): string | undefined {
    if (activeStates.includes(threadStatus(thread))) return
    const status = observed.get(thread.id)?.status ?? thread.lastIssue
    const baseline = initialIssues.get(thread.id)
    if (baseline && baseline.updated === thread.updated && (!baseline.status || baseline.status === status)) return
    if (status === 'failed') return 'failure'
    if (status === 'interrupted') return 'warning'
    return undefined
  }

  function statusDot(state: string) {
    const dot = element('span', null, 'dot')
    dot.dataset.status = state
    return dot
  }

  function row(thread: Thread, pinned: boolean, siblings?: Thread[], inPinned = false) {
    const line = element('div', null, 'thread-row')
    const button = element('button', null, 'thread')
    button.dataset.thread = thread.id
    const current = selected?.id === thread.id
    const archived = filter === 'archived'
    const state = archived ? 'archived' : threadStatus(thread)
    button.setAttribute('aria-current', String(current))
    const issue = threadIssue(thread)
    const status = issue ? t(issue === 'failure' ? '执行失败' : '已停止') : t(labels[state] ?? state)
    const description = [chatTitle(thread), thread.project, status, new Date(Number(thread.updated) * 1000).toLocaleString(locale)].join(' · ')
    button.setAttribute('aria-label', description)
    button.append(element('span', chatTitle(thread), 'name'))
    if (activeStates.includes(state)) button.append(statusDot(state))
    if (issue) {
      const icon = element('i', null, 'thread-issue ' + issue)
      icon.title = status
      icon.setAttribute('aria-hidden', 'true')
      button.append(icon)
      line.classList.add('has-issue')
    }
    const unread = savedIds(unreadKey).has(thread.id)
    if (unread) {
      line.classList.add('unread')
      button.setAttribute('aria-label', t('未读 · ') + description)
    }
    const url = new URL('/#thread=' + encodeURIComponent(thread.id), location.origin).href
    const copy = (label: string, value: string | undefined) => ({ label, async run() {
      try {
        await copyText(value ?? '')
        toast(t('已复制') + label, 'success')
      } catch { toast(t('无法访问剪贴板。')) }
    } })
    contextMenu(line, button, point => {
      const locked = activeStates.includes(state)
      const menu: MenuItem[] = [
        { label: pinned ? t('取消置顶') : t('置顶'), icon: pinned ? 'unpin' : 'pin', key: 'P', run: () => togglePin(thread.id) },
        { label: t('重命名'), icon: 'pencil', key: 'R', run: () => rename(thread) },
        { label: t('复制'), icon: 'copy', children: [copy(t('会话链接'), url), copy(t('会话名称'), chatTitle(thread)),
          copy(t('会话 ID'), thread.id), copy(t('工作目录'), thread.cwd)] },
        { label: unread ? t('标记为已读') : t('标记为未读'), icon: 'eye', key: 'U', separator: true,
          run() { toggleSaved(unreadKey, thread.id, toast); redraw() } },
        { label: t('移动到项目'), icon: 'folder-move', children: [...workspaces, { path: '', name: t('独立会话') }]
          .map(group => ({ label: group.name, checked: thread.workspace === group.path, run: () => moveThread(thread, group) })) },
        { label: t('创建聊天分支'), icon: 'fork', separator: true, disabled: locked, children: [
          { label: t('从最新轮次分支'), run: () => forkThread(thread.id) },
          { label: t('选择分支起点…'), run: () => forkThread(thread.id, true) }
        ] },
        { label: t('在新窗口中打开'), icon: 'external', key: 'W', separator: true, run: () => window.open(url, '_blank', 'noopener') },
        { label: t('归档'), icon: 'archive', key: 'A', separator: true, disabled: locked, run: () => archive(thread.id, false) },
        { label: t('永久删除'), icon: 'trash', key: 'Delete', disabled: locked, run: () => remove(thread) }
      ]
      side.openMenu(button, archived ? [menu[2]!,  { label: t('取消归档'), icon: 'restore', run: () => archive(thread.id, true) }] : menu, point)
    })
    button.onclick = () => open(thread.id, archived ? 'previewArchive' : 'open')
    line.append(button)
    if (archived) {
      line.append(iconButton('restore', t('取消归档 ') + chatTitle(thread), () => archive(thread.id, true)))
    } else {
      const label = desktopPins.has(thread.id) ? t('已在 Codex Desktop 置顶 ') : pinned ? t('取消置顶 ') : t('置顶 ')
      line.append(iconButton(pinned ? 'unpin' : 'pin', label + chatTitle(thread), () => togglePin(thread.id)))
      const store = iconButton('archive', t('归档 ') + chatTitle(thread), () => archive(thread.id, false))
      store.disabled = activeStates.includes(state)
      line.append(store)
      side.decorate(line, thread, siblings, inPinned)
    }
    return line
  }

  function editProject({ path, name, originalName }: Workspace) {
    side.dismiss()
    const dialog = byId<HTMLDialogElement>('edit-project')
    const input = byId<HTMLInputElement>('project-alias')
    byId('project-location').textContent = path
    input.value = name
    input.placeholder = originalName ?? ''
    byId<HTMLFormElement>('edit-project-form').onsubmit = event => {
      event.preventDefault()
      const value = input.value.trim()
      try {
        if (value && value !== originalName) localStorage.setItem(aliasPrefix + path, value)
        else localStorage.removeItem(aliasPrefix + path)
      } catch { return toast(t('设备存储空间不足，保存失败。')) }
      dialog.close()
      redraw()
    }
    dialog.showModal()
    input.select()
  }

  function project(workspace: Workspace, threads: Thread[], pinned: Set<string>, pinnedProject: boolean, siblings: Workspace[], local: boolean | undefined) {
    const { path, name } = workspace
    const group = element('section', null, 'group')
    const head = element('div', null, 'folder-row')
    const folder = element('button')
    const isOpen = expanded.has(path)
    const pinLabel = pinnedProject ? t('取消置顶项目') : t('置顶项目')
    const pinIcon = pinnedProject ? 'unpin' : 'pin'
    function toggleProjectPin() {
      toggleSaved(projectPinKey, path, toast)
      redraw()
    }
    side.previewOn(head, card => {
      card.classList.add('project-preview')
      const title = element('header')
      const pin = iconButton(pinIcon, pinLabel, toggleProjectPin)
      title.append(element('i', null, 'folder'), element('strong', name), pin)
      const count = element('div')
      count.append(element('i', null, 'chats'), element('span', countLabel(threads.length, ' 次聊天')))
      const location = element('div')
      location.append(element('i', null, 'folder'), element('span', path))
      const edit = element('button', t('编辑项目'))
      edit.prepend(element('i', null, 'gear'))
      edit.onclick = () => editProject(workspace)
      card.append(title, count, location, edit)
    })
    folder.setAttribute('aria-expanded', String(isOpen))
    folder.append(element('i', null, isOpen ? 'folder-open' : 'folder'), element('span', name))
    if (threads.some(thread => threadStatus(thread) === 'active')) {
      const dot = statusDot('active')
      dot.setAttribute('role', 'img')
      dot.setAttribute('aria-label', t('运行中'))
      folder.append(dot)
    }
    const children = element('div', null, 'branch')
    const populate = () => {
      const count = limits.get(path) ?? pageSize
      children.replaceChildren()
      for (const thread of threads.slice(0, count)) children.append(row(thread, pinned.has(thread.id), threads))
      if (!threads.length) children.append(element('p', t('暂无会话')))
      if (threads.length <= pageSize) return
      const more = count < threads.length
      const toggle = element('button', more ? t('展开显示') : t('收起'), 'show-threads')
      toggle.onclick = () => {
        limits.set(path, more ? count + pageSize : pageSize)
        populate()
        if (!more) head.scrollIntoView({ block: 'nearest' })
        const last = children.lastElementChild as HTMLElement
        last.focus({ preventScroll: true })
      }
      children.append(toggle)
    }
    if (isOpen) populate()
    children.hidden = !isOpen
    folder.onclick = () => {
      if (!expanded.delete(path)) expanded.add(path)
      const show = expanded.has(path)
      folder.setAttribute('aria-expanded', String(show))
      folder.firstElementChild!.className = show ? 'folder-open' : 'folder'
      if (show && !children.childElementCount) populate()
      disclose([children], show)
    }
    async function openFolder() {
      try { await request('openProject', { path }) }
      catch (error) { toast(error instanceof Error ? error.message : String(error)) }
    }
    const actions = iconButton('ellipsis', name + t(' 项目操作'), () => {
      const idle = threads.filter(thread => !activeStates.includes(threadStatus(thread)))
      side.openMenu(actions, [
        { label: pinLabel, icon: pinIcon, key: 'P', run: toggleProjectPin },
        { label: t('本地项目设置'), icon: 'gear', key: 'E', run: () => editProject(workspace) },
        { label: t('在资源管理器中打开'), icon: 'folder-open', key: 'O', disabled: !local, run: openFolder },
        { label: t('归档聊天'), icon: 'archive', key: 'A', separator: true, disabled: !idle.length, run: () => archiveProject(name, idle) },
        { label: t('移除项目'), icon: 'folder-minus', key: 'Delete', run: () => side.removeProject(workspace) }
      ])
    })
    actions.setAttribute('aria-expanded', 'false')
    contextMenu(head, folder, () => actions.click())
    head.append(folder, actions, iconButton('edit', t('在 ') + name + t(' 新建会话'), () => create(path)))
    group.append(head, children)
    side.draggable(folder, group, 'projects', workspace, siblings, thread => moveThread(thread, workspace))
    return group
  }

  function selectThread(current: View | undefined) {
    selected = current
    for (const button of list.querySelectorAll<HTMLElement>('.thread')) {
      const active = button.dataset.thread === current?.id
      if (active) button.closest('.thread-row')!.classList.remove('unread')
      if (button.getAttribute('aria-current') !== String(active)) button.setAttribute('aria-current', String(active))
    }
    pin.querySelector('span')!.textContent = desktopPins.has(current?.id ?? '') ? t('已在 Codex Desktop 置顶') :
      savedIds(pinKey).has(current?.id ?? '') ? t('取消置顶') : t('置顶会话')
  }

  function render(catalog: Catalog, current?: View, passive = false) {
    workspaces = catalog.workspaces ?? []
    selected = current
    const finished = savedIds(finishedKey)
    let changed = false
    for (const thread of catalog.threads) {
      const state = threadStatus(thread)
      if (!initialized && !activeStates.includes(state)) {
        initialIssues.set(thread.id, { updated: thread.updated, status: thread.lastIssue })
      }
      if (activeStates.includes(state)) initialIssues.delete(thread.id)
      if (activeStates.includes(state) || observed.get(thread.id)?.updated !== thread.updated) observed.delete(thread.id)
      if (current?.id === thread.id && current.turn && !activeStates.includes(state)) {
        observed.set(thread.id, { status: current.turn.status, updated: thread.updated })
      }
      const completed = thread.finishedTurn && !finished.has(thread.finishedTurn)
      if (completed) {
        finished.add(thread.finishedTurn!)
        changed = true
      }
      if (['active', 'approval', 'waiting'].includes(state)) running.add(thread.id)
      else if (['idle', 'history'].includes(state) && (running.delete(thread.id) || completed) &&
          current?.id !== thread.id && !savedIds(unreadKey).has(thread.id)) {
        toggleSaved(unreadKey, thread.id, toast)
      }
    }
    if (catalog.sources.length) initialized = true
    if (changed) local.set(finishedKey, JSON.stringify([...finished].slice(-512)))
    const signature = JSON.stringify([catalog.sources, catalog.local, catalog.pinned, catalog.workspaces,
      catalog.threads, catalog.archived, current?.id, current?.status, current?.turn?.status])
    if (passive && (side.dragging || previousList === signature)) return
    previousList = signature
    if (!passive || !side.previewing) side.dismiss()
    desktopPins = new Set(catalog.pinned)
    const pinned = new Set([...desktopPins, ...savedIds(pinKey)])
    pin.querySelector('span')!.textContent = desktopPins.has(current?.id ?? '') ? t('已在 Codex Desktop 置顶') :
      pinned.has(current?.id ?? '') ? t('取消置顶') : t('置顶会话')
    const search = byId<HTMLInputElement>('search').value.trim().toLowerCase()
    const title = byId('list-title')
    const filtered = Boolean(filter || search)
    byId('filter-heading').hidden = !filtered
    byId('clear-filters').hidden = !filtered
    for (const id of filters) byId(id).setAttribute('aria-pressed', String(filter === id))
    const parts = document.createDocumentFragment()
    if (filtered) {
      title.textContent = search ? t('搜索结果') : byId(filter || 'past').textContent
      const archived = filter === 'archived'
      const threads = archived ? catalog.archived ?? [] : catalog.threads
      for (const thread of threads) {
        if (filter && !archived && Boolean(thread.owner || thread.status === 'active') !== (filter === 'loaded')) continue
        if (search && ![chatTitle(thread), thread.cwd, thread.project].join(' ').toLowerCase().includes(search)) continue
        parts.append(row(thread, pinned.has(thread.id)))
      }
      if (!parts.childElementCount) {
        const empty = catalog.archived ? t('暂无已归档会话') : t('正在读取归档…')
        parts.append(element('p', archived && !search ? empty : t('没有匹配的会话')))
      }
    } else if (catalog.sources.length) {
      const top = element('section', null, 'group pinned')
      const pins = side.sorted(catalog.threads.filter(thread => pinned.has(thread.id)), 'pinOrder')
      for (const thread of pins) top.append(row(thread, true, pins, true))
      if (!pins.length) top.append(element('p', t('暂无置顶会话')))
      const newPin = iconButton('edit', t('新建置顶会话'), () => create(undefined, true))
      const pinHeader = side.heading('pinned-toggle', t('置顶'), top, pinnedOpen, shown => { pinnedOpen = shown }, newPin)
      const threads = side.sorted(catalog.threads)
      const projects = element('div', null, 'project-list')
      const add = catalog.local ? iconButton('plus', t('添加项目'), () => byId('new-project').click()) : null
      const header = side.heading('projects-toggle', t('项目'), projects, projectsOpen, shown => { projectsOpen = shown }, add)
      if (side.merged) {
        for (const thread of threads) projects.append(row(thread, pinned.has(thread.id), threads))
      } else {
        const groups = new Map<string | undefined, Thread[]>()
        for (const thread of threads) {
          if (!groups.has(thread.workspace)) groups.set(thread.workspace, [])
          groups.get(thread.workspace)!.push(thread)
        }
        const projectPins = savedIds(projectPinKey)
        const visible = (catalog.workspaces ?? []).filter(group => !side.hiddenProjects.has(group.path))
        for (const placed of [true, false]) {
          const ordered = side.sorted(visible.filter(group => projectPins.has(group.path) === placed), 'projects')
          for (const group of ordered) {
            projects.append(project(group, groups.get(group.path) ?? [], pinned, placed, ordered, catalog.local))
          }
        }
      }
      if (!projects.childElementCount) projects.append(element('p', side.merged ? t('暂无会话') : t('暂无项目')))
      const rows = element('section', null, 'recent-list')
      const fillRecent = () => {
        for (const thread of threads) rows.append(row(thread, pinned.has(thread.id), threads))
        if (!threads.length) rows.append(element('p', t('暂无会话')))
      }
      if (recent) fillRecent()
      const write = iconButton('edit', t('新建会话'), () => byId('new').click())
      const toggle = side.heading('recent', t('最近'), rows, recent, shown => {
        recent = shown
        if (shown && !rows.childElementCount) fillRecent()
      }, write)
      const sections = side.sorted([
        { id: 'pinned', head: pinHeader, body: top },
        { id: 'projects', head: header, body: projects },
        { id: 'recent', head: toggle, body: rows }
      ], 'sections')
      for (const section of sections) {
        const container = element('section', null, 'tree-section')
        container.append(section.head, section.body)
        side.draggable(section.head.firstElementChild as HTMLElement, container, 'sections', section, sections)
        parts.append(container)
      }
    } else {
      title.textContent = t('项目')
      parts.append(element('p', t('请在电脑上启动 Modex 或 Codex CLI，然后刷新。')))
    }
    list.replaceChildren(parts)
  }
  return { render, selectThread, reset, pinNew, markRead, get archived() { return filter === 'archived' } }
}

export function openLibrary(view: View | undefined, review: (turnId: string, path: string) => void) {
  const dialog = byId<HTMLDialogElement>('resources')
  const filters = byId('resource-tabs')
  const list = byId('resource-list')
  const turns = view?.turns ?? []
  const assets = indexAssets(turns.flatMap(turn => turn.items)).reverse()
  const changes: { kind: 'changes', name: string, turnId: string, number: number }[] = []
  turns.forEach((turn, index) => {
    for (const file of patches(turn)) changes.push({ kind: 'changes', name: file.path, turnId: turn.id, number: index + 1 })
  })
  const all = [...assets, ...changes.reverse()]
  const types: [string, string][] = [['all', t('全部')], ['image', t('图片')], ['video', t('视频')], ['audio', t('音频')], ['file', t('文件')], ['changes', t('代码改动')]]
  type LibraryAsset = Resource | typeof changes[number]
  const groups = types.map<[string, string, LibraryAsset[]]>(([key, title]) => [key, title, key === 'all' ? all : all.filter(asset => asset.kind === key)])
    .filter(([key, , entries]) => key === 'all' || entries.length)
  function render(selected: string) {
    const options = groups.map<[string, string, number]>(([key, label, entries]) => [key, label, entries.length])
    tabs(filters, options, selected, render)
    list.replaceChildren()
    list.scrollTop = 0
    for (const asset of groups.find(([key]) => key === selected)![2]) {
      if ('turnId' in asset) {
        const row = element('button', null, 'asset')
        const name = element('span', asset.name)
        name.append(element('small', t('第 ') + asset.number + t(' 轮')))
        row.append(element('i', null, 'review'), name)
        row.onclick = () => {
          dialog.close()
          review(asset.turnId, asset.name)
        }
        list.append(row)
      } else {
        const row = assetLink(asset, asset.name, true)
        if (asset.kind === 'image') row.append(element('span', asset.name))
        list.append(row)
      }
    }
    if (!all.length) list.append(element('p', view ? t('本会话暂无资源') : t('正在重新连接…')))
  }
  byId('resource-title').textContent = t('会话资源中心')
  filters.hidden = !all.length
  render('all')
  dialog.showModal()
}

export function messageManager({ locate, compose, edit, fork, toast }: MessageOptions) {
  const dialog = byId<HTMLDialogElement>('manager')
  const matches = byId('matches')
  const find = byId<HTMLInputElement>('find')
  const favorites = byId('favorites')
  const navigation = byId('turn-rail')
  const ticks = element('div', null, 'turn-ticks')
  navigation.append(ticks)
  let activeTick: HTMLElement | undefined
  function highlight(row?: HTMLElement) {
    activeTick?.classList.remove('active')
    activeTick = row
    if (!row) return
    row.classList.add('active')
    const center = row.offsetTop + row.offsetHeight / 2 - ticks.scrollTop
    navigation.style.setProperty('--preview-y', center + 'px')
  }
  navigation.onmouseleave = () => highlight()
  navigation.addEventListener('focusout', event => {
    if (!navigation.contains(event.relatedTarget as Node | null)) highlight()
  })
  navigation.onwheel = event => {
    if (!event.deltaY || event.ctrlKey || !activeTick) return
    event.preventDefault()
    const direction = Math.sign(event.deltaY)
    const next = (direction > 0 ? activeTick.nextElementSibling : activeTick.previousElementSibling) as HTMLElement | null
    if (!next) return
    const previousTop = ticks.scrollTop
    ticks.scrollTop += direction * activeTick.offsetHeight
    if (ticks.scrollTop === previousTop) next.scrollIntoView({ block: 'nearest' })
    next.dispatchEvent(new MouseEvent('mouseenter'))
  }
  let railView: View | undefined
  let railTurns: Turn[] | undefined
  let railLength: number | undefined
  let railTail: string | undefined
  function rail(current: View | undefined, force = false) {
    const turns = current?.turns ?? []
    const last = turns.at(-1)
    const user = last?.items.find(item => item.role === 'user')
    const tail = JSON.stringify([last?.id, user?.id, user?.text?.slice(0, 200)])
    if (!force && turns === railTurns && turns.length === railLength && tail === railTail) return
    const sameThread = railView?.id === current?.id
    const previousTop = ticks.scrollTop
    const atEnd = previousTop + ticks.clientHeight >= ticks.scrollHeight - 1
    highlight()
    railView = current
    railTurns = turns
    railLength = turns.length
    railTail = tail
    ticks.replaceChildren()
    navigation.hidden = !turns.length
    if (!turns.length) return
    const key = 'modex.favorites.' + current!.id
    const saved = savedIds(key)
    for (const [index, turn] of turns.entries()) {
      const user = turn.items.find(item => item.role === 'user')
      if (!user) continue
      const id = turn.id + '/0'
      const row = element('div', null, 'turn-tick')
      const jump = element('button')
      jump.setAttribute('aria-label', (user.text || t('定位消息')).slice(0, 100))
      jump.onmousedown = event => event.preventDefault()
      jump.onclick = event => {
        if (event.detail && activeTick && activeTick !== row) (activeTick.firstElementChild as HTMLElement).click()
        else locate(turn.id, user.id)
      }
      const preview = element('div', null, 'turn-preview')
      const question = element('strong')
      const reply = element('span')
      const bookmark = iconButton('bookmark', t('收藏消息'), () => {
        toggleSaved(key, id, toast)
        mark(savedIds(key).has(id))
      })
      function mark(active: boolean) {
        row.classList.toggle('saved', active)
        bookmark.setAttribute('aria-pressed', String(active))
        bookmark.title = t(active ? '取消收藏' : '收藏消息')
        bookmark.setAttribute('aria-label', bookmark.title)
      }
      mark(saved.has(id))
      preview.append(question, bookmark, reply)
      row.append(jump, preview)
      const previewTick = () => {
        highlight(row)
        question.textContent = user.text?.slice(0, 200) || t('你')
        const answer = turns[index]?.items.findLast(item => ['agent', 'plan'].includes(item.role) && item.text)
        reply.textContent = answer?.text?.slice(0, 280) ?? ''
      }
      row.onmouseenter = previewTick
      row.addEventListener('focusin', previewTick)
      row.onmousemove = () => { if (row !== activeTick) previewTick() }
      ticks.append(row)
    }
    ticks.scrollTop = sameThread && !atEnd ? previousTop : ticks.scrollHeight
  }
  window.addEventListener('storage', event => {
    if (railView && event.key === 'modex.favorites.' + railView.id) rail(railView, true)
  })
  let onlySaved = false
  let view: View | undefined
  let storageKey = ''

  function render() {
    if (!view) return
    const currentView = view
    const saved = savedIds(storageKey)
    const term = find.value.trim().toLowerCase()
    const results = document.createDocumentFragment()
    favorites.setAttribute('aria-pressed', String(onlySaved))
    const roles: Record<string, string> = { user: t('你'), agent: 'Codex', plan: t('计划'), decision: t('已确认'), system: t('系统事件') }
    for (const [index, turn] of view.turns.entries()) {
      const messages = turn.items.filter(item => roles[item.role] && (item.text || item.images?.length || item.annotations?.length))
      for (const [order, item] of messages.entries()) {
        const legacyOrder = messages.slice(0, order).filter(entry => ['user', 'agent', 'plan'].includes(entry.role)).length
        const id = turn.id + '/' + (['decision', 'system'].includes(item.role) ? item.id : legacyOrder)
        if (onlySaved && !saved.has(id)) continue
        const notes = item.annotations?.flatMap(note => [note.annotation, note.text]) ?? []
        const decisions = item.fields?.flatMap(field => [field.question || field.header, ...(item.answers?.[field.id]?.answers ?? [])]) ?? []
        const content = [...notes, ...decisions, item.text, ...(item.images ?? []).map(asset => asset.name)].filter(Boolean).join('\n')
        const offset = content.toLowerCase().indexOf(term)
        if (offset === -1) continue
        const row = element('article', null, 'match')
        row.dataset.turn = turn.id
        row.dataset.item = item.id
        const navigation = element('button', null, 'excerpt')
        navigation.onclick = () => {
          dialog.close()
          locate(turn.id, item.id)
        }
        const snippet = element('span')
        const start = Math.max(0, offset - 36)
        if (start) snippet.append('…')
        snippet.append(content.slice(start, offset))
        if (term) snippet.append(element('mark', content.slice(offset, offset + term.length)))
        snippet.append(content.slice(offset + term.length, offset + term.length + 180))
        navigation.append(element('small', roles[item.role] + t(' · 第 ') + (index + 1) + t(' 轮')), snippet)
        const controls = element('div', null, 'match-actions')
        const star = iconButton('star', saved.has(id) ? t('取消收藏') : t('收藏消息'), () => {
          toggleSaved(storageKey, id, toast)
          rail(currentView, true)
          render()
        })
        star.setAttribute('aria-pressed', String(saved.has(id)))
        controls.append(star)
        const action = (label: string, icon: string, handler: () => unknown) => {
          const button = element('button', label)
          button.prepend(element('i', null, icon))
          button.onclick = () => {
            dialog.close()
            handler()
          }
          controls.append(button)
        }
        if (!view.archived && item.role === 'user' && turn.status !== 'inProgress') {
          const first = turn.items.find(entry => entry.role === 'user')
          if (item === first) action(t('编辑消息'), 'pencil', () => edit(turn.id, item))
          else action(t('放入草稿'), 'pencil', () => compose(item.text, item.images ?? [], item.annotations))
        }
        if (!view.archived) action(t('引用回复'), 'reply', () => compose(content.split('\n').map(line => '> ' + line).join('\n') + '\n\n'))
        if (turn.status !== 'inProgress') action(t('从此轮分支'), 'fork', () => fork(turn.id))
        row.append(navigation, controls)
        results.prepend(row)
      }
    }
    if (!results.childElementCount) results.append(element('p', term ? t('没有匹配的消息') : onlySaved ? t('暂无收藏') : t('暂无消息')))
    matches.replaceChildren(results)
  }
  const searchMessages = () => {
    matches.scrollTop = 0
    render()
  }
  find.oninput = searchMessages
  favorites.onclick = () => {
    onlySaved = !onlySaved
    searchMessages()
  }
  dialog.onclose = () => {
    // A queued close event can arrive after the next search has opened.
    if (dialog.open) return
    view = undefined
    find.value = ''
    matches.replaceChildren()
  }
  function open(current: View, turnId?: string, itemId?: string) {
    view = current
    storageKey = 'modex.favorites.' + view.id
    onlySaved = false
    find.value = ''
    render()
    dialog.showModal()
    matches.scrollTop = 0
    if (turnId) {
      const row = [...matches.querySelectorAll<HTMLElement>(':scope > article')].find(row => row.dataset.turn === turnId && row.dataset.item === String(itemId))
      if (row) {
        row.classList.add('targeted')
        row.scrollIntoView({ block: 'center' })
      }
    }
  }
  function update(current: View) {
    if (dialog.open) {
      view = current
      render()
    }
  }
  return { open, update, rail }
}
