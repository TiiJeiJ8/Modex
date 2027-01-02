import type { BoardPage, Catalog, HostRequest, Thread } from './host.js'
import type { TaskReport } from './activity.js'
import type { History } from './issue-history.js'
import type { Toast } from './sidebar.js'
import { issueHistory, issuePrefix, saveIssues, scanPage } from './issue-history.js'
import { taskReport } from './activity.js'
import { t, countLabel, locale, formats, chatTitle } from './i18n.js'
import { local } from './storage.js'
import { element } from './transcript.js'
import { tabs } from './workspace-ui.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const activeStates = ['active', 'approval', 'waiting', 'conflict']

interface TaskDetail extends BoardPage { updated: number | undefined, history: History }
interface BoardItem { thread: Thread, detail: TaskDetail | undefined, state: string, group: string, title: string }
interface BoardRow {
  button: HTMLButtonElement
  head: HTMLElement
  title: HTMLElement
  activity: HTMLElement
  source: HTMLElement
  issues: HTMLElement
  item?: BoardItem | undefined
}
interface BoardOptions {
  request: HostRequest
  isReady: () => boolean
  jump: (id: string) => unknown
  refresh: () => unknown
  toast: Toast
}
function elapsed(seconds: number) {
  const duration = Math.max(0, Math.floor(Date.now() / 1000 - seconds))
  const minutes = Math.floor(duration / 60)
  return (minutes ? minutes + t('分') : '') + duration % 60 + t('秒')
}

const taskLabels: Record<string, string> = { waiting: '待回答', approval: '待审批', conflict: '归属冲突', active: '进行中',
  completed: '已完成', failed: '失败', interrupted: '已停止', unknown: '状态未知' }

function taskGroup(state: string) {
  if (['approval', 'waiting', 'conflict'].includes(state)) return 'pending'
  if (['active', 'completed'].includes(state)) return state
  return 'other'
}

const boardGroups: [string, string][] = [
  ['active', '活跃会话'], ['approval', '等待授权'], ['issues', '异常事件'],
  ['all', '累计会话'], ['completed', '成功完成'], ['failed', '执行失败']
]

function metric(item: BoardItem, key: string) {
  if (key === 'all') return 1
  if (key === 'issues') return (item.detail?.issues ?? 0) + (item.detail?.history.count ?? 0)
  return Number(item.state === key)
}

function taskTime(thread: Thread, detail: TaskDetail | undefined, state: string) {
  const time = element('time')
  const date = new Date(Number(detail?.completedAt || thread.updated) * 1000)
  time.title = date.toLocaleString(locale)
  if (activeStates.includes(state) && detail?.startedAt) time.dataset.start = String(detail.startedAt)
  else time.textContent = (date.toDateString() === new Date().toDateString() ? formats.time : formats.date).format(date)
  return time
}

function taskIcon(state: string) {
  const icon = ({ pending: 'question', active: 'running', completed: 'success' } as Record<string, string>)[taskGroup(state)]
  return element('i', null, icon ?? (state === 'failed' ? 'failure' : 'history'))
}

function taskSummary(thread: Thread, detail: TaskDetail | undefined): BoardItem {
  const live = thread.status === 'conflict' ? 'conflict' : detail?.state ?? thread.status
  let state = activeStates.includes(live ?? '') ? live ?? 'unknown' : detail?.status || 'unknown'
  if (state === 'inProgress') state = thread.owner || thread.status === 'active' ? 'active' : 'unknown'
  return { thread, detail, state, group: taskGroup(state), title: detail?.title || chatTitle(thread) }
}

export function taskBoard({ request, isReady, jump, refresh, toast }: BoardOptions) {
  const page = byId('tasks')
  const list = byId('task-list')
  const panel = byId('task-detail')
  const project = byId<HTMLSelectElement>('board-project')
  const search = byId<HTMLInputElement>('board-search')
  const sync = byId('board-sync')
  const empty = byId('board-empty')
  const cache = new Map<string, TaskDetail>()
  const rows = new Map<string, BoardRow>()
  const counters = new Map<string, HTMLElement>()
  let scoped: BoardItem[] = []
  let scanning = false
  let report: TaskReport | undefined
  let filter = 'all'
  let selected: string | undefined
  let catalog: Catalog | undefined
  let clock: ReturnType<typeof setInterval> | undefined
  let generation = 0
  let inspection = 0
  let reading = false
  let refreshPending = false
  let queued: Catalog | undefined
  let signature: string | undefined
  let projects: string | undefined
  let reportData: string | undefined
  let loading = false

  const metrics = byId('task-tabs')
  tabs(metrics, boardGroups.map(([key, name]) => [key, t(name), 0]), 'all', key => {
    filter = key === filter ? 'all' : key
    list.scrollTop = 0
    render()
  })
  boardGroups.forEach(([key], index) => counters.set(key, metrics.children[index]!.querySelector('small')!))

  function setText(node: Node, value: string | number) {
    if (node.textContent !== String(value)) node.textContent = String(value)
  }

  function tick() {
    for (const time of page.querySelectorAll<HTMLTimeElement>('time[data-start]')) setText(time, elapsed(Number(time.dataset.start)))
  }

  function back() {
    if (page.classList.contains('inspecting') && !list.getClientRects().length) {
      page.classList.remove('inspecting')
      list.querySelector<HTMLElement>('[aria-current=true]')?.focus()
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
        const history = item.detail!.history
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
              const count = counters.get('issues')!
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
    boardGroups.forEach(([, name], index) => { (metrics.children[index]!.firstChild as Text).data = t(name) })
    if (page.hidden) return
    if (project.options.length) {
      project.options[0]!.text = t('全部项目')
      project.options[1]!.text = t('独立会话')
    }
    for (const row of rows.values()) row.item = undefined
    render(true)
  })

  async function inspect(item: BoardItem | undefined, force = false) {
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
    meta.append(taskIcon(state), t(taskLabels[state] ?? state), taskTime(thread, detail, state))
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
      (panel.querySelector('.report-heading button')!.firstChild as Text).data = t('打开会话')
      const previous = panel.firstElementChild!.firstElementChild!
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
        panel.lastElementChild!.replaceWith(report?.root ?? element('p', t('暂无轮次记录')))
      }
      tick()
    } catch (error) {
      if (version === inspection) {
        report = undefined
        panel.lastElementChild!.replaceWith(element('p', t('请刷新看板后重试')))
        toast(error instanceof Error ? error.message : String(error))
      }
    }
  }

  function createRow(id: string) {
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
    const row: BoardRow = { button, head, title, activity, source, issues }
    button.onclick = () => {
      list.querySelector<HTMLElement>('[aria-current=true]')?.setAttribute('aria-current', 'false')
      button.setAttribute('aria-current', 'true')
      page.classList.add('inspecting')
      inspect(row.item)
    }
    rows.set(id, row)
    return row
  }

  function showIssues(row: BoardRow) {
    const issues = row.item ? metric(row.item, 'issues') : 0
    setText(row.issues, issues ? ' · ' + countLabel(issues, ' 个异常事件') : '')
  }

  function updateRow(row: BoardRow, item: BoardItem, active: boolean) {
    const { thread, title, detail, state } = item
    const previous = row.item
    row.item = item
    if (row.button.getAttribute('aria-current') !== String(active)) row.button.setAttribute('aria-current', String(active))
    if (previous?.state !== state) row.button.firstElementChild!.replaceWith(taskIcon(state))
    if (previous?.state !== state || previous.thread.updated !== thread.updated ||
        previous.detail?.startedAt !== detail?.startedAt || previous.detail?.completedAt !== detail?.completedAt) {
      row.head.lastElementChild!.replaceWith(taskTime(thread, detail, state))
    }
    setText(row.title, title)
    setText(row.activity, detail?.activity && detail.activity !== title ? detail.activity : '')
    setText(row.source, (thread.workspace ? thread.project : t('独立会话')) + ' · ' + t(taskLabels[state] ?? state))
    showIssues(row)
  }

  function render(force = false) {
    if (!catalog) return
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
      const button = counter.parentElement!
      if (button.getAttribute('aria-pressed') !== String(key === filter)) button.setAttribute('aria-pressed', String(key === filter))
    }
    const visible = items.filter(item => metric(item, filter) > 0)
    if (filter === 'all') {
      const order = ['pending', 'active', 'completed', 'other']
      visible.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group))
    }
    const offline = !catalog.sources.length
    empty.hidden = catalog.local === undefined || (!offline && Boolean(visible.length || term || filter !== 'all'))
    list.parentElement!.hidden = !empty.hidden
    if (!empty.hidden) {
      empty.querySelector('h2')!.textContent = offline ? t('等待 Codex 连接') : t('还没有任务')
      empty.querySelector('p')!.textContent = offline
        ? t('请启动 Codex 共享服务，连接后看板会自动更新。')
        : t('在项目中发起会话，就能在这里跟进进度。')
      empty.querySelector('div')!.hidden = offline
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
      setText(list.firstChild!, waiting ? t('正在读取任务…') : t('暂无匹配的会话'))
    } else if (list.firstElementChild?.matches('p')) list.firstElementChild.remove()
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

  async function update(source: Catalog) {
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
      return refreshPending || !detail || activeStates.includes(thread.status ?? '') || activeStates.includes(detail.state ?? '') ||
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
      render(changed.has(selected ?? '') || !panel.querySelector('.task-report'))
      synced = true
    } catch (error) {
      if (version === generation) {
        sync.textContent = t('同步失败')
        toast(error instanceof Error ? error.message : String(error))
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

  function open(source: Catalog) {
    if (!page.hidden) return
    if (location.hash !== '#tasks') history.pushState(null, '', '#tasks')
    page.hidden = false
    clock = setInterval(tick, 1000)
    filter = 'all'
    update(source)
    byId('board-back').focus({ preventScroll: true })
  }
  function revealWorkspace() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const workspace = byId('workspace')
    workspace.animate([
      { opacity: 0, transform: 'translateY(8px) scale(.992)' },
      { opacity: 1, transform: 'none' }
    ], { duration: 220, easing: 'cubic-bezier(.22, 1, .36, 1)' })
  }
  function close(animate = false) {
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
    if (animate) revealWorkspace()
  }
  project.onchange = search.oninput = () => {
    list.scrollTop = 0
    render()
  }
  byId('empty-chat').onclick = () => {
    const path = project.value === 'standalone' ? catalog?.standalone : project.value
    close()
    if (path) byId<HTMLSelectElement>('project').value = path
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
