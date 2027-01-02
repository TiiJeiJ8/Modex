import test from 'node:test'
import assert from 'node:assert/strict'
import { generateVAPIDKeys } from 'web-push'
import { Session } from './reference/sessions.mjs'
import { monitor, pushKeys, subscribe } from './reference/notifications.mjs'
import { runtimeModule } from './runtime.mjs'

const { annotationHeader, messageLimit } = await import(runtimeModule('prompt.js'))

function fixture(content, count = 1) {
  const thread = {
    id: 'test', cwd: process.cwd(), status: { type: 'idle' }, historyMode: 'paginated',
    turns: Array.from({ length: count }, (_, index) => ({
      id: String(index), status: 'completed', items: [{ id: 'user', type: 'userMessage', content }]
    }))
  }
  const inputs = []
  const peer = {
    name: 'shared', threads: new Map(),
    async call(method, params) {
      if (method === 'thread/resume') return { thread: structuredClone(thread) }
      if (method === 'thread/revert') return {}
      if (method === 'turn/start') {
        inputs.push(params.input)
        return { turn: { id: 'sent', status: 'completed', items: [] } }
      }
      throw new Error(method)
    }
  }
  const session = new Session([], [], () => {})
  session.owner = async () => peer
  return { thread, peer, session, inputs }
}

test('editing retains only selected references present in the new body with UTF-8 byte ranges', async () => {
  const skill = { type: 'skill', name: 'check', path: '/skills/check/SKILL.md' }
  const mention = { type: 'mention', name: 'review', path: 'app://review' }
  const original = '$check @review @readme.md'
  const prefix = annotationHeader([{ text: '$check @review' }]) + '## My request:\n'
  const content = [{ type: 'text', text: prefix + original, text_elements: [{ placeholder: '@readme.md' }] }, skill, mention]
  async function edit(text) {
    const { session, thread, peer, inputs } = fixture(content)
    session.select(thread, peer, true)
    await session.edit({ threadId: thread.id, turnId: '0', latest: '0', branch: false, original, text })
    return inputs[0]
  }
  for (const text of ['普通文本', '$check-new @reviewer']) {
    assert.deepEqual(await edit(text), [{ type: 'text', text: prefix + text, text_elements: [] }])
  }
  const [body, ...refs] = await edit('中文前缀 $check，@review @readme.md $check')
  assert.deepEqual(refs, [skill, mention])
  assert.deepEqual(body.text_elements.map(element => element.placeholder), ['$check', '@review', '@readme.md', '$check'])
  for (const { byteRange, placeholder } of body.text_elements) {
    assert.ok(byteRange.start >= Buffer.byteLength(prefix))
    assert.equal(Buffer.from(body.text).subarray(byteRange.start, byteRange.end).toString(), placeholder)
  }
})

test('an early interrupt survives an empty snapshot and a late user echo replaces the fallback', async () => {
  for (const echo of [false, true]) {
    const { session, thread, peer } = fixture([], 0)
    thread.id = 'early-stop-' + echo
    const content = [{ type: 'text', text: 'first prompt' }]
    const user = { type: 'userMessage', id: 'real', content }
    const active = { id: 'first', status: 'inProgress', items: echo ? [user] : [] }
    const stopped = { ...active, status: 'interrupted', items: [] }
    const receive = turn => session.receive(peer, { method: 'turn/completed', params: { threadId: thread.id, turn } })
    peer.call = async () => {
      session.receive(peer, { method: 'turn/started', params: { threadId: thread.id, turn: active } })
      if (!echo) receive(stopped)
      return { turn: active }
    }
    session.select(thread, peer, true)
    await session.startTurn(session.current, content)
    if (echo) receive(stopped)
    assert.equal(session.current.turn.status, 'interrupted')
    assert.deepEqual(session.current.turn.items.map(item => item.text), ['first prompt'])
    receive({ ...stopped, items: [user] })
    assert.deepEqual(session.current.turn.items.map(item => item.id), ['real'])
    const reopened = session.select(thread, peer, true)
    assert.deepEqual(reopened.turn.items.map(item => item.text), ['first prompt'])
    thread.turns.push({ ...stopped, items: [user] })
    assert.deepEqual(session.select(thread, peer, true).turn.items.map(item => item.id), ['real'])
  }
})

test('the exact escaped annotation envelope consumes the same character budget as the draft', async () => {
  const { session, thread, peer, inputs } = fixture([])
  session.select(thread, peer, true)
  const annotations = [{ text: '<摘录>', annotation: '第一条' }, { text: '字'.repeat(1800), annotation: '第二条' }]
  const header = annotationHeader(annotations)
  assert.ok(header.includes('\\u003c摘录>'))
  const send = text => session.execute({ action: 'send', threadId: thread.id, annotations, text })
  const body = '文'.repeat(messageLimit - header.length)
  await assert.rejects(send(body + '多'), /还需删减 1 个字符/)
  await assert.rejects(send('文'.repeat(14500)), /还需删减/)
  await send(body)
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0][0].text, header + '## My request:\n' + body)
})

test('legacy full history is sliced locally and stale cursors cannot advance another view', async () => {
  const { session, thread, peer } = fixture([], 93)
  thread.historyMode = 'legacy'
  session.reader = async () => peer
  const view = await session.open({ threadId: thread.id, action: 'open' })
  assert.equal(view.turns.length, 40)
  const history = cursor => session.execute({ action: 'history', threadId: thread.id, cursor })
  const middle = await history(view.historyCursor)
  await assert.rejects(history(view.historyCursor))
  const first = await history(middle.historyCursor)
  assert.equal(first.historyCursor, null)
  assert.deepEqual([...first.turns, ...middle.turns, ...view.turns].map(t => t.id), thread.turns.map(t => t.id))
})

test('a refreshed page keeps older files accessible and a concurrent turn blocks distant edits', async () => {
  const { session, thread, peer } = fixture([{ type: 'text', text: 'original' }], 43)
  thread.turns[1].items.push({ id: 'file', type: 'agentMessage', text: '[document](report.txt)' })
  const tail = { ...thread, turns: thread.turns.slice(3) }
  const select = () => session.select(tail, peer, true, { historyCursor: 'older' })
  const calls = []
  peer.call = async (method, params) => {
    calls.push(method)
    if (method === 'thread/resume') return {
      thread: { ...thread, turns: [] }, initialTurnsPage: { data: tail.turns.slice().reverse(), nextCursor: 'older' }
    }
    if (method === 'thread/turns/list' && params.cursor === 'older') {
      return { data: thread.turns.slice(0, 3).reverse(), nextCursor: null }
    }
    if (method === 'thread/turns/list') return { data: [{ id: 'new', status: 'inProgress' }] }
    throw new Error(method)
  }
  select()
  const page = await session.history({ threadId: thread.id, cursor: 'older' })
  const link = page.turns[1].items[1].resources[0]
  assert.equal(select().retainBefore, true)
  assert.ok(session.current.resources.files.has(link.url))
  await assert.rejects(session.edit({ threadId: thread.id, turnId: '1', latest: '42', branch: false,
    original: 'original', text: 'replacement' }))
  assert.deepEqual(calls, ['thread/turns/list', 'thread/resume', 'thread/turns/list', 'thread/turns/list'])
  session.select({ ...thread, turns: thread.turns.slice(0, 1) }, peer, true)
  assert.ok(!session.current.resources.files.has(link.url))
})

test('separate questions and approvals on one turn each alert once across repeated polls', t => {
  const device = { expires: Date.now() + 60000, alerts: [] }
  const worker = monitor([], [], new Map([['device', device]]), () => {})
  t.after(worker.close)
  const turn = { id: 'one', status: 'inProgress' }
  function track(status, requestId) {
    const event = { id: 'thread', turn, status }
    if (status === 'waiting' && requestId) event.questions = [{ id: requestId }]
    if (status === 'approval' && requestId) event.approvals = [{ id: requestId, activity: { status: 'pending' } }]
    worker.track(event)
    worker.track(event)
  }
  for (const kind of ['waiting', 'approval']) {
    track(kind)
    track(kind, 'first')
    track('active')
    track(kind, 'second')
    track(kind)
    track('active')
    track(kind)
    track('active')
    assert.equal(device.alerts.filter(item => item.kind === kind).length, 3)
  }
})

test('a restored push subscription uses the same application key and can be disabled', async () => {
  const device = { alerts: [] }
  subscribe(device, {
    endpoint: 'https://fcm.googleapis.com/modex-test',
    keys: { p256dh: generateVAPIDKeys().publicKey, auth: Buffer.alloc(16).toString('base64url') }
  })
  const saved = JSON.parse(JSON.stringify({ push: pushKeys(), subscription: device.subscription }))
  const restarted = await import('./reference/notifications.mjs?restart')
  assert.equal(restarted.restorePushKeys({ ...saved.push, publicKey: 'invalid' }), false)
  assert.equal(restarted.restorePushKeys(saved.push), true)
  const restored = { alerts: [] }
  restarted.subscribe(restored, saved.subscription)
  assert.equal(restarted.inbox(restored).publicKey, saved.push.publicKey)
  assert.equal(restarted.inbox(restored).subscribed, true)
  restarted.subscribe(restored, null)
  assert.equal(restarted.inbox(restored).subscribed, false)
})
