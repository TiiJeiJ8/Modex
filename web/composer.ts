import { t } from './i18n.js'
import { element } from './transcript.js'
import { referenceMarker, referenceRanges } from './prompt.js'
import type { HostParams, HostRequest, HostResults, Message, View } from './host.js'
import type { createDrafts } from './drafts.js'
import type { DraftMention } from './types/draft.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const labels = {
  plan: ['计划模式', '先制定计划，再决定如何实施', 'lightbulb'],
  goal: ['目标', '设置持续推进的目标', 'goal'],
  ask: ['提问', '通过提问卡确认选择，可配合计划和技能使用', 'ask-mode'],
  'no-ask': ['不提问', '本轮跳过交互提问，按合理假设继续', 'no-ask-mode'],
  status: ['会话信息', '查看项目、状态和会话统计', 'history'],
  model: ['模型', '切换模型与推理强度', 'sliders'],
  mcp: ['MCP', '显示 MCP 服务器状态', 'wrench'],
  fork: ['创建聊天分支', '基于此会话创建分支', 'fork'],
  init: ['初始化', '起草项目的 AGENTS.md 指令', 'file'],
  compact: ['压缩', '压缩此会话的上下文', 'layers'],
  diff: ['代码审阅', '查看本轮文件变更', 'review'],
  pin: ['置顶聊天', '切换会话置顶状态', 'pin'],
  rename: ['重命名', '更改会话名称', 'pencil'],
  archive: ['归档', '归档当前会话', 'archive'],
  new: ['新聊天', '在当前工作空间新建会话', 'edit'],
  delete: ['永久删除聊天', '确认删除会话及关联聊天', 'trash']
} as const

type CommandName = keyof typeof labels
type CommandCatalog = HostResults['commands']
type CommandCandidate = { type: 'command', name: CommandName, servers: CommandCatalog['servers'] }
type ReferenceCandidate = HostResults['complete'][number]
type Candidate = CommandCandidate | ReferenceCandidate
type SuggestionKind = HostParams['complete']['kind'] | '/'
interface SuggestionRange { start: number, end: number, kind: SuggestionKind, query: string }
type ReplacementRange = Pick<SuggestionRange, 'start' | 'end'> & { kind?: SuggestionKind }
interface RecallItem { text: string, mentions?: DraftMention[] }
interface RecallHistory { caret: number, position: number, item?: RecallItem }
interface SkillSource { text?: string | undefined, mentions?: DraftMention[] | undefined }
interface ComposerContext {
  view: View | undefined
  fields: HostParams['commands'] & { threadId?: string, cwd?: string, source?: string }
}
interface ComposerOptions {
  drafts: Pick<ReturnType<typeof createDrafts>, 'current' | 'save'>
  request: HostRequest
  toast: (text: string) => void
  context: () => ComposerContext
  run: (name: CommandName, servers: CommandCatalog['servers']) => unknown
  previousPage: (view: View) => Promise<unknown>
  onRecall: () => void
  onSkills: () => void
  updateSend: () => void
}

const modes: readonly string[] = ['plan', 'goal', 'ask', 'no-ask']
const builtins: CommandName[] = ['new', 'init', 'model', 'ask', 'no-ask']

function highlight(path: string, indices?: readonly number[] | null) {
  const span = element('span')
  const selected = new Set(indices)
  Array.from(path).forEach((char, i) => span.append(selected.has(i) ? element('mark', char) : char))
  return span
}

export function setupComposer({ drafts, request, toast, context, run, previousPage, onRecall, onSkills, updateSend }: ComposerOptions) {
  const input = byId<HTMLTextAreaElement>('draft')
  const surface = input.closest<HTMLElement>('.input-surface')!
  const mirror = byId('draft-highlight')
  const menu = byId('suggestions')
  const badge = byId('draft-mode')
  const dismiss = byId<HTMLButtonElement>('draft-task')
  const ask = byId<HTMLButtonElement>('draft-ask')
  let timer: ReturnType<typeof setTimeout> | undefined
  let serial = 0
  let index = 0
  let composing = false
  let exiting = false
  let commandCache: Promise<CommandCatalog> | undefined
  let target: string | undefined
  let history: RecallHistory | undefined
  let catalog: Set<string> | undefined
  let catalogKey: string | undefined

  function reset() {
    close()
    history = undefined
    const key = JSON.stringify(context().fields)
    if (key !== catalogKey) catalog = undefined
    catalogKey = key
    renderSkills()
    commandCache = undefined
    target = undefined
    renderMode()
  }

  function close() {
    serial++
    clearTimeout(timer)
    menu.hidden = true
    menu.replaceChildren()
    input.removeAttribute('aria-activedescendant')
  }

  function skillMarkers({ text, mentions }: SkillSource): string[] {
    if (!text?.includes('$')) return []
    const markers = new Set(mentions?.filter(ref => ref.type === 'skill').map(ref => ref.marker))
    if (!catalog && /\$[\p{L}0-9_"]/u.test(text)) {
      const { fields } = context()
      if (!fields.threadId && !(fields.cwd && fields.source)) return [...markers]
      catalogKey = JSON.stringify(fields)
      const pending = new Set<string>()
      catalog = pending
      request('skillNames', fields).then(names => {
        if (catalog !== pending) return
        for (const name of names) pending.add(referenceMarker('$', name))
        onSkills()
      }).catch(() => { if (catalog === pending) catalog = undefined })
    }
    for (const marker of catalog ?? []) {
      if (text.includes(marker)) markers.add(marker)
    }
    return [...markers]
  }

  function renderSkills() {
    const mentions = history?.item ? history.item.mentions : drafts.current?.mentions
    const skills = skillMarkers({ text: input.value, mentions })
    const threads = new Set(mentions?.filter(ref => ref.type === 'thread').map(ref => ref.marker))
    let offset = 0
    mirror.replaceChildren()
    for (const { marker, start, end } of referenceRanges(input.value, [...skills, ...threads])) {
      const thread = threads.has(marker)
      const label = element('span', null, thread ? 'thread-mention' : 'skill-mention')
      if (thread) label.dataset.start = String(start)
      const prefix = element('span', marker[0], 'skill-prefix')
      prefix.append(element('i', null, thread ? 'chat-icon' : 'wrench'))
      label.append(prefix, marker.slice(1))
      mirror.append(input.value.slice(offset, start), label)
      offset = end
    }
    mirror.hidden = !offset
    if (offset) {
      mirror.append(input.value.slice(offset) + (input.value.endsWith('\n') ? '\n' : ''))
      mirror.scrollTop = input.scrollTop
      highlightSelection()
    }
  }

  function highlightSelection() {
    if (mirror.hidden) return
    const { selectionStart, selectionEnd } = input
    const focused = document.activeElement === input
    for (const label of mirror.querySelectorAll<HTMLElement>('.thread-mention')) {
      const start = Number(label.dataset.start)
      label.classList.toggle('selected', focused && selectionStart <= start && selectionEnd > start)
    }
  }

  for (const event of ['select', 'selectionchange', 'focus', 'blur']) input.addEventListener(event, highlightSelection)
  input.addEventListener('scroll', () => { mirror.scrollTop = input.scrollTop })

  function acceptRecall() {
    if (history?.item) {
      drafts.current!.text = input.value
      drafts.current!.mentions = history.item.mentions?.slice() ?? []
    }
    history = undefined
  }

  async function recall(event: KeyboardEvent) {
    const { view } = context()
    const entry = drafts.current
    const older = event.key === 'ArrowUp'
    if (!view || !entry || input.readOnly || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ||
        input.selectionStart !== input.selectionEnd || (!older && !history?.position)) return
    const caret = input.selectionStart
    const style = getComputedStyle(input)
    const height = input.scrollHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
    if (height > parseFloat(style.lineHeight) * 1.5 && caret !== (older ? 0 : input.value.length)) return
    event.preventDefault()
    close()
    history ??= { caret, position: 0 }
    const browsing = history
    const position = browsing.position + (older ? 1 : -1)
    const messages = () => view.turns.flatMap(turn => turn.items.filter((item): item is Message & { text: string } =>
      (item.role === 'user' && item.text && item.text.length <= input.maxLength) as boolean))
    let items = messages()
    while (position > items.length && view.historyCursor) {
      try { await previousPage(view) } catch (error) { return toast(error instanceof Error ? error.message : String(error)) }
      if (history !== browsing || context().view !== view || entry !== drafts.current || input.readOnly ||
          input.selectionStart !== caret || input.selectionEnd !== caret || document.activeElement !== input) return
      items = messages()
    }
    const item = position ? items.at(-position) : entry
    if (!item) return
    browsing.position = position
    browsing.item = item
    if (!position) history = undefined
    input.value = item.text
    const cursor = position ? item.text.length : browsing.caret
    input.setSelectionRange(cursor, cursor)
    onRecall()
  }

  function mode() {
    const entry = drafts.current
    const { view } = context()
    if (view?.goal?.status === 'active') return 'active'
    return entry?.mode ?? view?.mode
  }

  function renderMode() {
    const { view } = context()
    const value = mode()
    dismiss.hidden = !['plan', 'goal', 'active'].includes(value!)
    const policy = drafts.current?.ask
    ask.hidden = policy == null
    badge.hidden = dismiss.hidden && ask.hidden
    if (badge.hidden) return
    const title = value === 'plan' ? t('计划') : t('目标')
    dismiss.querySelector('i')!.className = value === 'plan' ? 'lightbulb' : 'goal'
    dismiss.querySelector('span')!.textContent = title
    dismiss.title = value === 'active' ? t('暂停并退出目标模式') + ' · ' + view!.goal!.objective : t('退出当前模式') + ' · ' + title
    dismiss.setAttribute('aria-label', dismiss.title)
    const [label, , icon] = labels[policy ? 'ask' : 'no-ask']
    ask.querySelector('i')!.className = icon
    ask.querySelector('span')!.textContent = t(label)
    ask.title = t(policy ? '退出提问模式' : '退出不提问模式')
    ask.setAttribute('aria-label', ask.title)
    dismiss.disabled = ask.disabled = input.readOnly || exiting
  }

  ask.onclick = () => {
    drafts.current!.ask = undefined
    drafts.save()
    renderMode()
    updateSend()
    input.focus()
  }

  dismiss.onclick = async () => {
    const { view } = context()
    const entry = drafts.current!
    const value = mode()
    exiting = true
    renderMode()
    try {
      if (value === 'active') view!.goal = await request('pauseGoal', { threadId: view!.id })
      const exitPlan = value === 'plan' && view?.mode === 'plan'
      if (exitPlan) await request('exitPlan', { threadId: view.id })
      entry.mode = exitPlan ? 'default' : undefined
      drafts.save(entry)
      if (entry === drafts.current) input.focus()
    } catch (error) { toast(error instanceof Error ? error.message : String(error)) }
    finally { exiting = false; renderMode() }
  }

  function selectModes(names: readonly CommandName[]) {
    const entry = drafts.current!
    if (names.includes('goal')) {
      entry.mode = 'goal'
      entry.ask = undefined
    } else {
      if (entry.mode === 'goal') entry.mode = undefined
      if (names.includes('plan')) entry.mode = 'plan'
      if (names.includes('ask')) entry.ask = true
      if (names.includes('no-ask')) entry.ask = false
    }
    drafts.save()
    renderMode()
    updateSend()
  }

  function token(): SuggestionRange | undefined {
    if (input.readOnly || input.selectionStart !== input.selectionEnd) return
    const end = input.selectionStart
    const before = input.value.slice(0, end)
    const match = /(?:^|[\s，。！？、；：（【“‘(])([@$])([^\s@$]*)$/u.exec(before) ?? /^\s*(\/)([^\s/]*)$/u.exec(before)
    if (!match || match[2]!.length > 200) return
    return { start: end - match[2]!.length - 1, end, kind: match[1] as SuggestionKind, query: match[2]! }
  }

  function commandItems({ names, servers }: CommandCatalog): CommandCandidate[] {
    const { view } = context()
    return names.filter((name): name is CommandName => Boolean(labels[name as CommandName] && (name !== 'model' || !byId('tuning').hidden) &&
      (!modes.includes(name) || mode() !== 'active') &&
      (!['plan', 'goal'].includes(name) || !view || view.status === 'idle')))
      .map(name => ({ name, type: 'command', servers }))
  }

  async function available() {
    const { fields, view } = context()
    const key = JSON.stringify([fields, view?.status, view?.turn?.id, view?.goal?.status])
    if (key !== target) {
      target = key
      commandCache = request('commands', fields).catch(error => {
        if (target === key) target = undefined
        throw error
      })
    }
    return commandItems((await commandCache)!)
  }

  function change(start: number, end: number, value: string) {
    if (input.value.length + value.length - (end - start) > input.maxLength) {
      toast(t('消息已达到长度上限。'))
      return false
    }
    input.focus({ preventScroll: true })
    input.setRangeText(value, start, end, 'end')
    input.oninput!.call(input, new Event('input'))
    close()
    return true
  }

  function choose(item: Candidate, range: ReplacementRange) {
    const { name, type } = item
    const entry = drafts.current!
    if (type === 'command') {
      const init = name === 'init' ? t('请检查当前项目，创建或更新 AGENTS.md，写明项目结构、常用命令和协作规范。') : ''
      if (!change(range.start, range.end, init)) return
      if (modes.includes(name)) selectModes([name])
      else if (name !== 'init') run(name, item.servers)
      return
    }
    const value = type === 'file' ? item.path : name
    const marker = referenceMarker(range.kind!, value)
    if (!change(range.start, range.end, marker + ' ')) return
    entry.mentions ??= []
    if (!entry.mentions.some(ref => ref.type === type && ref.name === value)) {
      entry.mentions.push({ type, name: value, marker })
    }
    drafts.save()
    renderSkills()
  }

  function select(next: number) {
    const options = menu.querySelectorAll('button')
    if (!options.length) return
    index = (next + options.length) % options.length
    options.forEach((option, i) => option.setAttribute('aria-selected', String(i === index)))
    input.setAttribute('aria-activedescendant', options[index]!.id)
    options[index]!.scrollIntoView({ block: 'nearest' })
  }

  function show(items: Candidate[], range: SuggestionRange, selected = 0) {
    if (!items.length) return close()
    menu.replaceChildren()
    items.forEach((item, i) => {
      const button = element('button')
      button.type = 'button'
      button.id = 'suggestion-' + i
      button.setAttribute('role', 'option')
      button.tabIndex = -1
      if (item.type === 'command') {
        const [title, description, icon] = labels[item.name]
        button.append(element('i', null, icon), element('strong', t(title)), element('span', t(description)), element('kbd', '/' + item.name))
      } else if (item.type === 'file') {
        button.append(element('i', null, 'file'), highlight(item.path, item.indices))
      } else {
        button.append(element('i', null, 'wrench'), element('strong', '$' + item.name), element('span', item.description))
      }
      button.onpointerenter = event => { if (event.pointerType === 'mouse') select(i) }
      button.onmousedown = event => event.preventDefault()
      button.onclick = () => choose(item, range)
      menu.append(button)
    })
    menu.hidden = false
    fitMenu()
    select(selected)
  }

  function fitMenu() {
    if (menu.hidden) return
    const zoom = Number(document.documentElement.style.zoom) || 1
    const bounds = surface.getBoundingClientRect()
    const top = (bounds.top - (window.visualViewport?.offsetTop ?? 0)) / zoom
    const offset = top < 110 ? (input.getBoundingClientRect().top - bounds.top) / zoom : 0
    menu.style.bottom = 'calc(100% + ' + (7 - offset) + 'px)'
    menu.style.maxHeight = Math.max(42, Math.min(360, top + offset - 14)) + 'px'
  }

  function suggest() {
    close()
    const range = token()
    if (!range || composing || !drafts.current) return
    const generation = serial
    timer = setTimeout(async () => {
      try {
        if (range.kind === '/') {
          const term = range.query.toLowerCase()
          const matches = (item: CommandCandidate) => item.name.includes(term) || t(labels[item.name][0]).includes(term)
          // Built-ins are usable while the host checks modes, goals and MCP servers.
          const initial = commandItems({ names: builtins }).filter(matches)
          if (initial.length) show(initial, range)
          const items = (await available()).filter(matches)
          if (generation !== serial || input.selectionStart !== range.end) return
          items.sort((a, b) => Number(b.name === term) - Number(a.name === term))
          const selected = items.findIndex(item => item.name === initial[index]?.name)
          return show(items, range, Math.max(0, selected))
        }
        const items = await request('complete', { ...context().fields, kind: range.kind, query: range.query })
        if (generation === serial && input.selectionStart === range.end) show(items, range)
      } catch (error) { if (generation === serial) toast(error instanceof Error ? error.message : String(error)) }
    }, range.kind === '/' ? 0 : 130)
  }

  input.addEventListener('compositionstart', () => { composing = true; close() })
  input.addEventListener('compositionend', () => { composing = false; suggest() })
  input.addEventListener('click', suggest)
  input.addEventListener('input', () => {
    acceptRecall()
    const entry = drafts.current
    if (entry?.mentions) entry.mentions = entry.mentions.filter(item => input.value.includes(item.marker))
    suggest()
  })
  input.addEventListener('keydown', event => {
    if (event.isComposing || composing || event.keyCode === 229 || event.defaultPrevented) return
    if (menu.hidden) {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') recall(event)
      return
    }
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return close()
    if (event.shiftKey || !['Escape', 'ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') close()
    else if (event.key.startsWith('Arrow')) select(index + (event.key === 'ArrowDown' ? 1 : -1))
    else (menu.children[index] as HTMLButtonElement | undefined)?.click()
  })
  document.addEventListener('pointerdown', event => {
    if (event.target !== input && !menu.contains(event.target as Node | null)) close()
  })
  new ResizeObserver(fitMenu).observe(surface)
  window.visualViewport?.addEventListener('resize', () => requestAnimationFrame(fitMenu))
  window.addEventListener('resize', () => requestAnimationFrame(fitMenu))

  async function intercept() {
    if (exiting) return true
    const match = /^\s*\/([a-z-]+)(?:\s+|$)/i.exec(input.value)
    if (!match || !Object.hasOwn(labels, match[1]!.toLowerCase())) return false
    const text = input.value
    const entry = drafts.current!
    const names: CommandName[] = [match[1]!.toLowerCase() as CommandName]
    let end = match[0].length
    if (modes.includes(names[0]!)) {
      for (;;) {
        const next = /^\/(plan|goal|ask|no-ask)(?:\s+|$)/i.exec(text.slice(end))
        if (!next) break
        const name = next[1]!.toLowerCase() as CommandName
        if (name === 'goal' || names.includes('goal')) {
          toast(t('请单独使用目标模式。'))
          return true
        }
        if (name !== 'plan' && names.some(value => value !== 'plan' && value !== name)) {
          toast(t('请选择一种提问方式。'))
          return true
        }
        if (!names.includes(name)) names.push(name)
        end += next[0].length
      }
    }
    const commands = await available()
    if (entry !== drafts.current || input.value !== text) return true
    const items = names.map(name => commands.find(command => command.name === name))
    if (items.some(item => !item)) {
      toast(t('当前会话暂不支持该命令。'))
      return true
    }
    if (!modes.includes(names[0]!)) {
      choose(items[0]!, { start: 0, end })
      return true
    }
    change(0, end, '')
    selectModes(names)
    return !input.value.trim() && !entry.ask
  }

  return { close, reset, renderMode, renderSkills, skillMarkers, acceptRecall, intercept, get composing() { return composing } }
}
