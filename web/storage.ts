import { randomId } from './compat.js'
import type { DraftEntry, EditRecovery, EditRecoveryItem, EditDeliveryView, ReadingPosition } from './types/draft.js'

// Reading the storage object itself can fail in a restricted browser context.
function storage(name: 'localStorage' | 'sessionStorage') {
  return {
    get(key: string) {
      try { return window[name].getItem(key) } catch { return null }
    },
    set(key: string, value?: string | number | null) {
      try {
        if (value == null) window[name].removeItem(key)
        else window[name].setItem(key, String(value))
        return true
      } catch { return false }
    },
    keys() {
      try { return Object.keys(window[name]) } catch { return [] }
    }
  }
}

export const local = storage('localStorage')
export const session = storage('sessionStorage')
export const prefix = 'modex.draft.'

export function draftKey(id: string) {
  return prefix + 'thread.' + id
}

export function versionPrefix(id: string) {
  return prefix + 'version.' + encodeURIComponent(id) + ':'
}

export function draftKeys(id: string, keys = local.keys()) {
  const legacy = draftKey(id)
  const start = versionPrefix(id)
  const versions = keys.filter(key => key.startsWith(start)).sort()
  if (keys.includes(legacy)) versions.unshift(legacy)
  return versions
}

export function copyPrefix(id: string) {
  return prefix + 'copy.' + encodeURIComponent(id) + ':'
}

export function readRecord(key: string): unknown {
  const value = local.get(key)
  if (value === null) return null
  try { return JSON.parse(value) } catch { return null }
}

export function savePosition(id: string, top?: ReadingPosition) {
  // A blank position overrides the top field in drafts saved by earlier versions.
  local.set(prefix + 'position.' + id, typeof top === 'object' && top ? JSON.stringify(top) : top ?? '')
}

export function loadPosition(id: string, legacyTop?: ReadingPosition): ReadingPosition | undefined {
  const value = local.get(prefix + 'position.' + id)
  if (value == null) return legacyTop
  if (value && Number.isFinite(Number(value))) return Number(value)
  if (value?.startsWith('{')) {
    const anchor = readRecord(prefix + 'position.' + id)
    if (typeof anchor === 'object' && anchor !== null && 'turnId' in anchor && 'offset' in anchor &&
        typeof anchor.turnId === 'string' && typeof anchor.offset === 'number' && Number.isFinite(anchor.offset)) {
      return { turnId: anchor.turnId, offset: anchor.offset,
        ...('itemId' in anchor && (typeof anchor.itemId === 'string' || anchor.itemId === null) ? { itemId: anchor.itemId } : {}),
        ...('turnOffset' in anchor && (anchor.turnOffset === null ||
          typeof anchor.turnOffset === 'number' && Number.isFinite(anchor.turnOffset)) ? { turnOffset: anchor.turnOffset } : {}) }
    }
  }
  return undefined
}

export function saveDraft(entry: DraftEntry) {
  const { text, operation, mode, ask, mentions, annotations } = entry
  const files = entry.files.filter(file => file.id)
  const value = text || annotations.length || files.length || operation || mode || ask != null
    ? JSON.stringify({ text, files, operation, mode, ask, mentions, annotations }) : null
  if (value === entry.saved) return true

  // Two tabs can read the same revision before either write is visible. Publish
  // each replacement under its own key, then retire only the revision we read.
  // Keep the creation time stable so the first draft stays first across edits.
  let key = draftKey(entry.threadId)
  if (value) {
    const start = versionPrefix(entry.threadId)
    const group = entry.key.startsWith(start) ? entry.key.slice(0, entry.key.lastIndexOf(':')) : start + Date.now()
    key = group + ':' + randomId()
    if (!local.set(key, value)) return false
  }
  if (entry.saved && local.get(entry.key) === entry.saved) {
    local.set(entry.key)
    if (entry.key === draftKey(entry.threadId) && entry.top != null && local.get(prefix + 'position.' + entry.threadId) == null) {
      savePosition(entry.threadId, entry.top)
    }
  }
  entry.key = key
  entry.saved = value
  return true
}

export function saveEdit(edit: EditRecovery, item: EditRecoveryItem): string | undefined {
  const key = copyPrefix(edit.threadId) + edit.operation
  const files = (item.images ?? []).flatMap(({ uploadId, name, kind }) => uploadId
    ? [{ id: uploadId, name, kind, url: '/upload/' + uploadId }] : [])
  const record = { ...edit, files, annotations: item.annotations, state: 'pending' }
  if (local.set(key, JSON.stringify(record))) return key
  return undefined
}

export function editDelivered(edit: EditRecovery, view: EditDeliveryView) {
  if (edit.branch || edit.threadId !== view.id) return false
  const index = edit.previous == null ? 0 : view.turns.findIndex(turn => turn.id === edit.previous) + 1
  if (edit.previous != null && !index) return false
  const replacement = view.turns[index]
  if (!replacement || replacement.id === edit.turnId || replacement.id === edit.latest) return false
  return replacement.items.some(item => item.role === 'user' && item.text?.trim() === edit.text.trim())
}
