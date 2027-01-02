import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runtimeModule } from './runtime.mjs'

const {
  copyPrefix, draftKey, draftKeys, editDelivered, loadPosition, local, readRecord, saveDraft, saveEdit, savePosition, session
} = await import(runtimeModule('storage.js'))
const { restoreDraft, restoreAnnotations, restoreAttachment } = await import(runtimeModule('draft-data.js'))

test('draft inputs retain legacy annotations and validate source offsets, attachments and mentions', () => {
  const record = restoreDraft({ text: 'saved', top: { turnId: 'turn', offset: 12, itemId: null, turnOffset: 3 },
    annotations: ['old note', { text: 'selected', annotation: 'comment', source: {
      messageId: 'answer', turnId: 'turn', bodyOffsets: { startOffset: 1, endOffset: 5 },
      contentOffsets: { startOffset: 'bad', endOffset: 7 }, startOffset: -1
    } }, { text: 1 }, null],
    files: [{ id: 'file', name: 'saved.txt', url: '/upload/file', kind: 'file', size: 4 }, { id: 1 }, null],
    mentions: [{ type: 'skill', name: 'sample', marker: '$sample' }, { type: 'thread', id: 'thread', marker: '@thread' }, { type: 'file', marker: '@bad' }]
  })
  assert.equal(record.text, 'saved')
  assert.deepEqual(record.top, { turnId: 'turn', offset: 12, itemId: null, turnOffset: 3 })
  assert.equal(record.annotations.length, 2)
  assert.equal(record.annotations[0].text, 'old note')
  assert.equal(typeof record.annotations[0].id, 'string')
  assert.deepEqual(record.annotations[1].source, { messageId: 'answer', turnId: 'turn', bodyOffsets: { startOffset: 1, endOffset: 5 } })
  assert.equal(record.files.length, 1)
  assert.deepEqual(record.mentions, [{ type: 'skill', name: 'sample', marker: '$sample' }, { type: 'thread', id: 'thread', marker: '@thread' }])
  for (const value of [null, 12, [], 'bad']) assert.equal(restoreDraft(value), undefined)
  assert.deepEqual(restoreAnnotations({ text: 'bad' }), [])
  assert.equal(restoreAttachment({ id: '' }), undefined)
  assert.deepEqual(restoreDraft({ text: {}, files: {}, mentions: [null], mode: 'bad', ask: 'yes', top: Infinity }),
    { text: '', files: [], annotations: [], mentions: [] })
})

class Storage {
  getItem(key) { return this[key] ?? null }
  setItem(key, value) { this[key] = String(value) }
  removeItem(key) { delete this[key] }
}

function browser(t) {
  globalThis.window = { localStorage: new Storage(), sessionStorage: new Storage() }
  t.after(() => { delete globalThis.window })
}

function draft() {
  return { threadId: 'chat', key: draftKey('chat'), saved: null, text: '', files: [], annotations: [], mentions: [] }
}

const edit = { threadId: 'chat', turnId: 'second', previous: 'first', latest: 'third', operation: 'attempt', text: 'replacement' }

test('quota exhaustion and denied storage leave navigation usable and reject unsaved edits', t => {
  browser(t)
  const entry = draft()
  entry.text = 'original'
  saveDraft(entry)
  const full = t.mock.method(window.localStorage, 'setItem', () => { throw new DOMException('full', 'QuotaExceededError') })
  Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('denied', 'SecurityError') } })
  assert.equal(session.get('thread'), null)
  assert.equal(session.set('thread', 'chat'), false)
  assert.equal(local.set('modex.draft.last', 'chat'), false)
  assert.equal(saveEdit(edit, {}), undefined)
  entry.text = 'recovered'
  assert.equal(saveDraft(entry), false)
  assert.equal(readRecord(entry.key).text, 'original')
  full.mock.restore()
  assert.equal(saveDraft(entry), true)
  assert.equal(readRecord(entry.key).text, 'recovered')
})

test('editing keeps the original draft, its receipt and an independent recovery copy', t => {
  browser(t)
  const entry = draft()
  entry.text = 'ordinary draft'
  entry.operation = 'sending'
  saveDraft(entry)
  const key = saveEdit(edit, { images: [{ uploadId: 'image', name: 'file.png', kind: 'image' }] })
  assert.equal(key, copyPrefix('chat') + edit.operation)
  assert.deepEqual(readRecord(key), {
    ...edit, state: 'pending', files: [{ id: 'image', name: 'file.png', kind: 'image', url: '/upload/image' }]
  })
  const incompleteKey = saveEdit({ ...edit, operation: 'incomplete' }, {
    images: [{ uploadId: 'image', name: 'file.png', kind: 'image' }, { name: 'old.png' }]
  })
  assert.deepEqual(readRecord(incompleteKey).files, [
    { id: 'image', name: 'file.png', kind: 'image', url: '/upload/image' }
  ])
  local.set(key)
  assert.equal(local.get(entry.key), entry.saved)
})

test('an unknown edit receipt requires the replacement at the correct point in this chat', () => {
  const turn = id => ({ id, items: [{ role: 'user', text: edit.text }] })
  const first = turn('first')
  const before = { id: 'chat', turns: [first, turn('second'), turn('third')] }
  assert.equal(editDelivered(edit, before), false)
  const view = { id: 'chat', turns: [first] }
  assert.equal(editDelivered(edit, view), false)
  view.turns.push(turn('replacement'))
  assert.equal(editDelivered(edit, view), true)
  assert.equal(editDelivered({ ...edit, branch: true }, view), false)
  assert.equal(editDelivered({ ...edit, previous: 'missing' }, view), false)
  assert.equal(editDelivered(edit, { ...view, id: 'other' }), false)
  view.turns[1].items[0].role = 'assistant'
  assert.equal(editDelivered(edit, view), false)
})

test('scroll and pagehide in either order preserve attachments and pending delivery, including old drafts', t => {
  browser(t)
  const old = { text: 'in progress', files: [{ id: 'file' }], top: 38, operation: 'pending' }
  const key = draftKey('chat')
  local.set(key, JSON.stringify(old))
  assert.equal(loadPosition('chat', old.top), 38)
  for (const order of [[0, undefined], [undefined, 72]]) {
    for (const top of order) savePosition('chat', top)
    assert.equal(loadPosition('chat', old.top), order.at(-1))
    assert.deepEqual(readRecord(key), old)
  }
  savePosition('other', 5)
  assert.equal(local.get(draftKey('other')), null)
})

test('a stale tab cannot delete the newer draft and its own edits get a separate key', t => {
  browser(t)
  const original = draft()
  const other = draft()
  original.text = 'first tab'
  original.operation = 'receipt'
  original.files = [{ id: 'keep' }]
  saveDraft(original)
  saveDraft(other)
  assert.equal(local.get(original.key), original.saved)
  other.text = 'second tab'
  saveDraft(other)
  assert.notEqual(other.key, original.key)
  assert.equal(draftKeys('chat').length, 2)
  assert.equal(readRecord(other.key).text, 'second tab')
  other.text = ''
  saveDraft(other)
  assert.deepEqual(draftKeys('chat'), [original.key])
  assert.equal(local.get(original.key), original.saved)
})

test('simultaneous writes from one revision retain both successors even with stale reads', t => {
  browser(t)
  const first = draft()
  const legacy = first.key
  first.top = 25
  first.saved = JSON.stringify({ text: 'old', top: first.top })
  local.set(legacy, first.saved)
  const second = { ...first }
  first.text = 'one'
  second.text = 'two'
  // Both renderers still see the original value when they choose their keys.
  const before = first.saved
  const stale = t.mock.method(window.localStorage, 'getItem', key => key === legacy ? before : null)
  assert.equal(saveDraft(first), true)
  assert.equal(saveDraft(second), true)
  stale.mock.restore()
  assert.equal(local.get(legacy), null)
  assert.equal(loadPosition('chat'), 25)
  assert.deepEqual(draftKeys('chat').map(key => readRecord(key).text).sort(), ['one', 'two'])
  first.text = 'one more'
  saveDraft(first)
  assert.deepEqual(draftKeys('chat').map(key => readRecord(key).text).sort(), ['one more', 'two'])
})

test('reading positions preserve numeric and anchored records and narrow malformed anchor fields', t => {
  browser(t)
  const anchor = { turnId: 'turn', offset: 24.5, itemId: 'item', turnOffset: 72 }
  savePosition('chat', anchor)
  assert.deepEqual(loadPosition('chat'), anchor)
  const key = 'modex.draft.position.chat'
  for (const invalid of ['not-json', 'Infinity', 'NaN', '{}', '{"turnId":"turn","offset":"24"}',
    '{"turnId":12,"offset":24}', '{"turnId":"turn","offset":null}']) {
    local.set(key, invalid)
    assert.equal(loadPosition('chat', 5), undefined)
  }
  local.set(key, JSON.stringify({ ...anchor, itemId: 1, turnOffset: '72' }))
  assert.deepEqual(loadPosition('chat'), { turnId: 'turn', offset: 24.5 })
  for (const value of [0, -12.5, 300]) {
    savePosition('chat', value)
    assert.equal(loadPosition('chat'), value)
  }
  local.set(key)
  assert.equal(loadPosition('chat', 5), 5)
  savePosition('chat')
  assert.equal(loadPosition('chat', 5), undefined)
})

test('a denied storage object preserves the wrapper fallback for reads, writes and key enumeration', t => {
  browser(t)
  Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError') } })
  assert.equal(local.get('draft'), null)
  assert.equal(local.set('draft', 'body'), false)
  assert.deepEqual(local.keys(), [])
  assert.equal(readRecord('draft'), null)
})
