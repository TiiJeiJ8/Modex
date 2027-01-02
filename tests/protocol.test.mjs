import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { assertProtocolCoverage, readProtocolSources, scanProtocolSources } from './protocol-source.mjs'

const schema = JSON.parse(await readFile('tests/fixtures/host-websocket-v1.schema.json', 'utf8'))
const fixtures = JSON.parse(await readFile('tests/fixtures/host-protocol-v1.json', 'utf8'))
const actionNames = schema.$defs.request.properties.action.enum
const eventNames = schema.$defs.event.properties.event.enum
const frontend = scanProtocolSources(await readProtocolSources('web'))

function schemaMatches(value, definition) {
  if (typeof definition === 'boolean') return definition
  if (definition.$ref && !schemaMatches(value, schema.$defs[definition.$ref.slice('#/$defs/'.length)])) return false
  if (definition.oneOf && definition.oneOf.filter(option => schemaMatches(value, option)).length !== 1) return false
  if (definition.not && schemaMatches(value, definition.not)) return false
  const object = value != null && typeof value === 'object' && !Array.isArray(value)
  if (definition.type) {
    const matchesType = {
      object,
      array: Array.isArray(value), string: typeof value === 'string', boolean: typeof value === 'boolean'
    }[definition.type]
    if (!matchesType) return false
  }
  if (object && definition.required?.some(name => !Object.hasOwn(value, name))) return false
  if (definition.enum && !definition.enum.includes(value)) return false
  if (typeof value === 'string' && definition.minLength != null && value.length < definition.minLength) return false
  if (typeof value === 'string' && definition.maxLength != null && value.length > definition.maxLength) return false
  if (object && definition.properties && Object.entries(definition.properties).some(([name, property]) =>
    Object.hasOwn(value, name) && !schemaMatches(value[name], property))) return false
  if (Array.isArray(value) && definition.items && value.some(item => !schemaMatches(item, definition.items))) return false
  if (object && definition.additionalProperties === false && Object.keys(value).some(name => !Object.hasOwn(definition.properties ?? {}, name))) {
    return false
  }
  return true
}

test('Host WebSocket V1 schema covers redacted requests, replies and events', async () => {
  assert.equal(fixtures.version, 1)
  assert.deepEqual(schema.oneOf.map(reference => reference.$ref), [
    '#/$defs/request', '#/$defs/reply', '#/$defs/event'
  ])

  const request = schema.$defs.request
  const reply = schema.$defs.reply
  const event = schema.$defs.event
  assert.deepEqual(request.required, ['id', 'action'])
  assert.ok(request.additionalProperties)
  assert.equal(new Set(request.properties.action.enum).size, request.properties.action.enum.length)
  assert.deepEqual(reply.required, ['id'])
  assert.equal(reply.oneOf.length, 2)
  assert.deepEqual(event.required, ['event'])

  const requestIDs = new Set()
  for (const sample of fixtures.requests) {
    assert.ok(schemaMatches(sample, { $ref: '#/$defs/request' }), JSON.stringify(sample))
    assert.ok(schemaMatches(sample, schema), 'root request ' + JSON.stringify(sample))
    assert.equal(typeof sample.id, 'string')
    assert.ok(sample.id.length > 0 && sample.id.length <= 64)
    assert.ok(request.properties.action.enum.includes(sample.action), sample.action)
    assert.ok(!requestIDs.has(sample.id), 'duplicate fixture request ID ' + sample.id)
    requestIDs.add(sample.id)
  }
  for (const sample of fixtures.replies) {
    assert.ok(schemaMatches(sample, { $ref: '#/$defs/reply' }), JSON.stringify(sample))
    assert.ok(schemaMatches(sample, schema), 'root reply ' + JSON.stringify(sample))
    assert.equal(typeof sample.id, 'string')
    assert.ok(requestIDs.has(sample.id), 'reply ID has no matching fixture request ' + sample.id)
    assert.ok(!('error' in sample) || typeof sample.error === 'string')
    assert.ok(!('error' in sample) || !('result' in sample))
    assert.ok(sample.uncertain === undefined || typeof sample.uncertain === 'boolean')
  }
  for (const sample of fixtures.events) {
    assert.ok(schemaMatches(sample, { $ref: '#/$defs/event' }), JSON.stringify(sample))
    assert.ok(schemaMatches(sample, schema), 'root event ' + JSON.stringify(sample))
    assert.ok(event.properties.event.enum.includes(sample.event), sample.event)
  }
  for (const sample of fixtures.ipc) assert.equal(typeof sample, 'string')

  const hostEvents = new Set()
  for (const file of ['socket', 'native', 'session', 'devices', 'updates', 'actors']) {
    const rust = await readFile('build/src/' + file + '.rs', 'utf8')
    for (const match of rust.matchAll(/"event"\s*:\s*"([a-zA-Z][a-zA-Z0-9]+)"/g)) hostEvents.add(match[1])
  }
  const reference = scanProtocolSources(await readProtocolSources('tests/reference'))
  assert.deepEqual(reference.unresolved, [], 'unresolved reference Host event')
  assert.ok(reference.emittedEvents.size, 'no reference Host events found')
  for (const name of reference.emittedEvents) hostEvents.add(name)
  for (const name of hostEvents) {
    assert.ok(event.properties.event.enum.includes(name), 'unfrozen Host event ' + name)
    assert.ok(fixtures.events.some(sample => sample.event === name), 'no fixture for Host event ' + name)
  }

  const text = JSON.stringify(fixtures)
  for (const field of ['SECRET', 'PRIVATE_KEY', 'real-device-cookie']) assert.equal(text.includes(field), false)
})

test('root schema accepts exactly one extensible envelope including id-only success replies', () => {
  for (const [kind, sample] of [
    ['request', { id: 'request', action: 'open', threadId: 'thread', futureFields: { enabled: true } }],
    ['reply', { id: 'empty-success' }],
    ['reply', { id: 'null-success', result: null }],
    ['reply', { id: 'extended-success', result: true, futureFields: { enabled: true } }],
    ['reply', { id: 'failure', error: 'EXPECTED', uncertain: true, recoverEdit: true, recoveryView: null }],
    ['event', { event: 'hookActivity', futureFields: { enabled: true } }]
  ]) {
    assert.ok(schemaMatches(sample, schema), JSON.stringify(sample))
    const matching = ['request', 'reply', 'event'].filter(name => schemaMatches(sample, schema.$defs[name]))
    assert.deepEqual(matching, [kind], JSON.stringify(sample))
  }
  assert.equal(schemaMatches({ id: 'empty-success' }, { $ref: '#/$defs/reply', required: ['result'] }), false)
})

test('schema rejects malformed envelopes through both definitions and the root', () => {
  for (const [kind, sample] of [
    ['request', { action: 'open' }],
    ['request', { id: '', action: 'open' }],
    ['request', { id: 12, action: 'open' }],
    ['request', { id: 'request', action: 'unknownAction' }],
    ['request', { id: 'request', action: 'open', event: 'inbox' }],
    ['request', { id: 'request', action: 'open', result: {} }],
    ['reply', {}],
    ['reply', { result: {} }],
    ['reply', { error: 'EXPECTED' }],
    ['reply', { id: '' }],
    ['reply', { id: 'x'.repeat(65), result: true }],
    ['reply', { id: 'reply', error: 1 }],
    ['reply', { id: 'reply', error: null }],
    ['reply', { id: 'reply', result: null, error: 'EXPECTED' }],
    ['reply', { id: 'reply', uncertain: 'true' }],
    ['reply', { id: 'reply', recoverEdit: 'true' }],
    ['reply', { id: 'reply', event: 'inbox' }],
    ['event', { event: 'unknownEvent' }],
    ['event', { event: 'uploads', ids: 'upload-id' }],
    ['event', { event: 'uploads', ids: [1] }],
    ['event', { event: 'update', view: null }],
    ['event', { event: 'error', message: 1 }],
    ['event', { event: 'inbox', error: 'EXPECTED' }]
  ]) {
    assert.equal(schemaMatches(sample, schema.$defs[kind]), false, kind + ' ' + JSON.stringify(sample))
    assert.equal(schemaMatches(sample, schema), false, 'root ' + JSON.stringify(sample))
  }
  for (const sample of [null, [], 1, 'reply', true]) assert.equal(schemaMatches(sample, schema), false)
})

test('HostParams and HostEvents exactly match the frozen 48 actions and 13 events', () => {
  assert.equal(actionNames.length, 48)
  assert.equal(eventNames.length, 13)
  assert.equal(new Set(eventNames).size, eventNames.length)
  assert.deepEqual([...frontend.typeNames('HostParams')].sort(), [...actionNames].sort())
  assert.deepEqual([...frontend.typeNames('HostResults')].sort(), [...actionNames].sort())
  assert.deepEqual([...frontend.typeNames('HostEvents')].sort(), [...eventNames].sort())
})

test('all web JS/TS request paths and browser events are covered by Host V1', t => {
  assertProtocolCoverage(frontend, { actions: actionNames, events: eventNames, requiredEvents: eventNames })
  assert.deepEqual([...frontend.actions].sort(), [...actionNames].sort())
  t.diagnostic(`${frontend.requestCalls.length} request call sites cover ${frontend.actions.size} actions and ${frontend.events.size} browser events`)
})

function scanFixture(sources) {
  return scanProtocolSources(new Map(Object.entries(sources).map(([file, source]) => ['web/' + file, source])))
}

function checkFixture(sources, options = {}) {
  const result = scanFixture(sources)
  assertProtocolCoverage(result, { actions: actionNames, events: eventNames, ...options })
  return result
}

test('mixed JS/TS fixtures resolve conditions, variables, wrappers and injected request aliases', () => {
  const result = checkFixture({
    'app.ts': `
      import { makeSender as factory } from './nested/sender.js'
      import { receive } from './nested/events.js'
      import type { HostRequest } from './host.js'
      declare function request(action: string): Promise<unknown>
      declare const transport: { request: HostRequest, invoke: HostRequest }
      transport.request('list')
      transport.invoke('models')
      const client = request
      const send = factory({ client })
      const action = ready ? 'archive' : 'unarchive'
      send(action)
      send()
      const table = { check: 'checkUpdates', save: 'saveUpdates' } as const
      client(table.check)
      const choose = () => ready ? 'cacheInfo' : 'clearCache'
      client.call(null, choose())
      client.apply(null, ['openCacheFolder'])
      receive({ event: 'inbox' })
      // request('commentOnly')
      const example = "request('stringOnly')"
    `,
    'nested/sender.js': `
      export function makeSender({ client }) {
        const relay = client
        function send(action = 'open') { return relay(action) }
        return send
      }
    `,
    'host.ts': `export type HostRequest = (action: string) => Promise<unknown>`,
    'nested/events.ts': `
      export function receive(packet: { event: string }) {
        const { event: kind } = packet
        switch (kind) {
          case 'inbox': return true
          case 'alert': return false
        }
        if ('delta' === packet['event']) return true
      }
    `
  }, { requiredEvents: ['inbox', 'alert', 'delta'] })
  assert.deepEqual([...result.actions].sort(), [
    'archive', 'unarchive', 'open', 'checkUpdates', 'cacheInfo', 'clearCache', 'openCacheFolder', 'list', 'models'
  ].sort())
  assert.equal(result.requestCalls.length, 6)
  assert.deepEqual([...result.events].sort(), ['alert', 'delta', 'inbox'])
})

test('fixtures reject unfrozen conditional actions and indirect wrapper calls', () => {
  for (const source of [
    `request(ready ? 'open' : 'notAnAction')`,
    `const action = 'notAnAction'; const send = request; send(action)`,
    `function send(name) { return request(name) }; const indirect = send; indirect('notAnAction')`,
    `function send(name) { return request(name) }; send('open'); send('notAnAction')`
  ]) {
    assert.throws(() => checkFixture({ 'new-module.ts': source }), /unfrozen frontend action notAnAction/)
  }
})

test('rest tuple wrappers resolve their runtime actions and retain unknown alternatives', () => {
  const wrapper = `function send(...call) { return request(...call) }`
  const result = checkFixture({ 'rest.ts': wrapper + `; send('saveUpdates', {}); send(ready ? 'checkUpdates' : 'downloadUpdate')` })
  assert.deepEqual([...result.actions].sort(), ['checkUpdates', 'downloadUpdate', 'saveUpdates'])
  assert.throws(() => checkFixture({ 'rest.ts': wrapper + `; send('notAnAction')` }), /unfrozen frontend action/)
  assert.throws(() => checkFixture({ 'rest.ts': wrapper + `; send('checkUpdates'); send(runtimeAction)` }), /unresolved protocol calls/)
})

test('fixtures require explicit verification for unresolved and partially resolved request actions', () => {
  for (const source of [
    `request(runtimeAction)`,
    `request(ready ? 'open' : runtimeAction)`,
    `function send(name) { return request(name) }; send('open'); send(runtimeAction)`,
    `let action = 'open'; action = runtimeAction; request(action)`,
    `request(runtimeAction as 'open')`,
    `request()`
  ]) {
    const result = scanFixture({ 'dynamic.ts': source })
    assert.ok(result.unresolved.some(message => /dynamic.ts:\d+:\d+/.test(message)), source)
    assert.throws(() => assertProtocolCoverage(result, { actions: actionNames, events: eventNames }),
      /no frontend Host request calls found|unresolved protocol calls require explicit verification/)
  }
})

test('fixtures reject empty request coverage and unfrozen events after entry extraction', () => {
  assert.throws(() => checkFixture({ 'app.ts': `const example = "request('open')"` }), /no frontend Host request calls found/)
  assert.throws(() => checkFixture({ 'app.ts': `// request('open')` }), /no frontend Host request calls found/)
  assert.throws(() => checkFixture({
    'app.ts': `request('open'); import './connection/events.js'`,
    'connection/events.ts': `export function receive(packet) { switch (packet.event) { case 'notAnEvent': return } }`
  }), /unfrozen browser event notAnEvent/)
  assert.throws(() => checkFixture({ 'app.ts': `request('open')` }, { requiredEvents: ['inbox', 'alert'] }),
    /no browser handler for Host event inbox/)
  assert.throws(() => checkFixture({ 'app.ts': `request('open'); if (packet.event === runtimeEvent) receive(packet)` }),
    /unresolved protocol calls require explicit verification/)
})
