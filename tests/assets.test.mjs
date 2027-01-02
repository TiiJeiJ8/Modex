import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { compileAssets, writeAssets } from '../build/assets.mjs'

const project = fileURLToPath(new URL('../', import.meta.url))

async function temporaryDirectory(t) {
  const target = join(project, 'build/target')
  await mkdir(target, { recursive: true })
  const directory = await mkdtemp(join(target, 'assets-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function fixture(t) {
  const root = await temporaryDirectory(t)
  async function put(file, text) {
    const path = join(root, 'web', file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text)
  }
  await copyFile(join(project, 'tsconfig.web.json'), join(root, 'tsconfig.web.json'))
  await put('index.html', '<script type="module" src="/app.js"></script>')
  await put('lxgw-ofl.txt', 'license')
  await put('app.js', "navigator.serviceWorker.register('/sw.js')")
  await put('sw.ts', 'self.addEventListener("install", () => {})')
  return { put, compile: () => compileAssets(root) }
}

test('the shell includes the complete web graph and only public files', async t => {
  const assets = compileAssets()
  const { files, version, worker, bytes } = assets
  const sources = Object.values(files).map(([file]) => file)
  assert.equal(sources.length, new Set(sources).size)
  const web = await readdir(join(project, 'web'), { recursive: true })
  for (const file of web.filter(name => /\.(?:js|html|css|png|svg|webmanifest)$/.test(name))) {
    assert.ok(sources.includes('web/' + file.replaceAll('\\', '/')), file)
  }
  for (const route of ['/vendor/qr-scanner-worker.min.js', '/vendor/mermaid.js',
    '/vendor/highlight.js', '/vendor/powershell.js', '/vendor/qr.js', '/vendor/brotli/dictionary-data.js',
    '/diagram.html', '/compat.js', '/storage.js', '/font-metadata.js']) {
    assert.ok(files[route], route)
  }
  assert.ok(!Object.keys(files).some(route => route.startsWith('/font/')))
  assert.equal(files['/lxgw-ofl.txt'][1], 'text/plain; charset=utf-8')
  for (const path of ['/text-sample.woff2', '/code-sample.woff2']) assert.equal(files[path][1], 'font/woff2')
  assert.ok(!sources.some(file => /\.(?:ts|ttf|map)$/.test(file)))
  const shell = JSON.parse(worker.match(/^const shell = (.+)$/m)[1])
  assert.deepEqual(shell, Object.keys(files).filter(path => path !== '/sw.js').sort())
  assert.ok(worker.includes('modex-shell-' + version))
  for (const path of ['/auth', '/api', '/pair', '/health', '/ca.crt', '/upload', '/resource/', '/assets.json', '/index.html']) {
    assert.ok(!shell.includes(path), path)
  }
  assert.equal(Object.getPrototypeOf(bytes), Object.prototype)
  assert.deepEqual(Object.keys(bytes), Object.keys(files))
  assert.deepEqual(bytes['/sw.js'], Buffer.from(worker))
  const out = await temporaryDirectory(t)
  writeAssets(out, assets)
  for (const [route, [file]] of Object.entries(files)) {
    assert.ok(Buffer.isBuffer(bytes[route]), route)
    assert.deepEqual(await readFile(join(out, file)), bytes[route], route)
    if (file.startsWith('node_modules/')) assert.deepEqual(bytes[route], await readFile(join(project, file)), route)
  }
})

test('follow emitted nested imports in both directions without publishing private sources', async t => {
  const { put, compile } = await fixture(t)
  const app = "import './nested/main.js'\nnavigator.serviceWorker.register('/sw.js')"
  await put('app.js', app)
  await put('nested/main.ts', [
    "import type { Label } from './types.js'",
    "import { text } from '../legacy.js'",
    "export { helper } from './lib/helper.js'",
    'export const label: Label = text',
    "export const load = () => import('./lib/lazy.js')",
    "new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })"
  ].join('\n'))
  await put('nested/types.ts', 'export type Label = string')
  await put('nested/lib/helper.ts', 'export const helper: number = 5')
  await put('nested/lib/lazy.ts', "import '../main.js'")
  await put('nested/worker.ts', "import '../legacy.js'")
  await put('legacy.js', "export const text = 'ready'")
  await put('private.js', 'const unused = 1')
  await put('nested/private.ts', 'not valid TypeScript')
  await put('nested/globals.d.ts', 'declare const internal: string')
  const { files, bytes, worker } = compile()
  assert.deepEqual(Object.keys(files).sort(), [
    '/', '/app.js', '/legacy.js', '/lxgw-ofl.txt', '/nested/lib/helper.js', '/nested/lib/lazy.js',
    '/nested/main.js', '/nested/worker.js', '/sw.js'
  ])
  assert.deepEqual(files['/nested/main.js'], ['web/nested/main.js', 'text/javascript; charset=utf-8'])
  assert.equal(bytes['/app.js'].toString(), app)
  assert.doesNotMatch(bytes['/nested/main.js'].toString(), /Label|types\.js/)
  assert.match(worker, /nested\/lib\/lazy\.js/)
  const out = await temporaryDirectory(t)
  writeAssets(out, { files, bytes })
  assert.deepEqual(await readFile(join(out, 'web/nested/lib/lazy.js')), bytes['/nested/lib/lazy.js'])
})

test('classic scripts and service worker run as scripts while the font worker keeps module imports', async t => {
  const { put, compile } = await fixture(t)
  await put('index.html', '<script src="/startup.js"></script><script defer src="/collections.js"></script>' +
    '<script type="module" src="/app.js"></script>')
  await put('app.js', [
    "navigator.serviceWorker.register('/sw.js')",
    "new Worker('/font-metadata.js', { type: 'module' })",
    "frame.src = '/diagram.html'"
  ].join('\n'))
  await put('diagram.html', '<script defer src="/diagram.js"></script>')
  for (const name of ['startup', 'collections', 'diagram']) {
    await put(name + '.ts', "declare const order: string[]\norder.push('" + name + "')")
  }
  await put('font-metadata.ts', "import { decode } from './decode.js'\nself.onmessage = decode")
  await put('decode.ts', 'export const decode = () => {}')
  await put('sw.ts', 'declare const cacheName: string\ndeclare const shell: string[]\norder.push(cacheName, ...shell)')
  const { bytes, version } = compile()
  const order = []
  for (const route of ['/startup.js', '/collections.js', '/diagram.js', '/sw.js']) {
    new Script(bytes[route].toString(), { filename: route }).runInNewContext({ order })
  }
  assert.deepEqual(order.slice(0, 4), ['startup', 'collections', 'diagram', 'modex-shell-' + version])
  assert.ok(order.includes('/decode.js'))
  assert.match(bytes['/font-metadata.js'].toString(), /import .* from ["']\.\/decode\.js["']/)
})

test('the service worker narrows push payloads and retains the selected notification language', async () => {
  const handlers = new Map()
  const notifications = []
  let savedLanguage
  const cache = { put: async (_key, response) => { savedLanguage = response } }
  new Script(compileAssets().worker).runInNewContext({
    self: { addEventListener: (name, handler) => handlers.set(name, handler),
      registration: { showNotification: async (...args) => notifications.push(args) } },
    caches: { open: async () => cache, match: async () => savedLanguage?.clone() }, Response
  })
  async function dispatch(name, data) {
    let completion
    handlers.get(name)({ data, waitUntil: promise => { completion = promise } })
    await completion
  }
  for (const data of [undefined, { json: () => null }, { json: () => { throw Error('invalid JSON') } },
    { json: () => ({ kind: 'toString', threadId: 'thread' }) },
    { json: () => ({ kind: 'completed', threadId: 1 }) }]) {
    await dispatch('push', data)
  }
  assert.equal(notifications.length, 0)
  await dispatch('push', { json: () => ({ kind: 'completed', threadId: 'thread' }) })
  assert.equal(notifications[0][0], 'Modex · Task completed')
  await dispatch('message', { type: 'language', locale: 'zh-CN' })
  await dispatch('push', { json: () => ({ kind: 'approval', threadId: 'thread' }) })
  assert.equal(notifications[1][0], 'Modex · 任务等待审批')
  assert.equal(notifications[1][1].data.threadId, 'thread')
  assert.equal(notifications[1][1].icon, '/icons/modex-192.png')
  assert.equal(notifications[1][1].badge, '/icons/modex-192.png')
  assert.equal(notifications[1][1].tag, 'thread')
  assert.equal(notifications[1][1].renotify, true)
})

test('the service worker ignores malformed notification targets and focuses the existing app window', async () => {
  const handlers = new Map()
  const messages = []
  const opened = []
  let focused = 0
  let windows = [{ url: 'https://modex.test/', postMessage: message => messages.push(message), focus: async () => { focused++ } }]
  new Script(compileAssets().worker).runInNewContext({ self: {
    addEventListener: (name, handler) => handlers.set(name, handler),
    clients: { matchAll: async () => windows, openWindow: async url => opened.push(url) }
  }, URL })
  async function click(data) {
    let completion
    handlers.get('notificationclick')({ notification: { data, close() {} }, waitUntil: promise => { completion = promise } })
    await completion
  }
  for (const data of [undefined, null, {}, { threadId: 12 }]) await click(data)
  await click({ threadId: 'chat/one' })
  assert.equal(focused, 1)
  assert.equal(messages[0].threadId, 'chat/one')
  windows = []
  await click({ threadId: 'chat/one' })
  assert.deepEqual(opened, ['/#thread=chat%2Fone'])
})

test('cache versions follow emitted code and the compiled worker template, ignoring erased types', async t => {
  const { put, compile } = await fixture(t)
  await put('app.js', "import './value.js'\nnavigator.serviceWorker.register('/sw.js')")
  await put('value.ts', 'export const value: number = 1')
  await put('sw.ts', 'const value: number = 1\nself.postMessage(value)')
  const before = compile()
  await put('value.ts', 'export const value: 1 = 1')
  await put('sw.ts', 'const value: 1 = 1\nself.postMessage(value)')
  const types = compile()
  assert.deepEqual(types.bytes, before.bytes)
  assert.equal(types.version, before.version)
  await put('value.ts', 'export const value: number = 2')
  const runtime = compile()
  assert.notEqual(runtime.version, types.version)
  await put('sw.ts', 'self.postMessage(2)')
  const template = compile()
  assert.notEqual(template.version, runtime.version)
  assert.ok(template.worker.includes('modex-shell-' + template.version))
})

test('reject JS and TS siblings and references outside the public route set', async t => {
  const { put, compile } = await fixture(t)
  await put('app.js', "import './vendor/private.js'\nnavigator.serviceWorker.register('/sw.js')")
  await put('vendor/private.js', 'export {}')
  assert.throws(compile, /Unknown static URL \/vendor\/private\.js/)
  await put('app.js', "import './internal.d.ts'\nnavigator.serviceWorker.register('/sw.js')")
  await put('internal.d.ts', 'export type Internal = string')
  assert.throws(compile, /Unknown static URL \/internal\.d\.ts/)
  await put('app.js', "navigator.serviceWorker.register('/sw.js')")
  await put('nested/duplicate.js', 'export {}')
  await put('nested/duplicate.ts', 'export {}')
  assert.throws(compile, /Conflicting static sources web\/nested\/duplicate\.js and web\/nested\/duplicate\.ts/)
})
