import english from './en.js'
import { local, session } from './storage.js'

// The desktop preference spans local ports. Its startup value stays fixed on WebView reloads.
const languageKey = 'modex.language'
const preferences = window.ipc ? session : local
const saved = (window.ipc && session.get(languageKey)) || window.modexLanguage || local.get(languageKey)
const language = document.getElementById('language')
language.value = saved === 'system' || saved === 'zh-CN' ? saved : 'en'
if (window.ipc && !window.modexLanguage && saved) window.ipc.postMessage('language:' + language.value)

function displayLanguage() {
  if (language.value !== 'system') return language.value
  const system = window.modexSystemLanguage || navigator.language || navigator.languages?.[0]
  return /^zh(?:-|$)/i.test(system) ? 'zh-CN' : 'en'
}

export let locale = displayLanguage()

export function t(label) {
  return locale === 'en' && Object.hasOwn(english, label) ? english[label] : label
}

// Chinese classifiers stay the same for every count. English labels use the singular for one.
const singular = {
  ' 个异常事件': ' issue', ' 个异常': ' issue', ' 个事件': ' event', ' 个文件': ' file',
  ' 个工具': ' tool', ' 次聊天': ' chat', ' 个会话': ' chat', ' 个会话。': ' chat.',
  ' 个文件 · ': ' file · ', ' 个文件。': ' file.', ' 个文件暂时无法访问。': ' file.',
  ' 个文件占用待确认，已保留。': ' file retained pending verification.',
  ' 个空闲会话？归档会同步至 Codex。': ' idle chat in Codex.'
}

export function countLabel(count, unit) {
  return count + (locale === 'en' && count === 1 ? singular[unit] ?? t(unit) : t(unit))
}

export function chatTitle(thread) {
  const title = thread.automaticTitle ? t(thread.title) : thread.title
  return title?.replace(/\[([^\n]*?)\]\(codex:\/\/threads?\/[\w-]*\/?(?:\)|$)/gi, '$1') || t('新会话')
}

export function errorMessage(message) {
  const excess = /^还需删减 (\d+) 个字符。$/.exec(message)
  if (excess && locale === 'en') return 'Remove ' + excess[1] + (excess[1] === '1' ? ' character.' : ' characters.')
  for (const prefix of ['已创建新会话。', '已撤回原消息和后续轮次。']) {
    if (message.startsWith(prefix)) return t(prefix) + t(message.slice(prefix.length))
  }
  return t(message)
}

// Bind only the original UI nodes. Project names, messages and drafts can also match dictionary keys.
const shell = []
function bindShell(root) {
  const text = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (text.nextNode()) {
    const node = text.currentNode
    const original = node.data
    const label = original.trim()
    if (label && node.parentElement?.id !== 'welcome-context' && Object.hasOwn(english, label)) {
      shell.push(() => { node.data = original.replace(label, t(label)) })
    }
  }
  for (const attribute of ['title', 'aria-label', 'placeholder', 'alt']) {
    for (const node of root.querySelectorAll('[' + attribute + ']')) {
      const label = node.getAttribute(attribute)
      if (Object.hasOwn(english, label)) shell.push(() => node.setAttribute(attribute, t(label)))
    }
  }
  for (const template of root.querySelectorAll('template')) bindShell(template.content)
}

export let formats
function applyLanguage() {
  document.documentElement.lang = locale
  formats = {
    time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    date: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }),
    relative: new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  }
  for (const update of shell) update()
}

bindShell(document.body)
applyLanguage()

export function setupLanguage(refresh) {
  function update() {
    const next = displayLanguage()
    if (next === locale) return
    locale = next
    applyLanguage()
    window.dispatchEvent(new Event('modex-language'))
    refresh()
  }
  language.onchange = () => {
    preferences.set(languageKey, language.value)
    window.ipc?.postMessage('language:' + language.value)
    update()
  }
  window.addEventListener('languagechange', update)
}
