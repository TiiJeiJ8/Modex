import type { BoardPage, HostRequest, Thread } from './host.js'

export type Toast = (text: string, style?: string) => void
export type IconButton = (icon: string, label: string, click: (event: MouseEvent) => void) => HTMLButtonElement
export interface MenuPoint { left: number, bottom: number }
interface MenuOption {
  label: string
  icon?: string
  key?: string
  separator?: boolean
  checked?: boolean
  disabled?: boolean
}
type MenuAction = MenuOption & { run: () => unknown, children?: never }
export type MenuItem = MenuAction | (MenuOption & { children: MenuAction[], run?: never })
interface SidebarOptions {
  request: HostRequest
  redraw: () => void
  toast: Toast
  iconButton: IconButton
  expanded: Set<string>
}
type OrderKey = 'order' | 'pinOrder' | 'projects' | 'sections'
type OrderedItem = { id?: string, path?: string, workspace?: string | undefined }
interface Dragged {
  key: OrderKey
  item: OrderedItem
  siblings: OrderedItem[] | null | undefined
  index: number | undefined
  move: (target: number) => void
  target?: HTMLElement
}
type ResizeDrag = { id: number, x: number, width: number, zoom: number }
type FinishEvent = Event & { pointerId?: number }

import { t, formats, chatTitle } from './i18n.js'
import { element } from './transcript.js'
import { disclose } from './disclosure.js'

const byId = (id: string) => document.getElementById(id) as HTMLElement
const settingsKey = 'modex.sidebar'

// Track the line being read even when a long paragraph wraps at a different width.
function readingPosition(zoom: number) {
  if (byId('jump').hidden) return
  const timeline = byId('timeline')
  if (!timeline.scrollTop) return
  const { left, top, width, height } = timeline.getBoundingClientRect()
  const x = left + width / 2
  const y = top + Math.min(80, height / 3)
  const range = document.caretRangeFromPoint?.(x, y)
  const target = range?.getBoundingClientRect().height ? range : document.elementFromPoint(x, y)
  if (!target || !byId('messages').contains('startContainer' in target ? target.startContainer : target)) return
  const before = target.getBoundingClientRect().top
  return () => {
    const delta = target.getBoundingClientRect().top - before
    timeline.scrollTop += delta / zoom
  }
}

function enableResize(side: 'sidebar' | 'inspector') {
  const workspace = byId('workspace')
  const pane = byId(side)
  const handle = byId(side + '-resize')
  const right = side === 'inspector'
  const key = 'modex.' + side + '.width'
  const min = right ? 300 : 210
  let preferred = 0
  try { preferred = Number(localStorage.getItem(key)) } catch {}
  let drag: ResizeDrag | undefined
  let max = 0

  function apply() {
    const available = workspace.clientWidth || innerWidth / (Number(document.documentElement.style.zoom) || 1)
    if (right) {
      const sidebar = workspace.classList.contains('collapsed') ? 0 : byId('sidebar').offsetWidth
      const docked = matchMedia('(min-width: 1150px)').matches
      max = Math.max(min, available - (docked ? sidebar + 320 : 48))
      workspace.style.setProperty('--inspect-max', max + 'px')
      if (preferred) workspace.style.setProperty('--inspect-width', Math.min(max, preferred) + 'px')
      else workspace.style.removeProperty('--inspect-width')
    } else {
      max = Math.max(min, Math.min(540, Math.round(available * .48)))
      const initial = Math.max(268, Math.min(326, Math.round(available * .23)))
      workspace.style.setProperty('--sidebar-width', Math.max(min, Math.min(preferred || initial, max)) + 'px')
    }
    handle.setAttribute('aria-valuemin', String(min))
    handle.setAttribute('aria-valuemax', String(max))
    if (pane.offsetWidth) handle.setAttribute('aria-valuenow', String(pane.offsetWidth))
  }
  function save() {
    try {
      if (preferred) localStorage.setItem(key, String(preferred))
      else localStorage.removeItem(key)
    } catch {}
  }
  function clamp(width: number) {
    return Math.max(min, Math.min(max, Math.round(width)))
  }
  handle.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary || workspace.classList.contains('resizing')) return
    drag = { id: event.pointerId, x: event.clientX, width: pane.offsetWidth, zoom: Number(document.documentElement.style.zoom) || 1 }
    handle.setPointerCapture(event.pointerId)
    handle.classList.add('dragging')
    workspace.classList.add('resizing')
  }
  function dragWidth(event: PointerEvent) {
    const delta = (event.clientX - drag!.x) / drag!.zoom
    return clamp(drag!.width + (right ? -delta : delta))
  }
  handle.onpointermove = event => {
    if (event.pointerId !== drag?.id) return
    // Move just the separator. Changing the grid here reflows every message.
    const delta = dragWidth(event as PointerEvent) - drag!.width
    handle.style.transform = 'translateX(' + (right ? -delta : delta) + 'px)'
  }
  function finishDrag(event: FinishEvent) {
    if (!drag || (event.pointerId != null && event.pointerId !== drag.id)) return
    if (event.type === 'pointerup' && dragWidth(event as PointerEvent) !== drag!.width) {
      const restore = readingPosition(drag!.zoom)
      preferred = dragWidth(event as PointerEvent)
      apply()
      restore?.()
      save()
    }
    const { id } = drag
    drag = undefined
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id)
    handle.style.removeProperty('transform')
    workspace.classList.remove('resizing')
    handle.classList.remove('dragging')
  }
  handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = finishDrag
  window.addEventListener('blur', finishDrag)
  window.addEventListener('resize', finishDrag)
  document.addEventListener('keydown', event => {
    if (drag && event.key === 'Escape') {
      event.preventDefault()
      finishDrag(event)
    }
  }, true)
  handle.ondblclick = () => {
    preferred = 0
    apply()
    save()
  }
  handle.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    event.preventDefault()
    const delta = event.key === 'ArrowLeft' ? -10 : 10
    preferred = clamp(pane.offsetWidth + (right ? -delta : delta))
    apply()
    save()
  }
  if (right) {
    new ResizeObserver(apply).observe(byId('sidebar'))
    new ResizeObserver(() => {
      if (pane.offsetWidth) handle.setAttribute('aria-valuenow', String(pane.offsetWidth))
    }).observe(pane)
    byId('panel').addEventListener('click', () => requestAnimationFrame(apply))
  }
  window.addEventListener('resize', apply)
  window.addEventListener('modex-appearance', apply)
  apply()
}

function updatedAt(time: number | undefined) {
  const elapsed = Math.max(0, Date.now() / 1000 - Number(time))
  if (elapsed < 60) return t('刚刚')
  if (elapsed < 3600) return formats.relative.format(-Math.floor(elapsed / 60), 'minute')
  if (elapsed < 86400) return formats.relative.format(-Math.floor(elapsed / 3600), 'hour')
  return formats.relative.format(-Math.floor(elapsed / 86400), 'day')
}

function position(node: HTMLElement, anchor: HTMLElement, side = true, point?: MenuPoint) {
  const zoom = Number(document.documentElement.style.zoom) || 1
  const rect = point ?? anchor.getBoundingClientRect()
  const width = innerWidth / zoom
  const height = innerHeight / zoom
  let left = (side ? ('right' in rect ? rect.right : rect.left) : rect.left) / zoom + 5
  let top = (side ? ('top' in rect ? rect.top : rect.bottom) : rect.bottom) / zoom + 3
  if (side && left + node.offsetWidth > width) left = rect.left / zoom - node.offsetWidth - 5
  node.style.left = Math.max(8, Math.min(left, width - node.offsetWidth - 8)) + 'px'
  node.style.top = Math.max(8, Math.min(top, height - node.offsetHeight - 8)) + 'px'
}

export function sidebar({ request, redraw, toast, iconButton, expanded }: SidebarOptions) {
  enableResize('sidebar')
  enableResize('inspector')
  let saved: Record<string, unknown> | undefined
  try {
    const value: unknown = JSON.parse(localStorage.getItem(settingsKey) ?? 'null')
    if (value && typeof value === 'object' && !Array.isArray(value)) saved = value as Record<string, unknown>
  } catch {}
  let merged = Boolean(saved?.merged)
  let manual = Boolean(saved?.manual)
  let pinManual = Boolean(saved?.pinManual)
  const readList = (key: string): string[] => {
    const value = saved?.[key]
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  }
  const orders = { order: readList('order'), pinOrder: readList('pinOrder'), projects: readList('projects'), sections: readList('sections') }
  const hiddenProjects = new Set(readList('hiddenProjects'))
  let dragged: Dragged | undefined
  let anchor: HTMLElement | undefined
  let hoverTimer: ReturnType<typeof setTimeout> | undefined
  let preview: HTMLElement | undefined
  let menu: HTMLElement | undefined
  let submenu: HTMLElement | undefined
  const summaries = new Map<string, Partial<BoardPage> & { updated: number | undefined, until: number }>()

  function save() {
    const settings = { merged, manual, pinManual, ...orders, hiddenProjects: [...hiddenProjects] }
    try { localStorage.setItem(settingsKey, JSON.stringify(settings)) }
    catch { toast(t('无法保存侧边栏设置。')) }
    redraw()
  }
  function clearPreview() {
    clearTimeout(hoverTimer)
    preview?.remove()
    preview = undefined
  }
  function leavePreview() {
    clearTimeout(hoverTimer)
    if (preview) hoverTimer = setTimeout(clearPreview, 240)
  }
  function hideSubmenu() {
    submenu?.remove()
    submenu = undefined
    menu?.querySelector<HTMLElement>('[aria-expanded=true]')?.setAttribute('aria-expanded', 'false')
  }
  function dismiss() {
    clearPreview()
    hideSubmenu()
    menu?.remove()
    anchor?.setAttribute('aria-expanded', 'false')
    menu = undefined
    anchor = undefined
  }
  document.addEventListener('pointerdown', event => {
    if (preview?.contains(event.target as Node | null)) return
    if (!menu?.contains(event.target as Node | null) && !submenu?.contains(event.target as Node | null) && !anchor?.contains(event.target as Node | null)) dismiss()
  })
  document.addEventListener('keydown', event => {
    if (menu && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
      const inSubmenu = submenu?.contains(event.target as Node | null)
      if (inSubmenu && ['ArrowLeft', 'Escape'].includes(event.key)) {
        event.preventDefault()
        event.stopPropagation()
        menu.querySelector<HTMLElement>('[aria-expanded=true]')?.focus()
        hideSubmenu()
        return
      }
      if (event.key === 'ArrowRight' && (event.target as HTMLElement).matches('[aria-haspopup=menu]')) {
        const target = event.target as HTMLElement
        event.preventDefault()
        target.click()
        return
      }
      if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
        const options = [...(inSubmenu && submenu ? submenu : menu).querySelectorAll<HTMLButtonElement>('button:enabled')]
        const step = event.key === 'ArrowUp' ? -1 : 1
        const next = (options.indexOf(event.target as HTMLButtonElement) + step + options.length) % options.length
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : next
        event.preventDefault()
        if (!inSubmenu) hideSubmenu()
        options[index]?.focus()
        return
      }
      const key = event.key.toLowerCase()
      const option = [...menu.querySelectorAll<HTMLButtonElement>('[data-key]')].find(button => button.dataset.key === key)
      if (option) {
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat) option.click()
        return
      }
    }
    if (event.key === 'Escape' && (menu || preview)) {
      event.stopPropagation()
      anchor?.focus()
      dismiss()
    }
  }, true)
  byId('threads').closest('.sidebar-scroll')!.addEventListener('scroll', dismiss)
  window.addEventListener('resize', dismiss)
  window.addEventListener('blur', dismiss)

  function openMenu(button: HTMLElement, items?: MenuItem[], point?: MenuPoint) {
    const visible = anchor === button
    dismiss()
    if (visible && !point) return
    anchor = button
    anchor.setAttribute('aria-expanded', 'true')
    menu = element('div', null, 'side-menu')
    if (items) {
      if (items.some(item => item.key)) menu.classList.add('project-actions')
      for (const item of items) {
        if (item.separator) menu.append(element('div', null, 'separator'))
        const option = element('button')
        if (item.icon) option.append(element('i', null, item.icon))
        option.append(element('span', item.label, 'label'))
        if (item.key) {
          option.dataset.key = item.key.toLowerCase()
          option.append(element('kbd', item.key === 'Delete' ? 'Del' : item.key))
        }
        if (item.checked !== undefined) option.setAttribute('aria-pressed', String(item.checked))
        if (item.checked) option.append(element('i', null, 'check'))
        option.disabled = Boolean(item.disabled)
        option.onpointerenter = hideSubmenu
        if (item.children) {
          option.append(element('i', null, 'right'))
          option.setAttribute('aria-haspopup', 'menu')
          function show() {
            hideSubmenu()
            if (option.disabled) return
            option.setAttribute('aria-expanded', 'true')
            submenu = element('div', null, 'side-menu sub')
            for (const child of item.children ?? []) {
              const pick = element('button')
              pick.append(element('span', child.label, 'label'))
              pick.title = child.label
              if (child.checked) pick.append(element('i', null, 'check'))
              pick.onclick = () => { dismiss(); child.run() }
              submenu.append(pick)
            }
            document.body.append(submenu)
            position(submenu, option)
          }
          option.onpointerenter = event => { if (event.pointerType === 'mouse') show() }
          option.onclick = () => { show(); submenu?.querySelector<HTMLButtonElement>('button:enabled')?.focus() }
        } else {
          option.onclick = () => { dismiss(); item.run() }
        }
        menu.append(option)
      }
    } else settingsMenu()
    document.body.append(menu)
    position(menu, button, false, point)
    menu.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
  }

  function settingsMenu() {
    function group(title: string, choices: string[], current: boolean, change: (value: boolean) => void) {
      const parent = element('button', title)
      parent.setAttribute('aria-haspopup', 'menu')
      parent.append(element('i', null, 'right'))
      function show() {
        hideSubmenu()
        parent.setAttribute('aria-expanded', 'true')
        submenu = element('div', null, 'side-menu sub')
        choices.forEach((label, index) => {
          const option = element('button', label)
          const checked = Boolean(index) === current
          option.setAttribute('aria-pressed', String(checked))
          if (checked) option.append(element('i', null, 'check'))
          option.onclick = () => {
            dismiss()
            change(Boolean(index))
            save()
          }
          submenu!.append(option)
        })
        document.body.append(submenu)
        position(submenu, parent)
      }
      parent.onpointerenter = event => { if (event.pointerType === 'mouse') show() }
      parent.onclick = () => { show(); (submenu?.firstElementChild as HTMLElement | null)?.focus() }
      menu!.append(parent)
    }
    group(t('整理侧边栏'), [t('分项目显示'), t('合并显示')], merged, value => { merged = value })
    group(t('聊天排序方式'), [t('最近更新'), t('手动排序')], manual, value => { manual = value })
    const fold = element('button', t('折叠所有项目'))
    fold.onpointerenter = () => submenu?.remove()
    fold.onclick = () => {
      expanded.clear()
      dismiss()
      redraw()
    }
    menu!.append(fold)
    if (hiddenProjects.size) {
      const restore = element('button', t('恢复已移除项目'))
      restore.onpointerenter = () => submenu?.remove()
      restore.onclick = () => {
        dismiss()
        hiddenProjects.clear()
        save()
      }
      menu!.append(restore)
    }
  }

  function heading(id: string, name: string, section: HTMLElement, shown: boolean, toggle: (shown: boolean) => void, create?: HTMLElement | null) {
    const header = element('div', null, 'tree-head')
    const trigger = element('button', name)
    trigger.id = id
    function sync(animate = false) {
      trigger.setAttribute('aria-expanded', String(shown))
      trigger.lastElementChild!.className = shown ? 'chevron' : 'right'
      if (animate) disclose([section], shown)
      else section.hidden = !shown
    }
    trigger.append(element('i'))
    trigger.onclick = () => {
      shown = !shown
      toggle(shown)
      sync(true)
    }
    sync()
    const settings = iconButton('sliders', name + t('显示选项'), event => {
      if (id !== 'pinned-toggle') return openMenu(event.currentTarget as HTMLElement)
      openMenu(event.currentTarget as HTMLElement, [t('最近更新'), t('手动排序')].map((label, index) => ({
        label, checked: pinManual === Boolean(index), run() { pinManual = Boolean(index); save() }
      })))
    })
    settings.setAttribute('aria-expanded', 'false')
    header.append(trigger, settings)
    if (create) header.append(create)
    return header
  }

  function showPreview(line: HTMLElement, populate: (card: HTMLElement) => void) {
    if (dragged || menu || !line.isConnected) return
    const card = preview = element('div', null, 'thread-preview')
    card.onpointerenter = () => clearTimeout(hoverTimer)
    card.onpointerleave = leavePreview
    populate(card)
    document.body.append(card)
    position(card, line)
  }

  async function threadPreview(card: HTMLElement, line: HTMLElement, thread: Thread) {
    const head = element('header')
    head.append(element('strong', chatTitle(thread)), element('time', updatedAt(thread.updated)))
    const description = element('p', t('正在读取最近活动…'))
    const meta = element('footer')
    meta.append(element('i', null, 'folder'), element('span', thread.project || t('独立会话')),
      element('i', null, 'laptop'), element('span', thread.local === false ? t('远程') : t('本地')))
    card.append(head, description, meta)
    let detail = summaries.get(thread.id)
    if (!detail || detail.updated !== thread.updated || detail.until < Date.now()) {
      try {
        const [result] = await request('board', { ids: [thread.id] })
        if (card !== preview) return
        detail = { ...result, updated: thread.updated, until: Date.now() + 15000 }
        if (summaries.size > 100) summaries.delete(summaries.keys().next().value!)
        summaries.set(thread.id, detail)
      } catch { detail = undefined }
    }
    description.textContent = detail?.activity || detail?.title || thread.cwd || t('暂无最近活动')
    if (card === preview && card.isConnected) position(card, line)
  }

  function previewOn(line: HTMLElement, populate: (card: HTMLElement) => void) {
    const schedule = () => {
      clearPreview()
      hoverTimer = setTimeout(() => showPreview(line, populate), 350)
    }
    line.onpointerenter = event => { if (event.pointerType === 'mouse') schedule() }
    line.onpointerleave = leavePreview
    line.addEventListener('focusout', leavePreview)
    line.addEventListener('focusin', event => { if ((event.target as HTMLElement).matches(':focus-visible')) schedule() })
  }

  function sorted<T extends OrderedItem>(items: T[], key: OrderKey = 'order'): T[] {
    if (key === 'order' && !manual || key === 'pinOrder' && !pinManual) return items
    const rank = new Map(orders[key].map((id, index) => [id, index]))
    const position = (item: T) => rank.get(item.id ?? item.path ?? '') ?? Infinity
    return [...items].sort((a, b) => position(a) - position(b))
  }

  function endDrag() {
    dragged?.target?.classList.remove('drop-target', 'insert-before', 'insert-after')
    dragged = undefined
  }

  function draggable<T extends OrderedItem>(handle: HTMLElement, container: HTMLElement, key: OrderKey, item: T, siblings?: T[] | null, assign?: (thread: Thread) => void) {
    const index = siblings?.indexOf(item)
    function move(target: number) {
      if (!siblings || index === undefined || target < 0 || target >= siblings.length || target === index) return
      const ids = siblings.map(entry => entry.id ?? entry.path ?? '')
      const [source] = ids.splice(index, 1)
      ids.splice(target, 0, source!)
      const members = new Set(ids)
      orders[key] = ids.concat(orders[key].filter(id => !members.has(id)))
      save()
    }
    handle.draggable = true
    handle.ondragstart = event => {
      dismiss()
      dragged = { key, item, siblings, index, move }
      const thread = key === 'order' || key === 'pinOrder'
      event.dataTransfer!.effectAllowed = thread ? 'copyMove' : 'move'
      if (thread) event.dataTransfer!.setData('application/x-modex-thread', item.id ?? '')
      event.dataTransfer!.setData('application/x-modex-item', key)
    }
    handle.ondragend = endDrag
    function accepts() {
      if (!dragged || dragged.item === item) return false
      if (assign && (dragged.key === 'order' || dragged.key === 'pinOrder')) return dragged.item.workspace !== item.path
      return siblings && dragged!.key === key && dragged.siblings === siblings
    }
    function insertion(event: DragEvent) {
      const bounds = container.getBoundingClientRect()
      return (index ?? 0) + Number(event.clientY >= bounds.top + bounds.height / 2)
    }
    container.ondragover = event => {
      if (!accepts()) return
      event.preventDefault()
      event.stopPropagation()
      dragged!.target?.classList.remove('drop-target', 'insert-before', 'insert-after')
      if (key === 'projects' && dragged!.key === key) {
        dragged!.target = container
        container.classList.add(insertion(event) === index ? 'insert-before' : 'insert-after')
      } else {
        dragged!.target = handle
        handle.classList.add('drop-target')
      }
      event.dataTransfer!.dropEffect = 'move'
    }
    container.ondragleave = event => {
      if (container.contains(event.relatedTarget as Node | null)) return
      handle.classList.remove('drop-target')
      container.classList.remove('insert-before', 'insert-after')
    }
    container.ondrop = event => {
      if (!accepts()) return
      event.preventDefault()
      event.stopPropagation()
      const source = dragged!
      endDrag()
      if (source.key === key && key === 'projects') {
        const slot = insertion(event)
        source.move(slot > (source.index ?? 0) ? slot - 1 : slot)
      } else if (source.key === key) source.move(index ?? 0)
      else assign?.(source.item as Thread)
    }
    return move
  }

  function decorate(line: HTMLElement, thread: Thread, siblings?: Thread[], inPinned = false) {
    previewOn(line, card => threadPreview(card, line, thread))
    const reorder = (inPinned ? pinManual : manual) && (siblings?.length ?? 0) > 1
    const move = draggable(line, line, inPinned ? 'pinOrder' : 'order', thread, reorder ? siblings : null)
    if (!reorder || !siblings) return
    const index = siblings.indexOf(thread)
    const up = iconButton('up', t('上移会话'), () => move(index - 1))
    const down = iconButton('down', t('下移会话'), () => move(index + 1))
    up.disabled = index === 0
    down.disabled = index === siblings.length - 1
    line.append(up, down)
  }

  function removeProject({ name, path }: { name: string, path: string }) {
    if (!confirm(t('从本机侧栏移除「') + name + t('」？可在项目显示选项中恢复。'))) return
    hiddenProjects.add(path)
    save()
  }

  return {
    heading, decorate, previewOn, sorted, dismiss, openMenu, draggable, hiddenProjects, removeProject,
    get dragging() { return Boolean(dragged) },
    get previewing() { return preview?.matches(':hover') },
    get merged() { return merged },
    reset() { dismiss(); endDrag(); summaries.clear() }
  }
}
