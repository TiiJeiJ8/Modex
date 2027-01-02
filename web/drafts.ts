import type { HostRequest, HostParams, Thread, View } from './host.js'
import type { DraftEntry, DraftAttachment, DraftAnnotation, EditRecovery, EditRecoveryItem, EditRecoveryImage } from './types/draft.js'
import { restoreDraft, restoreAnnotations, restoreAttachment } from './draft-data.js'

type Toast = (text: string, style?: string) => void
interface DraftContext { fields: HostParams['commands'], cwd?: string | undefined, threads: Thread[] }

function readRecord(key: string, saved = local.get(key)) {
  try { return restoreDraft(JSON.parse(saved ?? 'null')) } catch { return undefined }
}

import { t } from './i18n.js'
import {
  local, session, prefix, draftKey, draftKeys, versionPrefix, copyPrefix,
  loadPosition, saveDraft, saveEdit, editDelivered
} from './storage.js'
import { element, showMedia } from './transcript.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const draft = byId<HTMLTextAreaElement>('draft')
const strip = byId('attachments')
const limit = 8
const copies = byId('saved-drafts')

export function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1048576) return Math.ceil(bytes / 1024) + ' KB'
  return (bytes / 1048576).toFixed(1) + ' MB'
}

export function createDrafts(update: () => void, toast: Toast, request: HostRequest, restored: () => void, context: () => DraftContext) {
  const entries = new Map<string, DraftEntry>()
  let device: string | null | undefined
  let selected: DraftEntry | undefined
  let warned = false
  let ids: Set<string> | undefined

  function clear() {
    for (const key of local.keys()) {
      if (key.startsWith(prefix)) local.set(key)
    }
    entries.clear()
    copies.replaceChildren()
    copies.hidden = true
    strip.replaceChildren()
    strip.hidden = true
    draft.value = ''
    selected = undefined
    device = undefined
    ids = undefined
  }

  function use(id: string | null) {
    if (device === id) return
    if (local.get(prefix + 'device') !== id) {
      clear()
      session.set('thread')
      local.set(prefix + 'device', id)
    }
    device = id
  }

  function save(entry = selected) {
    if (!entry || entries.get(entry.threadId) !== entry) return false
    entry.dirty = !saveDraft(entry)
    if (entry.dirty && !warned) toast(t('设备存储空间不足，草稿仅在当前页面保留。'))
    warned = entry.dirty
    return !entry.dirty
  }

  function load(threadId: string, key: string): DraftEntry {
    const saved = local.get(key)
    let stored: ReturnType<typeof restoreDraft>
    try { stored = restoreDraft(JSON.parse(saved ?? 'null')) } catch {}
    const files = Array.isArray(stored?.files) ? stored.files.filter(file => file?.id && (file.indexed || !ids || ids.has(file.id))) : []
    return { key, saved, threadId, files, text: stored?.text ?? '', operation: stored?.operation,
      top: loadPosition(threadId, stored?.top), annotations: restoreAnnotations(stored?.annotations),
      mode: stored?.mode, ask: typeof stored?.ask === 'boolean' ? stored.ask : undefined,
      mentions: Array.isArray(stored?.mentions) ? stored.mentions : [] }
  }

  function select(id?: string | null, move = false): DraftEntry {
    const threadId = id ?? ''
    const key = draftKey(threadId)
    if (move && selected) {
      const previous = selected.key
      const saved = selected.saved
      entries.delete(selected.threadId)
      Object.assign(selected, { key, threadId, saved: null, top: undefined })
      entries.set(threadId, selected)
      if (save() && saved && local.get(previous) === saved) local.set(previous)
    }
    const cached = entries.get(threadId)
    // Reopening the visible thread on tab focus must keep this tab's editing base.
    if (!cached || (!move && cached !== selected && !cached.dirty && !cached.files.some(file => !file.id))) {
      const latest = cached?.saved && local.get(cached.key) === cached.saved
      if (!latest) entries.set(threadId, load(threadId, draftKeys(threadId)[0] ?? key))
    }
    selected = entries.get(threadId)!
    if (!move && selected.text !== draft.value) draft.value = selected.text
    render()
    renderCopies()
    return selected
  }

  function keepEdit(edit: EditRecovery, item: EditRecoveryItem) {
    if (local.get(prefix + 'device') === device) {
      const key = saveEdit(edit, item)
      if (key) return key
    }
    toast(t('无法保存修改副本，请释放设备存储空间后重试。'))
    return undefined
  }

  function otherDrafts() {
    if (!selected) return []
    const entry = selected
    const start = copyPrefix(entry.threadId)
    const keys = local.keys()
    const edits = keys.filter(key => key.startsWith(start))
    return [...edits, ...draftKeys(entry.threadId, keys).filter(key => key !== entry.key)]
  }

  async function checkEdits(view: View | undefined) {
    const entry = selected
    if (!view || !entry || entry.threadId !== view.id) return
    clearTimeout(entry.retry)
    const start = copyPrefix(view.id)
    for (const key of local.keys().filter(key => key.startsWith(start))) {
      const edit = readRecord(key)
      if (!edit?.turnId || !edit.operation || edit.state === 'failed') continue
      let state
      try { state = await request('receipt', { operation: edit.operation }) } catch { return }
      if (entry !== selected) return
      if (readRecord(key)?.operation !== edit.operation) continue
      if (state === 'pending') {
        clearTimeout(entry.retry)
        entry.retry = setTimeout(() => checkEdits(view), 1500)
        continue
      }
      if (state === 'accepted' || (state === 'unknown' && editDelivered({ ...edit, threadId: edit.threadId ?? '', turnId: edit.turnId, operation: edit.operation, text: edit.text ?? '' }, view))) {
        local.set(key)
        toast(t('消息已发送'), 'success')
      } else if (edit.state !== state) {
        edit.state = state
        local.set(key, JSON.stringify(edit))
      }
    }
    renderCopies()
  }

  function restoreCopy(key: string) {
    if (!selected) return
    if (draft.readOnly || selected.files.some(file => !file.id)) return
    if (selected.dirty && !save()) return
    const copy = load(selected.threadId, key)
    const record = readRecord(key)
    if (!record || copy.saved !== local.get(key)) return renderCopies()
    if (record.turnId) {
      if (record.state === 'pending') return
      copy.operation = undefined
    }
    // Switching copies leaves the ordinary draft intact, even during an edit recovery.
    if (!saveDraft(copy)) return toast(t('设备存储空间不足，保存失败。'))
    if (copy.files.length < (record.files?.length ?? 0)) toast(t('部分附件已失效或来自其他设备，请重新添加后发送。'))
    entries.set(copy.threadId, copy)
    select(copy.threadId)
    restored()
  }

  function renderCopies() {
    copies.replaceChildren()
    for (const key of otherDrafts()) {
      const saved = local.get(key)
      const record = readRecord(key, saved)
      if (!record) continue
      const row = element('details')
      const checking = record.turnId && record.state === 'pending'
      const title = !record.turnId ? '另一份草稿' : checking ? '正在核对发送状态…' :
        record.state === 'unknown' ? '修改结果待确认，请先核对会话' : '未发送的修改'
      const summary = element('summary', t(title))
      const value = element('textarea')
      value.readOnly = true
      value.setAttribute('aria-label', t(title))
      value.value = record.text || record.files?.map(file => file.name).join(', ') || ''
      const restore = element('button', t('放入草稿'))
      restore.disabled = Boolean(checking)
      restore.onclick = () => restoreCopy(key)
      const discard = element('button', t('丢弃副本'))
      discard.disabled = Boolean(checking || (!record.turnId && record.operation))
      discard.onclick = () => {
        if (confirm(t('确定丢弃这份副本？')) && local.get(key) === saved) local.set(key)
        renderCopies()
      }
      row.append(summary, value, restore, discard)
      copies.append(row)
    }
    copies.hidden = !copies.childElementCount
  }

  window.addEventListener('storage', event => {
    if (!selected || event.key === selected.key || !event.key?.startsWith(prefix)) return
    const id = selected.threadId
    if (event.key.startsWith(copyPrefix(id)) || event.key.startsWith(versionPrefix(id)) || event.key === draftKey(id)) renderCopies()
  })

  function reconcile(available: readonly string[]) {
    ids = new Set(available)
    let removed = false
    for (const entry of entries.values()) {
      const keep = entry.files.filter(file => !file.id || file.indexed || ids!.has(file.id))
      if (keep.length === entry.files.length) continue
      entry.files = keep
      if (entry === selected) removed = true
      save(entry)
    }
    if (removed) {
      render()
      toast(t('草稿中已清理的附件已移除。'))
    }
  }

  function render() {
    if (!selected) return
    strip.replaceChildren()
    for (const file of selected.files) {
      const tile = element('div', null, 'tile')
      const image = file.kind === 'image'
      const tag = file.indexed ? 'div' : file.id && !image ? 'a' : 'button'
      const preview = element(file.matches ? 'select' : tag, null, 'attachment')
      preview.title = file.name ?? ''
      if (preview instanceof HTMLButtonElement) preview.type = 'button'
      if (file.indexed) {
        preview.title = file.path ?? ''
        const label = element('span', file.name)
        label.append(element('small', t('项目索引') + ' · ' + formatSize(file.size ?? 0)))
        preview.append(element('i', null, 'file'), label)
      } else if (file.matches && preview instanceof HTMLSelectElement) {
        preview.add(new Option(t('选择项目文件'), ''))
        for (const path of file.matches) preview.add(new Option(path, path))
        preview.onchange = () => { if (preview.value && selected) indexFile(selected, file, preview.value) }
      } else if (image) {
        const thumbnail = element('img')
        thumbnail.src = file.url ?? ''
        thumbnail.alt = file.name ?? ''
        preview.append(thumbnail)
        preview.onclick = () => showMedia({ name: file.name ?? '', kind: file.kind ?? 'image', url: file.url ?? '' })
      } else {
        const label = element('span', file.name)
        const size = file.size == null ? t('已上传') : formatSize(file.size ?? 0)
        label.append(element('small', file.failed ? t('上传失败 · 点按重试') : file.id ? size : t('正在上传…')))
        preview.append(element('i', null, 'file'), label)
        if (file.id && preview instanceof HTMLAnchorElement) {
          preview.href = file.url ?? ''
          preview.download = file.name ?? ''
        } else if (file.failed) {
          preview.classList.add('failed')
          preview.onclick = () => { if (selected) upload(selected, file) }
        } else if (preview instanceof HTMLButtonElement) preview.disabled = true
      }
      const remove = element('button', null, 'remove')
      remove.type = 'button'
      remove.setAttribute('aria-label', t('移除 ') + file.name)
      remove.append(element('i', null, 'close'))
      remove.disabled = Boolean(selected.operation)
      remove.onclick = () => {
        if (!selected) return
        file.controller?.abort()
        selected.files.splice(selected.files.indexOf(file), 1)
        save()
        render()
      }
      tile.append(preview, remove)
      strip.append(tile)
    }
    update()
  }

  function indexFile(entry: DraftEntry, file: DraftAttachment, path: string) {
    if (!file.source) return
    const index = entry.files.indexOf(file)
    if (index < 0) return
    entry.files[index] = { indexed: true, id: 'index:' + path, name: file.name, size: file.source.size, path, cwd: file.cwd }
    save(entry)
    if (entry === selected) render()
  }

  async function upload(entry: DraftEntry, file: DraftAttachment) {
    if (!file.source) return
    file.failed = false
    file.controller = new AbortController()
    if (entry === selected) render()
    try {
      if (file.source.size > 50 * 1048576) {
        const { fields, cwd } = context()
        file.cwd = cwd
        const results = await request('complete', { ...fields, kind: '@', query: file.name ?? '', size: file.source.size })
        if (!entry.files.includes(file)) return
        file.matches = results.filter((item): item is Extract<typeof item, { type: 'file' }> => item.type === 'file' && item.name === file.name && item.size === file.source!.size).map(item => item.path)
        if (file.matches.length === 1) return indexFile(entry, file, file.matches[0]!)
        if (!file.matches.length) {
          entry.files.splice(entry.files.indexOf(file), 1)
          toast(t('超过 50 MB，请将文件放入当前项目并重新选择。'))
        }
        if (entry === selected) render()
        return
      }
      const response = await fetch('/upload', {
        method: 'POST', headers: { 'X-File-Name': encodeURIComponent(file.name ?? '') },
        body: file.source, signal: file.controller.signal
      })
      if (response.status === 507) toast(t('上传缓存空间不足，请在设置中清理或提高上限。'))
      if (!response.ok) throw new Error()
      const value: unknown = await response.json()
      const result = restoreAttachment(value)
      if (!result?.id || !result.name || !result.url || !result.kind) throw Error('Invalid upload response')
      if (!entry.files.includes(file)) return
      entry.files[entry.files.indexOf(file)] = result
      ids?.add(result.id)
      save(entry)
    } catch {
      file.failed = true
    }
    if (entry === selected) render()
  }

  function add(files: Iterable<File>) {
    if (!selected || selected.operation || draft.readOnly) return
    for (const source of files) {
      if (selected.files.length >= limit) return toast(t('每条消息最多添加 8 个附件。'))
      if (!source.size) {
        toast(t('请选择非空文件。'))
        continue
      }
      const file = { source, name: source.name || t('粘贴的图片') }
      selected.files.push(file)
      upload(selected, file)
    }
  }

  for (const picker of document.querySelectorAll<HTMLButtonElement>('[data-pick]')) {
    const input = byId<HTMLInputElement>(picker.dataset.pick!)
    picker.onclick = () => {
      byId<HTMLDetailsElement>('insert').open = false
      input.click()
    }
    input.onchange = () => {
      if (input.files) add(input.files)
      input.value = ''
    }
  }
  draft.onpaste = event => {
    if (!event.clipboardData?.files.length) return
    event.preventDefault()
    add(event.clipboardData.files)
  }
  const chat = byId('chat')
  const hint = byId('chat-drop')
  const threadType = 'application/x-modex-thread'
  const assetType = 'application/x-modex-asset'
  const hide = () => { hint.hidden = true }
  function accepts(event: DragEvent) {
    return event.dataTransfer?.types.some(type => ['Files', threadType, assetType].includes(type))
  }
  function available() {
    return selected && !draft.readOnly && !byId('composer').hidden && byId('chat-loading').hidden
  }
  chat.ondragenter = chat.ondragover = event => {
    if (!accepts(event)) return
    event.preventDefault()
    hint.hidden = !available()
    event.dataTransfer!.dropEffect = hint.hidden ? 'none' : 'copy'
  }
  chat.ondragleave = event => { if (!(event.relatedTarget instanceof Node) || !chat.contains(event.relatedTarget)) hide() }
  window.addEventListener('dragend', hide)
  window.addEventListener('blur', hide)
  chat.ondrop = async event => {
    hide()
    if (!accepts(event)) return
    event.preventDefault()
    if (!available() || !selected || !event.dataTransfer) return
    const data = event.dataTransfer
    const id = data.getData(threadType)
    if (id) {
      const thread = context().threads.find(item => item.id === id)
      if (!thread) return
      const title = (thread.title ?? '').replace(/[\[\]\r\n]/g, ' ').trim() || id
      let marker = '@' + title
      if (selected.mentions.some(ref => ref.marker === marker && (ref.type !== 'thread' || ref.id !== id))) marker += ' · ' + id.slice(-8)
      const space = draft.selectionStart && !/\s$/.test(draft.value.slice(0, draft.selectionStart)) ? ' ' : ''
      if (draft.value.length + marker.length + 2 > draft.maxLength) return toast(t('消息已达到长度上限。'))
      if (!selected.mentions.some(ref => ref.marker === marker)) selected.mentions.push({ type: 'thread', id, marker })
      draft.setRangeText(space + marker + ' ', draft.selectionStart, draft.selectionEnd, 'end')
      draft.dispatchEvent(new Event('input', { bubbles: true }))
      draft.focus()
    } else if (data.getData(assetType)) {
      const entry = selected
      try {
        const value: unknown = JSON.parse(data.getData(assetType))
        if (!value || typeof value !== 'object' || !('url' in value) || !('name' in value) ||
            typeof value.url !== 'string' || typeof value.name !== 'string') return
        const { url, name } = value
        if (!/^\/(resource|upload)\/[\w-]+$/.test(url)) return
        const response = await fetch(url)
        if (!response.ok) throw new Error()
        const blob = await response.blob()
        if (entry === selected) add([new File([blob], name, { type: blob.type })])
      } catch { toast(t('部分附件已失效或来自其他设备，请重新添加后发送。')) }
    } else add(data.files)
  }

  function finish(entry: DraftEntry, accepted: boolean) {
    entry.operation = undefined
    if (accepted) {
      entry.text = ''
      entry.annotations = []
      entry.mentions = []
      entry.mode = undefined
      entry.ask = undefined
      entry.files = []
      if (selected === entry) draft.value = ''
    }
    save(entry)
    if (entry === selected) render()
  }

  function edit(text: string, attachments: EditRecoveryImage[], annotations: DraftAnnotation[] = []) {
    if (!selected) return
    if (selected.files.some(file => !file.id)) return toast(t('请先处理草稿中正在上传或失败的附件。'))
    if ((selected.text || selected.files.length || selected.annotations.length) && !confirm(t('用这条消息替换当前草稿？'))) return
    const files = attachments.filter((asset): asset is EditRecoveryImage & { uploadId: string } =>
      typeof asset.uploadId === 'string' && Boolean(ids?.has(asset.uploadId)))
    selected.files = files.map(({ uploadId, name, kind }) => ({ id: uploadId, name, kind, url: '/upload/' + uploadId }))
    selected.annotations = typeof structuredClone === 'function' ? structuredClone(annotations) : JSON.parse(JSON.stringify(annotations))
    selected.mentions = []
    selected.text = draft.value = text
    save()
    render()
    if (files.length < attachments.length) toast(t('部分附件已失效或来自其他设备，请重新添加后发送。'))
    return true
  }

  return { use, clear, select, save, render, reconcile, finish, edit, keepEdit, checkEdits, get current() { return selected } }
}
