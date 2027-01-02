import type { DraftAnnotation, DraftEntry, AnnotationSource } from './types/draft.js'
import type { View } from './host.js'
import type { AnnotationCard } from './transcript.js'

interface AnnotationDrafts { current?: DraftEntry | undefined, save(): void, render(): void }
interface SelectionPassage { text: string, message: HTMLElement, range: Range }
interface AnnotationMark { note: DraftAnnotation, card: AnnotationCard | undefined, button: HTMLButtonElement, range?: Range | undefined }

import { randomId } from './compat.js'
import { t } from './i18n.js'
import { element, revealItem } from './transcript.js'

function annotationSource(answer: HTMLElement, range: Range, current: View): AnnotationSource {
  const turnId = answer.closest<HTMLElement>('[data-turn]')!.dataset.turn
  const messageId = answer.dataset.item
  const turn = current.turns.find(entry => entry.id === turnId)
  const original = turn?.items.find(item => String(item.id) === messageId)?.text
  const source: AnnotationSource = { messageId, turnId }
  if (!original) return source

  // Walk in reading order so repeated phrases locate the selected occurrence.
  // Skip controls and measure the rendered text independently of Markdown syntax.
  const before = range.cloneRange()
  before.selectNodeContents(answer)
  before.setEnd(range.startContainer, range.startOffset)
  const selected = range.toString()
  const start = before.toString().length + selected.length - selected.trimStart().length
  const end = start + selected.trim().length
  source.bodyOffsets = { startOffset: start, endOffset: end }
  const nodes = document.createTreeWalker(answer, NodeFilter.SHOW_TEXT)
  let body = 0
  let cursor = 0
  let startOffset: number | undefined
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const value = (node as Text).data
    const next = body + value.length
    if (value && !node.parentElement!.closest('.snippet header, .answer-actions, .annotation-ref')) {
      const index = original.indexOf(value, cursor)
      if (index >= 0) {
        if (body <= start && start < next) startOffset = index + start - body
        if (startOffset != null && body < end && end <= next) {
          const offsets = { startOffset, endOffset: index + end - body }
          return { ...source, ...offsets, contentOffsets: offsets }
        }
        cursor = index + value.length
      }
    }
    body = next
    if (body >= end) break
  }
  return source
}

// Rendered offsets survive a Markdown redraw, including selections across inline tags.
function passage(note: DraftAnnotation): Range | undefined {
  const { messageId, turnId, bodyOffsets } = note.source ?? {}
  if (messageId == null || turnId == null) return
  const turn = '#messages > [data-turn="' + CSS.escape(turnId) + '"]'
  const message = document.querySelector(turn + ' .message.agent[data-item="' + CSS.escape(messageId) + '"]')
  if (!message) return
  let start = bodyOffsets?.startOffset
  let end = bodyOffsets?.endOffset
  const text = message.textContent ?? ''
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start ||
      text.slice(start, end).replace(/\s/g, '') !== note.text.replace(/\s/g, '')) {
    start = text.indexOf(note.text)
    if (start < 0 || text.indexOf(note.text, start + 1) >= 0) return
    end = start + note.text.length
  }
  const nodes = document.createTreeWalker(message, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let offset = 0
  while (nodes.nextNode()) {
    const node = nodes.currentNode as Text
    const next = offset + node.length
    if (offset <= start && start < next) range.setStart(node, start - offset)
    if (next >= end) {
      range.setEnd(node, end - offset)
      return range
    }
    offset = next
  }
  return undefined
}

export function createAnnotations(drafts: AnnotationDrafts, current: () => View | undefined, toast: (message: string) => void, revealTurn: (id: string | undefined) => Promise<unknown>) {
  const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
  const timeline = byId('timeline')
  const draft = byId<HTMLTextAreaElement>('draft')
  const layer = byId('annotation-layer')
  const markers = byId('annotation-marks')
  const annotate = byId('annotate-selection')
  const editor = byId('annotation-editor')
  const comment = editor.querySelector('textarea')!
  const assets = byId('draft-assets')
  const context = byId('annotation-context')
  const chips = byId('annotation-chip')
  const options = byId<HTMLDetailsElement>('annotation-options')
  const menu = byId('annotation-menu')
  const rows = menu.firstElementChild!
  let entry: DraftEntry | undefined
  let notes: DraftAnnotation[] = []
  let selection: SelectionPassage | undefined
  let selectionPointer: number | undefined
  let editing: DraftAnnotation | undefined
  let marks: AnnotationMark[] = []
  let frame: number | undefined

  function editable() {
    return entry && entry === drafts.current && !draft.readOnly && current() && !current()?.archived
  }

  function store(list: DraftAnnotation[]) {
    if (!entry) return
    entry.annotations = list
    drafts.save()
    drafts.render()
  }

  async function locate(note: DraftAnnotation) {
    if (!passage(note)) await revealTurn(note.source?.turnId)
    const range = passage(note)
    if (!range) return
    revealItem(range.startContainer.parentElement)
    const rect = range.getClientRects()[0]
    if (!rect) return
    const bounds = timeline.getBoundingClientRect()
    const zoom = Number(document.documentElement.style.zoom) || 1
    timeline.scrollTop += (rect.top - bounds.top - bounds.height * .45) / zoom
  }

  function action(icon: string, label: string, number: number, click: (event: MouseEvent) => void) {
    const button = element('button', null, 'icon')
    button.type = 'button'
    button.title = t(label)
    button.setAttribute('aria-label', button.title + ' ' + number)
    button.append(element('i', null, icon))
    button.onclick = click
    return button
  }

  function remove(note: DraftAnnotation | undefined) {
    if (note && editable() && notes.includes(note)) store(notes.filter(other => other !== note))
  }

  function annotationTile(note: DraftAnnotation, index: number) {
    const tile = element('div', null, 'tile')
    const chip = element('button', null, 'annotation-chip')
    chip.type = 'button'
    chip.title = note.text
    chip.append(element('i', null, 'comment'), element('strong', note.annotation || t('标注')), element('span', note.text))
    chip.onclick = () => locate(note)
    const clear = action('close', '移除标注', index + 1, event => {
      if (editing && editing !== note) finish(Boolean(comment.value.trim()))
      remove(note)
      if (event.detail === 0) {
        const next = chips.children[index] ?? chips.lastElementChild
        const target = next?.querySelector<HTMLElement>('.remove') ?? draft
        target.focus()
      }
    })
    clear.classList.add('remove')
    tile.append(chip, clear)
    return tile
  }

  function renderNotes() {
    chips.replaceChildren(...(notes ?? []).map(annotationTile))
    rows.replaceChildren()
    if (!notes?.length) return
    for (const [index, note] of notes.entries()) {
      const number = index + 1
      const row = element('div', null, 'annotation-row')
      const preview = element('button', null, 'annotation-preview')
      preview.type = 'button'
      const detail = element('span')
      detail.append(element('small', t('所选文本')), element('strong', note.text))
      if (note.annotation) detail.append(element('span', note.annotation, 'comment-text'))
      preview.append(element('span', number, 'annotation-number'), detail)
      preview.onclick = () => {
        options.open = false
        locate(note)
      }
      row.append(preview, action('pencil', '编辑标注', number, () => openEditor(note)),
        action('trash', '移除标注', number, () => remove(note)))
      rows.append(row)
    }
  }

  function fitMenu() {
    const strip = assets.getBoundingClientRect()
    const surface = assets.closest('.input-surface')!.getBoundingClientRect()
    const chat = byId('chat').getBoundingClientRect()
    const zoom = Number(document.documentElement.style.zoom) || 1
    const width = Math.min(355 * zoom, strip.width)
    const right = Math.min(options.getBoundingClientRect().right, strip.right)
    menu.style.left = (Math.max(strip.left, right - width) - surface.left) / zoom + 'px'
    menu.style.width = width / zoom + 'px'
    menu.style.setProperty('--menu-height', Math.max(80, (surface.top - chat.top) / zoom - 16) + 'px')
  }
  options.ontoggle = () => { if (options.open) fitMenu() }
  byId('remove-annotations').onclick = () => { if (editable()) store([]) }

  function closeEditor() {
    editing = undefined
    editor.hidden = true
    comment.value = ''
  }

  function sync(sending: boolean) {
    const selected = drafts.current
    const list = selected?.annotations ?? []
    const changed = entry !== selected || notes !== list
    entry = selected
    notes = list
    context.hidden = sending || !notes?.length
    context.inert = draft.readOnly
    if (context.hidden || context.inert) options.open = false
    if (changed || sending) {
      hideSelectionAction()
      closeEditor()
    }
    if (!changed) return
    renderNotes()
    refresh()
  }

  function fitEditor() {
    comment.style.height = 'auto'
    comment.style.height = comment.scrollHeight + 'px'
    layout()
  }

  function openEditor(note: DraftAnnotation) {
    if (!editable()) return
    options.open = false
    hideSelectionAction()
    window.getSelection()?.removeAllRanges()
    const existing = notes.includes(note)
    if (existing) locate(note)
    editor.querySelector<HTMLElement>('.circle')!.hidden = existing
    byId('annotation-actions').hidden = !existing
    editing = note
    comment.value = note.annotation ?? ''
    editor.hidden = false
    refresh()
    fitEditor()
    // Immediate typing can scroll the caret to the editor's previous position before the next frame.
    if (frame !== undefined) cancelAnimationFrame(frame)
    paint()
    comment.focus({ preventScroll: true })
    comment.setSelectionRange(comment.value.length, comment.value.length)
  }

  function finish(save: boolean) {
    const note = editing
    const annotation = comment.value.trim()
    closeEditor()
    if (!save || !note || !editable()) return refresh()
    const updated = { ...note, annotation }
    if (notes.includes(note)) store(notes.map(item => item === note ? updated : item))
    else {
      store([...notes, updated])
      assets.scrollLeft = assets.scrollWidth
    }
    if (!current()?.following) toast(t('点「继续此会话」后即可发送标注。'))
  }

  byId('delete-annotation').onclick = () => remove(editing)
  byId('cancel-annotation').onclick = () => finish(false)
  comment.oninput = fitEditor
  comment.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey)) {
      event.preventDefault()
      event.stopPropagation()
      finish(event.key === 'Enter')
    }
  }
  editor.onsubmit = event => {
    event.preventDefault()
    if (editing) finish(true)
  }
  document.addEventListener('pointerdown', event => {
    // Saving on pointerdown would replace the remove button before its click arrives.
    if (editing && !(event.target instanceof Element && event.target.closest('#annotation-editor, #annotation-marks, #annotation-chip .remove'))) {
      finish(Boolean(comment.value.trim()) && comment.value !== (editing.annotation ?? ''))
    }
    if (event.pointerType === 'mouse' && event.button === 0 && event.target instanceof Element && event.target.closest('#messages')) {
      selectionPointer = event.pointerId
      hideSelectionAction()
    }
  }, true)

  function hideSelectionAction() {
    selection = undefined
    annotate.hidden = true
  }

  function updateSelection() {
    if (selectionPointer != null) return
    hideSelectionAction()
    const selected = window.getSelection()
    if (editing || !editable() || !selected?.rangeCount || selected.isCollapsed) return
    const range = selected.getRangeAt(0)
    const node = range.commonAncestorContainer
    const message = (node instanceof Element ? node : node.parentElement)
      ?.closest<HTMLElement>('#messages .message.agent[data-annotatable]')
    if (!message || [...message.querySelectorAll('.answer-actions, .snippet header')].some(el => range.intersectsNode(el))) return
    const text = selected.toString().trim()
    if (!text) return
    selection = { text, message, range: range.cloneRange() }
    layout()
  }
  document.addEventListener('selectionchange', updateSelection)
  document.addEventListener('pointerup', event => {
    if (event.pointerId !== selectionPointer) return
    selectionPointer = undefined
    updateSelection()
  }, true)
  document.addEventListener('pointercancel', event => {
    if (event.pointerId === selectionPointer) selectionPointer = undefined
  }, true)
  window.addEventListener('blur', () => { selectionPointer = undefined })
  annotate.onpointerdown = event => event.preventDefault()
  annotate.onclick = () => {
    if (!selection?.message.isConnected || !editable()) return
    const { text, message, range } = selection
    if (notes.length >= 8) return toast(t('每条消息最多标注 8 处。'))
    if (text.length > 2000 || notes.reduce((sum, note) => sum + note.text.length, text.length) > 8000) {
      return toast(t('每处标注最多 2000 字，每条消息合计最多 8000 字。'))
    }
    openEditor({ id: randomId(), text, annotation: '', source: annotationSource(message, range, current()!) })
  }

  function addMark(note: DraftAnnotation, number: number, card?: AnnotationCard) {
    const button = element('button', number, 'annotation-marker')
    button.type = 'button'
    button.title = note.annotation || note.text
    button.setAttribute('aria-label', t(card ? '标注' : '编辑标注') + ' ' + number + ' · ' + button.title)
    button.hidden = true
    button.onclick = () => {
      if (editing === note) return comment.focus({ preventScroll: true })
      if (editing) finish(Boolean(comment.value.trim()))
      if (!card) return openEditor(note)
      card.open = true
      card.scrollIntoView({ block: 'center' })
      card.querySelector('summary')!.focus({ preventScroll: true })
    }
    markers.append(button)
    marks.push({ note, card, button })
  }

  function refresh() {
    marks = []
    markers.replaceChildren()
    if (entry) {
      for (const [index, note] of notes.entries()) addMark(note, index + 1)
      if (editing && !notes.includes(editing)) addMark(editing, notes.length + 1)
      let parent: HTMLElement | null | undefined
      let number = 0
      for (const card of document.querySelectorAll<AnnotationCard>('#messages .annotation-card')) {
        if (card.parentElement !== parent) number = 0
        parent = card.parentElement
        number++
        if (card.annotation?.source) addMark(card.annotation, number, card)
      }
    }
    if (!marks.length) CSS.highlights?.delete('modex-annotations')
    layout()
  }

  function paint() {
    frame = undefined
    if (options.open) fitMenu()
    const bounds = timeline.getBoundingClientRect()
    const origin = layer.getBoundingClientRect()
    const zoom = Number(document.documentElement.style.zoom) || 1
    const occupied: { left: number, top: number }[] = []
    const ranges: Range[] = []
    let anchor: DOMRect | undefined
    function position(node: HTMLElement, left: number, top: number) {
      node.style.left = (left - origin.left) / zoom + 'px'
      node.style.top = (top - origin.top) / zoom + 'px'
    }
    function popup(node: HTMLElement, rect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>, gap: number) {
      node.hidden = false
      const { width, height } = node.getBoundingClientRect()
      const x = (rect.left + rect.right - width) / 2
      const above = rect.top - height - gap * zoom
      const y = above >= bounds.top ? above : rect.bottom + 8 * zoom
      position(node, Math.max(bounds.left + 6, Math.min(x, bounds.right - width - 6)),
        Math.max(bounds.top, Math.min(y, bounds.bottom - height - 5)))
    }
    for (const mark of marks) {
      const { button, note, card } = mark
      button.hidden = true
      if (!card && context.hidden && note !== editing) continue
      if (!mark.range?.startContainer.isConnected || mark.range.collapsed) mark.range = passage(note)
      const range = mark.range
      if (!range) continue
      ranges.push(range)
      const rect = range.getClientRects()[0]
      if (!rect || rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue
      if (note === editing) anchor = rect
      // A wrapped line has no free space above it. Use the gutter beside that line.
      const block = range.startContainer.parentElement!.closest('p, li, pre, td, th, .message')
      const wrapped = block && rect.top - block.getBoundingClientRect().top > rect.height * .7
      const size = (wrapped ? 16 : 19) * zoom
      const start = wrapped ? block.getBoundingClientRect().left - size - 3 : rect.left - size / 2
      let left = Math.max(bounds.left + 1, Math.min(start, bounds.right - size - 3))
      const top = Math.max(bounds.top + 2, wrapped ? (rect.top + rect.bottom - size) / 2 : rect.top - size * .88)
      for (const used of occupied) {
        if (Math.abs(top - used.top) < size && Math.abs(left - used.left) < size + 2) left = used.left + size + 3
      }
      if (left + size > bounds.right) continue
      button.classList.toggle('gutter', Boolean(wrapped))
      occupied.push({ left, top })
      button.hidden = false
      position(button, left, top)
    }
    if (CSS.highlights && typeof Highlight === 'function' && marks.length) CSS.highlights.set('modex-annotations', new Highlight(...ranges))
    if (editing) popup(editor, anchor ?? { left: bounds.left, right: bounds.right, top: bounds.bottom, bottom: bounds.bottom }, anchor ? 26 : 10)
    if (selection) {
      const rect = selection.range.getBoundingClientRect()
      if (selection.message.isConnected && editable() && rect.bottom > bounds.top && rect.top < bounds.bottom) {
        popup(annotate, rect, 9)
      } else annotate.hidden = true
    }
  }

  function layout() {
    if (!frame && (selection || editing || marks.length || options.open)) frame = requestAnimationFrame(paint)
  }
  window.addEventListener('modex-language', renderNotes)
  assets.addEventListener('scroll', () => {
    if (options.open) options.open = false
  })
  timeline.addEventListener('scroll', layout, true)
  window.addEventListener('resize', layout)
  const resize = new ResizeObserver(layout)
  resize.observe(timeline)
  resize.observe(byId('messages'))
  resize.observe(byId('attachments'))
  return { sync, refresh, layout }
}
