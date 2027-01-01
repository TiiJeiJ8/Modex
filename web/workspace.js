import { t, countLabel, locale, formats, chatTitle } from './i18n.js'
import { copyText } from './compat.js'
import { local, prefix, readRecord } from './storage.js'
import { sidebar } from './sidebar.js'
import { disclose } from './disclosure.js'
import { assetLink, element, indexAssets } from './transcript.js'
import { taskReport } from './activity.js'
import { patches } from './review.js'

const byId = id => document.getElementById(id)
const pinKey = 'modex.pinned'
const unreadKey = 'modex.unread'
const finishedKey = 'modex.finishedTurns'
const projectPinKey = 'modex.pinnedProjects'
const assignmentKey = 'modex.threadProjects'
const aliasPrefix = 'modex.projectName.'

function assignments() {
  try { return new Map(JSON.parse(localStorage.getItem(assignmentKey))) }
  catch { return new Map() }
}

export function applyProjectNames(catalog) {
  const assigned = assignments()
  const names = new Map()
  for (const group of catalog.workspaces ?? []) {
    group.originalName ??= group.name
    group.name = local.get(aliasPrefix + group.path) || group.originalName
    names.set(group.path, group.name)
  }
  for (const thread of [...catalog.threads, ...(catalog.archived ?? [])]) {
    thread.originalWorkspace ??= thread.workspace ?? ''
    const path = assigned.get(thread.id)
    thread.workspace = path === '' || names.has(path) ? path : thread.originalWorkspace
    thread.project = names.get(thread.workspace) ?? t('单独会话')
  }
}

const activeStates = ['active', 'approval', 'waiting', 'conflict']

function savedIds(key) {
  try {
    const stored = JSON.parse(localStorage.getItem(key))
    if (Array.isArray(stored)) return new Set(stored.filter(id => typeof id === 'string'))
  } catch {}
  return new Set()
}

function toggleSaved(key, id, toast) {
  const ids = savedIds(key)
  if (!ids.delete(id)) ids.add(id)
  try {
    localStorage.setItem(key, JSON.stringify([...ids]))
  } catch {
    toast(t('设备存储空间不足，保存失败。'))
  }
}

function iconButton(icon, label, click) {
  const button = element('button', null, 'icon')
  button.append(element('i', null, icon))
  button.title = label
  button.setAttribute('aria-label', label)
  button.onclick = click
  return button
}

function tabs(container, options, selected, choose) {
  const scroll = container.scrollLeft
  container.replaceChildren(...options.map(([key, title, count]) => {
    const button = element('button', title)
    button.append(element('small', count))
    button.setAttribute('aria-pressed', String(selected === key))
    button.onclick = () => choose(key)
    return button
  }))
  container.scrollLeft = scroll
}

function contextMenu(row, button, open) {
  let press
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
    if (suppressClick && event.pointerType !== 'mouse') return
    open(event.clientX || event.clientY ? { left: event.clientX, bottom: event.clientY } : undefined)
  }
}

export function projectTree({ request, open, create, redraw, labels, toast, archive, archiveProject, refresh, rename, remove, forkThread }) {
  const expanded = new Set()
  const pageSize = 5
  const limits = new Map()
  const list = byId('threads')
  const pin = byId('pin-thread')
  let filter = ''
  let selected
  const side = sidebar({ request, redraw, toast, iconButton, expanded })
  let projectsOpen = true
  let pinnedOpen = true
  let recent = false
  let desktopPins = new Set()
  let previousList
  const running = new Set()
  const observed = new Map()
  const initialIssues = new Map()
  let initialized = false
  let workspaces = []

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

  function togglePin(id) {
    if (desktopPins.has(id)) return toast(t('此会话由 Codex Desktop 置顶，请在桌面端取消。'))
    toggleSaved(pinKey, id, toast)
    redraw()
  }
  function pinNew(id) {
    pinnedOpen = true
    if (!desktopPins.has(id) && !savedIds(pinKey).has(id)) toggleSaved(pinKey, id, toast)
  }

  function moveThread(thread, workspace) {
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
    byId('info').open = false
    if (selected) togglePin(selected.id)
  }
  window.addEventListener('storage', event => {
    if ([pinKey, projectPinKey, assignmentKey, unreadKey].includes(event.key) || event.key?.startsWith(aliasPrefix)) redraw()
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
    byId('search').value = ''
    redraw()
  }

  function markRead(id) {
    if (savedIds(unreadKey).has(id)) toggleSaved(unreadKey, id, toast)
  }

  function threadStatus(thread) {
    return selected?.id === thread.id ? selected.status : thread.status
  }

  function threadIssue(thread) {
    if (activeStates.includes(threadStatus(thread))) return
    const status = observed.get(thread.id)?.status ?? thread.lastIssue
    const baseline = initialIssues.get(thread.id)
    if (baseline && baseline.updated === thread.updated && (!baseline.status || baseline.status === status)) return
    if (status === 'failed') return 'failure'
    if (status === 'interrupted') return 'warning'
  }

  function statusDot(state) {
    const dot = element('span', null, 'dot')
    dot.dataset.status = state
    return dot
  }

  function row(thread, pinned, siblings, inPinned = false) {
    const line = element('div', null, 'thread-row')
    const button = element('button', null, 'thread')
    button.dataset.thread = thread.id
    const current = selected?.id === thread.id
    const archived = filter === 'archived'
    const state = archived ? 'archived' : threadStatus(thread)
    button.setAttribute('aria-current', String(current))
    const issue = threadIssue(thread)
    const status = issue ? t(issue === 'failure' ? '执行失败' : '已停止') : t(labels[state])
    const description = [chatTitle(thread), thread.project, status, new Date(thread.updated * 1000).toLocaleString(locale)].join(' · ')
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
    const copy = (label, value) => ({ label, async run() {
      try {
        await copyText(value)
        toast(t('已复制') + label, 'success')
      } catch { toast(t('无法访问剪贴板。')) }
    } })
    contextMenu(line, button, point => {
      const locked = activeStates.includes(state)
      const menu = [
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
      side.openMenu(button, archived ? [menu[2], { label: t('取消归档'), icon: 'restore', run: () => archive(thread.id, true) }] : menu, point)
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

  function editProject({ path, name, originalName }) {
    side.dismiss()
    const dialog = byId('edit-project')
    const input = byId('project-alias')
    byId('project-location').textContent = path
    input.value = name
    input.placeholder = originalName
    byId('edit-project-form').onsubmit = event => {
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

  function project(workspace, threads, pinned, pinnedProject, siblings, local) {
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
        children.lastElementChild.focus({ preventScroll: true })
      }
      children.append(toggle)
    }
    if (isOpen) populate()
    children.hidden = !isOpen
    folder.onclick = () => {
      if (!expanded.delete(path)) expanded.add(path)
      const show = expanded.has(path)
      folder.setAttribute('aria-expanded', String(show))
      folder.firstChild.className = show ? 'folder-open' : 'folder'
      if (show && !children.childElementCount) populate()
      disclose([children], show)
    }
    async function openFolder() {
      try { await request('openProject', { path }) }
      catch (error) { toast(error.message) }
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

  function selectThread(current) {
    selected = current
    for (const button of list.querySelectorAll('.thread')) {
      const active = button.dataset.thread === current?.id
      if (active) button.closest('.thread-row').classList.remove('unread')
      if (button.getAttribute('aria-current') !== String(active)) button.setAttribute('aria-current', String(active))
    }
    pin.querySelector('span').textContent = desktopPins.has(current?.id) ? t('已在 Codex Desktop 置顶') :
      savedIds(pinKey).has(current?.id) ? t('取消置顶') : t('置顶会话')
  }

  function render(catalog, current, passive) {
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
        finished.add(thread.finishedTurn)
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
    pin.querySelector('span').textContent = desktopPins.has(current?.id) ? t('已在 Codex Desktop 置顶') :
      pinned.has(current?.id) ? t('取消置顶') : t('置顶会话')
    const search = byId('search').value.trim().toLowerCase()
    const title = byId('list-title')
    const filtered = Boolean(filter || search)
    byId('filter-heading').hidden = !filtered
    byId('clear-filters').hidden = !filtered
    for (const id of filters) byId(id).setAttribute('aria-pressed', String(filter === id))
    const parts = document.createDocumentFragment()
    if (filtered) {
      title.textContent = search ? t('搜索结果') : byId(filter).textContent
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
        const groups = new Map()
        for (const thread of threads) {
          if (!groups.has(thread.workspace)) groups.set(thread.workspace, [])
          groups.get(thread.workspace).push(thread)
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
        side.draggable(section.head.firstChild, container, 'sections', section, sections)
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

function elapsed(seconds) {
  const duration = Math.max(0, Math.floor(Date.now() / 1000 - seconds))
  const minutes = Math.floor(duration / 60)
  return (minutes ? minutes + t('分') : '') + duration % 60 + t('秒')
}

const taskLabels = { waiting: '待回答', approval: '待审批', conflict: '归属冲突', active: '进行中',
  completed: '已完成', failed: '失败', interrupted: '已停止', unknown: '状态未知' }

function taskGroup(state) {
  if (['approval', 'waiting', 'conflict'].includes(state)) return 'pending'
  if (['active', 'completed'].includes(state)) return state
  return 'other'
}

const boardGroups = [
  ['active', '活跃会话'], ['approval', '等待授权'], ['issues', '异常事件'],
  ['all', '累计会话'], ['completed', '成功完成'], ['failed', '执行失败']
]

function metric(item, key) {
  if (key === 'all') return 1
  if (key === 'issues') return (item.detail?.issues ?? 0) + (item.detail?.history.count ?? 0)
  return Number(item.state === key)
}

// The desktop panel gets a new device ID on launch. Remote indexes follow
// the paired device's draft lifetime and are cleared on unpairing.
function issuePrefix(desktop) {
  return desktop ? 'modex.issues.v1.' : prefix + 'issues.v1.'
}

function saveIssues(history) {
  if (!history.latest) return
  const record = JSON.stringify({ head: history.head, latest: history.latest, entries: [...history.entries.values()] })
  local.set(history.key, record.length <= 64000 ? record : null)
}

function savedIssues(key) {
  const saved = readRecord(key)
  if (typeof saved?.latest !== 'string' || typeof saved.head !== 'string' || !Array.isArray(saved.entries)) return
  if (saved.entries.every(entry => typeof entry?.turnId === 'string' && Number.isSafeInteger(entry.count) &&
      entry.count > 0 && (entry.cursor == null || typeof entry.cursor === 'string'))) return saved
}

function addIssues(history, entries, cursor) {
  for (const entry of entries ?? []) {
    if (!entry.count || entry.turnId === history.latest || history.entries.has(entry.turnId)) continue
    history.entries.set(entry.turnId, cursor ? { ...entry, cursor } : entry)
    history.count += entry.count
  }
}

function issueHistory(detail, previous, key) {
  const head = JSON.stringify([detail.turnId, detail.nextCursor, detail.issueTurns])
  if (previous?.head === head) {
    previous.failed = false
    return previous
  }
  const history = { key, head, latest: detail.turnId, next: detail.nextCursor,
    entries: new Map(), visited: new Set(), count: 0 }
  addIssues(history, detail.issueTurns)
  if (!history.next) {
    local.set(key)
    return history
  }
  // Incomplete scans may still have a completed baseline from an earlier visit.
  const saved = previous?.next ? previous.saved : previous ?? savedIssues(key)
  if (saved?.head === head) {
    addIssues(history, saved.entries.values())
    history.next = null
  } else if (saved?.latest && saved.latest !== detail.turnId) {
    history.saved = saved
  }
  return history
}

function scanPage(history, result, cursor) {
  history.visited.add(cursor)
  history.next = result.nextCursor
  const turns = result.issueTurns ?? []
  addIssues(history, turns, cursor)
  // A page may straddle the previous head. Prefer fresh counts (including zero)
  // for every overlapping turn and retain the older jump cursors.
  const saved = history.saved
  if (history.next && saved && turns.some(turn => turn.turnId === saved.latest)) {
    const seen = new Set(turns.map(turn => turn.turnId))
    const older = Array.from(saved.entries.values()).filter(entry => !seen.has(entry.turnId))
    addIssues(history, older)
    history.next = null
  }
  if (!history.next) history.saved = undefined
}

function taskTime(thread, detail, state) {
  const time = element('time')
  const date = new Date((detail?.completedAt || thread.updated) * 1000)
  time.title = date.toLocaleString(locale)
  if (activeStates.includes(state) && detail?.startedAt) time.dataset.start = detail.startedAt
  else time.textContent = (date.toDateString() === new Date().toDateString() ? formats.time : formats.date).format(date)
  return time
}

function taskIcon(state) {
  const icon = { pending: 'question', active: 'running', completed: 'success' }[taskGroup(state)]
  return element('i', null, icon ?? (state === 'failed' ? 'failure' : 'history'))
}

function taskSummary(thread, detail) {
  const live = thread.status === 'conflict' ? 'conflict' : detail?.state ?? thread.status
  let state = activeStates.includes(live) ? live : detail?.status || 'unknown'
  if (state === 'inProgress') state = thread.owner || thread.status === 'active' ? 'active' : 'unknown'
  return { thread, detail, state, group: taskGroup(state), title: detail?.title || chatTitle(thread) }
}

export function taskBoard({ request, isReady, jump, refresh, toast }) {
  const page = byId('tasks')
  const list = byId('task-list')
  const panel = byId('task-detail')
  const project = byId('board-project')
  const search = byId('board-search')
  const sync = byId('board-sync')
  const empty = byId('board-empty')
  const cache = new Map()
  const rows = new Map()
  const counters = new Map()
  let scoped = []
  let scanning = false
  let report
  let filter = 'all'
  let selected
  let catalog
  let clock
  let generation = 0
  let inspection = 0
  let reading = false
  let refreshPending = false
  let queued
  let signature
  let projects
  let reportData
  let loading = false

  const metrics = byId('task-tabs')
  tabs(metrics, boardGroups.map(([key, name]) => [key, t(name), 0]), 'all', key => {
    filter = key === filter ? 'all' : key
    list.scrollTop = 0
    render()
  })
  boardGroups.forEach(([key], index) => counters.set(key, metrics.children[index].querySelector('small')))

  function setText(node, value) {
    if (node.textContent !== String(value)) node.textContent = value
  }

  function tick() {
    for (const time of page.querySelectorAll('time[data-start]')) setText(time, elapsed(time.dataset.start))
  }

  function back() {
    if (page.classList.contains('inspecting') && !list.getClientRects().length) {
      page.classList.remove('inspecting')
      list.querySelector('[aria-current=true]')?.focus()
    } else close()
  }

  function canScanHistory() {
    return !page.hidden && !document.hidden && isReady()
  }

  document.addEventListener('visibilitychange', scanHistory)
  async function scanHistory() {
    if (scanning || reading) return
    scanning = true
    try {
      while (!reading && catalog?.sources.length && canScanHistory()) {
        const item = scoped.find(({ thread, detail }) => detail?.history.next && !detail.history.failed &&
          cache.get(thread.id)?.history === detail.history)
        if (!item) {
          setText(sync, scoped.some(entry => !entry.detail || entry.detail.history.failed)
            ? t('部分记录读取失败，点击刷新重试') : t('更新于 ') + formats.time.format(new Date()))
          break
        }
        setText(sync, t('正在统计历史异常…'))
        const id = item.thread.id
        const history = item.detail.history
        const cursor = history.next
        try {
          const [result] = await request('board', { ids: [id], cursor })
          if (cache.get(id)?.history !== history) continue
          if (!result || cursor === result.nextCursor || history.visited.has(result.nextCursor)) throw new Error(t('轮次分页失效'))
          const before = history.count
          scanPage(history, result, cursor)
          if (!history.next) saveIssues(history)
          if (before !== history.count && !page.hidden && scoped.some(entry => entry.thread.id === id)) {
            if (filter === 'issues' && !rows.has(id)) render()
            else {
              const count = counters.get('issues')
              setText(count, Number(count.textContent) + history.count - before)
              const row = rows.get(id)
              if (row) showIssues(row)
              if (selected === id) report?.setHistory(history, history.next ? result.issueTurns : undefined)
            }
          }
        } catch {
          if (!canScanHistory()) break
          history.failed = true
        }
        await new Promise(resolve => setTimeout(resolve, 24))
      }
    } finally {
      scanning = false
    }
  }

  window.addEventListener('modex-language', () => {
    boardGroups.forEach(([, name], index) => { metrics.children[index].firstChild.data = t(name) })
    if (page.hidden) return
    if (project.options.length) {
      project.options[0].text = t('全部项目')
      project.options[1].text = t('独立会话')
    }
    for (const row of rows.values()) row.item = undefined
    render(true)
  })

  async function inspect(item, force = false) {
    if (!item) {
      selected = undefined
      report = undefined
      inspection++
      page.classList.remove('inspecting')
      panel.replaceChildren(element('p', loading ? t('正在读取任务…') : t('暂无匹配的会话')))
      return
    }
    const { thread, title, state, detail } = item
    const same = selected === thread.id
    if (same && !force) return
    selected = thread.id
    const version = ++inspection
    const name = element('div')
    const meta = element('small')
    meta.append(taskIcon(state), t(taskLabels[state]), taskTime(thread, detail, state))
    const source = [thread.workspace ? thread.project : t('独立会话'), thread.model, thread.effort].filter(Boolean)
    name.append(meta, element('h2', title), element('p', source.join(' · ')))
    if (!same) {
      const heading = element('div', null, 'report-heading')
      const enter = element('button', t('打开会话'), 'primary')
      enter.append(element('i', null, 'right'))
      enter.onclick = () => jump(thread.id)
      heading.append(name, enter)
      report = undefined
      panel.replaceChildren(heading, element('p', t('正在读取详情…')))
      panel.scrollTop = 0
    } else {
      panel.querySelector('.report-heading button').firstChild.data = t('打开会话')
      const previous = panel.firstElementChild.firstElementChild
      if (!previous.isEqualNode(name)) previous.replaceWith(name)
    }
    tick()
    try {
      const result = same && report && report.locale !== locale ? report.detail :
        (await request('board', { ids: [thread.id], detailed: true }))[0]
      if (version !== inspection) return
      const data = JSON.stringify([locale, result, state, thread.model, thread.effort])
      if (same && report && reportData === data) return
      reportData = data
      report = result ? taskReport(result, thread, state, request, toast, {
        lastReport: report, showIssues: filter === 'issues', history: cache.get(thread.id)?.history
      }) : undefined
      if (report?.root !== panel.lastElementChild) {
        panel.lastElementChild.replaceWith(report?.root ?? element('p', t('暂无轮次记录')))
      }
      tick()
    } catch (error) {
      if (version === inspection) {
        report = undefined
        panel.lastElementChild.replaceWith(element('p', t('请刷新看板后重试')))
        toast(error.message)
      }
    }
  }

  function createRow(id) {
    const button = element('button', null, 'task')
    const body = element('div')
    const head = element('div', null, 'task-head')
    const title = element('strong')
    const activity = element('p')
    const meta = element('small')
    const source = element('span')
    const issues = element('span', null, 'issue')
    head.append(title, element('time'))
    meta.append(source, issues)
    body.append(head, activity, meta)
    button.append(element('i'), body)
    const row = { button, head, title, activity, source, issues }
    button.onclick = () => {
      list.querySelector('[aria-current=true]')?.setAttribute('aria-current', 'false')
      button.setAttribute('aria-current', 'true')
      page.classList.add('inspecting')
      inspect(row.item)
    }
    rows.set(id, row)
    return row
  }

  function showIssues(row) {
    const issues = metric(row.item, 'issues')
    setText(row.issues, issues ? ' · ' + countLabel(issues, ' 个异常事件') : '')
  }

  function updateRow(row, item, active) {
    const { thread, title, detail, state } = item
    const previous = row.item
    row.item = item
    if (row.button.getAttribute('aria-current') !== String(active)) row.button.setAttribute('aria-current', String(active))
    if (previous?.state !== state) row.button.firstChild.replaceWith(taskIcon(state))
    if (previous?.state !== state || previous.thread.updated !== thread.updated ||
        previous.detail?.startedAt !== detail?.startedAt || previous.detail?.completedAt !== detail?.completedAt) {
      row.head.lastChild.replaceWith(taskTime(thread, detail, state))
    }
    setText(row.title, title)
    setText(row.activity, detail?.activity && detail.activity !== title ? detail.activity : '')
    setText(row.source, (thread.workspace ? thread.project : t('独立会话')) + ' · ' + t(taskLabels[state]))
    showIssues(row)
  }

  function render(force = false) {
    const term = search.value.trim().toLowerCase()
    const items = []
    for (const thread of catalog.threads) {
      if (project.value && (thread.workspace || 'standalone') !== project.value) continue
      const item = taskSummary(thread, cache.get(thread.id))
      if (term && ![item.title, thread.project, item.detail?.activity].join(' ').toLowerCase().includes(term)) continue
      items.push(item)
    }
    for (const [key, counter] of counters) {
      setText(counter, items.reduce((count, item) => count + metric(item, key), 0))
      const button = counter.parentNode
      if (button.getAttribute('aria-pressed') !== String(key === filter)) button.setAttribute('aria-pressed', String(key === filter))
    }
    const visible = items.filter(item => metric(item, filter) > 0)
    if (filter === 'all') {
      const order = ['pending', 'active', 'completed', 'other']
      visible.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group))
    }
    const offline = !catalog.sources.length
    empty.hidden = catalog.local === undefined || (!offline && Boolean(visible.length || term || filter !== 'all'))
    list.parentElement.hidden = !empty.hidden
    if (!empty.hidden) {
      empty.querySelector('h2').textContent = offline ? t('等待 Codex 连接') : t('还没有任务')
      empty.querySelector('p').textContent = offline
        ? t('请启动 Codex 共享服务，连接后看板会自动更新。')
        : t('在项目中发起会话，就能在这里跟进进度。')
      empty.querySelector('div').hidden = offline
    }
    const current = visible.find(item => item.thread.id === selected) ?? visible[0]
    const ids = new Set(visible.map(item => item.thread.id))
    for (const [id, row] of rows) {
      if (ids.has(id)) continue
      row.button.remove()
      rows.delete(id)
    }
    if (!visible.length) {
      const waiting = loading || !catalog.sources.length
      if (!list.firstChild) list.append(element('p'))
      setText(list.firstChild, waiting ? t('正在读取任务…') : t('暂无匹配的会话'))
    } else if (list.firstChild?.matches('p')) list.firstChild.remove()
    let position = list.firstChild
    for (const item of visible) {
      const id = item.thread.id
      const row = rows.get(id) ?? createRow(id)
      updateRow(row, item, item === current)
      if (position !== row.button) list.insertBefore(row.button, position)
      position = row.button.nextSibling
    }
    inspect(current, force)
    report?.setHistory(current?.detail?.history)
    scoped = items
    scanHistory()
    tick()
  }

  async function update(source) {
    if (page.hidden) return
    if (reading) {
      queued = source
      return
    }
    catalog = source
    if (!isReady()) {
      setText(sync, t('重连中…'))
      return
    }
    const version = ++generation
    const nextSignature = JSON.stringify([source.sources, source.local, source.workspaces, source.threads])
    const previous = project.value
    const options = [new Option(t('全部项目'), ''), new Option(t('独立会话'), 'standalone')]
    for (const group of source.workspaces ?? []) options.push(new Option(group.name, group.path))
    const groups = JSON.stringify(source.workspaces)
    if (!project.options.length || projects !== groups) {
      projects = groups
      project.replaceChildren(...options)
      if (options.some(option => option.value === previous)) project.value = previous
    }
    const indexPrefix = issuePrefix(source.local)
    if (source.sources.length && signature !== nextSignature) {
      const ids = new Set(source.threads.map(thread => thread.id))
      for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id)
      for (const key of local.keys()) {
        if (key.startsWith(indexPrefix) && !ids.has(key.slice(indexPrefix.length))) local.set(key)
      }
    }
    const missing = source.threads.filter(thread => {
      const detail = cache.get(thread.id)
      return refreshPending || !detail || activeStates.includes(thread.status) || activeStates.includes(detail.state) ||
        detail?.updated !== thread.updated || detail?.status === 'inProgress'
    })
    refreshPending = false
    if (!missing.length && signature === nextSignature) {
      scanHistory()
      return
    }
    const first = !signature
    signature = nextSignature
    const changed = new Set(missing.map(thread => thread.id))
    let synced = false
    reading = true
    loading = missing.length > 0
    if (loading && first) {
      setText(sync, t('正在同步…'))
      render()
    }
    try {
      while (missing.length) {
        const batch = missing.splice(0, 10)
        const results = await request('board', { ids: batch.map(thread => thread.id) })
        if (version !== generation) return
        for (const thread of batch) {
          const detail = results.find(item => item.id === thread.id)
          if (!detail) {
            cache.delete(thread.id)
            continue
          }
          const history = issueHistory(detail, cache.get(thread.id)?.history, indexPrefix + thread.id)
          cache.set(thread.id, { ...detail, updated: thread.updated, history })
        }
      }
      loading = false
      render(changed.has(selected) || !panel.querySelector('.task-report'))
      synced = true
    } catch (error) {
      if (version === generation) {
        sync.textContent = t('同步失败')
        toast(error.message)
      }
    } finally {
      if (version === generation) {
        reading = loading = false
        const next = queued
        queued = undefined
        if (next) update(next)
        else if (synced) scanHistory()
      }
    }
  }

  function open(source) {
    if (!page.hidden) return
    if (location.hash !== '#tasks') history.pushState(null, '', '#tasks')
    page.hidden = false
    clock = setInterval(tick, 1000)
    filter = 'all'
    update(source)
    byId('board-back').focus({ preventScroll: true })
  }
  function close() {
    if (page.hidden) return
    if (location.hash === '#tasks') history.replaceState(null, '', location.pathname + location.search)
    page.hidden = true
    page.classList.remove('inspecting', 'show-sharing')
    byId('board-sharing').setAttribute('aria-expanded', 'false')
    generation++
    inspection++
    clearInterval(clock)
    queued = signature = reportData = undefined
    selected = undefined
    report = undefined
    rows.clear()
    reading = loading = false
    refreshPending = false
    list.replaceChildren()
    panel.replaceChildren()
    search.value = ''
    project.replaceChildren()
    scoped = []
    byId('board').focus({ preventScroll: true })
  }
  project.onchange = search.oninput = () => {
    list.scrollTop = 0
    render()
  }
  byId('empty-chat').onclick = () => {
    const path = project.value === 'standalone' ? catalog?.standalone : project.value
    close()
    if (path) byId('project').value = path
    byId('new').click()
  }
  byId('board-back').onclick = back
  byId('board-refresh').onclick = () => {
    if (reading) return
    refreshPending = true
    refresh()
  }
  page.onkeydown = event => {
    if (event.key !== 'Escape' || event.isComposing) return
    if (page.classList.contains('show-sharing')) byId('host-close').click()
    else back()
  }
  window.addEventListener('hashchange', () => {
    if (location.hash === '#tasks' && !byId('workspace').hidden) refresh()
    else close()
  })
  function reset() {
    catalog = undefined
    scoped = []
    cache.clear()
    close()
    sync.textContent = ''
    for (const counter of counters.values()) setText(counter, 0)
  }
  return { open, close, update, reset }
}


export function openLibrary(view, review) {
  const dialog = byId('resources')
  const filters = byId('resource-tabs')
  const list = byId('resource-list')
  const turns = view?.turns ?? []
  const assets = indexAssets(turns.flatMap(turn => turn.items)).reverse()
  const changes = []
  turns.forEach((turn, index) => {
    for (const file of patches(turn)) changes.push({ kind: 'changes', name: file.path, turnId: turn.id, number: index + 1 })
  })
  const all = [...assets, ...changes.reverse()]
  const types = [['all', t('全部')], ['image', t('图片')], ['video', t('视频')], ['audio', t('音频')], ['file', t('文件')], ['changes', t('代码改动')]]
  const groups = types.map(([key, title]) => [key, title, key === 'all' ? all : all.filter(asset => asset.kind === key)])
    .filter(([key, , entries]) => key === 'all' || entries.length)
  function render(selected) {
    const options = groups.map(([key, label, entries]) => [key, label, entries.length])
    tabs(filters, options, selected, render)
    list.replaceChildren()
    list.scrollTop = 0
    for (const asset of groups.find(([key]) => key === selected)[2]) {
      if (asset.kind === 'changes') {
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

export function messageManager({ locate, compose, edit, fork, toast }) {
  const dialog = byId('manager')
  const matches = byId('matches')
  const find = byId('find')
  const favorites = byId('favorites')
  const navigation = byId('turn-rail')
  const ticks = element('div', null, 'turn-ticks')
  navigation.append(ticks)
  let activeTick
  function highlight(row) {
    activeTick?.classList.remove('active')
    activeTick = row
    if (!row) return
    row.classList.add('active')
    const center = row.offsetTop + row.offsetHeight / 2 - ticks.scrollTop
    navigation.style.setProperty('--preview-y', center + 'px')
  }
  navigation.onmouseleave = () => highlight()
  navigation.onfocusout = event => {
    if (!navigation.contains(event.relatedTarget)) highlight()
  }
  navigation.onwheel = event => {
    if (!event.deltaY || event.ctrlKey || !activeTick) return
    event.preventDefault()
    const direction = Math.sign(event.deltaY)
    const next = direction > 0 ? activeTick.nextElementSibling : activeTick.previousElementSibling
    if (!next) return
    const previousTop = ticks.scrollTop
    ticks.scrollTop += direction * activeTick.offsetHeight
    if (ticks.scrollTop === previousTop) next.scrollIntoView({ block: 'nearest' })
    next.onmouseenter()
  }
  let railView
  let railTurns
  let railLength
  let railTail
  function rail(current, force = false) {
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
    const key = 'modex.favorites.' + current.id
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
        if (event.detail && activeTick && activeTick !== row) activeTick.firstElementChild.click()
        else locate(turn.id, user.id)
      }
      const preview = element('div', null, 'turn-preview')
      const question = element('strong')
      const reply = element('span')
      const bookmark = iconButton('bookmark', t('收藏消息'), () => {
        toggleSaved(key, id, toast)
        mark(savedIds(key).has(id))
      })
      function mark(active) {
        row.classList.toggle('saved', active)
        bookmark.setAttribute('aria-pressed', String(active))
        bookmark.title = t(active ? '取消收藏' : '收藏消息')
        bookmark.setAttribute('aria-label', bookmark.title)
      }
      mark(saved.has(id))
      preview.append(question, bookmark, reply)
      row.append(jump, preview)
      row.onmouseenter = row.onfocusin = () => {
        highlight(row)
        question.textContent = user.text?.slice(0, 200) || t('你')
        const answer = turns[index]?.items.findLast(item => ['agent', 'plan'].includes(item.role) && item.text)
        reply.textContent = answer?.text.slice(0, 280) ?? ''
      }
      row.onmousemove = () => { if (row !== activeTick) row.onmouseenter() }
      ticks.append(row)
    }
    ticks.scrollTop = sameThread && !atEnd ? previousTop : ticks.scrollHeight
  }
  window.addEventListener('storage', event => {
    if (railView && event.key === 'modex.favorites.' + railView.id) rail(railView, true)
  })
  let onlySaved = false
  let view
  let storageKey

  function render() {
    const saved = savedIds(storageKey)
    const term = find.value.trim().toLowerCase()
    const results = document.createDocumentFragment()
    favorites.setAttribute('aria-pressed', String(onlySaved))
    const roles = { user: t('你'), agent: 'Codex', plan: t('计划'), decision: t('已确认'), system: t('系统事件') }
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
          rail(view, true)
          render()
        })
        star.setAttribute('aria-pressed', String(saved.has(id)))
        controls.append(star)
        const action = (label, icon, handler) => {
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
  find.oninput = () => {
    matches.scrollTop = 0
    render()
  }
  favorites.onclick = () => {
    onlySaved = !onlySaved
    find.oninput()
  }
  dialog.onclose = () => {
    // A queued close event can arrive after the next search has opened.
    if (dialog.open) return
    view = undefined
    find.value = ''
    matches.replaceChildren()
  }
  function open(current, turnId, itemId) {
    view = current
    storageKey = 'modex.favorites.' + view.id
    onlySaved = false
    find.value = ''
    render()
    dialog.showModal()
    matches.scrollTop = 0
    if (turnId) {
      const row = [...matches.children].find(row => row.dataset.turn === turnId && row.dataset.item === String(itemId))
      if (row) {
        row.classList.add('targeted')
        row.scrollIntoView({ block: 'center' })
      }
    }
  }
  function update(current) {
    if (dialog.open) {
      view = current
      render()
    }
  }
  return { open, update, rail }
}
