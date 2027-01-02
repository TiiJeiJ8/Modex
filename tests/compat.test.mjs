import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compileAssets } from '../build/assets.mjs'

const source = compileAssets().bytes['/compat.js']
assert.ok(Buffer.isBuffer(source), 'The compiled /compat.js asset must be a Buffer')
const { randomId, timeoutSignal, copyText } = await import('data:text/javascript;base64,' + source.toString('base64'))

function replaceProperty(t, object, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(object, name)
  Object.defineProperty(object, name, { configurable: true, writable: true, value })
  t.after(() => {
    if (descriptor) Object.defineProperty(object, name, descriptor)
    else Reflect.deleteProperty(object, name)
  })
}

function clipboardDocument(t) {
  class Element {}
  class HTMLElement extends Element {
    focus = t.mock.fn(() => { document.activeElement = this })
  }
  class SVGElement extends Element {
    focus = t.mock.fn(() => { document.activeElement = this })
  }
  const body = new HTMLElement()
  body.append = t.mock.fn()
  const previous = new HTMLElement()
  previous.tagName = 'INPUT'
  const input = new HTMLElement()
  input.tagName = 'TEXTAREA'
  input.style = {}
  input.select = t.mock.fn()
  input.setSelectionRange = t.mock.fn()
  input.remove = t.mock.fn(() => { document.activeElement = body })
  const dialogs = []
  const document = {
    activeElement: previous,
    body,
    createElement: t.mock.fn(() => input),
    querySelectorAll: t.mock.fn(() => dialogs),
    execCommand: t.mock.fn(() => true)
  }
  const navigator = {}
  replaceProperty(t, globalThis, 'Element', Element)
  replaceProperty(t, globalThis, 'SVGElement', class extends Element {})
  replaceProperty(t, globalThis, 'HTMLElement', HTMLElement)
  replaceProperty(t, globalThis, 'SVGElement', SVGElement)
  replaceProperty(t, globalThis, 'document', document)
  replaceProperty(t, globalThis, 'navigator', navigator)
  return { document, navigator, previous, input, dialogs, Element, SVGElement }
}

test('randomId delegates to native randomUUID when available', t => {
  const expected = '00112233-4455-4677-8899-aabbccddeeff'
  const crypto = { randomUUID: t.mock.fn(() => expected), getRandomValues: t.mock.fn() }
  replaceProperty(t, globalThis, 'crypto', crypto)
  assert.equal(randomId(), expected)
  assert.equal(crypto.randomUUID.mock.callCount(), 1)
  assert.equal(crypto.getRandomValues.mock.callCount(), 0)
})

test('randomId fallback creates a padded UUID with version 4 and RFC variant bits', t => {
  const entropy = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
  const crypto = {
    getRandomValues: t.mock.fn(bytes => {
      assert.ok(bytes instanceof Uint8Array)
      assert.equal(bytes.length, 16)
      bytes.set(entropy)
      return bytes
    })
  }
  replaceProperty(t, globalThis, 'crypto', crypto)
  assert.equal(randomId(), '00010203-0405-4607-8809-0a0b0c0d0e0f')
  entropy[6] = 255
  entropy[8] = 255
  assert.equal(randomId(), '00010203-0405-4f07-bf09-0a0b0c0d0e0f')
  assert.equal(crypto.getRandomValues.mock.callCount(), 2)
})

test('timeoutSignal delegates to native timeout with the requested delay', t => {
  const expected = new AbortController().signal
  const timeout = t.mock.method(AbortSignal, 'timeout', () => expected)
  const timer = t.mock.method(globalThis, 'setTimeout', () => 0)
  assert.equal(timeoutSignal(1234), expected)
  assert.equal(timeout.mock.callCount(), 1)
  assert.deepEqual(timeout.mock.calls[0].arguments, [1234])
  assert.equal(timer.mock.callCount(), 0)
})

test('timeoutSignal fallback aborts each signal only when its own timer fires', t => {
  replaceProperty(t, AbortSignal, 'timeout', undefined)
  const timer = t.mock.method(globalThis, 'setTimeout', () => 0)
  const first = timeoutSignal(25)
  const second = timeoutSignal(75)
  const aborted = t.mock.fn()
  first.addEventListener('abort', aborted)
  assert.ok(first instanceof AbortSignal)
  assert.notEqual(first, second)
  assert.equal(first.aborted, false)
  assert.equal(second.aborted, false)
  assert.equal(timer.mock.callCount(), 2)
  assert.equal(timer.mock.calls[0].arguments[1], 25)
  assert.equal(timer.mock.calls[1].arguments[1], 75)
  timer.mock.calls[0].arguments[0]()
  assert.equal(first.aborted, true)
  assert.equal(first.reason.name, 'AbortError')
  assert.equal(aborted.mock.callCount(), 1)
  assert.equal(second.aborted, false)
  timer.mock.calls[1].arguments[0]()
  assert.equal(second.aborted, true)
})

test('copyText passes the complete text to the native clipboard and preserves input focus', async t => {
  const dom = clipboardDocument(t)
  const writeText = t.mock.fn(async () => {})
  dom.navigator.clipboard = { writeText }
  const value = 'first line\n第二行 😀'
  await copyText(value)
  assert.equal(writeText.mock.callCount(), 1)
  assert.deepEqual(writeText.mock.calls[0].arguments, [value])
  assert.equal(dom.document.activeElement, dom.previous)
  assert.equal(dom.document.createElement.mock.callCount(), 0)
})

test('native clipboard rejection preserves its error and input focus', async t => {
  const dom = clipboardDocument(t)
  const error = new DOMException('Clipboard denied', 'NotAllowedError')
  dom.navigator.clipboard = { writeText: t.mock.fn(async () => { throw error }) }
  await assert.rejects(copyText('private draft'), failure => failure === error)
  assert.equal(dom.document.activeElement, dom.previous)
  assert.equal(dom.document.createElement.mock.callCount(), 0)
})

test('clipboard fallback selects all text, removes its textarea and restores input focus', async t => {
  const dom = clipboardDocument(t)
  const value = 'first line\n第二行 😀'
  dom.document.execCommand = t.mock.fn(() => {
    assert.equal(dom.document.activeElement, dom.input)
    assert.equal(dom.input.value, value)
    assert.equal(dom.input.readOnly, true)
    assert.equal(dom.input.select.mock.callCount(), 1)
    assert.deepEqual(dom.input.setSelectionRange.mock.calls[0].arguments, [0, value.length])
    return true
  })
  await copyText(value)
  assert.deepEqual(dom.document.createElement.mock.calls[0].arguments, ['textarea'])
  assert.deepEqual(dom.document.body.append.mock.calls[0].arguments, [dom.input])
  assert.deepEqual(dom.document.execCommand.mock.calls[0].arguments, ['copy'])
  assert.deepEqual(dom.input.focus.mock.calls[0].arguments, [{ preventScroll: true }])
  assert.equal(dom.input.remove.mock.callCount(), 1)
  assert.equal(dom.document.activeElement, dom.previous)
  assert.equal(dom.previous.focus.mock.callCount(), 1)
  assert.deepEqual(dom.previous.focus.mock.calls[0].arguments, [{ preventScroll: true }])
})

test('clipboard fallback rejection removes its textarea and restores input focus', async t => {
  const dom = clipboardDocument(t)
  dom.document.execCommand = t.mock.fn(() => false)
  await assert.rejects(copyText('draft'), { message: 'Copy unavailable' })
  assert.equal(dom.input.remove.mock.callCount(), 1)
  assert.equal(dom.document.activeElement, dom.previous)
  assert.equal(dom.previous.focus.mock.callCount(), 1)
  assert.deepEqual(dom.previous.focus.mock.calls[0].arguments, [{ preventScroll: true }])
})

test('clipboard fallback preserves a thrown copy error while restoring input focus', async t => {
  const dom = clipboardDocument(t)
  const error = new Error('Copy command failed')
  dom.document.execCommand = t.mock.fn(() => { throw error })
  await assert.rejects(copyText('draft'), failure => failure === error)
  assert.equal(dom.input.remove.mock.callCount(), 1)
  assert.equal(dom.document.activeElement, dom.previous)
  assert.equal(dom.previous.focus.mock.callCount(), 1)
})

test('clipboard fallback uses the last open dialog when clipboard.writeText is missing', async t => {
  const dom = clipboardDocument(t)
  dom.navigator.clipboard = {}
  const first = { append: t.mock.fn() }
  const last = { append: t.mock.fn() }
  dom.dialogs.push(first, last)
  await copyText('dialog text')
  assert.deepEqual(dom.document.querySelectorAll.mock.calls[0].arguments, ['dialog[open]'])
  assert.equal(dom.document.body.append.mock.callCount(), 0)
  assert.equal(first.append.mock.callCount(), 0)
  assert.deepEqual(last.append.mock.calls[0].arguments, [dom.input])
  assert.equal(dom.input.remove.mock.callCount(), 1)
  assert.equal(dom.document.activeElement, dom.previous)
})

test('clipboard fallback succeeds when the previous active element has no focus method', async t => {
  const dom = clipboardDocument(t)
  dom.document.activeElement = new dom.Element()
  await assert.doesNotReject(copyText('text'))
  assert.equal(dom.document.execCommand.mock.callCount(), 1)
  assert.equal(dom.input.remove.mock.callCount(), 1)
  assert.equal(dom.document.activeElement, dom.document.body)
  assert.equal(dom.previous.focus.mock.callCount(), 0)
})

test('clipboard fallback restores focus to the previous SVG element', async t => {
  const dom = clipboardDocument(t)
  const previous = new dom.SVGElement()
  dom.document.activeElement = previous
  await copyText('SVG text')
  assert.equal(dom.input.remove.mock.callCount(), 1)
  assert.equal(dom.document.activeElement, previous)
  assert.equal(previous.focus.mock.callCount(), 1)
  assert.deepEqual(previous.focus.mock.calls[0].arguments, [{ preventScroll: true }])
})

test('clipboard fallback succeeds when there is no previous active element', async t => {
  const dom = clipboardDocument(t)
  dom.document.activeElement = null
  await assert.doesNotReject(copyText('text'))
  assert.equal(dom.input.remove.mock.callCount(), 1)
  assert.equal(dom.document.activeElement, dom.document.body)
  assert.equal(dom.previous.focus.mock.callCount(), 0)
})
