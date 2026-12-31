import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

// uploads.mjs resolves its root at import time. Use only this test process's fixtures.
const temp = await realpath(await mkdtemp(join(tmpdir(), 'modex-cache-test-')))
after(() => rm(temp, { recursive: true, force: true }))
process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp
assert.equal(tmpdir(), temp)
const { uploadCache, isUpload, withUploads, holdEditUploads, releaseUploads } = await import('./reference/uploads.mjs')
const { monitor } = await import('./reference/notifications.mjs')
const { Session } = await import('./reference/sessions.mjs')

async function upload(cache, device, name) {
  const body = Buffer.from('contents of ' + name)
  const request = { headers: { 'content-length': body.length, 'x-file-name': name }, *[Symbol.iterator]() { yield body } }
  let result
  await cache.upload(request, {
    writeHead(status) { assert.equal(status, 201); return this },
    end(json) { result = JSON.parse(json) }
  }, device)
  return device.uploads.get(result.id)
}

test('a second host can clean only its own namespace and preserves unowned legacy uploads', async () => {
  const device = { uploads: new Map() }
  const a = uploadCache(5521, 5522, true)
  const b = uploadCache(5523, 5524, true)
  const legacy = join(temp, 'modex-uploads', 'a'.repeat(32))
  await mkdir(legacy, { recursive: true })
  const old = join(legacy, 'legacy.txt')
  await writeFile(old, 'legacy')
  const active = await upload(a, device, 'active.txt')
  const idle = await upload(b, device, 'idle.txt')
  assert.ok(isUpload(old))
  assert.ok(isUpload(active.file))
  assert.equal((await b.cacheInfo(id => assert.equal(id, idle.id))).removed, 1)
  assert.equal(await readFile(active.file, 'utf8'), 'contents of active.txt')
  assert.equal((await uploadCache(5521, 5522, true).cacheInfo(() => {})).removed, 1)
  assert.equal(await readFile(old, 'utf8'), 'legacy')
})

test('a completion during the next send or edit cannot unpin its files mid-request', async () => {
  const device = { uploads: new Map() }
  const cache = uploadCache(5531, 5532)
  const file = await upload(cache, device, 'next.txt')
  const clear = () => cache.cacheInfo(() => {})
  await withUploads(device, { threadId: 'busy', attachments: [file.id] }, async () => {
    releaseUploads('busy')
    assert.equal((await clear()).protected, 1)
  })
  const release = holdEditUploads({ type: 'userMessage', content: [{ type: 'text', text: '- ' + file.file }] })
  assert.equal((await clear()).protected, 1)
  release()
  assert.equal((await clear()).removed, 1)
})

test('monitor refreshes same-second active turns, protects on restart and refuses incomplete scans', async t => {
  const device = { uploads: new Map(), alerts: [] }
  const cache = uploadCache(5541, 5542)
  const first = await upload(cache, device, 'first.txt')
  const second = await upload(cache, device, 'second.png')
  const thread = { id: 'chat', status: 'active', owner: 'shared', updated: 100 }
  const turn = (id, part) => ({ id, status: 'inProgress', items: [{ type: 'userMessage', content: [part] }] })
  const turns = [turn('first', { type: 'text', text: 'attachments\n- ' + first.file })]
  let online = true
  let readable = true
  const external = new Map()
  const peer = {
    threads: new Map([[thread.id, thread]]),
    async call(method) {
      if (!readable) throw new Error('disconnected')
      if (method === 'thread/turns/list') return { data: [turns.at(-1)] }
      assert.equal(method, 'thread/read')
      return { thread: { turns } }
    },
    close() {}
  }
  t.mock.method(Session.prototype, 'list', async function () {
    this.peers.set('shared', peer)
    this.external = external
    return { sources: online ? ['shared'] : [], threads: [thread] }
  })
  function start() {
    const watcher = monitor([{ name: 'shared' }], [], new Map([['device', device]]), () => {})
    t.after(() => watcher.close())
    return watcher
  }
  const watcher = start()
  assert.equal(await watcher.check(), true)
  assert.equal((await cache.cacheInfo()).protected, 1)
  turns[0].status = 'completed'
  turns.push(turn('second', { type: 'localImage', path: second.file }))
  assert.equal(await watcher.check(), true)
  const removed = []
  assert.equal((await cache.cacheInfo(id => removed.push(id))).protected, 1)
  assert.deepEqual(removed, [first.id])
  watcher.close()
  releaseUploads(thread.id)
  const restarted = start()
  online = false
  assert.equal(await restarted.check(true), false)
  online = true
  readable = false
  assert.equal(await restarted.check(true), false)
  readable = true
  external.set('outside-page', { turnId: 'other' })
  assert.equal(await restarted.check(true), false)
  external.clear()
  assert.equal(await restarted.check(true), true)
  // A second app-server sees the writer's live turn as interrupted in its preview.
  thread.owner = undefined
  thread.externalTurnId = 'second'
  turns.at(-1).status = 'interrupted'
  releaseUploads(thread.id)
  assert.equal(await restarted.check(true), true)
  thread.externalTurnId = 'ahead-of-preview'
  assert.equal(await restarted.check(true), false)
  thread.externalTurnId = undefined
  assert.equal((await cache.cacheInfo(() => {})).protected, 1)
  assert.equal(await readFile(second.file, 'utf8'), 'contents of second.png')
  thread.status = 'idle'
  turns.at(-1).status = 'completed'
  assert.equal(await restarted.check(true), true)
  assert.equal((await cache.cacheInfo(() => {})).removed, 1)
})
