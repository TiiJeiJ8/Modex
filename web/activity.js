import { t, countLabel, locale } from './i18n.js'
import { diffBlock, element, messageBlock, userContent } from './transcript.js'
import { commandCode, terminalCode } from './terminal.js'
import { duration } from './progress.js'
import { animateDetails } from './disclosure.js'

const labels = { completed: '已完成', failed: '执行失败', interrupted: '已停止', inProgress: '运行中',
  declined: '已拒绝', pending: '等待授权', resolved: '已处理', active: '运行中', waiting: '等待回答',
  approval: '等待授权', conflict: '归属冲突', unknown: '状态未知' }
const sections = ['概览', '执行轨迹', '工具调用', '文件变更', '命令记录', '授权记录', '异常事件']
const changes = { add: '新增', update: '修改', delete: '删除' }

function isCommand(event) {
  return event.type === 'commandExecution' || event.kind === 'command'
}

const eventNames = {
  userMessage: '用户请求', agentMessage: '回复', plan: '执行计划', fileChange: '文件变更', webSearch: '网络搜索',
  imageView: '查看图片', imageGeneration: '生成图片', subAgentActivity: '子智能体', approval: '请求授权',
  contextCompaction: '上下文压缩', error: '执行错误', modexDecision: '决策记录', reasoning: '思考'
}

function eventLabel(event) {
  if (isCommand(event)) return t('执行命令')
  if (Object.hasOwn(eventNames, event.type)) return t(eventNames[event.type])
  if (event.tool) return [t('调用工具'), event.label].filter(Boolean).join(' · ')
  return event.customLabel ? event.label : t(event.label)
}

function eventCard(event, turn, cwd, number) {
  const card = element('details', null, 'event-card')
  if (event.tool) card.classList.add('tool')
  card.dataset.id = turn.turnId + '/' + event.id
  const head = element('summary')
  const title = t(event.issue) || eventLabel(event) || t('事件')
  const time = event.startedAtMs ?? event.completedAtMs
  const meta = [event.status && (t(labels[event.status]) ?? event.status), time && new Date(time).toLocaleTimeString(locale)]
  const heading = element('strong', title)
  if (event.status === 'inProgress') heading.classList.add('thinking')
  head.append(heading, element('small', meta.filter(Boolean).join(' · ')), element('i', null, 'chevron'))
  if (event.issue) card.classList.add('issue')
  card.append(head)
  animateDetails(card)
  function field(key, value, tag = 'p') {
    if (value == null || value === '') return
    card.append(element('small', key), element(tag, value))
  }
  card.ontoggle = () => {
    if (!card.open || card.childElementCount > 1) return
    field(t('所属轮次'), number + ' · ' + turn.turnId)
    if (event.tool) {
      field(t('工具'), eventLabel(event))
      field(t('工作目录'), event.cwd ?? cwd)
    }
    field(t('时间'), time && new Date(time).toLocaleString(locale))
    if (event.durationMs != null) field(t('耗时'), duration(event.durationMs))
    field(t('退出码'), event.exitCode)
    if (event.text && (isCommand(event) || !event.args)) {
      const content = isCommand(event) ? commandCode(event.text) :
        event.tool ? terminalCode(event.text, '') : element('p', event.text)
      card.append(element('small', t('内容')), content)
    }
    for (const question of event.fields ?? []) {
      field(question.question || question.header, event.answers?.[question.id]?.answers?.join('、') || t('已跳过提问'))
    }
    field(t('调用参数'), event.args, 'pre')
    field(t('返回结果'), event.output, 'pre')
    for (const file of event.files ?? []) {
      field(t(changes[file.kind]) || t('变更'), file.path)
      card.append(diffBlock(file))
    }
  }
  return card
}

function fileCard(file, event, turn, number, index) {
  const card = element('details', null, 'event-card')
  card.dataset.id = turn.turnId + '/' + event.id + '/' + index
  const head = element('summary')
  head.append(element('strong', file.path), element('span', '+' + file.added, 'positive'),
    element('span', '−' + file.removed, 'negative'), element('i', null, 'chevron'))
  const time = event.completedAtMs || event.startedAtMs
  const meta = [t(changes[file.kind]), number, eventLabel(event), event.id, time && new Date(time).toLocaleString(locale)]
  card.append(head, element('small', meta.filter(Boolean).join(' · ')))
  animateDetails(card)
  card.ontoggle = () => {
    if (!card.open || card.querySelector('pre')) return
    card.append(diffBlock(file))
    if (file.clipped) card.append(element('small', t('差异已截断')))
  }
  return card
}

function turnStats(turn, state, historical) {
  const stats = element('div', null, 'task-stats')
  if (historical) stats.append(element('span', t(labels[state]) ?? state))
  if (turn.durationMs != null) stats.append(element('span', t('用时 ') + duration(turn.durationMs)))
  if (turn.startedAt && state === 'active') {
    const clock = element('time')
    clock.dataset.start = turn.startedAt
    stats.append(clock)
  }
  const lines = element('span', null, 'line-counts')
  lines.append(element('span', '+' + turn.added, 'positive'), element('span', '−' + turn.removed, 'negative'))
  stats.append(element('span', t('工具调用 ') + turn.tools + t(' 次')), element('span', t('文件变更 ') + turn.fileCount), lines)
  return stats
}

function tabContent(tab, turn, number, visibleState, thread, turns, chooseTurn) {
  const body = element('div', null, 'report-events')
  const events = turn.events ?? []
  if (tab === '概览') {
    if (visibleState === 'approval') body.append(element('p', t('打开会话处理待审批操作。'), 'issue'))
    if (visibleState === 'waiting') body.append(element('p', t('打开会话回答问题后可继续执行。')))
    if (turn.request) {
      const request = userContent({ text: turn.request })
      request.classList.add('message')
      body.append(element('h3', t('当前请求')), request)
    }
    if (turn.activity && turn.activity !== turn.request) {
      const progress = messageBlock({ id: turn.turnId, role: 'agent', text: turn.activity })
      body.append(element('h3', t('最近进展')), progress)
    }
    if (events.length) body.append(element('h3', t('最近活动')))
    if (turn === turns[0] && turns.length > 1) {
      const history = element('details', null, 'turn-history')
      history.dataset.id = 'history'
      history.append(element('summary', t('此前轮次')))
      for (const entry of turns.slice(1)) {
        const row = element('button', entry.request || entry.activity || t(labels[entry.status]))
        row.onclick = () => chooseTurn(entry.turnId)
        history.append(row)
      }
      body.append(history)
    }
  }
  const recent = tab === '概览'
  const list = element('div', null, 'event-list')
  for (const event of recent ? events.slice(-4).reverse() : events) {
    if (tab === '文件变更') {
      event.files?.forEach((file, i) => list.append(fileCard(file, event, turn, number, i)))
      continue
    }
    if (tab === '工具调用' && !event.tool || tab === '命令记录' && event.type !== 'commandExecution' ||
        tab === '授权记录' && event.type !== 'approval' && !['declined', 'denied', 'rejected'].includes(event.status) ||
        tab === '异常事件' && !event.issue) continue
    list.append(eventCard(event, turn, thread.cwd, number))
  }
  if (tab === '授权记录' && visibleState === 'approval' && !list.childElementCount) {
    list.append(element('p', t('打开会话处理待审批操作。')))
  }
  if (!list.childElementCount && !recent) list.append(element('p', t('本轮暂无') + t(tab) + t('记录')))
  body.insertBefore(list, body.querySelector('.turn-history'))
  return body
}

const compactTabs = { 工具调用: '工具', 文件变更: '文件', 命令记录: '命令', 授权记录: '授权', 异常事件: '异常' }

function reportTabs(issues, activate) {
  const nav = element('nav', null, 'report-tabs')
  nav.setAttribute('aria-label', t('会话详情'))
  const more = element('details', null, 'popup report-more')
  const summary = element('summary')
  summary.append(element('span', t('更多')), element('span'), element('i', null, 'chevron'))
  const menu = element('div', null, 'menu')
  more.append(summary, menu)
  for (const tab of sections) {
    const button = element('button', t(tab))
    button.dataset.tab = tab
    if (tab === '异常事件' && issues) button.append(element('span', issues, 'issue-count'))
    nav.append(button)
    if (compactTabs[tab]) menu.append(button.cloneNode(true))
  }
  nav.append(more)
  nav.onclick = event => {
    const button = event.target.closest('button')
    if (!button) return
    if (more.open) {
      more.open = false
      summary.focus({ preventScroll: true })
    }
    activate(button.dataset.tab)
  }
  nav.onkeydown = event => {
    if (event.key !== 'Escape' || !more.open) return
    event.stopPropagation()
    more.open = false
    summary.focus({ preventScroll: true })
  }
  return nav
}

export function taskReport(detail, thread, state, request, toast, { lastReport, showIssues, history }) {
  const previous = lastReport?.root
  const same = previous?.dataset.thread === thread.id
  const report = same ? previous : element('div', null, 'task-report')
  const pages = same && lastReport.pages.latest === detail.turnId && lastReport.pages.firstCursor === detail.nextCursor
    ? lastReport.pages : { latest: detail.turnId, firstCursor: detail.nextCursor, cursor: detail.nextCursor, older: [] }
  const turns = [detail, ...detail.recent, ...pages.older]
  const readings = same ? lastReport.save() : new Map()
  const selected = report.dataset.turn || ''
  if (selected && !turns.some(turn => turn.turnId === selected)) pages.jump = lastReport.selectedTurn
  report.dataset.thread = thread.id
  const initialTab = report.dataset.tab || (showIssues ? '异常事件' : '概览')
  let turn, nav, controls, number, visibleState, positions
  const views = new Map()

  // Only reading positions and expanded event IDs survive a turn change or refresh.
  function save() {
    if (report.clientHeight) positions.get(report.dataset.tab).scroll = report.scrollTop
    for (const [tab, body] of views) {
      const open = body.querySelectorAll('details[data-id][open]')
      positions.get(tab).expanded = new Set([...open].map(node => node.dataset.id))
    }
    views.clear()
    return readings
  }

  const jump = element('select')
  jump.setAttribute('aria-label', t('跳转到异常轮次'))
  let issueCount = -1
  const options = new Set()
  function setHistory(value, additions) {
    if (history === value && issueCount === (value?.count ?? 0)) return
    if (report.dataset.tab !== '异常事件') {
      history = value
      issueCount = -1
      return
    }
    if (history !== value || !additions) {
      options.clear()
      jump.replaceChildren(new Option('', ''))
      additions = value?.entries.values() ?? []
    }
    history = value
    issueCount = history?.count ?? 0
    jump.hidden = !issueCount
    jump.options[0].text = t('历史异常 · ') + countLabel(issueCount, ' 个事件')
    for (const entry of additions) {
      if (!value.entries.has(entry.turnId) || options.has(entry.turnId)) continue
      options.add(entry.turnId)
      const date = entry.startedAt && new Date(entry.startedAt * 1000).toLocaleString(locale)
      jump.add(new Option((date || entry.turnId) + ' · ' + countLabel(entry.count, ' 个异常'), entry.turnId))
    }
  }
  jump.onchange = async () => {
    const entry = history?.entries.get(jump.value)
    if (!entry) return
    const current = controls
    jump.disabled = true
    try {
      if (!turns.some(turn => turn.turnId === entry.turnId)) {
        const [page] = await request('board', { ids: [thread.id], detailed: true, cursor: entry.cursor })
        if (!current.isConnected || jump.hidden) return
        const target = page && [page, ...page.recent].find(turn => turn.turnId === entry.turnId)
        if (!target) throw new Error(t('轮次已更新，请刷新看板。'))
        pages.jump = target
      }
      chooseTurn(entry.turnId)
    } catch (error) { toast(error.message) }
    finally { jump.disabled = false; jump.selectedIndex = 0 }
  }

  async function loadOlder(pick) {
    pick.disabled = true
    try {
      const [page] = await request('board', { ids: [thread.id], detailed: true, cursor: pages.cursor })
      if (!pick.isConnected) return
      pages.cursor = page?.nextCursor === pages.cursor ? undefined : page?.nextCursor
      if (page) {
        const added = [page, ...page.recent].filter(entry => !turns.some(turn => turn.turnId === entry.turnId))
        turns.push(...added)
        pages.older.push(...added)
        if (added.some(entry => entry.turnId === pages.jump?.turnId)) pages.jump = undefined
      }
      chooseTurn(page?.turnId ?? report.dataset.turn)
    } catch (error) { toast(error.message) }
    finally { pick.disabled = false }
  }

  function chooseTurn(id) {
    if (turn) save()
    const choices = pages.jump ? [...turns, pages.jump] : turns
    const index = Math.max(0, choices.findIndex(entry => entry.turnId === id))
    turn = choices[index]
    report.dataset.turn = index ? turn.turnId : ''
    positions = readings.get(turn.turnId) ?? new Map()
    readings.set(turn.turnId, positions)
    visibleState = index ? turn.status : state
    const round = i => i === turns.length ? t('历史轮次') : i ? t('此前第 ') + i + t(' 轮') : t('最近一轮')
    number = round(index)
    const pick = element('select')
    pick.setAttribute('aria-label', t('查看轮次'))
    choices.forEach((entry, i) => {
      const date = entry.startedAt && new Date(entry.startedAt * 1000).toLocaleString(locale)
      pick.add(new Option([round(i), date, entry.request].filter(Boolean).join(' · '), entry.turnId))
    })
    if (pages.cursor) pick.add(new Option(t('更早轮次')))
    pick.selectedIndex = index
    pick.onchange = () => {
      if (pick.selectedIndex < choices.length) chooseTurn(pick.value)
      else {
        pick.selectedIndex = index
        loadOlder(pick)
      }
    }
    const time = turn.startedAt && new Date(turn.startedAt * 1000).toLocaleTimeString(locale, { hourCycle: 'h23' })
    const picker = element('label', null, 'turn-picker')
    picker.append(element('span', [number, time].filter(Boolean).join(' · ')), element('i', null, 'chevron'), pick)
    controls = element('div', null, 'report-turns')
    controls.append(picker)
    if (turn.issues) {
      const issues = element('button', countLabel(turn.issues, ' 个异常'), 'issue')
      issues.append(element('i', null, 'right'))
      issues.onclick = () => activate('异常事件')
      controls.append(issues)
    }
    controls.append(turnStats(turn, visibleState, index > 0))
    const menuOpen = report.querySelector('.report-more[open]')
    nav = reportTabs(turn.issues, activate)
    if (menuOpen) nav.querySelector('.report-more').open = true
    report.replaceChildren(nav, controls, jump)
    activate(report.dataset.tab || initialTab)
  }

  function activate(tab) {
    const current = views.get(report.dataset.tab)
    if (current && report.dataset.tab === tab) return
    if (current) positions.get(report.dataset.tab).scroll = report.scrollTop
    report.dataset.tab = tab
    for (const button of nav.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.tab === tab))
    }
    const active = nav.querySelector('summary span:last-of-type')
    active.textContent = t(compactTabs[tab] || '更多')
    active.setAttribute('aria-label', t('更多') + ' · ' + t(tab))
    if (tab === '异常事件') setHistory(history)
    jump.hidden = tab !== '异常事件' || !issueCount
    const position = positions.get(tab) ?? { scroll: 0 }
    positions.set(tab, position)
    if (!views.has(tab)) {
      const body = tabContent(tab, turn, number, visibleState, thread, turns, chooseTurn)
      if (position.expanded?.size) {
        for (const card of body.querySelectorAll('details[data-id]')) {
          if (!position.expanded.has(card.dataset.id)) continue
          card.open = true
          card.ontoggle?.()
        }
      }
      views.set(tab, body)
    }
    current?.remove()
    report.append(views.get(tab))
    report.scrollTop = position.scroll
  }
  chooseTurn(selected)
  return { root: report, pages, setHistory, detail, locale, save, get selectedTurn() { return turn } }
}
