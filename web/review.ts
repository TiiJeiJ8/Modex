import type { Turn, FileChange } from './types/message.js'
import type { View } from './host.js'

interface FileSummary { path: string, parts: FileChange[], added: number, removed: number }
interface DiffLine { text: string, style: string, oldLine?: number | string, newLine?: number | string }

import { t, countLabel, locale } from './i18n.js'
import { diffBlock, element } from './transcript.js'
import { disclose } from './disclosure.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const fence = String.fromCharCode(96).repeat(3)

export function patches(turn: Turn | null | undefined): FileChange[] {
  if (!turn || turn.diff === '') return []
  if (!turn.diff) return turn.items.flatMap(item => item.files ?? [])
  return turn.diff.split(/(?=^diff --git )/m).filter(Boolean).map(diff => {
    const path = diff.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? diff.match(/^--- a\/(.+)$/m)?.[1] ??
      diff.match(/^diff --git a\/.+ b\/(.+)$/m)?.[1] ?? t('本轮差异')
    return { path, diff }
  })
}

const tokenPattern = /\/\/.*|\/\*.*?\*\/|#.*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|\b(?:as|async|await|break|case|catch|class|const|continue|default|def|do|else|enum|except|export|extends|false|finally|fn|for|from|func|function|if|impl|import|in|interface|let|match|mut|new|null|of|package|private|public|return|static|struct|switch|this|throw|true|try|type|undefined|use|var|void|while|yield|True|False|None)\b|\b\d+(?:\.\d+)?\b|[a-zA-Z_]\w*(?=\s*\()/g

function highlight(line: HTMLElement, text: string) {
  let index = 0
  for (const match of text.matchAll(tokenPattern)) {
    if (match.index > index) line.append(text.slice(index, match.index))
    const token = match[0]
    let style = 'keyword'
    if (/^[#/]/.test(token)) style = 'comment'
    else if (/^["'\x60]/.test(token)) style = 'string'
    else if (/^\d/.test(token)) style = 'number'
    else if (/^\s*\(/.test(text.slice(match.index + token.length))) style = 'call'
    line.append(element('span', token, style))
    index = match.index + token.length
  }
  line.append(text.slice(index))
}

function diffLines(file: FileChange): DiffLine[] {
  const lines = file.diff.replace(/\r?\n$/, '').split(/\r?\n/)
  const raw = file.kind === 'add' || file.kind === 'delete'
  let before = 1
  let after = 1
  let hunk = false
  return lines.map(text => {
    const range = !raw && text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (range) {
      before = Number(range[1])
      after = Number(range[2])
      hunk = true
      return { text, style: 'range' }
    }
    if (!raw && !hunk && /^(?:diff --git |index |--- |\+\+\+ |new file |deleted file |rename |similarity |Binary )/.test(text)) {
      return { text, style: 'meta' }
    }
    if (!raw && text.startsWith('\\ ')) return { text, style: 'meta' }
    const prefix = raw ? (file.kind === 'add' ? '+' : '-') : text[0]
    const oldLine = prefix === '+' ? '' : before++
    const newLine = prefix === '-' ? '' : after++
    const style = prefix === '+' ? 'add' : prefix === '-' ? 'remove' : 'context'
    return { text: raw || !/^[+ -]/.test(text) ? text : text.slice(1), oldLine, newLine, style }
  })
}

function changeRow(name: string, file: FileSummary, counts: HTMLElement, open: () => void) {
  const row = element('div', null, 'change-row')
  const button = element('button')
  button.append(element('span', name), counts)
  button.setAttribute('aria-label', name)
  row.append(button)
  let timer: ReturnType<typeof setTimeout> | undefined
  function hidePreview() {
    clearTimeout(timer)
    row.querySelector('.change-preview')?.remove()
  }
  function showPreview() {
    if (!row.isConnected || !row.matches(':hover') || row.closest('[inert]')) return
    const preview = element('div', null, 'change-preview')
    const bounds = button.getBoundingClientRect()
    const above = bounds.top > innerHeight - bounds.bottom
    preview.classList.toggle('above', above)
    const space = above ? bounds.top : innerHeight - bounds.bottom
    preview.style.maxHeight = Math.min(320, (space - 14) / (Number(document.documentElement.style.zoom) || 1)) + 'px'
    for (const part of file.parts) preview.append(diffBlock(part))
    row.append(preview)
  }
  button.onclick = () => {
    hidePreview()
    open()
  }
  row.onpointerenter = event => {
    if (event.pointerType === 'mouse' && matchMedia('(hover: hover)').matches) timer = setTimeout(showPreview, 1000)
  }
  row.onpointerleave = hidePreview
  row.onkeydown = event => {
    if (event.key === 'Escape') hidePreview()
  }
  return row
}

export function changeSummary(turn: Turn, cwd: string, review: (turnId: string, path?: string) => void) {
  const files = new Map<string, FileSummary>()
  const root = (cwd ?? '').replaceAll('\\', '/').replace(/\/?$/, '/')
  let added = 0
  let removed = 0
  for (const file of patches(turn)) {
    const path = file.path.replaceAll('\\', '/')
    const name = path.toLowerCase().startsWith(root.toLowerCase()) ? path.slice(root.length) : path
    const entry = files.get(name) ?? { path: file.path, parts: [], added: 0, removed: 0 }
    entry.parts.push(file)
    const lines = file.added == null ? diffLines(file) : []
    entry.added += file.added ?? lines.filter(line => line.style === 'add').length
    entry.removed += file.removed ?? lines.filter(line => line.style === 'remove').length
    files.set(name, entry)
  }
  if (!files.size) return
  const card = element('div', null, 'turn-changes')
  const header = element('header')
  const title = element('strong', t('已编辑 ') + countLabel(files.size, ' 个文件'))
  const open = element('button', t('查看变更'))
  open.onclick = () => review(turn.id)
  header.append(element('i', null, 'review'), title, open)
  card.append(header)
  function totals(plus: number, minus: number) {
    const counts = element('span', null, 'change-counts')
    counts.append(element('span', '+' + plus, 'positive'), element('span', '−' + minus, 'negative'))
    return counts
  }
  const limit = 3
  const extra = element('div')
  let index = 0
  for (const [name, file] of files) {
    added += file.added
    removed += file.removed
    const parent = index < limit ? card : extra
    parent.append(changeRow(name, file, totals(file.added, file.removed), () => review(turn.id, file.path)))
    index++
  }
  title.append(totals(added, removed))
  if (files.size > limit) {
    const remaining = files.size - limit
    const more = locale === 'en' ? 'Show ' + remaining + (remaining === 1 ? ' more file' : ' more files')
      : '再显示 ' + countLabel(remaining, ' 个文件')
    extra.id = 'extra-changes-' + turn.id
    extra.hidden = true
    const toggle = element('button', null, 'change-toggle')
    const label = element('span', more)
    toggle.append(label, element('i', null, 'chevron'))
    toggle.setAttribute('aria-controls', extra.id)
    toggle.setAttribute('aria-expanded', 'false')
    toggle.onclick = () => {
      const show = toggle.getAttribute('aria-expanded') !== 'true'
      toggle.setAttribute('aria-expanded', String(show))
      label.textContent = show ? t('收起') : more
      disclose([extra], show)
    }
    card.append(extra, toggle)
  }
  return card
}

function lineRanges(rows: readonly HTMLElement[], side: string) {
  const spans: { start: number, end: number }[] = []
  for (const row of rows) {
    const number = Number(row.dataset[side])
    if (!number) continue
    const last = spans.at(-1)
    if (last && last.end + 1 === number) last.end = number
    else spans.push({ start: number, end: number })
  }
  if (!spans.length) return ''
  const ranges = spans.map(({ start, end }) => start === end ? start : start + '–' + end)
  if (locale === 'en') {
    const label = side === 'old' ? 'Original' : 'New'
    const single = spans.length === 1 && spans[0]!.start === spans[0]!.end
    return label + (single ? ' line ' : ' lines ') + ranges.join(', ')
  }
  return (side === 'old' ? '原文件' : '新文件') + '第 ' + ranges.join('、') + ' 行'
}

function selectedCode(row: HTMLElement, range?: Range) {
  const sign = !row.dataset.new ? '-' : !row.dataset.old ? '+' : ' '
  if (!range) return sign + row.textContent
  const slice = range.cloneRange()
  if (!row.contains(range.startContainer)) slice.setStart(row, 0)
  if (!row.contains(range.endContainer)) slice.setEnd(row, row.childNodes.length)
  return sign + slice.toString()
}

function fileTree(files: readonly FileChange[], cwd: string, select: (path: string) => void) {
  const tree = byId('file-tree')
  tree.replaceChildren()
  const folders = new Map<string, HTMLDetailsElement>()
  const base = cwd.replaceAll('\\', '/').replace(/\/?$/, '/')
  for (const path of new Set(files.map(file => file.path))) {
    const normalized = path.replaceAll('\\', '/')
    const relative = normalized.toLowerCase().startsWith(base.toLowerCase()) ? normalized.slice(base.length) : normalized
    const parts = relative.split('/').filter(Boolean)
    const name = parts.pop() || path
    let parent = tree
    let key = ''
    for (const part of parts) {
      key += '/' + part
      if (!folders.has(key)) {
        const folder = element('details')
        const label = element('summary', part)
        label.prepend(element('i', null, 'folder-open'))
        folder.open = true
        folder.append(label)
        parent.append(folder)
        folders.set(key, folder)
      }
      parent = folders.get(key)!
    }
    const button = element('button', name)
    button.prepend(element('i', null, 'file'))
    button.title = path
    button.onclick = () => select(path)
    parent.append(button)
  }
}

export function codeReview(compose: (text: string) => void, close: () => void) {
  const dialog = byId('changes')
  const revision = byId<HTMLSelectElement>('revision')
  const box = byId('patches')
  const tree = byId('file-tree')
  const toggle = byId<HTMLButtonElement>('files-toggle')
  const ask = byId<HTMLButtonElement>('ask')
  const description = byId('selection').querySelector('span')!
  const narrow = () => dialog.clientWidth < 660
  let current: View | undefined
  let selected: string | undefined
  let previous: string | undefined

  function showTree(show: boolean) {
    tree.hidden = !show
    toggle.setAttribute('aria-expanded', String(show))
  }
  function reveal(path: string) {
    if (narrow()) showTree(false)
    const section = [...box.querySelectorAll<HTMLDetailsElement>(':scope > details')].find(entry => entry.dataset.path === path)
    if (!section) return
    section.open = true
    section.scrollIntoView({ block: 'start' })
    for (const button of tree.querySelectorAll('button')) button.setAttribute('aria-current', String(button.title === path))
  }
  function selectRows(rows: readonly HTMLElement[], selection?: Range) {
    for (const line of box.querySelectorAll('.chosen')) line.classList.remove('chosen')
    for (const line of rows) line.classList.add('chosen')
    selected = undefined
    description.textContent = t('点选代码行，或拖选一段代码')
    if (rows.length) {
      const path = rows[0]!.closest('details')!.dataset.path!
      const changes = rows.some(row => !row.dataset.old || !row.dataset.new)
      const sides = changes ? ['old', 'new'] : ['new']
      const lines = sides.map(side => lineRanges(rows, side)).filter(Boolean).join(locale === 'en' ? ', ' : '，')
      const code = rows.map(row => selectedCode(row, selection)).join('\n')
      selected = t('关于 ') + path + ' ' + lines + t(' 的改动\n') + fence + '\n' + code + '\n' + fence + '\n\n'
      description.textContent = path.split(/[\\/]/).pop() + ' · ' + lines
    }
    ask.disabled = !selected
  }
  function renderFile(file: FileChange) {
    const details = element('details')
    details.dataset.path = file.path
    details.open = true
    const lines = diffLines(file)
    const summary = element('summary')
    summary.append(element('i', null, 'chevron'), element('span', file.path),
      element('span', '+' + (file.added ?? lines.filter(line => line.style === 'add').length), 'positive'),
      element('span', '−' + (file.removed ?? lines.filter(line => line.style === 'remove').length), 'negative'))
    const pre = element('pre')
    const code = element('code')
    for (const line of lines) {
      const row = element('span', null, 'code-line ' + line.style)
      if (line.oldLine === undefined) row.textContent = line.text
      else {
        row.dataset.old = String(line.oldLine)
        row.dataset.new = String(line.newLine ?? '')
        const content = element('span')
        highlight(content, line.text)
        row.append(content)
      }
      code.append(row)
    }
    pre.append(code)
    details.append(summary, pre)
    return details
  }
  function render() {
    if (!current) return
    const turn = current.turns.find(turn => turn.id === revision.value)
    const files = patches(turn)
    const key = JSON.stringify([locale, revision.value, files, turn?.diff === '', turn?.clipped])
    if (previous === key) return
    previous = key
    const top = box.scrollTop
    const old = [...box.querySelectorAll('details')]
    selectRows([])
    box.replaceChildren()
    toggle.disabled = !files.length
    fileTree(files, current.cwd ?? '', reveal)
    if (!files.length) {
      showTree(false)
      box.append(element('p', turn?.diff === '' ? t('本轮无改动') : t('尚未收到本轮的文件差异。')))
    }
    if (turn?.clipped || files.some(file => file.clipped)) box.append(element('p', t('内容已截断，请在 Codex 中查看完整差异。')))
    for (const [index, file] of files.entries()) {
      const block = renderFile(file)
      const prior = old[index]
      if (prior?.dataset.path === file.path) {
        block.open = prior.open
        box.append(block)
        block.querySelector('pre')!.scrollLeft = prior.querySelector('pre')!.scrollLeft
      } else box.append(block)
    }
    box.scrollTop = top
  }
  function update(view: View, turnId = revision.value) {
    current = view
    const options = current.turns.map((turn, index) => {
      const count = new Set(patches(turn).map(file => file.path)).size
      return new Option(t('第 ') + (index + 1) + t(' 轮 · ') + countLabel(count, ' 个文件'), turn.id)
    }).reverse()
    revision.replaceChildren(...options)
    revision.disabled = !options.length
    if (options.some(option => option.value === turnId)) revision.value = turnId
    render()
  }
  function open(view: View, turnId?: string, path?: string) {
    showTree(!narrow())
    update(view, turnId ?? view.turn?.id)
    if (path) reveal(path)
  }
  revision.onchange = () => {
    box.replaceChildren()
    showTree(!narrow())
    render()
  }
  toggle.onclick = () => showTree(tree.hidden)
  box.onmousedown = event => {
    if (event.button !== 0 || !event.shiftKey) return
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>('.code-line[data-new]') : null
    if (!row?.parentElement?.querySelector('.chosen')) return
    // Shift+click extends whole rows. Native selection would extend only to the pointer.
    event.preventDefault()
    window.getSelection()?.removeAllRanges()
  }
  box.onclick = event => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>('.code-line[data-new]') : null
    if (!row || !window.getSelection()?.isCollapsed) return
    const first = box.querySelector<HTMLElement>('.chosen')
    if (event.shiftKey && first?.parentNode === row.parentNode) {
      const lines = [...row.parentElement!.querySelectorAll<HTMLElement>('[data-new]')]
      const a = lines.indexOf(first)
      const b = lines.indexOf(row)
      selectRows(lines.slice(Math.min(a, b), Math.max(a, b) + 1))
    } else selectRows(row.classList.contains('chosen') ? [] : [row])
  }
  document.addEventListener('selectionchange', () => {
    if (!dialog.getClientRects().length) return
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || !box.contains(selection.anchorNode) || !box.contains(selection.focusNode)) return
    const range = selection.getRangeAt(0)
    const code = range.commonAncestorContainer instanceof Element ? range.commonAncestorContainer.closest('code') : range.commonAncestorContainer.parentElement?.closest('code')
    if (!code) return selectRows([])
    const chosen = [...code.querySelectorAll<HTMLElement>('[data-new]')].filter(line => range.intersectsNode(line))
    selectRows(chosen, range)
  })
  ask.onclick = () => {
    const text = selected
    close()
    if (text) compose(text)
  }
  function clear() {
    previous = undefined
    current = undefined
    selectRows([])
    box.replaceChildren()
    tree.replaceChildren()
    revision.replaceChildren()
  }
  return { open, update, clear }
}
