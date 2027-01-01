import { randomId } from './compat.js'

// Reading the storage object itself can fail in a restricted browser context.
function storage(name) {
  return {
    get(key) {
      try { return window[name].getItem(key) } catch { return null }
    },
    set(key, value) {
      try {
        if (value == null) window[name].removeItem(key)
        else window[name].setItem(key, value)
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

export function draftKey(id) {
  return prefix + 'thread.' + id
}

export function versionPrefix(id) {
  return prefix + 'version.' + encodeURIComponent(id) + ':'
}

export function draftKeys(id, keys = local.keys()) {
  const legacy = draftKey(id)
  const start = versionPrefix(id)
  const versions = keys.filter(key => key.startsWith(start)).sort()
  if (keys.includes(legacy)) versions.unshift(legacy)
  return versions
}

export function copyPrefix(id) {
  return prefix + 'copy.' + encodeURIComponent(id) + ':'
}

export function readRecord(key) {
  const value = local.get(key)
  try { return JSON.parse(value) } catch { return null }
}

export function savePosition(id, top) {
  // A blank position overrides the top field in drafts saved by earlier versions.
  local.set(prefix + 'position.' + id, typeof top === 'object' && top ? JSON.stringify(top) : top ?? '')
}

export function loadPosition(id, legacyTop) {
  const value = local.get(prefix + 'position.' + id)
  if (value == null) return legacyTop
  if (value && Number.isFinite(Number(value))) return Number(value)
  if (value?.startsWith('{')) {
    const anchor = readRecord(prefix + 'position.' + id)
    if (typeof anchor?.turnId === 'string' && Number.isFinite(anchor.offset)) return anchor
  }
}

export function saveDraft(entry) {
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

export function saveEdit(edit, item) {
  const key = copyPrefix(edit.threadId) + edit.operation
  const files = (item.images ?? []).map(({ uploadId, name, kind }) => ({ id: uploadId, name, kind, url: '/upload/' + uploadId }))
  const record = { ...edit, files, annotations: item.annotations, state: 'pending' }
  if (local.set(key, JSON.stringify(record))) return key
}

export function editDelivered(edit, view) {
  if (edit.branch || edit.threadId !== view.id) return false
  const index = edit.previous == null ? 0 : view.turns.findIndex(turn => turn.id === edit.previous) + 1
  if (edit.previous != null && !index) return false
  const replacement = view.turns[index]
  if (!replacement || replacement.id === edit.turnId || replacement.id === edit.latest) return false
  return replacement.items.some(item => item.role === 'user' && item.text?.trim() === edit.text.trim())
}
