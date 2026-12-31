import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const schema = JSON.parse(await readFile('tests/fixtures/host-websocket-v1.schema.json', 'utf8'))
const fixtures = JSON.parse(await readFile('tests/fixtures/host-protocol-v1.json', 'utf8'))
const hostSource = await readFile('tests/reference/host.mjs', 'utf8')
const sessionSource = await readFile('tests/reference/sessions.mjs', 'utf8')
const notificationSource = await readFile('tests/reference/notifications.mjs', 'utf8')
const clientSource = await readFile('web/app.js', 'utf8')

function schemaMatches(value, definition) {
  if (definition.$ref) return schemaMatches(value, schema.$defs[definition.$ref.slice('#/$defs/'.length)])
  if (definition.oneOf) return definition.oneOf.filter(option => schemaMatches(value, option)).length === 1
  if (definition.not && schemaMatches(value, definition.not)) return false
  if (definition.type) {
    const matchesType = {
      object: value != null && typeof value === 'object' && !Array.isArray(value),
      array: Array.isArray(value), string: typeof value === 'string', boolean: typeof value === 'boolean'
    }[definition.type]
    if (!matchesType) return false
  }
  if (definition.required?.some(name => !Object.hasOwn(value, name))) return false
  if (definition.enum && !definition.enum.includes(value)) return false
  if (definition.minLength != null && value.length < definition.minLength) return false
  if (definition.maxLength != null && value.length > definition.maxLength) return false
  if (definition.properties && Object.entries(definition.properties).some(([name, property]) =>
    Object.hasOwn(value, name) && !schemaMatches(value[name], property))) return false
  if (definition.items && value.some(item => !schemaMatches(item, definition.items))) return false
  if (definition.additionalProperties === false && Object.keys(value).some(name => !Object.hasOwn(definition.properties ?? {}, name))) {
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
    assert.equal(typeof sample.id, 'string')
    assert.ok(sample.id.length > 0 && sample.id.length <= 64)
    assert.ok(request.properties.action.enum.includes(sample.action), sample.action)
    assert.ok(!requestIDs.has(sample.id), 'duplicate fixture request ID ' + sample.id)
    requestIDs.add(sample.id)
  }
  for (const sample of fixtures.replies) {
    assert.ok(schemaMatches(sample, { $ref: '#/$defs/reply' }), JSON.stringify(sample))
    assert.equal(typeof sample.id, 'string')
    assert.ok(requestIDs.has(sample.id), 'reply ID has no matching fixture request ' + sample.id)
    assert.ok('result' in sample || typeof sample.error === 'string')
    assert.ok(!('error' in sample) || !('result' in sample))
    assert.ok(sample.uncertain === undefined || typeof sample.uncertain === 'boolean')
  }
  for (const sample of fixtures.events) {
    assert.ok(schemaMatches(sample, { $ref: '#/$defs/event' }), JSON.stringify(sample))
    assert.ok(event.properties.event.enum.includes(sample.event), sample.event)
  }
  for (const sample of fixtures.ipc) assert.equal(typeof sample, 'string')

  const clientActions = new Set()
  for (const source of ['web/app.js', 'web/activity.js', 'web/composer.js', 'web/drafts.js',
    'web/inspector.js', 'web/panel.js', 'web/preferences.js', 'web/sidebar.js', 'web/workspace.js']) {
    const text = await readFile(source, 'utf8')
    for (const match of text.matchAll(/request\(\s*['"]([a-zA-Z][a-zA-Z0-9]+)['"]/g)) clientActions.add(match[1])
  }
  for (const action of clientActions) {
    assert.ok(request.properties.action.enum.includes(action), 'unfrozen frontend action ' + action)
  }

  const hostEvents = new Set()
  for (const file of ['socket', 'native', 'session', 'devices', 'updates']) {
    const rust = await readFile('build/src/' + file + '.rs', 'utf8')
    for (const match of rust.matchAll(/"event"\s*:\s*"([a-zA-Z][a-zA-Z0-9]+)"/g)) hostEvents.add(match[1])
  }
  for (const source of [hostSource, sessionSource, notificationSource]) {
    for (const match of source.matchAll(/\bevent:\s*['"]([a-zA-Z][a-zA-Z0-9]+)['"]/g)) hostEvents.add(match[1])
  }
  for (const match of clientSource.matchAll(/packet\.event\s*===\s*['"]([a-zA-Z][a-zA-Z0-9]+)['"]/g)) {
    assert.ok(event.properties.event.enum.includes(match[1]), 'unfrozen browser event ' + match[1])
  }
  for (const name of ['inbox', 'alert']) assert.ok(clientSource.includes("packet.event === '" + name + "'"))
  for (const name of hostEvents) {
    assert.ok(event.properties.event.enum.includes(name), 'unfrozen Host event ' + name)
    assert.ok(fixtures.events.some(sample => sample.event === name), 'no fixture for Host event ' + name)
  }

  const text = JSON.stringify(fixtures)
  for (const field of ['SECRET', 'PRIVATE_KEY', 'real-device-cookie']) assert.equal(text.includes(field), false)
})
