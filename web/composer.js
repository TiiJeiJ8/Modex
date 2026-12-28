import { t } from './i18n.js'
import { element } from './transcript.js'

const byId = id => document.getElementById(id)
const labels = {
  plan: ['计划模式', '先制定计划，再决定如何实施', 'activity-list'],
  goal: ['目标', '设置持续推进的目标', 'layers'],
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
}

function highlight(path, indices) {
  const span = element('span')
  const selected = new Set(indices)
  Array.from(path).forEach((char, i) => span.append(selected.has(i) ? element('mark', char) : char))
  return span
}

export function setupComposer({ drafts, request, toast, context, run }) {
  const input = byId('draft')
  const menu = byId('suggestions')
  const badge = byId('draft-mode')
  const dismiss = badge.querySelector('button')
  let timer
  let serial = 0
  let index = 0
  let composing = false
  let exiting = false
  let commandCache
  let target

  function reset() {
    close()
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

  function mode() {
    const entry = drafts.current
    const { view } = context()
    if (view?.goal?.status === 'active') return 'active'
    return entry?.mode ?? view?.mode
  }

  function renderMode() {
    const { view } = context()
    const value = mode()
    badge.hidden = !['plan', 'goal', 'active'].includes(value)
    if (badge.hidden) return
    badge.querySelector('strong').textContent = value === 'plan' ? t('PLAN · 计划') : t('GOAL · 目标')
    const sub = badge.querySelector('span')
    sub.textContent = value === 'active' ? view.goal.objective : ''
    sub.title = sub.textContent
    dismiss.title = value === 'active' ? t('暂停并退出目标模式') : t('退出当前模式')
    dismiss.disabled = input.readOnly || exiting
  }

  dismiss.onclick = async () => {
    const { view } = context()
    const entry = drafts.current
    exiting = dismiss.disabled = true
    try {
      if (mode() === 'active') view.goal = await request('pauseGoal', { threadId: view.id })
      else if (view?.mode === 'plan') await request('exitPlan', { threadId: view.id })
      entry.mode = view?.mode === 'plan' ? 'default' : undefined
      drafts.save(entry)
      if (entry === drafts.current) input.focus()
    } catch (error) { toast(error.message) }
    finally { exiting = false; renderMode() }
  }

  function token() {
    if (input.readOnly || input.selectionStart !== input.selectionEnd) return
    const end = input.selectionStart
    const before = input.value.slice(0, end)
    const match = /(?:^|[\s，。！？、；：（【“‘(])([@$])([^\s@$]*)$/u.exec(before) ?? /^\s*(\/)([^\s/]*)$/u.exec(before)
    if (!match || match[2].length > 200) return
    return { start: end - match[2].length - 1, end, kind: match[1], query: match[2] }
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
    const result = await commandCache
    return result.names.filter(name => labels[name] && (name !== 'model' || !byId('tuning').hidden) &&
      (!['plan', 'goal'].includes(name) || (!view || view.status === 'idle') && mode() !== 'active'))
      .map(name => ({ name, type: 'command', servers: result.servers }))
  }

  function change(start, end, value) {
    if (input.value.length + value.length - (end - start) > input.maxLength) {
      toast(t('消息已达到长度上限。'))
      return false
    }
    input.focus({ preventScroll: true })
    input.setRangeText(value, start, end, 'end')
    input.oninput()
    close()
    return true
  }

  function choose(item, range) {
    const { name, type } = item
    const entry = drafts.current
    if (type === 'command') {
      const init = name === 'init' ? t('请检查当前项目，创建或更新 AGENTS.md，写明项目结构、常用命令和协作规范。') : ''
      if (!change(range.start, range.end, init)) return
      if (name === 'plan' || name === 'goal') {
        entry.mode = name
        drafts.save()
        renderMode()
      } else if (name !== 'init') run(name, item.servers)
      return
    }
    const value = type === 'file' ? item.path : name
    const marker = range.kind + (/\s/.test(value) ? '"' + value + '"' : value)
    if (!change(range.start, range.end, marker + ' ')) return
    entry.mentions ??= []
    if (!entry.mentions.some(ref => ref.name === value && ref.type === type)) {
      entry.mentions.push({ type, name: value, marker })
    }
    drafts.save()
  }

  function select(next) {
    const options = menu.querySelectorAll('button')
    if (!options.length) return
    index = (next + options.length) % options.length
    options.forEach((option, i) => option.setAttribute('aria-selected', String(i === index)))
    input.setAttribute('aria-activedescendant', options[index].id)
    options[index].scrollIntoView({ block: 'nearest' })
  }

  function show(items, range) {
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
    select(0)
  }

  function fitMenu() {
    if (menu.hidden) return
    const zoom = Number(document.documentElement.style.zoom) || 1
    const surface = input.parentNode.getBoundingClientRect()
    const top = (surface.top - (window.visualViewport?.offsetTop ?? 0)) / zoom
    const offset = top < 110 ? (input.getBoundingClientRect().top - surface.top) / zoom : 0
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
        let items
        if (range.kind === '/') {
          const term = range.query.toLowerCase()
          items = (await available()).filter(item => item.name.includes(term) || t(labels[item.name][0]).includes(term))
          items.sort((a, b) => Number(b.name === term) - Number(a.name === term))
        } else items = await request('complete', { ...context().fields, kind: range.kind, query: range.query })
        if (generation === serial && input.selectionStart === range.end) show(items, range)
      } catch (error) { if (generation === serial) toast(error.message) }
    }, range.kind === '/' ? 0 : 130)
  }

  input.addEventListener('compositionstart', () => { composing = true; close() })
  input.addEventListener('compositionend', () => { composing = false; suggest() })
  input.addEventListener('click', suggest)
  input.addEventListener('input', () => {
    const entry = drafts.current
    if (entry?.mentions) entry.mentions = entry.mentions.filter(item => input.value.includes(item.marker))
    suggest()
  })
  input.addEventListener('keydown', event => {
    if (event.isComposing || composing || event.keyCode === 229 || menu.hidden) return
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return close()
    if (event.shiftKey || !['Escape', 'ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') close()
    else if (event.key.startsWith('Arrow')) select(index + (event.key === 'ArrowDown' ? 1 : -1))
    else menu.children[index]?.click()
  })
  document.addEventListener('pointerdown', event => {
    if (event.target !== input && !menu.contains(event.target)) close()
  })
  new ResizeObserver(fitMenu).observe(input.parentNode)
  window.visualViewport?.addEventListener('resize', () => requestAnimationFrame(fitMenu))
  window.addEventListener('resize', () => requestAnimationFrame(fitMenu))

  async function intercept() {
    if (exiting) return true
    const match = /^\s*\/([a-z]+)(?:\s+|$)/i.exec(input.value)
    if (!match || !Object.hasOwn(labels, match[1].toLowerCase())) return false
    const text = input.value
    const entry = drafts.current
    const item = (await available()).find(command => command.name === match[1].toLowerCase())
    if (entry !== drafts.current || input.value !== text) return true
    if (!item) {
      toast(t('当前会话暂不支持该命令。'))
      return true
    }
    choose(item, { start: 0, end: match[0].length })
    return !['plan', 'goal'].includes(item.name) || !input.value.trim()
  }

  return { close, reset, renderMode, intercept, get composing() { return composing } }
}
