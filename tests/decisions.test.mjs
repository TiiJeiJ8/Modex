import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DecisionHistory, mergeDecisions } from './reference/decisions.mjs'
import { Session } from './reference/sessions.mjs'
import { runtimeModule } from './runtime.mjs'

const { timelineItems } = await import(runtimeModule('timeline.js'))

const field = { id: 'scope', header: 'Scope', question: 'Which scope?', options: [{ label: 'Mobile' }], isOther: true }
const request = (id, turnId = 'turn') => ({ id, turnId, fields: [field], afterItemId: 'user', position: 1, createdAtMs: id })
const answer = { scope: { answers: ['Mobile'] } }
const peer = { name: 'shared', home: 'fixture-home' }

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'modex-decisions-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('durable submissions serialize duplicate devices and request IDs are scoped to a turn', async t => {
  const path = await directory(t)
  const store = new DecisionHistory(path)
  let replies = 0
  await Promise.all([
    store.submit(peer, 'thread', request(1), answer, () => replies++),
    store.submit({ ...peer }, 'thread', request(1), answer, () => replies++)
  ])
  await store.submit(peer, 'thread', request(1, 'next'), answer, () => replies++)
  assert.equal(replies, 2)
  const reopened = new DecisionHistory(path)
  assert.equal(reopened.records(peer, 'thread').length, 2)
  assert.equal(reopened.records({ ...peer, home: 'another-home' }, 'thread').length, 0)
  const raw = JSON.parse(await readFile(join(path, (await readdir(path))[0]), 'utf8'))
  assert.equal(raw.records[0].status, 'submitted')
  assert.deepEqual(raw.records[0].answers, answer)
  assert.equal((await readdir(path)).some(name => name.endsWith('.tmp')), false)
})

test('uncertain replies remain visible and a reissued request can be submitted safely', async t => {
  const store = new DecisionHistory(await directory(t))
  const uncertain = Object.assign(new Error('socket closed'), { uncertain: true })
  await assert.rejects(store.submit(peer, 'thread', request(2), answer, () => { throw uncertain }), /socket closed/)
  assert.equal(store.records(peer, 'thread')[0].status, 'uncertain')
  const original = store.records(peer, 'thread')[0]
  await store.submit(peer, 'thread', request(4), answer, () => {})
  const submitted = await store.submit(peer, 'thread', request(2), answer, () => {})
  assert.equal(submitted.status, 'submitted')
  assert.equal(submitted.id, original.id)
  assert.deepEqual(store.records(peer, 'thread').map(record => record.requestId), [2, 4])
  await assert.rejects(store.submit(peer, 'thread', request(3), answer, () => { throw new Error('stale turn') }), /stale turn/)
  assert.equal(store.records(peer, 'thread').length, 2)
})

test('restart replay restores consecutive decisions at their chronological anchors', async t => {
  const path = await directory(t)
  const store = new DecisionHistory(path)
  await store.submit(peer, 'thread', request(10), answer, () => {})
  await store.submit(peer, 'thread', { ...request(11), afterItemId: store.records(peer, 'thread')[0].id, position: 2 },
    { scope: { answers: ['Custom'] } }, () => {})
  await store.submit(peer, 'thread', request(12), answer, () => {})
  const turn = { id: 'turn', status: 'completed', items: [
    { id: 'user', role: 'user', text: 'task' },
    { id: 'comment', role: 'agent', phase: 'commentary', text: 'checking' },
    { id: 'partial', role: 'agent', phase: 'partial_answer', text: 'first result' },
    { id: 'final', role: 'agent', phase: 'final_answer', text: 'final result' }
  ] }
  const live = mergeDecisions(turn, store.records(peer, 'thread'))
  const replay = mergeDecisions(turn, new DecisionHistory(path).records(peer, 'thread'))
  assert.deepEqual(live.items.map(item => item.role), ['user', 'decision', 'decision', 'decision', 'agent', 'agent', 'agent'])
  assert.deepEqual(live.items.filter(item => item.role === 'decision').map(item => item.requestId), [10, 11, 12])
  assert.deepEqual(timelineItems(live), timelineItems(replay))
  assert.deepEqual(mergeDecisions(live, store.records(peer, 'thread')), live)
})

test('fork, revert and deletion retain only the corresponding decision history', async t => {
  const path = await directory(t)
  const store = new DecisionHistory(path)
  await store.submit(peer, 'source', request(20, 'first'), answer, () => {})
  await store.submit(peer, 'source', request(21, 'second'), answer, () => {})
  await store.fork(peer, 'source', 'branch', new Set(['first']))
  await store.retain(peer, 'source', new Set(['first']))
  assert.deepEqual(new DecisionHistory(path).records(peer, 'branch').map(record => record.turnId), ['first'])
  assert.deepEqual(new DecisionHistory(path).records(peer, 'source').map(record => record.turnId), ['first'])
  await store.remove(peer, 'source')
  assert.deepEqual(new DecisionHistory(path).records(peer, 'source'), [])
  assert.equal(new DecisionHistory(path).records(peer, 'branch').length, 1)
})

test('decision replay supports legacy history and retains decisions on unloaded pages', async t => {
  const store = new DecisionHistory(await directory(t))
  for (const historyMode of ['legacy', 'paginated']) {
    const turns = ['first', 'middle', 'last'].map(id => ({ id, status: 'completed', items: [] }))
    const thread = { id: historyMode, cwd: process.cwd(), historyMode, status: { type: 'idle' } }
    const calls = []
    const source = { ...peer, threads: new Map(), call: async (method, params) => {
      calls.push({ method, params })
      if (method === 'thread/read') return { thread: { ...thread, turns: params.includeTurns ? structuredClone(turns) : [] } }
      if (method === 'thread/turns/list') {
        if (historyMode === 'legacy') throw Object.assign(new Error('unsupported'), { unsupported: true })
        return { data: structuredClone(params.cursor ? turns.slice(0, 2).reverse() : turns.slice(-1)),
          nextCursor: params.cursor ? null : 'older' }
      }
      throw new Error('Unexpected method ' + method)
    } }
    for (const turnId of ['first', 'last', 'removed']) {
      await store.submit(source, thread.id, request(turnId, turnId), answer, () => {})
    }
    const session = new Session([], [], () => {}, () => {}, store)
    t.after(() => session.close())
    session.reader = async () => source
    session.owner = async () => undefined
    const view = await session.open({ threadId: thread.id, action: 'open' })
    assert.deepEqual(store.records(source, thread.id).map(record => record.turnId), ['first', 'last'])
    const replay = [...view.turns]
    if (view.historyCursor) replay.push(...(await session.history({ threadId: thread.id, cursor: view.historyCursor })).turns)
    assert.deepEqual(replay.filter(turn => turn.items.some(item => item.role === 'decision')).map(turn => turn.id).sort(),
      ['first', 'last'])
    if (historyMode === 'paginated') assert.ok(calls.some(call => call.params.itemsView === 'notLoaded'))
  }
})

test('pending, resolved and secret questions never become submitted history; No Ask records a skip', async t => {
  const path = await directory(t)
  const store = new DecisionHistory(path)
  const sent = []
  const source = { ...peer, threads: new Map(), send: packet => sent.push(packet) }
  const session = new Session([], [], () => {}, () => {}, store)
  t.after(() => session.close())
  const thread = { id: 'thread', cwd: process.cwd(), status: { type: 'active' }, turns: [
    { id: 'turn', status: 'inProgress', items: [{ id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'task' }] }] }
  ] }
  session.select(thread, source, true)
  const ask = (id, questions) => session.receive(source, { id, method: 'item/tool/requestUserInput', params: { threadId: thread.id, turnId: 'turn', questions } })
  ask(30, [field])
  assert.equal(session.current.questions.length, 1)
  assert.equal(store.records(source, thread.id).length, 0)
  session.receive(source, { method: 'serverRequest/resolved', params: { threadId: thread.id, requestId: 30 } })
  assert.equal(session.current.questions.length, 0)
  ask(31, [{ ...field, isSecret: true, question: 'SECRET QUESTION' }])
  session.current.noAsk = true
  ask(32, [{ ...field, isSecret: true, question: 'SECRET SKIP' }])
  ask(33, [field])
  ask(33, [field])
  await store.flush()
  assert.deepEqual(sent.map(packet => packet.id), [32, 33])
  assert.equal(store.records(source, thread.id).length, 1)
  assert.equal(store.records(source, thread.id)[0].status, 'skipped')
  assert.deepEqual(store.records(source, thread.id)[0].answers, {})
  const contents = await Promise.all((await readdir(path)).map(name => readFile(join(path, name), 'utf8')))
  assert.equal(contents.join('').includes('SECRET'), false)
})

test('No Ask cancels a queued reply when the turn finishes before persistence completes', async t => {
  const store = new DecisionHistory(await directory(t))
  const gate = Promise.withResolvers()
  const save = store.save.bind(store)
  store.save = async (...args) => { await gate.promise; return save(...args) }
  const sent = []
  const errors = []
  const source = { ...peer, threads: new Map(), send: packet => sent.push(packet) }
  const session = new Session([], [], packet => errors.push(packet), () => {}, store)
  t.after(() => session.close())
  const active = { id: 'turn', status: 'inProgress', items: [] }
  session.select({ id: 'thread', cwd: process.cwd(), status: { type: 'active' }, turns: [active] }, source, true)
  session.current.noAsk = true
  session.receive(source, { id: 40, method: 'item/tool/requestUserInput',
    params: { threadId: 'thread', turnId: 'turn', questions: [field] } })
  session.receive(source, { method: 'turn/completed', params: { threadId: 'thread', turn: { ...active, status: 'completed' } } })
  gate.resolve()
  await store.flush()
  assert.deepEqual(sent, [])
  assert.deepEqual(store.records(source, 'thread'), [])
  assert.equal(errors.filter(packet => packet.event === 'error').length, 1)
})

test('a failed No Ask decision write reports a recoverable public Host event', async t => {
  const store = new DecisionHistory()
  store.submit = async () => { throw new Error('injected storage failure') }
  const published = []
  const replies = []
  const source = { ...peer, threads: new Map(), send: packet => replies.push(packet) }
  const session = new Session([], [], packet => published.push(packet), () => {}, store)
  t.after(() => session.close())
  const active = { id: 'turn', status: 'inProgress', items: [] }
  session.select({ id: 'no-ask-write-failure', cwd: process.cwd(), status: { type: 'active' }, turns: [active] }, source, true)
  session.current.noAsk = true
  session.receive(source, { id: 42, method: 'item/tool/requestUserInput', params: {
    threadId: 'no-ask-write-failure', turnId: 'turn', questions: [field]
  } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(replies, [])
  assert.equal(published.at(-1).event, 'error')
  assert.match(published.at(-1).message, /无法保存提问记录/)
})
