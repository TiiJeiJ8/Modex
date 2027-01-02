import type { HostRequest, HostResults, View } from './host.js'
import type { Turn } from './types/message.js'
import type { CopyButton } from './transcript.js'

type Agent = Exclude<HostResults['agents'][number], Turn>
interface InspectorContext {
  view: View | undefined
  project?: string | undefined
  effort?: string | undefined
  online: boolean
  local?: boolean | undefined
}
interface InspectorOptions {
  loadHistory: (view: View) => Promise<boolean>
  request: HostRequest
  compose: (text: string) => void
  copyButton: CopyButton
  toast: (text: string) => void
  context: () => InspectorContext
  mobile: MediaQueryList
}

import { t, locale, chatTitle } from './i18n.js'
import { element, renderTurn } from './transcript.js'
import { turnProgress } from './progress.js'
import { terminalLog } from './terminal.js'
import { codeReview } from './review.js'
import { SYNC_INTERVAL_CHANGE, readSyncInterval } from './sync-interval.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const agentStates: Record<string, string> = {
  active: '运行中', running: '运行中', pendingInit: '正在启动', idle: '已结束', completed: '已结束',
  shutdown: '已结束', errored: '失败', failed: '失败', interrupted: '已中断', approval: '等待授权', waiting: '等待回答',
  inProgress: '运行中', notFound: '不可用', unknown: '状态未知'
}

function information({ view, project, effort, online }: InspectorContext & { view: View }) {
  const details = byId('information')
  const running = view.status === 'active'
  const last = Math.max(view.updated || 0, view.turn?.completedAt || 0, view.turn?.startedAt || 0)
  const date = new Date(last * 1000)
  const time = date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString(locale, {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }) : date.toLocaleString(locale)
  const meta = element('div', null, 'session-meta')
  const preview = running ? t('只读预览') : t('历史预览')
  const connection = !online ? t('重连中') : view.archived ? t('已归档') : view.following ? t('已连接') : preview
  meta.append(element('span', connection, 'connection'))
  if (view.model) meta.append(element('span', view.model, 'model'))
  if (effort) meta.append(element('span', effort))
  details.replaceChildren(element('h2', chatTitle(view)), meta)
  const fields = element('dl')
  function row(label: string, value?: string, style?: string) {
    const item = element('dd', value, style)
    fields.append(element('dt', label), item)
    return item
  }
  row(t('所属项目'), project || view.project || t('独立会话'))
  row(t('工作目录'), view.cwd)
  const states: Record<string, string> = { idle: t('空闲'), history: t('空闲'), active: t('运行中'), waiting: t('等待回答'), approval: t('等待授权'), conflict: t('归属冲突') }
  row(t('当前状态'), states[view.status ?? ''] ?? t('状态未知'), running ? 'state active' : 'state')
  const activity = row(t('最近活动'), last ? time : '—')
  if (last) activity.title = date.toLocaleString(locale)
  if (view.goal?.status === 'active') row(t('进行中的目标'), view.goal.objective)
  let attachments = 0
  for (const turn of view.turns) {
    for (const item of turn.items) {
      if (item.role === 'user') attachments += item.attachments ?? item.images?.length ?? 0
    }
  }
  const counts = element('div', null, 'session-counts')
  for (const [label, value] of [[t('消息轮次'), view.turns.length], [t('附件数量'), attachments]] as const) {
    const card = element('div')
    card.append(element('strong', value), element('span', label))
    counts.append(card)
  }
  details.append(fields, element('h3', t('本轮会话统计')), counts)
}

export function inspector({ loadHistory, request, compose, copyButton, toast, context, mobile }: InspectorOptions) {
  const pane = byId('inspector')
  const workspace = byId('workspace')
  const picker = byId<HTMLSelectElement>('inspect-mode')
  const wrap = byId('inspector-wrap')
  const expand = byId('expand-inspector')
  const toggle = byId('diff')
  const chatHeader = toggle.parentElement!
  const agents = byId('agents')
  const log = terminalLog(byId('terminal-log'), copyButton, agentStates)
  const shell = byId<HTMLFormElement>('shell')
  const command = byId<HTMLInputElement>('command')
  const review = codeReview(compose, close)
  let reading = false
  let selectedAgent: Agent | undefined
  let listScroll = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  let snapshot: string | undefined

  function moveToggle(open: boolean) {
    const header = open ? picker.parentElement! : chatHeader
    if (toggle.parentElement === header) return
    const focused = document.activeElement === toggle
    header.append(toggle)
    toggle.setAttribute('aria-expanded', String(open))
    if (focused) toggle.focus({ preventScroll: true })
  }

  function labelControls() {
    const wrapped = pane.classList.contains('wrapped')
    const full = workspace.classList.contains('inspect-full')
    wrap.title = wrapped ? t('关闭自动换行') : t('启用自动换行')
    wrap.setAttribute('aria-label', wrap.title)
    wrap.setAttribute('aria-pressed', String(wrapped))
    expand.title = full ? t('恢复分栏') : t('完整视图')
    expand.setAttribute('aria-label', expand.title)
    expand.setAttribute('aria-pressed', String(full))
    expand.firstElementChild!.className = full ? 'shrink' : 'expand'
  }
  const wrapKey = 'modex.inspector.wrap'
  try { pane.classList.toggle('wrapped', localStorage.getItem(wrapKey) === 'true') } catch {}
  wrap.onclick = () => {
    const wrapped = pane.classList.toggle('wrapped')
    try { localStorage.setItem(wrapKey, String(wrapped)) } catch {}
    labelControls()
  }
  function fullView(enabled: boolean) {
    workspace.classList.toggle('inspect-full', enabled && !mobile.matches)
    labelControls()
  }
  expand.onclick = () => fullView(!workspace.classList.contains('inspect-full'))
  mobile.addEventListener('change', () => fullView(false))
  window.addEventListener('modex-language', labelControls)
  labelControls()

  function close() {
    generation++
    clearTimeout(timer)
    fullView(false)
    moveToggle(false)
    pane.hidden = true
    review.clear()
    selectedAgent = undefined
    listScroll = 0
    snapshot = undefined
    command.value = ''
    log.clear()
    for (const node of [agents, byId('information')]) node.replaceChildren()
  }

  function terminal(view: View, local: boolean | undefined) {
    shell.hidden = !local || !view.following
    shell.querySelector('button')!.disabled = view.status !== 'idle' || view.turn?.status === 'inProgress'
    log.update(view.turns)
  }

  shell.onsubmit = async event => {
    event.preventDefault()
    const { view } = context()
    if (shell.hidden || !view || !command.value.trim() || shell.querySelector('button')!.disabled) return
    const text = command.value
    shell.querySelector('button')!.disabled = true
    try {
      await request('shell', { threadId: view.id, text })
      if (context().view === view && command.value === text) command.value = ''
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
      update()
    }
  }

  function statusLabel(state: string | undefined) {
    const label = t(agentStates[state ?? ''] ?? agentStates.unknown ?? '状态未知')
    const color = ['active', 'running', 'inProgress'].includes(state ?? '') ? 'positive' :
      ['failed', 'errored'].includes(state ?? '') ? 'negative' : ''
    return element('span', label, 'agent-status ' + color)
  }

  function renderAgentList(data: Agent[]) {
    const signature = locale + JSON.stringify(data)
    if (signature === snapshot) return
    const fragment = document.createDocumentFragment()
    for (const agent of data) {
      const button = element('button', null, 'agent-row')
      button.append(element('strong', agent.name), statusLabel(agent.status))
      if (agent.role && agent.role !== agent.name) button.append(element('small', agent.role))
      if (agent.preview && agent.preview !== agent.name) button.append(element('small', agent.preview, 'agent-preview'))
      button.onclick = () => showAgent(agent)
      fragment.append(button)
    }
    if (!data.length) fragment.append(element('p', t('当前会话暂无子智能体')))
    if (snapshot) listScroll = agents.scrollTop
    agents.replaceChildren(fragment)
    agents.scrollTop = listScroll
    snapshot = signature
  }

  function renderAgentTurns(turns: Turn[]) {
    if (!selectedAgent) return
    const scroll = agents.scrollTop
    const follow = agents.scrollHeight - agents.clientHeight - scroll < 28
    let header = agents.querySelector<HTMLElement>('.agent-heading')
    if (!header) {
      header = element('header', null, 'agent-heading')
      const back = element('button', null, 'icon agent-back')
      back.append(element('i', null, 'left'))
      back.onclick = () => showAgent()
      const name = element('strong', selectedAgent.name)
      name.title = selectedAgent.name
      header.append(back, name, element('span'))
      agents.replaceChildren(header)
    }
    const back = header.firstElementChild as HTMLButtonElement
    back.title = t('返回子智能体列表')
    back.setAttribute('aria-label', back.title)
    const last = turns.at(-1)
    const state = last?.status === 'inProgress' && ['approval', 'waiting'].includes(selectedAgent.status ?? '')
      ? selectedAgent.status : last?.status ?? selectedAgent.status
    const status = statusLabel(state)
    if (header.lastElementChild!.textContent !== status.textContent) header.lastElementChild!.replaceWith(status)
    if (!turns.length) {
      agents.replaceChildren(header, element('p', t('暂无对话记录')))
      return
    }
    // Keep existing sections connected during polling so selection and focus survive.
    agents.querySelector(':scope > p')?.remove()
    for (const [index, turn] of turns.entries()) {
      const previous = agents.children[index + 1] as HTMLElement | undefined
      const section = previous?.dataset.turn === turn.id ? previous : element('section')
      const progress = turn === last ? turnProgress(turn, state === 'inProgress' ? 'active' : state ?? '') : undefined
      renderTurn(section, turn, { copyButton, progress })
      if (section !== previous) agents.insertBefore(section, previous ?? null)
    }
    while (agents.childElementCount > turns.length + 1) agents.lastElementChild!.remove()
    agents.scrollTop = follow ? agents.scrollHeight : scroll
  }

  async function loadAgents() {
    if (reading || agents.hidden || pane.hidden || document.hidden) return
    const { view } = context()
    if (!view) return
    const token = generation
    reading = true
    try {
      const data = await request('agents', { threadId: view.id, agentId: selectedAgent?.id, transcriptOnly: true })
      if (token !== generation) return
      if (selectedAgent) renderAgentTurns(data.filter((item): item is Turn => 'items' in item))
      else renderAgentList(data.filter((item): item is Agent => !('items' in item)))
    } catch (error) {
      if (token !== generation) return
      snapshot = undefined
      const retry = element('button', selectedAgent ? t('返回子智能体列表') : t('重试'))
      retry.onclick = () => showAgent()
      agents.replaceChildren(element('p', error instanceof Error ? error.message : String(error)), retry)
    } finally {
      if (token === generation) reading = false
    }
  }

  window.addEventListener('modex-language', loadAgents)
  window.addEventListener(SYNC_INTERVAL_CHANGE, () => {
    if (!pane.hidden && picker.value === 'agents') scheduleAgents()
  })

  function scheduleAgents() {
    clearTimeout(timer)
    if (pane.hidden || picker.value !== 'agents') return
    timer = setTimeout(async () => {
      if (!pane.hidden && picker.value === 'agents') await loadAgents()
      if (!pane.hidden && picker.value === 'agents') scheduleAgents()
    }, readSyncInterval())
  }

  function showAgent(agent?: Agent) {
    generation++
    if (agent) listScroll = agents.scrollTop
    selectedAgent = agent
    snapshot = undefined
    reading = false
    agents.replaceChildren(element('p', t('正在读取…')))
    loadAgents()
  }

  function update() {
    if (pane.hidden) return
    const state = context()
    const { view, local } = state
    if (!view) return close()
    if (picker.value === 'information') information({ ...state, view })
    if (picker.value === 'changes') review.update(view)
    if (picker.value === 'terminal') terminal(view, local && state.online)
  }

  async function open(mode = picker.value, turnId?: string, path?: string) {
    const { view } = context()
    if (!view || !await loadHistory(view)) return
    generation++
    clearTimeout(timer)
    pane.hidden = false
    picker.value = mode
    moveToggle(true)
    for (const panel of pane.querySelectorAll<HTMLElement>(':scope > section')) panel.hidden = panel.id !== mode
    if (mode !== 'agents') agents.replaceChildren()
    if (mode === 'agents') {
      showAgent()
      scheduleAgents()
    } else if (mode === 'changes') {
      const current = context().view
      if (current) review.open(current, turnId, path)
    }
    else update()
  }
  picker.onchange = () => open()
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || pane.hidden) return
    if (document.querySelector('dialog[open], .popup[open], #tasks:not([hidden])')) return
    if (workspace.classList.contains('inspect-full')) fullView(false)
    else close()
    toggle.focus()
  })
  return { open, close, update, toggle: () => pane.hidden ? open() : close() }
}
