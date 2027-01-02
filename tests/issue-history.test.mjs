import assert from 'node:assert/strict'
import test from 'node:test'
import { runtimeModule } from './runtime.mjs'

const { issueHistory, saveIssues, scanPage } = await import(runtimeModule('issue-history.js'))

function storage(t) {
  const records = new Map()
  globalThis.window = { localStorage: {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, String(value)),
    removeItem: key => records.delete(key)
  } }
  t.after(() => { delete globalThis.window })
  return records
}

const detail = { turnId: 'latest', nextCursor: 'older', issueTurns: [] }
const head = JSON.stringify([detail.turnId, detail.nextCursor, detail.issueTurns])

test('issue history restores validated legacy entries and their jump cursors', t => {
  const records = storage(t)
  records.set('issues', JSON.stringify({ latest: 'latest', head, entries: [
    { turnId: 'old', count: 2, cursor: 'page', startedAt: 123 },
    { turnId: 'older', count: 1, cursor: null, startedAt: null }
  ] }))
  const history = issueHistory(detail, undefined, 'issues')
  assert.equal(history.next, null)
  assert.equal(history.count, 3)
  assert.deepEqual(history.entries.get('old'), { turnId: 'old', count: 2, cursor: 'page', startedAt: 123 })
  assert.deepEqual(history.entries.get('older'), { turnId: 'older', count: 1 })
})

test('malformed issue cache restarts scanning without trusting cached totals', t => {
  const records = storage(t)
  for (const entry of [null, [], 'bad', { turnId: 1, count: 1 },
    { turnId: 'old', count: '1' }, { turnId: 'old', count: 0 },
    { turnId: 'old', count: 1.5 }, { turnId: 'old', count: 1, cursor: 23 },
    { turnId: 'old', count: 1, startedAt: 'bad' }]) {
    records.set('issues', JSON.stringify({ latest: 'latest', head, entries: [entry] }))
    const history = issueHistory(detail, undefined, 'issues')
    assert.equal(history.next, 'older')
    assert.equal(history.count, 0)
    assert.equal(history.entries.size, 0)
  }
})

test('overlapping history uses fresh zero counts and retains older jump cursors', t => {
  const records = storage(t)
  records.set('issues', JSON.stringify({ latest: 'previous', head: 'previous head', entries: [
    { turnId: 'overlap', count: 2, cursor: 'before' },
    { turnId: 'old', count: 1, cursor: 'deep' }
  ] }))
  const history = issueHistory(detail, undefined, 'issues')
  scanPage(history, { nextCursor: 'more', issueTurns: [
    { turnId: 'previous', count: 0 }, { turnId: 'overlap', count: 0 }
  ] }, 'older')
  assert.equal(history.next, null)
  assert.equal(history.count, 1)
  assert.equal(history.entries.has('overlap'), false)
  assert.deepEqual(history.entries.get('old'), { turnId: 'old', count: 1, cursor: 'deep' })
  saveIssues(history)
  assert.equal(issueHistory(detail, undefined, 'issues').count, 1)
})
