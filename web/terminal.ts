import type { Message, Turn } from './types/message.js'
import type { CopyButton } from './transcript.js'

interface ScrollPosition {
  command: number
  top: number | undefined
  left: number | undefined
  end: boolean | null
}
interface CommandRow {
  item: Message
  height: number
  offset: number
  node?: HTMLElement | undefined
  rendered?: Message | undefined
  language?: string
  scroll?: ScrollPosition | undefined
}

import { locale, t } from './i18n.js'
import { element } from './transcript.js'
import { enhanceSnippet } from './snippets.js'

export function terminalCode(text: string, language: string) {
  const pre = element('pre')
  pre.append(element('code', text))
  enhanceSnippet(pre, text, language)
  return pre
}

const severity = /^(\s*(?:\[[^\]\r\n]+\]\s*)??\[?)(error|fatal|failed|fail|warning|warn|ok|pass|success|done|info)(?=$|[\s:\]\-])/i

function terminalOutput(text: string) {
  const output = element('div', null, 'terminal-output')
  if (/^\s*[[{]/.test(text) && /[\]}]\s*$/.test(text)) {
    try {
      JSON.parse(text)
      output.append(terminalCode(text, 'json'))
      return output
    } catch { /* Log lines can also start and end with square brackets. */ }
  }
  const pre = element('pre')
  const code = element('code')
  // Keep the text intact for selection. The gutter is drawn by CSS.
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  code.style.setProperty('--digits', String(String(lines.length).length))
  function line(value: string, index: number) {
    const row = element('span', null, 'terminal-line')
    row.dataset.line = String(index + 1)
    const match = value.match(severity)
    if (match) {
      const [prefix, before = '', token = ''] = match
      const color = /^(error|fatal|fail)/i.test(token) ? 'negative' : /^warn/i.test(token) ? 'warning' :
        /^info/i.test(token) ? 'info' : 'positive'
      row.append(before, element('span', token, 'terminal-level ' + color), value.slice(prefix.length))
    } else row.textContent = value
    return row
  }
  const batchSize = 80
  if (lines.length <= batchSize * 2) {
    lines.forEach((value, index) => code.append(line(value, index)))
  } else {
    // Plain text keeps selection and line wrapping intact outside the output viewport.
    const observer = new IntersectionObserver(changes => {
      const selection = document.getSelection()
      for (const { target, isIntersecting } of changes) {
        if (selection && !selection.isCollapsed && selection.containsNode(target, true)) continue
        if (!isIntersecting) {
          if (target.childElementCount) target.textContent = target.textContent
          continue
        }
        if (target.childElementCount) continue
        const start = Number((target as HTMLElement).dataset.start)
        const fragment = document.createDocumentFragment()
        for (let i = start; i < Math.min(start + batchSize, lines.length); i++) {
          fragment.append(line(lines[i]!, i))
        }
        target.replaceChildren(fragment)
      }
    }, { root: output, rootMargin: '240px 0px' })
    for (let start = 0; start < lines.length; start += batchSize) {
      const batch = element('span', lines.slice(start, start + batchSize).join(''), 'terminal-batch')
      batch.dataset.start = String(start)
      code.append(batch)
      observer.observe(batch)
    }
  }
  pre.append(code)
  output.append(pre)
  return output
}

export function commandCode(text: string) {
  const powershell = /(?:^|[|;]\s*)[A-Z][a-z]+-[A-Z][a-zA-Z]+\b|\$env:|\\|\b(?:pwsh|powershell)\b/
  return terminalCode(text, powershell.test(text) ? 'powershell' : 'bash')
}

function terminalEntry(item: Message, copyButton: CopyButton, agentStates: Record<string, string>) {
  const entry = element('article', null, 'terminal-entry')
  const command = element('div', null, 'terminal-command')
  command.append(element('i', null, 'terminal'), commandCode(item.label ?? ''), copyButton(item.label ?? '', t('复制命令')))
  entry.append(command)
  if (item.output) entry.append(terminalOutput(item.output))

  const running = item.status === 'inProgress'
  const failed = ['failed', 'declined'].includes(item.status ?? '') || Boolean(item.exitCode)
  const color = failed ? 'negative' : running ? 'info' : item.status === 'interrupted' ? 'warning' : 'positive'
  const result = item.exitCode != null ? t('退出码 ') + item.exitCode :
    t(running ? '运行中' : item.status === 'declined' ? '已拒绝' : agentStates[item.status ?? ''] ?? '已结束')
  const footer = element('div', null, 'terminal-entry-meta')
  footer.append(element('span', result, 'terminal-status ' + color + (running ? ' thinking' : '')))
  if (item.durationMs != null) {
    const time = item.durationMs < 1000 ? item.durationMs + ' ms' : (item.durationMs / 1000).toFixed(2) + ' s'
    footer.append(element('span', time, 'terminal-duration'))
  }
  if (item.output) {
    const copy = copyButton(item.output, t('复制输出'))
    copy.append(t('复制输出'))
    footer.append(copy)
  }
  entry.append(footer)
  return entry
}

function rememberScroll(node: HTMLElement): ScrollPosition {
  const output = node.querySelector('.terminal-output')
  return {
    command: node.querySelector<HTMLElement>('.terminal-command pre')!.scrollLeft,
    top: output?.scrollTop,
    left: output?.scrollLeft,
    end: output && output.scrollHeight - output.clientHeight - output.scrollTop < 12
  }
}

function restoreScroll(node: HTMLElement, position: ScrollPosition) {
  if (position.command) node.querySelector<HTMLElement>('.terminal-command pre')!.scrollLeft = position.command
  const output = node.querySelector('.terminal-output')
  if (!output || position.top == null) return
  output.scrollLeft = position.left ?? 0
  output.scrollTop = position.end ? output.scrollHeight : position.top
}

function sameCommand(a: Message | undefined, b: Message) {
  return a !== undefined && a.label === b.label && a.output === b.output && a.status === b.status &&
    a.exitCode === b.exitCode && a.durationMs === b.durationMs
}

export function terminalLog(log: HTMLElement, copyButton: CopyButton, agentStates: Record<string, string>) {
  const list = element('div', null, 'terminal-window')
  let rows: CommandRow[] = []
  let mounted: CommandRow[] = []
  let total = 0
  let gap = 0
  let follow = true
  let viewport = 0
  let frame: number | undefined

  // Only visible commands have DOM nodes. Padding represents the rest of the scroll range.
  function measureOffsets(start = 0) {
    let offset = start ? rows[start]!.offset : 0
    for (let i = start; i < rows.length; i++) {
      rows[i]!.offset = offset
      offset += rows[i]!.height + gap
    }
    total = offset
  }

  function indexAt(y: number) {
    let lo = 0
    let hi = rows.length
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (rows[mid]!.offset <= y) lo = mid
      else hi = mid
    }
    return lo
  }

  function mount(first: number, end: number) {
    const next = rows.slice(first, end)
    const removed = mounted.filter(row => !next.includes(row) || row.language !== locale || !sameCommand(row.rendered, row.item))
    for (const row of removed) row.scroll = rememberScroll(row.node!)
    for (const row of removed) {
      row.node!.remove()
      row.node = undefined
      row.rendered = undefined
    }
    let before = list.firstChild
    for (const row of next) {
      if (!row.node) {
        row.node = terminalEntry(row.item, copyButton, agentStates)
        row.rendered = row.item
        row.language = locale
        list.insertBefore(row.node, before)
      }
      before = row.node.nextSibling
    }
    mounted = next
  }

  function render() {
    frame = undefined
    if (!rows.length || !log.clientHeight) return
    viewport = log.clientHeight
    const top = follow ? Math.max(0, total - viewport) : log.scrollTop
    const anchor = rows[indexAt(top)]!
    const within = top - anchor.offset
    const buffer = Math.max(360, viewport * .7)
    const first = indexAt(top - buffer)
    const end = follow ? rows.length : indexAt(top + viewport + buffer) + 1
    mount(first, end)

    // Read all heights together, then keep the same command under the reader's eyes.
    const zoom = Number(document.documentElement.style.zoom) || 1
    let resized = false
    for (const row of mounted) {
      const height = row.node!.getBoundingClientRect().height / zoom
      if (row.height !== height) {
        row.height = height
        resized = true
      }
    }
    if (resized) measureOffsets(first)
    list.style.paddingTop = rows[first]!.offset + 'px'
    list.style.paddingBottom = (end < rows.length ? total - rows[end]!.offset : 0) + 'px'
    for (const row of mounted) {
      if (row.scroll) restoreScroll(row.node!, row.scroll)
      row.scroll = undefined
    }
    if (follow) log.scrollTop = log.scrollHeight
    else if (resized) log.scrollTop = anchor.offset + Math.min(within, anchor.height + gap)
    if (resized) schedule()
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(render)
  }
  log.addEventListener('scroll', () => {
    if (!log.clientHeight) return
    // A scale change can dispatch scroll before ResizeObserver reports the new height.
    if (viewport === log.clientHeight) follow = log.scrollHeight - viewport - log.scrollTop < 2
    schedule()
  }, { passive: true })
  const observer = new ResizeObserver(schedule)

  function clear() {
    observer.disconnect()
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    rows = []
    mounted = []
    total = 0
    follow = true
    list.replaceChildren()
    log.replaceChildren()
  }

  function update(turns: Turn[]) {
    let count = 0
    let changed = false
    for (const turn of turns) {
      for (const item of turn.items) {
        if (item.kind !== 'command') continue
        const row = rows[count]
        if (row && row.item.id === item.id) row.item = item
        else {
          rows[count] = { item, offset: 0, height: (item.output?.length ?? 0) > 1000 ? 380 : 150 }
          changed = true
        }
        count++
      }
    }
    if (!count) {
      clear()
      log.append(element('p', t('暂无终端命令')))
      return
    }
    if (rows.length !== count) {
      rows.length = count
      changed = true
    }
    if (!list.isConnected) {
      log.replaceChildren(list)
      gap = parseFloat(getComputedStyle(list).rowGap)
      observer.observe(log)
      observer.observe(list)
    }
    if (changed) measureOffsets()
    else if (mounted.length && mounted.every(row => row.language === locale && sameCommand(row.rendered, row.item))) return
    if (frame !== undefined) cancelAnimationFrame(frame)
    render()
  }
  return { update, clear }
}
