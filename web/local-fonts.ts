import type { AppearanceController, FontFamilies, FontMetadata, LocalFontRecord, FontEntry, FontKey, LocalFontLibrary } from './types/appearance.js'
import type { FontMetadataRequest } from './types/font-metadata.js'

interface LocalFontOptions {
  appearance: AppearanceController
  families: FontFamilies
  sample(font: FontEntry): string
  tell(text: string, undo?: () => void): void
  select(font: FontEntry, name: string): void
  render(): void
}

function readMetadata(value: unknown): FontMetadata {
  if (!value || typeof value !== 'object') return {}
  const record = value as Record<string, unknown>
  const result: FontMetadata = {}
  for (const key of ['name', 'alias', 'author', 'copyright', 'license'] as const) {
    if (typeof record[key] === 'string') result[key] = record[key]
  }
  if (typeof record.weight === 'number' && Number.isFinite(record.weight)) result.weight = record.weight
  return result
}

function isLocalFont(value: unknown): value is LocalFontRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string' && /^local-[a-f0-9-]{36,64}$/.test(record.id) &&
    typeof record.name === 'string' && typeof record.file === 'string' && record.blob instanceof Blob
}

import { locale, t } from './i18n.js'
import { randomId } from './compat.js'

function metadata(buffer: ArrayBuffer): Promise<FontMetadata> {
  return new Promise(resolve => {
    const worker = new Worker('/font-metadata.js', { type: 'module' })
    function finish(info: FontMetadata) {
      worker.terminate()
      clearTimeout(timer)
      resolve(info)
    }
    const timer = setTimeout(() => finish({}), 15000)
    worker.onmessage = (event: MessageEvent<unknown>) => finish(readMetadata(event.data))
    worker.onerror = event => { event.preventDefault(); finish({}) }
    const request: FontMetadataRequest = { buffer, chinese: locale === 'zh-CN' }
    worker.postMessage(request, [buffer])
  })
}

// Store blobs in the current origin. Resolve writes only after the transaction commits.
function store<T>(operation: (table: IDBObjectStore) => IDBRequest<T>, write = false): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('modex.fonts', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('fonts', { keyPath: 'id' })
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      try {
        const tx = db.transaction('fonts', write ? 'readwrite' : 'readonly')
        const result = operation(tx.objectStore('fonts'))
        tx.oncomplete = () => resolve(result.result)
        tx.onabort = () => reject(tx.error)
      } catch (error) { reject(error) }
      finally { db.close() }
    }
  })
}

export function localFonts({ appearance, families, sample, tell, select, render }: LocalFontOptions): LocalFontLibrary {
  const dialog = document.getElementById('local-font') as HTMLDialogElement
  const settings = document.getElementById('preferences') as HTMLDialogElement
  const auto = dialog.querySelector('input')!
  const submit = dialog.querySelector<HTMLButtonElement>('.primary')!
  const cancel = dialog.querySelector<HTMLButtonElement>('[data-dismiss]')!
  const records = new Map<string, LocalFontRecord>()
  const faces = new Map<string, FontFace | null>()
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('modex.fonts') : null
  let preview: FontFace | null | undefined
  let reading = false, revision = 0

  function register(record: LocalFontRecord, face?: FontFace | null) {
    const { id } = record
    records.set(id, record)
    families.font[id] = '"' + id + '", system-ui, sans-serif'
    families.codeFont[id] = '"' + id + '", monospace'
    if (face) {
      faces.set(id, face)
      document.fonts.add(face)
    }
  }

  function forget(id: string) {
    const face = faces.get(id)
    if (face) document.fonts.delete(face)
    faces.delete(id)
    records.delete(id)
    delete families.font[id]
    delete families.codeFont[id]
  }

  async function load({ id }: Pick<FontEntry, 'id'>) {
    if (faces.has(id)) return
    const record = records.get(id)
    if (!record) return
    faces.set(id, null)
    try {
      const face = await new FontFace(id, await record.blob.arrayBuffer()).load()
      if (records.get(id) !== record) return
      document.fonts.add(face)
      faces.set(id, face)
    } catch {
      faces.delete(id)
      tell(t('无法加载字体，请重试。'))
    }
  }

  function reconcile() {
    const patch: Partial<Record<FontKey, string>> = {}
    for (const key of ['font', 'codeFont'] as const) {
      const id = appearance.get()[key]
      if (!id.startsWith('local-')) continue
      if (records.has(id)) {
        patch[key] = id
        load(records.get(id)!)
      } else {
        delete families[key][id]
        patch[key] = 'codex'
      }
    }
    if (Object.keys(patch).length) appearance.update(patch)
    else render()
  }

  async function restore() {
    const request = ++revision
    try {
      const values: unknown = await store(table => table.getAll())
      const saved = Array.isArray(values) ? values.filter(isLocalFont).map(record => ({
        ...readMetadata(record), id: record.id, name: record.name, file: record.file, blob: record.blob
      })) : []
      if (request !== revision) return
      const ids = new Set(saved.map(record => record.id))
      for (const id of records.keys()) if (!ids.has(id)) forget(id)
      for (const record of saved) {
        if (!records.has(record.id) && /^local-[a-f0-9-]{36,64}$/.test(record.id)) register(record)
      }
      reconcile()
    } catch { if (settings.open) tell(t('无法读取本地字体库。')) }
  }
  const ready = restore()
  if (channel) channel.onmessage = restore
  appearance.subscribe(state => {
    for (const id of [state.font, state.codeFont]) if (records.has(id)) load(records.get(id)!)
  })

  function entries(key: FontKey) {
    return Array.from(records.values(), record => ({ ...record, key, local: true, preview: families[key][record.id] ?? '' }))
  }

  async function importFile(file: File, key: FontKey) {
    if (reading || dialog.open) return
    reading = true
    try {
      await ready
      if (file.size > 128 * 1024 * 1024) return tell(t('字体文件不能超过 128 MB。'))
      if (!/\.(ttf|otf|woff2)$/i.test(file.name) || !file.size) throw Error()
      const buffer = await file.arrayBuffer()
      const signature = new DataView(buffer).getUint32(0)
      if (![0x00010000, 0x74727565, 0x4f54544f, 0x774f4632].includes(signature)) throw Error()
      const id = 'local-' + (crypto.subtle ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)),
        byte => byte.toString(16).padStart(2, '0')).join('') : randomId())
      if (records.has(id)) return tell(t('此字体已导入。'))
      if (!crypto.subtle) {
        const bytes = new Uint8Array(buffer)
        for (const record of records.values()) {
          if (record.blob.size !== file.size) continue
          const saved = new Uint8Array(await record.blob.arrayBuffer())
          if (bytes.every((value, index) => value === saved[index])) return tell(t('此字体已导入。'))
        }
      }
      const face = await new FontFace(id, buffer).load()
      const info = await metadata(buffer)
      if (!settings.open) return
      const record = { ...info, id, name: info.name || file.name.replace(/\.[^.]+$/, ''),
        file: file.name, blob: file.slice() }
      preview = face
      document.fonts.add(face)
      show({ ...record, key, preview: id }, 'import')
    } catch { tell(t('请选择有效的 TTF、OTF 或 WOFF2 字体文件。')) }
    finally { reading = false }
  }

  function show(font: FontEntry, action: 'import' | 'remove' | 'details') {
    const importing = action === 'import'
    const remove = action === 'remove'
    const { key, id } = font
    const title = importing ? '导入本地字体' : remove ? '移除字体' : '字体信息'
    dialog.querySelector('h2')!.textContent = t(title)
    const example = dialog.querySelector<HTMLElement>('.visual-sample')!
    example.style.fontFamily = font.preview
    example.textContent = sample(font)
    for (const item of dialog.querySelectorAll<HTMLElement>('[data-field]')) {
      const field = item.dataset.field
      const value = field ? Reflect.get(font, field) as unknown : undefined
      item.textContent = value ? String(value) : t('未标注')
    }
    dialog.querySelector('p')!.textContent = t(remove ? '使用此字体的界面和代码将恢复默认字体。' : '仅保存在当前设备的此站点。请按字体许可使用。')
    auto.parentElement!.hidden = !importing
    auto.checked = true
    auto.nextElementSibling!.textContent = t(key === 'font' ? '导入后设为界面字体' : '导入后设为代码字体')
    const updateLabel = () => { submit.textContent = t(remove ? '移除' : auto.checked ? '导入并应用' : '导入') }
    auto.onchange = updateLabel
    updateLabel()
    cancel.textContent = t(importing || remove ? '取消' : '关闭')
    submit.classList.toggle('remove', remove)
    submit.hidden = !importing && !remove
    submit.onclick = async () => {
      submit.disabled = cancel.disabled = auto.disabled = true
      try {
        if (remove) {
          await store(table => table.delete(id), true)
          forget(id)
          tell(t('已移除') + ' ' + font.name)
        } else {
          if (!(font.blob instanceof Blob) || !font.file || !font.name) throw Error('Invalid font record')
          const { key: _key, preview: _preview, ...record } = font
          const saved: LocalFontRecord = { ...record, name: font.name, file: font.file, blob: font.blob }
          await store(table => table.add(record), true)
          register(saved, preview)
          preview = null
          if (auto.checked) select(font, font.name ?? '')
          else tell(t('已导入') + ' ' + font.name)
        }
        channel?.postMessage(id)
        reconcile()
      } catch (error) {
        tell(t(error instanceof Error && error.name === 'ConstraintError' ? '此字体已导入。' : '无法保存字体，请检查本地存储权限和剩余空间。'))
        restore()
      } finally {
        submit.disabled = cancel.disabled = auto.disabled = false
        dialog.close()
      }
    }
    dialog.showModal()
    dialog.scrollTop = 0
  }
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault() }
  dialog.onclose = () => {
    if (preview) document.fonts.delete(preview)
    preview = null
    submit.onclick = null
  }
  return { entries, show, importFile, load }
}
