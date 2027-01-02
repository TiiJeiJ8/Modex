import type { AppearanceController, FontFamilies, FontEntry, FontKey, FontLibrary, FontStatus } from './types/appearance.js'

function readStatus(value: unknown): Record<string, FontStatus> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid font status')
  const output: Record<string, FontStatus> = {}
  for (const [id, entry] of Object.entries(value)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw Error('Invalid font status')
    const record = entry as Record<string, unknown>
    const status: FontStatus = {}
    for (const key of ['installed', 'failed', 'cancelable'] as const) {
      if (typeof record[key] === 'boolean') status[key] = record[key]
    }
    if (record.received === null || typeof record.received === 'number' && Number.isFinite(record.received)) status.received = record.received
    output[id] = status
  }
  return output
}

import { locale, t } from './i18n.js'
import { timeoutSignal } from './compat.js'
import { element as node } from './transcript.js'
import { localFonts } from './local-fonts.js'
import { disclose } from './disclosure.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const packages: (FontEntry & { name: string, alias: string, family: string, size: number })[] = [
  { key: 'font', id: 'wenkai', name: '霞鹜文楷', alias: 'LXGW WenKai', family: 'Modex WenKai', preview: 'Modex Text Sample', size: 25928940 },
  { key: 'codeFont', id: 'wenkai-mono', name: '霞鹜文楷等宽', alias: 'LXGW WenKai Mono', family: 'Modex WenKai Mono', preview: 'Modex Code Sample', size: 25957300 }
]

function sample(font: FontEntry) {
  if (font.key === 'codeFont') return 'const id = "0O 1lI";'
  return t('永和九年，岁在癸丑。') + (locale === 'zh-CN' ? ' Aa 123' : '')
}

function sizeLabel(font: FontEntry) {
  return ((font.size ?? 0) / 1e6).toFixed(1) + ' MB'
}

function setupPicker(select: HTMLSelectElement, key: FontKey, families: Record<string, string>, library: FontLibrary) {
  const id = select.id
  const label = byId<HTMLLabelElement>(id + '-title')
  const entries: FontEntry[] = packages.filter(font => font.key === key)
  for (const option of select.options) {
    const value = option.value || 'codex'
    entries.push({ id: value, key, option, preview: families[value] || library.defaults[key] })
  }
  for (const font of entries) {
    if (!font.option) select.add(new Option(t(font.name ?? ''), font.id))
  }
  function title(font: FontEntry) { return font.local ? font.name ?? '' : font.option?.textContent || t(font.name ?? '') }
  const fragment = byId<HTMLTemplateElement>('font-picker').content.cloneNode(true) as DocumentFragment
  const toggle = fragment.querySelector<HTMLButtonElement>('.font-toggle')!
  const panel = fragment.querySelector<HTMLElement>('.font-panel')!
  const input = panel.querySelector<HTMLInputElement>('input[type=search]')!
  const upload = panel.querySelector<HTMLInputElement>('input[type=file]')!
  const importButton = panel.querySelector<HTMLButtonElement>('.font-import')!
  importButton.onclick = () => upload.click()
  upload.onchange = async () => {
    const file = upload.files?.[0]
    upload.value = ''
    if (!file) return
    importButton.querySelector('span')!.textContent = t('正在读取字体…')
    importButton.disabled = true
    try {
      await library.local.importFile(file, key)
    } finally {
      importButton.disabled = false
      importButton.querySelector('span')!.textContent = t('导入本地字体')
    }
  }
  const list = panel.querySelector<HTMLElement>('.font-list')!
  const caption = panel.querySelector<HTMLElement>('.font-caption span')!
  const tabs = panel.querySelectorAll<HTMLButtonElement>('.segments button')
  const labels: Record<string, string> = { all: '全部', builtin: '内置', available: '可下载', installed: '已下载' }
  let filter = 'all'
  panel.id = id + '-panel'
  toggle.id = id + '-toggle'
  toggle.setAttribute('aria-controls', panel.id)
  toggle.firstElementChild!.id = id + '-selection'
  toggle.setAttribute('aria-labelledby', label.id + ' ' + toggle.firstElementChild!.id)
  label.htmlFor = toggle.id
  select.hidden = true
  select.after(toggle)
  select.parentElement!.after(panel)

  function close(focus = true) {
    disclose([panel], false, focus && !panel.hidden)
    toggle.setAttribute('aria-expanded', 'false')
    if (focus) toggle.focus({ preventScroll: true })
  }

  function render() {
    const current = library.appearance.get()[key]
    const choices = [...library.local.entries(key), ...entries]
    toggle.firstElementChild!.textContent = title(choices.find(font => font.id === current) ?? entries.find(font => font.id === 'codex')!)
    if (panel.hidden) return
    const search = t(key === 'font' ? '搜索界面字体' : '搜索代码字体')
    input.placeholder = search
    input.setAttribute('aria-label', search)
    const query = input.value.trim().toLowerCase()
    panel.querySelector('.segments')!.setAttribute('aria-label', t('字体筛选'))
    panel.querySelector('.font-done span')!.textContent = t('完成')
    importButton.querySelector('span')!.textContent = t(importButton.disabled ? '正在读取字体…' : '导入本地字体')
    for (const tab of tabs) {
      tab.textContent = t(labels[tab.value] ?? '')
      tab.setAttribute('aria-pressed', String(tab.value === filter))
    }
    const scroll = list.scrollTop
    const focused = document.activeElement?.closest<HTMLElement>('.font-choice')
    const action = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.action : undefined
    list.replaceChildren()
    let count = 0
    for (const font of choices) {
      const status = library.status?.[font.id]
      const installed = font.local || status?.installed
      if (installed) count++
      if (filter === 'builtin' && (font.size || font.local) || filter === 'installed' && !installed ||
          filter === 'available' && (!font.size || installed)) continue
      const name = title(font)
      if (![name, font.name, font.alias, font.file, font.id].join(' ').toLowerCase().includes(query)) continue
      const row = node('div', null, 'font-choice')
      row.dataset.id = font.id
      const face = node('button', null, 'font-face')
      const example = node('small', sample(font))
      if (font.local) library.local.load(font)
      example.style.fontFamily = font.preview
      const heading = node('strong', name)
      if (font.local) heading.append(node('span', t('已导入'), 'font-origin'))
      face.append(heading, example)
      row.append(face)
      function control(action: string, icon: string, text: string, click: (event: PointerEvent) => void) {
        const button = node('button', null, action === 'download' ? 'pref-action' : 'icon')
        button.dataset.action = action
        button.title = text + ' ' + name
        button.setAttribute('aria-label', button.title)
        button.append(node('i', null, icon))
        button.onclick = click
        row.append(button)
        return button
      }
      if (status?.received != null) {
        face.disabled = true
        const progress = node('progress')
        progress.max = font.size ?? 0
        progress.value = status.received
        progress.setAttribute('aria-label', name)
        row.append(progress)
        if (status.cancelable) control('cancel', 'close', t('取消下载'), () => library.change(font, 'cancel'))
      } else if (font.size && !installed) {
        face.onclick = () => library.confirm(font, false)
        const button = control('download', 'download', t(status?.failed ? '重试下载' : '下载'), face.onclick)
        button.append(status?.failed ? t('重试下载') : sizeLabel(font))
        button.disabled = face.disabled = !status || library.pending.has(font.id)
      } else {
        face.setAttribute('aria-pressed', String(current === font.id))
        face.onclick = () => {
          library.select(font, name)
          close()
        }
        if (current === font.id) row.append(node('i', null, 'check'))
        if (font.local) {
          control('details', 'info', t('字体信息'), () => library.local.show(font, 'details'))
          control('remove', 'trash', t('移除'), () => library.local.show(font, 'remove'))
        } else if (installed) control('remove', 'trash', t('卸载'), () => library.confirm(font, true))
      }
      list.append(row)
      if (focused?.dataset.id === font.id) {
        const button = action ? row.querySelector<HTMLButtonElement>('[data-action="' + action + '"]') : face
        button?.focus({ preventScroll: true })
      }
    }
    if (!list.childElementCount) list.append(node('p', t('没有匹配的字体')))
    list.scrollTop = scroll
    caption.textContent = library.error ? t('字体库暂时不可用') : library.status ? t('已添加') + ' · ' + count : t('正在读取字体库…')
  }

  toggle.onclick = () => {
    if (toggle.getAttribute('aria-expanded') === 'true') return close()
    library.closeAll()
    panel.hidden = false
    toggle.setAttribute('aria-expanded', 'true')
    input.value = ''
    filter = 'all'
    render()
    list.scrollTop = 0
    panel.scrollIntoView({ block: 'nearest' })
    library.refresh()
  }
  panel.querySelector<HTMLButtonElement>('.font-done')!.onclick = () => close()
  for (const tab of tabs) tab.onclick = () => {
    filter = tab.value
    render()
    list.scrollTop = 0
  }
  input.oninput = () => {
    render()
    list.scrollTop = 0
  }
  return { panel, close, render }
}

export function setupFonts(appearance: AppearanceController, families: FontFamilies) {
  const settings = byId<HTMLDialogElement>('preferences')
  const modal = byId<HTMLDialogElement>('confirm-font')
  const auto = byId<HTMLInputElement>('font-auto')
  const confirmButton = byId<HTMLButtonElement>('font-confirm')
  const notice = byId<HTMLDialogElement>('font-notice')
  const message = node('div', null, 'font-message')
  message.setAttribute('role', 'status')
  message.hidden = true
  settings.append(message)
  const styles = getComputedStyle(document.documentElement)
  const defaults = { font: styles.getPropertyValue('--font-family'), codeFont: styles.getPropertyValue('--code-font') }
  const pending = new Set<string>()
  const downloads = new Map<string, { apply: boolean, previous: string }>()
  const faces = new Map<string, FontFace>()
  const local = localFonts({ appearance, families, sample, tell, select, render })
  const library: FontLibrary = { appearance, defaults, pending, select, confirm, change, refresh, closeAll, local }
  const pickers = [setupPicker(byId<HTMLSelectElement>('font-family'), 'font', families.font, library),
    setupPicker(byId<HTMLSelectElement>('code-font-family'), 'codeFont', families.codeFont, library)]
  let timer: ReturnType<typeof setTimeout> | undefined
  let poll: ReturnType<typeof setTimeout> | undefined
  let generation = 0

  function tell(text: string, undo?: () => void) {
    message.textContent = text
    message.hidden = false
    if (undo) {
      const button = node('button', t('撤销'))
      button.onclick = () => { undo(); message.hidden = true }
      message.append(button)
    }
    clearTimeout(timer)
    timer = setTimeout(() => { message.hidden = true }, 5000)
  }
  function closeAll() {
    for (const picker of pickers) picker.close(false)
  }
  function render() {
    for (const picker of pickers) picker.render()
  }
  function select(font: FontEntry, name: string) {
    const old = appearance.get()[font.key]
    if (old === font.id) return
    appearance.update({ [font.key]: font.id })
    const undo = () => {
      const previous = packages.find(item => item.id === old)
      const available = Object.hasOwn(families[font.key], old) && (!previous || library.status?.[old]?.installed)
      appearance.update({ [font.key]: available ? old : 'codex' })
    }
    tell(t('已应用') + ' ' + name, undo)
  }
  function confirm(font: FontEntry, remove: boolean) {
    const name = t(font.name ?? '')
    byId('font-heading').textContent = t(remove ? '卸载' : '下载') + ' ' + name + (locale === 'en' ? '?' : '？')
    byId('font-description').textContent = font.alias + ' · Regular · v1.530 · ' + sizeLabel(font)
    const preview = modal.querySelector<HTMLElement>('.visual-sample')!
    preview.style.fontFamily = font.preview
    preview.textContent = sample(font)
    byId('font-scope').textContent = t(remove ? '从主机移除此字体，使用该字体的设备将恢复默认字体。' : '从 GitHub 下载到 Modex 主机，供已配对的设备使用。')
    auto.parentElement!.hidden = remove
    auto.checked = true
    auto.nextElementSibling!.textContent = t(font.key === 'font' ? '下载后设为界面字体' : '下载后设为代码字体')
    confirmButton.classList.toggle('remove', remove)
    const updateLabel = () => { confirmButton.textContent = t(remove ? '卸载' : auto.checked ? '下载并应用' : '下载') }
    auto.onchange = updateLabel
    updateLabel()
    confirmButton.onclick = () => {
      modal.close()
      change(font, remove ? 'remove' : 'install', auto.checked)
    }
    modal.showModal()
  }
  byId('font-license').onclick = async () => {
    const text = notice.querySelector('pre')!
    notice.showModal()
    try {
      const response = await fetch('/lxgw-ofl.txt', { signal: timeoutSignal(8000) })
      if (!response.ok) throw Error()
      text.textContent = await response.text()
    } catch { text.textContent = t('无法读取字体许可。') }
  }

  function syncFaces() {
    for (const font of packages) {
      const selected = appearance.get()[font.key] === font.id
      const status = library.status?.[font.id]
      const existing = faces.get(font.id)
      if (!selected || status && !status.installed) {
        if (existing) document.fonts.delete(existing)
        faces.delete(font.id)
        if (selected && status && !status.installed) appearance.update({ [font.key]: 'codex' })
      } else if (status?.installed && !existing) {
        const face = new FontFace(font.family, 'url("/fonts/' + font.id + '")', { display: 'swap' })
        faces.set(font.id, face)
        document.fonts.add(face)
        face.load().catch(() => {
          if (faces.get(font.id) !== face) return
          appearance.update({ [font.key]: 'codex' })
          tell(t('无法加载字体，请重试。'))
          refresh()
        })
      }
    }
  }

  async function change(font: FontEntry, action: string, apply = false) {
    if (pending.has(font.id)) return
    pending.add(font.id)
    generation++
    if (action === 'cancel') downloads.delete(font.id)
    render()
    try {
      const response = await fetch('/fonts/' + font.id + '/' + action, { method: 'POST', signal: timeoutSignal(10000) })
      if (!response.ok) throw Error()
      if (action === 'install') downloads.set(font.id, { apply, previous: appearance.get()[font.key] })
      if (action === 'remove') tell(t('已卸载') + ' ' + t(font.name ?? ''))
    } catch { tell(t('无法更新字体，请检查主机连接后重试。')) }
    finally {
      pending.delete(font.id)
      refresh()
    }
  }

  async function refresh() {
    clearTimeout(poll)
    const request = ++generation
    try {
      const response = await fetch('/fonts', { signal: timeoutSignal(8000) })
      if (!response.ok) throw Error()
      const value: unknown = await response.json()
      const status = readStatus(value)
      if (request !== generation) return
      const previous = library.status
      const progressOnly = previous && !library.error && packages.every(({ id }) => {
        const before = previous[id]
        const after = status[id]
        return before?.installed === after?.installed && before?.failed === after?.failed &&
          before?.cancelable === after?.cancelable && (before?.received == null) === (after?.received == null)
      })
      library.error = false
      library.status = status
      if (progressOnly && packages.some(font => status[font.id]?.received != null)) {
        for (const progress of settings.querySelectorAll<HTMLProgressElement>('.font-choice progress')) {
          progress.value = status[progress.parentElement!.dataset.id!]?.received ?? 0
        }
        poll = setTimeout(refresh, 500)
        return
      }
      for (const font of packages) {
        const job = downloads.get(font.id)
        const result = status[font.id]
        if (!job || result?.received != null) continue
        downloads.delete(font.id)
        if (result?.installed) {
          if (job.apply && appearance.get()[font.key] === job.previous) select(font, t(font.name ?? ''))
          else tell(t('已下载') + ' ' + t(font.name ?? ''))
        } else if (result?.failed) tell(t('字体下载或校验失败，请重试。'))
      }
      syncFaces()
    } catch { library.error = true }
    if (request !== generation) return
    render()
    if (downloads.size || Object.values(library.status ?? {}).some(status => status.received != null)) {
      poll = setTimeout(refresh, library.error ? 3000 : 500)
    }
  }
  settings.addEventListener('cancel', event => {
    const open = pickers.find(picker => !picker.panel.hidden && !picker.panel.inert)
    if (open) { event.preventDefault(); open.close() }
  })
  settings.addEventListener('close', closeAll)
  byId('sections').addEventListener('click', closeAll)
  byId('visual-reset').addEventListener('click', () => {
    closeAll()
    message.hidden = true
    for (const job of downloads.values()) job.apply = false
  })
  appearance.subscribe(() => { syncFaces(); render() })
  window.addEventListener('modex-language', render)
  window.addEventListener('modex-connected', refresh)
  window.addEventListener('focus', () => { if (library.status) refresh() })
}
