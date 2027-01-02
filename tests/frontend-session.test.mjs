import test from 'node:test'
import assert from 'node:assert/strict'
import { runtimeModule } from './runtime.mjs'

// Transport shares the shell's localization. Only localization initialization
// needs a DOM; all connection and session behavior below runs without a browser.
globalThis.window = {}
globalThis.NodeFilter = { SHOW_TEXT: 4 }
globalThis.document = {
  getElementById: () => ({ value: 'en' }),
  createTreeWalker: () => ({ nextNode: () => false }),
  body: { querySelectorAll: () => [] }, documentElement: {}
}
const { createTransport } = await import(runtimeModule('transport.js'))
const session = await import(runtimeModule('session-state.js'))
delete globalThis.window
delete globalThis.document
delete globalThis.NodeFilter

function view(id = 'A') {
  return { id, following: true, turns: [], access: { mode: 'local', revision: 2 } }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function connections(t) {
  const original = { WebSocket: globalThis.WebSocket, location: globalThis.location }
  class Socket {
    static OPEN = 1
    static CONNECTING = 0
    static instances = []
    readyState = 0
    sent = []
    closes = 0
    constructor(url) { this.url = url; Socket.instances.push(this) }
    send(data) { this.sent.push(JSON.parse(data)) }
    close() { this.closes++; this.readyState = 3 }
    connected() { this.readyState = 1; this.onopen?.() }
    packet(value) { this.onmessage?.({ data: JSON.stringify(value) }) }
    closed(code = 1006) { this.readyState = 3; this.onclose?.({ code }) }
  }
  globalThis.WebSocket = Socket
  globalThis.location = { protocol: 'https:', host: 'test.invalid' }
  t.after(() => {
    globalThis.WebSocket = original.WebSocket
    if (original.location === undefined) delete globalThis.location
    else globalThis.location = original.location
  })
  t.mock.method(console, 'warn', () => {})
  let socket, current = view()
  const events = [], closed = []
  let retries = 0, opened = 0
  const transport = createTransport({
    getSocket: () => socket, setSocket: value => { socket = value }, view: () => current
  })
  const open = (ready = true) => {
    transport.open({ event: packet => events.push(packet), close: event => closed.push(event.code),
      open: () => { opened++ }, retry: () => { retries++ } })
    const next = Socket.instances.at(-1)
    if (ready) next.connected()
    return next
  }
  return { transport, open, events, closed,
    get retries() { return retries }, get opened() { return opened },
    clear: () => { socket = undefined }, select: value => { current = value } }
}

test('transport preserves explicit IDs, revision ownership and missing versus null results', async t => {
  const c = connections(t), socket = c.open()
  assert.equal(socket.url, 'wss://test.invalid/api')
  const first = c.transport.request('send', { threadId: 'A', text: 'one' }, 'operation')
  assert.deepEqual(socket.sent[0], { id: 'operation', action: 'send', revision: 2, threadId: 'A', text: 'one' })
  socket.packet({ id: 'operation' })
  assert.equal(await first, undefined)
  const second = c.transport.request('send', { threadId: 'B', text: 'two' }, 'other')
  assert.ok(!Object.hasOwn(socket.sent[1], 'revision'))
  socket.packet({ id: 'other', result: null })
  assert.equal(await second, null)
  const third = c.transport.request('control', { threadId: 'A', operation: 'keep', revision: 7 }, 'override')
  assert.equal(socket.sent[2].revision, 7)
  socket.packet({ id: 'override', result: { mode: 'local', revision: 8 } })
  assert.deepEqual(await third, { mode: 'local', revision: 8 })
  socket.closed()
})

test('old messages, closes and deadlines cannot settle a new connection reusing an operation ID', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const c = connections(t), old = c.open()
  const previous = c.transport.request('send', { threadId: 'A', text: 'old' }, 'same-id')
  const rejected = assert.rejects(previous, /disconnected|中断/i)
  c.clear()
  const socket = c.open()
  const pending = c.transport.request('send', { threadId: 'A', text: 'new' }, 'same-id')
  old.packet({ id: 'same-id', result: 'stale' })
  old.packet({ event: 'error', message: 'stale event' })
  old.closed()
  await rejected
  assert.deepEqual(c.closed, [])
  assert.deepEqual(c.events, [])
  socket.packet({ id: 'same-id', result: { turnId: 'new' } })
  assert.deepEqual(await pending, { turnId: 'new' })
  t.mock.timers.tick(70001)
  assert.equal(socket.closes, 0)
  socket.closed()
})

test('transport ignores malformed envelopes and preserves uncertain edit recovery on failures', async t => {
  const c = connections(t), socket = c.open()
  const promise = c.transport.request('edit', { threadId: 'A', turnId: 'T', latest: 'T', original: 'old', text: 'new', branch: false }, 'edit')
  socket.onmessage({ data: '{bad' })
  for (const value of [null, [], 4, { id: 4 }, { id: 'edit', error: {} }, { event: 'control', threadId: 'A', access: null },
    { event: 'delta', threadId: 'A', turnId: 'T', itemId: 'I', delta: 4 }, { event: 'update', view: null }]) socket.packet(value)
  const recovery = { id: 'fork', turns: [], following: true, mode: null }
  socket.packet({ id: 'edit', error: 'expected failure', uncertain: true, recoverEdit: true, recoveryView: recovery })
  await assert.rejects(promise, error => {
    assert.equal(error.rejected, false)
    assert.deepEqual(error.recoveryView, recovery)
    return true
  })
  socket.packet({ event: 'delta', threadId: 'A', turnId: 'T', itemId: 'I', delta: 'part', resources: [] })
  assert.equal(c.events.length, 1)
  const rejected = c.transport.request('stop', { threadId: 'A', turnId: 'T' }, 'stop')
  socket.packet({ id: 'stop', error: 'rejected' })
  await assert.rejects(rejected, error => error.rejected === true)
  socket.closed()
})

test('read deadlines keep the socket available while mutation deadlines force reconciliation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const c = connections(t), socket = c.open()
  const read = c.transport.request('list', {}, 'read')
  const readFailure = assert.rejects(read, /timed out|超时/i)
  await assert.rejects(c.transport.request('list', {}, 'read'), /already pending/)
  t.mock.timers.tick(70000)
  await readFailure
  assert.equal(socket.closes, 0)
  const send = c.transport.request('send', { threadId: 'A', text: 'one' }, 'send')
  const failure = assert.rejects(send, /timed out|超时/i)
  t.mock.timers.tick(70000)
  await failure
  assert.equal(socket.closes, 1)
  socket.packet({ id: 'send', result: { turnId: 'too-late' } })
  socket.closed()
  await assert.rejects(c.transport.request('list'), /reconnect|重新连接/i)
})

test('a stalled handshake retries once and its eventual open cannot replace the new connection', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const c = connections(t), stalled = c.open(false)
  t.mock.timers.tick(10000)
  assert.equal(c.retries, 1)
  const socket = c.open()
  stalled.connected()
  stalled.closed()
  assert.equal(c.opened, 1)
  assert.equal(c.transport.connected(), true)
  assert.deepEqual(c.closed, [])
  socket.closed()
})

test('stream deltas, corrected snapshots and retained history preserve order and field-clearing semantics', () => {
  const current = view()
  const first = { id: 'old', status: 'completed', items: [] }
  const live = { id: 'live', status: 'inProgress', thinking: true, items: [{ id: 'answer', role: 'agent', text: 'par' }] }
  Object.assign(current, { title: 'manual title', automaticTitle: false, turns: [first, live], turn: live, model: 'kept', goal: { objective: 'old', status: 'active' } })
  let thinking = 0
  const delta = { event: 'delta', threadId: 'A', turnId: 'live', itemId: 'answer', delta: 'tial', resources: [] }
  for (const bad of [{ threadId: 'B' }, { turnId: 'old' }, { itemId: 'missing' }]) {
    assert.equal(session.appendSessionDelta(current, { ...delta, ...bad }, () => thinking++), undefined)
  }
  session.appendSessionDelta(current, delta, () => thinking++)
  assert.equal(live.items[0].text, 'partial')
  assert.equal(thinking, 1)
  const final = { ...live, status: 'completed', items: [{ id: 'answer', role: 'agent', text: 'corrected final' }] }
  const update = { id: 'A', title: 'automatic', automaticTitle: true, turns: [final], retainBefore: true, goal: null, mode: null, questions: [], approvals: [] }
  session.retainSessionHistory(current, update)
  session.assignSessionUpdate(current, update)
  session.mergeSessionTurns(current, update, () => assert.fail('snapshot is not an append'))
  assert.deepEqual(current.turns.map(turn => turn.id), ['old', 'live'])
  assert.equal(current.turn.items[0].text, 'corrected final')
  assert.equal(current.title, 'manual title')
  assert.equal(current.model, 'kept')
  assert.equal(current.goal, null)
  assert.equal(current.mode, null)
  assert.equal(session.appendSessionDelta(current, delta, () => thinking++), undefined)
  const empty = { id: 'A', turns: [], following: false }
  session.assignSessionUpdate(current, empty)
  session.mergeSessionTurns(current, empty, () => {})
  assert.equal(current.turn, undefined)
  assert.deepEqual(current.turns, [])
})

test('history coalesces a page and discards stale cursors, switched views and late failures', async () => {
  let current = view(), calls = 0, prepended = 0
  const gate = deferred(), errors = []
  current.historyCursor = 'older'
  const initial = current
  const history = session.createSessionHistory({ request: () => { calls++; return gate.promise }, current: () => current,
    prepended: count => { prepended += count }, error: text => errors.push(text) })
  const first = history.previousPage(initial), same = history.previousPage(initial)
  assert.equal(calls, 1)
  current = view('B')
  gate.resolve({ turns: [{ id: 'old', items: [] }], historyCursor: null })
  await Promise.all([first, same])
  assert.deepEqual(initial.turns, [])
  assert.equal(prepended, 0)
  const failure = deferred()
  current.historyCursor = 'old-B'
  const stale = session.createSessionHistory({ request: () => failure.promise, current: () => current, prepended: () => {}, error: text => errors.push(text) })
  const load = stale.loadHistory(current)
  current = view('C')
  failure.reject(new Error('late failure'))
  assert.equal(await load, false)
  assert.deepEqual(errors, [])
  const cursor = deferred()
  current.historyCursor = 'first-cursor'
  const moved = session.createSessionHistory({ request: () => cursor.promise, current: () => current, prepended: () => assert.fail(), error: () => {} })
  const page = moved.previousPage(current)
  current.historyCursor = 'new-cursor'
  cursor.resolve({ turns: [{ id: 'old' }], historyCursor: null })
  await page
  assert.equal(current.historyCursor, 'new-cursor')
})

test('control replies honor revisions and selection, restoring reservation only after a rejected stop', async () => {
  const current = view(), calls = []
  delete current.access
  assert.equal(session.applySessionAccess(current, { mode: 'remote', revision: 1 }), true)
  assert.equal(current.access.mode, 'remote')
  current.access = { mode: 'local', revision: 2 }
  assert.equal(session.applySessionAccess(current, { mode: 'remote', revision: 1 }), false)
  assert.equal(current.access.mode, 'local')
  assert.equal(session.applySessionAccess(current, { mode: 'remote', revision: 3 }), true)
  assert.equal(session.sessionProtected(current), true)
  current.turn = { id: 'T', status: 'inProgress', items: [] }
  const request = async (action, fields) => {
    calls.push([action, fields.operation])
    if (action === 'stop') throw Object.assign(new Error('denied'), { rejected: true })
    return { mode: 'local', revision: 4, release: true }
  }
  await assert.rejects(session.changeSessionAccess(request, current, 'stop', { threadId: 'A', turnId: 'T' }, () => current, () => true), /denied/)
  assert.deepEqual(calls, [['control', 'after'], ['stop', undefined], ['control', 'keep']])
  const pending = deferred()
  const change = session.changeSessionAccess(() => pending.promise, current, 'release', { threadId: 'A', turnId: 'T' }, () => view('B'), () => true)
  pending.resolve({ mode: 'remote', revision: 99 })
  await change
  assert.equal(current.access.revision, 4)
})

test('recovery accepts old missing optional fields and explicit null while rejecting broken transcripts', () => {
  const valid = { id: 'recovered', following: false, turns: [], turn: null, goal: null, owner: null }
  assert.equal(session.recoverySession(valid), valid)
  for (const invalid of [null, [], {}, { ...valid, turns: null }, { ...valid, turn: {} },
    { ...valid, turns: [{ id: 'T', status: 'completed', items: [null] }] }, { ...valid, questions: {} }]) {
    assert.equal(session.recoverySession(invalid), undefined)
  }
})
