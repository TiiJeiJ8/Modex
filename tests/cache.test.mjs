import assert from 'node:assert/strict'
import test from 'node:test'
import { runtimeModule } from './runtime.mjs'

const { loadCache, openCacheFolder, canClearCache, isCacheReport } = await import(runtimeModule('cache.js'))
const legacy = { count: 3, bytes: 120, protected: 1, removed: 0, failed: 0, limitMB: 1024 }
const empty = { count: 0, bytes: 0, protected: 0, removed: 0, failed: 0, limitMB: 1024 }
const reportFailure = { message: '操作失败，请刷新后重试。' }
const folderFailure = { message: '无法打开缓存文件夹，请重新统计。' }
const invalidNumbers = [null, undefined, -1, NaN, Infinity, -Infinity, 1.5, '1', true, {}, [], Number.MAX_SAFE_INTEGER + 1]
const invalidLimits = [...invalidNumbers, 0, 1025, Number.MAX_SAFE_INTEGER]

test('cache adapters retain their action, fields and return interfaces', async () => {
  const actions = []
  const request = async (...args) => {
    actions.push(args)
    return args[0] === 'openCacheFolder' ? true : legacy
  }
  assert.strictEqual(await loadCache(request, false, 64), legacy)
  assert.strictEqual(await loadCache(request, false), legacy)
  assert.strictEqual(await loadCache(request, true, 32), legacy)
  assert.strictEqual(await loadCache(request, true), legacy)
  assert.equal(await openCacheFolder(request, 'file'), undefined)
  assert.deepEqual(actions, [
    ['cacheInfo', { limitMB: 64 }],
    ['cacheInfo', {}],
    ['clearCache', { limitMB: 32 }],
    ['clearCache', {}],
    ['openCacheFolder', { uploadId: 'file' }]
  ])
})

test('Node legacy reports preserve absent optional fields and empty results', async () => {
  for (const report of [legacy, { ...legacy, verified: true }, { ...legacy, verified: false },
    empty, { ...empty, verified: true }, { ...empty, removed: 4 }]) {
    for (const remove of [false, true]) {
      assert.equal(isCacheReport(report), true)
      assert.strictEqual(await loadCache(async () => report, remove), report)
      assert.equal(Object.hasOwn(report, 'unknown'), false)
      assert.equal(Object.hasOwn(report, 'retained'), false)
    }
  }
  assert.equal(canClearCache(legacy), true)
  assert.equal(canClearCache(empty), false)
})

test('unverified reports distinguish absent and null unknown counts from known zero', async () => {
  for (const [fields, expected] of [
    [{}, false],
    [{ unknown: undefined }, false],
    [{ unknown: null }, false],
    [{ unknown: 0 }, true],
    [{ unknown: 1 }, true],
    [{ unknown: 2 }, false]
  ]) {
    const report = { ...legacy, verified: false, ...fields }
    const loaded = await loadCache(async () => report, false)
    assert.strictEqual(loaded, report)
    assert.equal(canClearCache(loaded), expected)
    assert.equal(Object.hasOwn(loaded, 'unknown'), Object.hasOwn(fields, 'unknown'))
    assert.equal(loaded.unknown, fields.unknown)
  }
  assert.equal(canClearCache({ ...empty, verified: false }), false)
  assert.equal(canClearCache({ ...empty, verified: false, unknown: 0 }), false)
  assert.equal(canClearCache({ ...legacy, protected: 3 }), false)
  assert.equal(canClearCache({ ...legacy, protected: 0, unknown: 3 }), false)
})

test('Rust reports retain verification reasons and optional file details', async () => {
  const retained = [
    { id: 'protected-file', name: 'file.txt', bytes: 120, reason: 'protected' },
    { id: 'unknown-file', name: '', bytes: 0, reason: 'unknown' },
    { id: 'failed-file', reason: 'failed' }
  ]
  for (const reason of [undefined, null, 'changed', 'source', 'read', 'missing']) {
    const report = { ...legacy, reason, retained, unknown: 1, verified: false }
    assert.equal(isCacheReport(report), true)
    assert.strictEqual(await loadCache(async () => report, true), report)
    assert.strictEqual(report.retained, retained)
  }
  assert.equal(isCacheReport({ ...empty, unknown: 0, retained: [], verified: true }), true)
})

test('removed and unreadable files can exceed the remaining count', async () => {
  // Rust can report unreadable files without adding them to count or bytes.
  const report = {
    ...empty, removed: 4, failed: 2, unknown: 0, verified: true,
    retained: [{ id: 'first', reason: 'failed' }, { id: 'second', reason: 'failed' }]
  }
  assert.equal(isCacheReport(report), true)
  assert.strictEqual(await loadCache(async () => report, true), report)
  assert.equal(canClearCache(report), false)
  assert.equal(isCacheReport({ ...legacy, bytes: 0 }), true)
})

test('every required cache field must be present and numeric', async () => {
  for (const key of Object.keys(legacy)) {
    const missing = { ...legacy }
    delete missing[key]
    assert.equal(isCacheReport(missing), false, 'missing ' + key)
    await assert.rejects(loadCache(async () => missing, false), reportFailure)
    for (const value of invalidNumbers) {
      const report = { ...legacy, [key]: value }
      assert.equal(isCacheReport(report), false, key + ' = ' + String(value))
      await assert.rejects(loadCache(async () => report, true), reportFailure)
    }
  }
})

test('cache responses require a report object even when the cache is empty', async () => {
  for (const report of [null, undefined, [], [legacy], true, false, 0, 'cache', {}]) {
    assert.equal(isCacheReport(report), false)
    for (const remove of [false, true]) {
      await assert.rejects(loadCache(async () => report, remove), reportFailure)
    }
  }
})

test('cache count validation rejects overlapping protected and unknown totals', async () => {
  for (const fields of [{ protected: 4 }, { unknown: 4 }, { unknown: 3 },
    { protected: 2, unknown: 2 }, { count: 0, protected: 1 }]) {
    const report = { ...legacy, ...fields }
    assert.equal(isCacheReport(report), false)
    await assert.rejects(loadCache(async () => report, false), reportFailure)
  }
})

test('optional verification fields accept supported nulls and reject malformed values', async () => {
  assert.equal(isCacheReport({ ...legacy, unknown: null, reason: null }), true)
  const invalidFields = {
    unknown: invalidNumbers.filter(value => value != null),
    verified: [null, 0, 1, 'false', {}, []],
    retained: [null, false, 1, '[]', {}, [null], [{}]],
    reason: ['', 'other', false, 1, {}, []]
  }
  for (const [key, values] of Object.entries(invalidFields)) {
    for (const value of values) {
      const report = { ...legacy, [key]: value }
      assert.equal(isCacheReport(report), false, key + ' = ' + String(value))
      await assert.rejects(loadCache(async () => report, false), reportFailure)
    }
  }
})

test('retained files require an ID and a supported reason with valid optional details', async () => {
  const file = { id: 'file', name: 'file.txt', bytes: 1, reason: 'protected' }
  const invalidFiles = [null, [], 'file', {}, { reason: 'failed' }, { id: 'file' },
    ...[null, '', 1].map(id => ({ ...file, id })),
    ...[null, 'other', 1].map(reason => ({ ...file, reason })),
    ...[null, 1, {}].map(name => ({ ...file, name })),
    ...invalidNumbers.filter(value => value !== undefined).map(bytes => ({ ...file, bytes }))]
  for (const entry of invalidFiles) {
    const report = { ...legacy, retained: [file, entry] }
    assert.equal(isCacheReport(report), false)
    await assert.rejects(loadCache(async () => report, true), reportFailure)
  }
})

test('cache limits accept integers from 1 through 1024 in requests and responses', async () => {
  for (const limitMB of [1, 64, 1024]) {
    for (const remove of [false, true]) {
      const report = { ...legacy, limitMB }
      const request = async (action, fields) => {
        assert.equal(action, remove ? 'clearCache' : 'cacheInfo')
        assert.deepEqual(fields, { limitMB })
        return report
      }
      assert.strictEqual(await loadCache(request, remove, limitMB), report)
    }
  }
  for (const limitMB of invalidLimits) {
    const report = { ...legacy, limitMB }
    assert.equal(isCacheReport(report), false)
    await assert.rejects(loadCache(async () => report, false), reportFailure)
  }
})

test('invalid explicit cache limits fail before making a host request', async () => {
  for (const limitMB of invalidLimits.filter(value => value !== undefined)) {
    for (const remove of [false, true]) {
      let requests = 0
      const request = async () => {
        requests++
        return legacy
      }
      await assert.rejects(loadCache(request, remove, limitMB), reportFailure)
      assert.equal(requests, 0)
    }
  }
})

test('opening a cache folder requires the Rust true acknowledgement', async () => {
  for (const result of [undefined, null, false, 0, 1, 'true', {}, [], { result: true }]) {
    const request = async (action, fields) => {
      assert.equal(action, 'openCacheFolder')
      assert.deepEqual(fields, { uploadId: 'file' })
      return result
    }
    await assert.rejects(openCacheFolder(request, 'file'), folderFailure)
  }
})

test('host timeouts, verification failures and unsupported folder errors propagate intact', async () => {
  const errors = [
    new Error('timeout'),
    new Error('暂时无法核对附件占用，请在会话服务恢复后重试。'),
    new Error('unsupported'),
    new Error('Could not open the cache folder. Refresh storage and try again.')
  ]
  for (const error of errors) {
    Object.assign(error, { uncertain: true, recoverEdit: true })
    const request = async () => { throw error }
    await assert.rejects(loadCache(request, false), received => received === error)
    await assert.rejects(loadCache(request, true), received => received === error)
    await assert.rejects(openCacheFolder(request, 'file'), received => received === error)
  }
})
