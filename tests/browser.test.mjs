import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { WebSocketServer } from 'ws'
import { compileAssets } from '../build/assets.mjs'
import { releaseNotes } from '../build/release.mjs'

const loopback = '127.0.0.1'
const consoleOnly = process.env.MODEX_TEST_BACKEND === 'rust-console'
const rustHost = consoleOnly || process.env.MODEX_TEST_BACKEND === 'rust'
const rustExecutable = resolve('build/target', consoleOnly ? 'debug' : 'release', 'modex.exe')
const now = Math.floor(Date.now() / 1000)
const hostProtocol = JSON.parse(await readFile('tests/fixtures/host-protocol-v1.json', 'utf8'))
let browser

before(async () => {
  browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch({ channel: 'msedge' }))
})
after(() => browser?.close())

function turn(index, text = '检查示例 ' + index) {
  return {
    id: 'turn' + index, status: 'completed', startedAt: now - 10, completedAt: now - 5,
    items: [
      { id: 'u' + index, type: 'userMessage', content: [{ type: 'text', text, text_elements: [] }] },
      { id: 'a' + index, type: 'agentMessage', phase: 'final_answer', text: '测试回答 ' + index }
    ]
  }
}

function conversation(count = 3) {
  return {
    id: randomUUID(), name: '临时会话', historyMode: 'paginated', model: 'demo', modelProvider: 'fixture',
    createdAt: now - 60, updatedAt: now, status: { type: 'idle' },
    turns: Array.from({ length: count }, (_, i) => turn(i))
  }
}

// Only the Codex endpoint is simulated. Pairing, uploads, RPC routing and storage use the real Host.
function simulator(server, thread, cwd) {
  const state = { calls: [], disconnectOnRevert: false, active: false, version: 1 }
  if (thread) thread.cwd = cwd
  function page({ cursor, limit }) {
    const end = cursor ? thread.turns.findIndex(turn => turn.id === cursor) : thread.turns.length
    const start = Math.max(0, end - limit)
    return { data: thread.turns.slice(start, end).reverse(), nextCursor: start ? thread.turns[start].id : null }
  }
  function reply(method, params) {
    const list = data => ({ data, nextCursor: null })
    const metadata = { ...thread, turns: [] }
    switch (method) {
      case 'initialize': return { codexHome: cwd, userAgent: 'test' }
      case 'hooks/list': return list([{ hooks: state.hooks ?? [] }])
      case 'skills/list': return list([{ skills: [{ name: 'ask-matt', path: join(cwd, 'ask-matt', 'SKILL.md') }] }])
      case 'model/list': return list(state.models ?? [{ model: 'demo', displayName: 'Demo', isDefault: true,
        defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }])
      case 'config/read': return {
        config: { model_provider: 'fixture', model: 'demo', model_reasoning_effort: 'medium' },
        layers: params.includeLayers ? [{ name: { type: 'user' }, version: 'v' + state.version,
          config: { features: { default_mode_request_user_input: state.ask },
            tools: { experimental_request_user_input: { enabled: !state.disabledTool } } } }] : null
      }
      case 'experimentalFeature/list': return params.cursor
        ? list([{ name: 'default_mode_request_user_input', enabled: state.ask ?? false }])
        : { data: [], nextCursor: 'more' }
      case 'config/value/write':
        state.ask = params.value
        state.version++
        return {}
      case 'collaborationMode/list': return list([{ mode: 'plan' }, { mode: 'default' }])
      case 'fuzzyFileSearch': return { files: state.files ?? [] }
      case 'thread/list': return list(thread && !params.archived ? [metadata, ...(state.related ?? [])] : [])
      case 'thread/loaded/list': return list(thread && !state.unloaded ? [thread.id, ...(state.related ?? []).map(row => row.id), ...(state.hiddenIds ?? [])] : [])
      case 'thread/goal/get': return { goal: null }
      case 'thread/read': return { thread: params.includeTurns ? thread : metadata }
      case 'thread/resume': {
        const related = state.related?.find(row => row.id === params.threadId)
        if (related) return { thread: related, model: 'demo' }
        return {
          thread: params.excludeTurns ? metadata : thread, model: 'demo',
          initialTurnsPage: params.initialTurnsPage && page(params.initialTurnsPage)
        }
      }
      case 'thread/turns/list': return page(params)
      case 'thread/start':
        thread = { ...conversation(0), cwd: params.cwd }
        return { thread, model: 'demo' }
      case 'thread/revert':
        thread.turns.splice(thread.turns.findIndex(turn => turn.id === params.beforeTurnId))
        return { thread }
      case 'turn/start': {
        const item = turn(thread.turns.length)
        if (state.uniqueIds) item.id = randomUUID()
        item.items[0].content = params.input
        if (state.textOnly) item.items[0].content = [{ type: 'text', text: params.input[0].text }]
        if (state.active) {
          item.status = 'inProgress'
          item.items.length = state.noEcho ? 0 : 1
          delete item.completedAt
          thread.status = { type: 'active' }
        }
        thread.turns.push(item)
        thread.updatedAt++
        return { turn: item }
      }
      case 'turn/interrupt': {
        const item = thread.turns.at(-1)
        Object.assign(item, { status: 'interrupted', completedAt: now, durationMs: 0 })
        thread.status = { type: 'idle' }
        if (state.omitTurn) thread.turns.pop()
        state.emit('turn/completed', { turn: item })
        return {}
      }
      default: return list([])
    }
  }
  server.on('connection', socket => {
    socket.on('message', async raw => {
      const message = JSON.parse(raw)
      if (message.id == null) return
      state.calls.push(message)
      if (message.result) {
        state.onResponse?.(message)
        return
      }
      if (message.method === 'config/value/write' && message.params.expectedVersion !== 'v' + state.version) {
        socket.send(JSON.stringify({ id: message.id, error: { code: -32600, data: { config_write_error_code: 'configVersionConflict' } } }))
        return
      }
      if (message.method === 'thread/resume') {
        await state.resumeGate
        if (state.requirePath && message.params.path !== thread.path) {
          socket.send(JSON.stringify({ id: message.id, error: { code: -32600, message: 'Missing rollout' } }))
          return
        }
        if (state.rejectInitialPage && message.params.initialTurnsPage) {
          socket.send(JSON.stringify({ id: message.id, error: { code: -32600, message: 'Cannot include initial page' } }))
          return
        }
        state.unloaded = false
      }
      if (message.method === 'thread/start') await state.createGate
      if (message.method === 'mcpServerStatus/list') await state.mcpGate
      const result = reply(message.method, message.params)
      if (message.method === 'thread/revert' && state.disconnectOnRevert) socket.terminate()
      else socket.send(JSON.stringify({ id: message.id, result }))
    })
  })
  state.emit = (method, params, id) => {
    for (const socket of server.clients) socket.send(JSON.stringify({ id, method, params: { threadId: thread.id, ...params } }))
  }
  state.disconnect = () => { for (const socket of server.clients) socket.terminate() }
  return state
}

async function browserPort() {
  // On Windows, listen(0) can assign a port blocked by Chromium, such as 1720.
  for (let attempt = 1; ; attempt++) {
    const port = randomInt(49152, 65536)
    const listener = createServer().listen(port, loopback)
    try {
      await once(listener, 'listening')
    } catch (error) {
      if (attempt >= 10 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
      continue
    }
    await new Promise(resolve => listener.close(resolve))
    return port
  }
}

async function host(t, thread, sharedCache, initScript, baselineExecutable) {
  const cwd = await mkdtemp(join(tmpdir(), 'modex-browser-'))
  const cache = sharedCache ?? cwd
  const service = new WebSocketServer({ host: loopback, port: 0 })
  await once(service, 'listening')
  const state = simulator(service, thread, cwd)
  const port = await browserPort()
  const shared = service.address().port
  const env = { ...process.env, MODEX_CONFIG_DIR: join(cwd, 'config'), MODEX_PANEL: '0',
    TEMP: cache, TMP: cache, USERPROFILE: cwd, LOCALAPPDATA: cwd, CODEX_HOME: cwd }
  delete env.MODEX_LAUNCHER
  delete env.MODEX_LAUNCHER_PID
  delete env.MODEX_UPDATE_READY
  const executable = rustHost ? rustExecutable : process.execPath
  const args = rustHost ? [] : [resolve('tests/reference/host.mjs')]
  if (rustHost && !consoleOnly) args.push('--console')
  const launch = (baseline = false) => spawn(baseline ? baselineExecutable : executable,
    [...(baseline ? ['--console'] : args), '--lan', loopback, '--port', String(port),
    '--shared-only', '--shared-port', String(shared)], { env, cwd, windowsHide: true })
  let child = launch(Boolean(baselineExecutable))
  let exited = once(child, 'exit')
  const errors = []
  const context = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce' })
  if (initScript) await context.addInitScript(initScript)
  context.setDefaultTimeout(8000)
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)))
  t.after(async () => {
    await context.close()
    if (child.exitCode === null) child.stdin.end('q\n')
    await Promise.race([exited, delay(3000, null, { ref: false })])
    if (child.exitCode === null) child.kill()
    await exited
    for (const socket of service.clients) socket.terminate()
    service.close()
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
    assert.deepEqual(errors, [])
  })
  const pairingCode = process => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Host startup timed out')), 10000)
    const lines = createInterface({ input: process.stdout })
    lines.on('line', line => {
      const match = line.match(/^配对码 (\d{8})/)
      if (match) {
        clearTimeout(timeout)
        lines.close()
        resolve(match[1])
      }
    })
  })
  let code = await pairingCode(child)
  async function open(pair = false, target = context) {
    const page = await target.newPage()
    await page.goto('http://' + loopback + ':' + port + '/' + (thread ? '#thread=' + thread.id : ''))
    if (pair) {
      await page.fill('#code', code)
      await page.click('#pair-form button.circle')
    }
    await page.waitForSelector('#connection[data-status=online]', { state: 'attached' })
    await page.waitForSelector(thread ? '#messages section' : '#project option', { state: 'attached' })
    return page
  }
  const page = await open(true)
  const requests = method => state.calls.filter(call => call.method === method).map(call => call.params)
  const uploads = join(cache, 'modex-uploads', 'host-' + port + '-' + shared + '-shared')
  async function newDevice(scan = false) {
    const nextCode = pairingCode(child)
    child.stdin.write('p\n')
    code = await nextCode
    const device = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce' })
    device.setDefaultTimeout(8000)
    device.on('page', page => page.on('pageerror', error => errors.push(error.message)))
    t.after(() => device.close())
    if (scan) {
      const phone = await device.newPage()
      await phone.setViewportSize({ width: 375, height: 720 })
      // Exercise the real one-time pairing endpoint with a synthetic QR payload.
      const ticket = 'aB_9-'.repeat(6) + 'Xy'
      let attempts = 0
      await phone.route('**/pair', async route => {
        assert.equal(route.request().postData(), ticket)
        attempts++
        await route.continue({ postData: code })
      })
      const origin = 'http://' + loopback + ':' + port + '/'
      return { phone, origin, url: origin + '#pair=' + ticket, attempts: () => attempts }
    }
    return open(true, device)
  }
  async function restart(whileStopped) {
    child.stdin.end('q\n')
    await exited
    await whileStopped?.()
    child = launch()
    exited = once(child, 'exit')
    code = await pairingCode(child)
    return code
  }
  return { page, state, open, newDevice, restart, requests, cwd, uploads, port, shared, exited }
}

function legacyBrowser() {
  for (const name of ['showPopover', 'hidePopover', 'togglePopover']) delete HTMLElement.prototype[name]
  const matches = Element.prototype.matches
  Element.prototype.matches = function (selector) {
    if (selector.includes(':popover-open')) throw new SyntaxError('Unsupported selector')
    return matches.call(this, selector)
  }
  delete URL.canParse
  delete Crypto.prototype.randomUUID
  delete AbortSignal.timeout
  delete Array.prototype.at
  delete Array.prototype.findLast
  delete Object.hasOwn
  delete window.structuredClone
  delete Navigator.prototype.serviceWorker
  delete Navigator.prototype.clipboard
  Object.defineProperty(window, 'isSecureContext', { value: false })
}

function nativeDesktop() {
  Object.defineProperty(window, 'ipc', { configurable: true, value: { postMessage() {} } })
}

for (const legacy of [false, true]) {
  test('browser compatibility: ' + (legacy ? 'legacy features and HTTP capabilities' : 'native features'), async t => {
    const thread = conversation(1)
    thread.turns[0].items[1].text = '| Name | Value |\n| --- | --- |\n| a\\|b | 42 |'
    const output = 'first\r\n\nwarning: second\n'
    thread.turns[0].items.splice(1, 0, { type: 'commandExecution', id: 'cmd', command: 'echo test',
      aggregatedOutput: output, status: 'completed', exitCode: 0 })
    const { page, requests } = await host(t, thread, undefined, legacy ? legacyBrowser : undefined)
    assert.ok(await page.isHidden('#startup-error'))
    assert.equal(await page.textContent('#messages td'), 'a|b')
    await page.click('#diff')
    await page.selectOption('#inspect-mode', 'terminal')
    assert.equal(await page.textContent('.terminal-output code'), output)
    assert.equal(await page.locator('.terminal-line').count(), 3)
    await page.click('#diff')
    await page.setInputFiles('#files', { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') })
    await page.waitForSelector('#attachments a')
    await send(page, 'compatibility')
    assert.match(requests('turn/start').at(-1).input[0].text, /note.txt/)
    await page.click('#new')
    const menu = page.locator('#project-menu')
    await page.click('#choose-project')
    await menu.waitFor()
    assert.equal(await menu.evaluate(node => node.classList.contains('popover-open')), legacy)
    await page.setViewportSize({ width: 375, height: 667 })
    await page.waitForFunction(() => {
      const rect = document.getElementById('project-menu').getBoundingClientRect()
      return rect.left >= 9 && rect.right <= innerWidth - 9 && rect.top >= 0 && rect.bottom <= innerHeight
    })
    await page.mouse.click(5, 100)
    await menu.waitFor({ state: 'hidden' })
    await page.click('#choose-project')
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    await page.click('#choose-project')
    await page.locator('#project-results button').first().click()
    await menu.waitFor({ state: 'hidden' })
    await page.setViewportSize({ width: 1280, height: 820 })
    await page.click('#previous')
    await page.waitForSelector('#messages td')
  })
}

test('native and fallback diagram overlays can expand, collapse and return to source', async t => {
  for (const legacy of [false, true]) {
    const thread = conversation(1)
    thread.turns[0].items[1].text = '~~~mermaid\ngraph TD\nA --> B\n~~~'
    const { page } = await host(t, thread, undefined, legacy ? legacyBrowser : undefined)
    const expand = page.locator('.diagram-size')
    await expand.click()
    await expand.locator('i.shrink').waitFor()
    const rect = await page.locator('.diagram-view').boundingBox()
    assert.ok(Math.abs(rect.height - page.viewportSize().height) < 2)
    await expand.click()
    await expand.locator('i.expand').waitFor()
    await expand.click()
    await page.click('.diagram-tools summary')
    await page.click('.diagram-source')
    await page.waitForSelector('.snippet pre')
    assert.ok(await expand.isHidden())
  }
})

test('startup recovery survives a broken module or stylesheet and reloads the shell', async t => {
  const { port } = await host(t, conversation(1))
  const context = await browser.newContext({ serviceWorkers: 'block' })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  for (const asset of ['app.js', 'transcript.js', 'interface.css', 'startup.js']) {
    const pattern = '**/' + asset
    await page.route(pattern, route => asset === 'app.js' ? route.fulfill({ contentType: 'text/javascript', body: 'const =' }) : route.abort())
    await page.goto('http://' + loopback + ':' + port + '/')
    await page.waitForSelector('#startup-error a')
    await page.unroute(pattern)
    await page.click('#startup-error a')
    await page.waitForSelector('#code')
    await page.waitForSelector('#startup-error', { state: 'hidden' })
  }
})

test('a recovered startup error does not block the ready pairing form', async t => {
  const { page } = await host(t, conversation(1), undefined, () => {
    const original = window.fetch
    window.fetch = function (input, ...options) {
      if (input === '/auth') {
        window.fetch = original
        window.dispatchEvent(new ErrorEvent('error', { message: 'Transient startup error' }))
      }
      return original.call(this, input, ...options)
    }
  })
  assert.ok(await page.isHidden('#startup-error'))
})

test('a QR link opened in an existing pairing tab connects without manual input', async t => {
  const { newDevice } = await host(t, conversation(1))
  const { phone, origin, url, attempts } = await newDevice(true)
  await phone.goto(origin)
  await phone.waitForSelector('#code')
  await phone.goto(url)
  await phone.waitForSelector('#connection[data-status=online]', { state: 'attached' })
  assert.equal(phone.url(), origin)
  assert.equal(attempts(), 1)
  await phone.reload()
  await phone.waitForSelector('#connection[data-status=online]', { state: 'attached' })
  assert.equal(attempts(), 1)
})

test('a fresh QR launch recovers from an auth interruption and a failed socket handshake', async t => {
  const { newDevice } = await host(t, conversation(1))
  const { phone, url, origin, attempts } = await newDevice(true)
  await phone.route('**/auth', route => route.abort(), { times: 1 })
  await phone.addInitScript(() => {
    const Native = window.WebSocket
    let first = true
    window.WebSocket = class extends Native {
      constructor(url) {
        super(first ? url + '-unavailable' : url)
        first = false
      }
    }
  })
  await phone.goto(url)
  await phone.waitForSelector('#pair-status')
  assert.ok(await phone.isHidden('#code'))
  await phone.waitForSelector('#connection[data-status=online]', { state: 'attached', timeout: 15000 })
  assert.equal(phone.url(), origin)
  assert.equal(attempts(), 1)
  assert.ok(await phone.isHidden('#pairing'))
})

test('an expired QR link returns to manual pairing and dismisses the startup fallback', async t => {
  const { newDevice } = await host(t, conversation(1))
  const { phone, url } = await newDevice(true)
  await phone.route('**/pair', route => route.fulfill({ status: 410 }))
  await phone.goto(url)
  await phone.waitForSelector('#code')
  assert.ok(await phone.isHidden('#startup-error'))
  assert.match(await phone.textContent('#toast'), /QR code expired/)
})

test('a stalled socket is retried without submitting the QR code again', async t => {
  const { newDevice } = await host(t, conversation(1))
  const { phone, url, attempts } = await newDevice(true)
  await phone.addInitScript(() => {
    const Native = window.WebSocket
    let first = true
    window.WebSocket = class extends Native {
      constructor(url) {
        if (first) {
          first = false
          return { readyState: Native.CONNECTING, close() {} }
        }
        super(url)
      }
    }
  })
  await phone.goto(url)
  await phone.waitForSelector('#connection[data-status=online]', { state: 'attached', timeout: 20000 })
  assert.equal(attempts(), 1)
})

test('a browser that cannot persist pairing returns to the code form with instructions', async t => {
  const { newDevice } = await host(t, conversation(1))
  const { phone, url } = await newDevice(true)
  await phone.route('**/pair', route => route.fulfill({ status: 204 }))
  await phone.goto(url)
  await phone.waitForSelector('#code')
  assert.match(await phone.textContent('#toast'), /Allow cookies/)
  assert.ok(await phone.isHidden('#workspace'))
})

test('a new shell removes stale Modex caches and keeps unrelated caches', async t => {
  const { page } = await host(t, conversation(1))
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  await page.evaluate(async () => {
    await caches.open('modex-shell-obsolete')
    await caches.open('unrelated')
    const registration = await navigator.serviceWorker.getRegistration()
    await registration.unregister()
  })
  await page.reload()
  await page.waitForFunction(async () => navigator.serviceWorker.controller && !(await caches.has('modex-shell-obsolete')))
  assert.ok(await page.evaluate(() => caches.has('unrelated')))
  await page.waitForSelector('#messages section')
})

test('a paired device can reopen the static shell offline and restore its thread', async t => {
  const thread = conversation()
  const { page } = await host(t, thread)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  const urls = await page.evaluate(async () => {
    const [name] = (await caches.keys()).filter(key => key.startsWith('modex-shell-'))
    const cache = await caches.open(name)
    return (await cache.keys()).map(request => new URL(request.url).pathname)
  })
  assert.ok(urls.includes('/diagram.html') && urls.includes('/vendor/qr-scanner-worker.min.js'))
  assert.ok(!urls.some(url => /^\/(?:auth|health|pair|api|resource|upload|ca\.)/.test(url)))
  await page.evaluate(() => history.replaceState(null, '', '#tasks'))
  await page.context().setOffline(true)
  await page.reload()
  await page.waitForSelector('#tasks:not([hidden])')
  await page.click('#board-back')
  await page.waitForSelector('#chat')
  assert.equal(await page.locator('#messages section').count(), 0)
  assert.ok(await page.locator('#send').isDisabled())
  assert.equal(await page.evaluate(() => sessionStorage.getItem('thread')), thread.id)
  await page.click('#offline-library')
  await page.waitForSelector('#resources[open]')
  assert.equal(await page.locator('#resource-list .asset').count(), 0)
  await page.keyboard.press('Escape')
  await page.context().setOffline(false)
  await page.waitForSelector('#connection[data-status=online]', { state: 'attached' })
  await page.waitForSelector('#messages section')
  assert.equal(await page.locator('#messages').getAttribute('data-thread-id'), thread.id)
  assert.ok(await page.locator('#offline-library').isHidden())
  await page.context().clearCookies()
  await page.reload()
  await page.waitForSelector('#pairing')
  assert.ok(await page.isHidden('#pair-status'))
  assert.ok(await page.isVisible('#scan-code'))
  assert.equal(await page.evaluate(() => localStorage.getItem('modex.paired')), null)
})

test('a baseline site replaces offline caches and reconnects after upgrading', async t => {
  const baseline = process.env.MODEX_TEST_BASELINE_EXE
  if (!baseline || !rustHost) return t.skip('Set MODEX_TEST_BASELINE_EXE and select a Rust backend for executable upgrades')
  const thread = conversation(1)
  const { page, restart } = await host(t, thread, undefined, undefined, resolve(baseline))
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  const previous = await page.evaluate(async () => (await caches.keys()).find(name => name.startsWith('modex-shell-')))
  await page.fill('#draft', '升级前保留的草稿')
  await page.waitForFunction(() => Object.keys(localStorage).some(key =>
    key.startsWith('modex.draft.') && localStorage.getItem(key)?.includes('升级前保留的草稿')))
  await page.evaluate(async () => {
    await caches.open('modex-shell-obsolete')
    await caches.open('unrelated-upgrade-test')
  })
  // HTTP pairing is process-scoped. Keep authentication offline while replacing the shell,
  // then exercise its established re-pairing path once the cached data has been checked.
  await page.route('**/auth', route => route.abort())
  const code = await restart()
  await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update())
  await page.waitForFunction(async previous => {
    const names = await caches.keys()
    return !names.includes(previous) && !names.includes('modex-shell-obsolete') &&
      names.some(name => name.startsWith('modex-shell-'))
  }, previous)
  assert.equal(await page.evaluate(() => caches.has('unrelated-upgrade-test')), true)
  await page.context().setOffline(true)
  await page.reload()
  await page.waitForSelector('#offline-library')
  assert.equal(await page.evaluate(() => Object.keys(localStorage).some(key =>
    key.startsWith('modex.draft.version.') && localStorage.getItem(key)?.includes('升级前保留的草稿'))), true)
  assert.ok(await page.locator('#send').isDisabled())
  await page.context().setOffline(false)
  await page.unroute('**/auth')
  await page.fill('#code', code)
  await page.click('#pair-form button.circle')
  await page.waitForSelector('#connection[data-status=online]', { state: 'attached' })
  await page.goto(new URL('/#thread=' + thread.id, page.url()).href)
  await page.reload()
  await page.waitForSelector('#messages section')
  assert.equal(await page.locator('#messages').getAttribute('data-thread-id'), thread.id)
  assert.equal(await page.inputValue('#draft'), '')
})

test('the new appearance defaults migrate once and preserve later choices', async t => {
  const thread = conversation(1)
  thread.turns[0].items.at(-1).text = '[Modex.exe](C:/Example/Modex.exe)'
  const { page } = await host(t, thread)
  await page.evaluate(() => localStorage.setItem('modex.appearance.v1', JSON.stringify({
    font: 'codex', codeFont: 'codex', accent: '#3b82f6', weight: 550, fontSize: 16
  })))
  const readAfterReload = async () => {
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#messages .file-reference i.file')
    return page.evaluate(() => {
      const { accent, weight, fontSize } = window.modexAppearance.get()
      return { accent, weight, fontSize }
    })
  }
  assert.deepEqual(await readAfterReload(), { accent: '#8e8e8e', weight: 400, fontSize: 16 })
  await page.evaluate(() => localStorage.setItem('modex.appearance.v1', JSON.stringify({ font: 'pingfang', codeFont: 'consolas', fontSize: 16, defaultsVersion: 2 })))
  await readAfterReload()
  assert.deepEqual(await page.evaluate(() => [modexAppearance.get().font, modexAppearance.get().codeFont]), ['codex', 'consolas'])
  assert.equal(await page.locator('#font-family [value=codex], #code-font-family [value=codex]').count(), 0)
  await page.evaluate(() => window.modexAppearance.update({ accent: '#3b82f6', weight: 550 }))
  assert.deepEqual(await readAfterReload(), { accent: '#3b82f6', weight: 550, fontSize: 16 })
})

test('settings panels follow the last toggle and respect reduced motion', async t => {
  const { page } = await host(t, conversation(1))
  await page.click('#settings')
  await page.click('[data-pane=visual]')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const panel = page.locator('#color-group-code')
  const toggle = page.locator('[aria-controls=color-group-code]')
  assert.ok(await toggle.evaluate(button => {
    const group = document.getElementById(button.getAttribute('aria-controls'))
    button.click()
    const opening = group.getAnimations().some(a => a.effect.getKeyframes().some(frame => frame.height))
    button.click()
    const closing = group.inert
    button.click()
    return opening && closing && !group.inert
  }))
  await page.waitForSelector('#color-group-code:not([data-disclosing])')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  await toggle.click()
  await panel.waitFor({ state: 'hidden' })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await toggle.click()
  assert.ok(await panel.evaluate(el => !el.hidden && !el.inert && !el.getAnimations().length))
})

test('native task board and settings use a dedicated caption row with the compact return button', async t => {
  const { page } = await host(t, conversation(1), undefined, nativeDesktop)

  async function captionLayout() {
    return page.evaluate(() => {
      const controls = document.getElementById('window-controls')
      const row = controls.getBoundingClientRect()
      const style = getComputedStyle(controls)
      return {
        x: row.x, y: row.y, width: row.width, height: row.height,
        background: style.backgroundColor, borderBottom: style.borderBottomWidth,
        lastRight: controls.lastElementChild.getBoundingClientRect().right,
        justify: style.justifyContent, parent: controls.parentElement.id || controls.parentElement.tagName.toLowerCase()
      }
    })
  }

  async function settingsLayout() {
    return page.evaluate(() => {
      const preferences = document.getElementById('preferences')
      const nav = preferences.querySelector('.settings-nav')
      const content = preferences.querySelector('.settings-content')
      const button = preferences.querySelector('.settings-nav .return')
      const navRect = nav.getBoundingClientRect()
      const buttonRect = button.getBoundingClientRect()
      const navStyle = getComputedStyle(nav)
      return {
        preferencesTop: parseFloat(getComputedStyle(preferences).paddingTop),
        navTop: navRect.top,
        contentTop: content.getBoundingClientRect().top,
        available: nav.clientWidth - parseFloat(navStyle.paddingLeft) - parseFloat(navStyle.paddingRight),
        button: { x: buttonRect.x, y: buttonRect.y, width: buttonRect.width, height: buttonRect.height }
      }
    })
  }

  for (const [width, height] of [[900, 720], [390, 720]]) {
    await page.setViewportSize({ width, height })
    await page.evaluate(() => document.getElementById('tasks').hidden
      ? document.getElementById('board').click()
      : document.getElementById('board-back').click())
    await page.waitForSelector('#tasks:not([hidden])')
    await page.waitForFunction(() => document.querySelector('body > #window-controls'))

    const taskCaption = await captionLayout()
    assert.equal(taskCaption.parent, 'body')
    assert.equal(taskCaption.x, 0)
    assert.equal(taskCaption.y, 0)
    assert.ok(Math.abs(taskCaption.width - width) < 1, JSON.stringify(taskCaption))
    assert.equal(taskCaption.height, 38)
    assert.ok(['flex-end', 'flow-end'].includes(taskCaption.justify), taskCaption.justify)
    assert.ok(Math.abs(taskCaption.lastRight - width) < 1, JSON.stringify(taskCaption))
    assert.notEqual(taskCaption.background, 'rgba(0, 0, 0, 0)')
    assert.equal(taskCaption.borderBottom, '1px')
    const task = await page.evaluate(() => ({
      paddingTop: parseFloat(getComputedStyle(document.getElementById('tasks')).paddingTop),
      headTop: document.querySelector('.board-head').getBoundingClientRect().top
    }))
    assert.equal(task.paddingTop, 38)
    assert.ok(task.headTop >= 37.5, JSON.stringify(task))

    await page.evaluate(() => document.getElementById('host-settings').click())
    await page.waitForSelector('#preferences[open]')
    await page.waitForFunction(() => document.querySelector('#preferences > #window-controls'))
    const settingsFromTask = await settingsLayout()
    const settingsCaption = await captionLayout()
    assert.equal(settingsCaption.parent, 'preferences')
    assert.deepEqual({ ...settingsCaption, parent: 'body' }, taskCaption)
    assert.equal(settingsFromTask.preferencesTop, 38)
    assert.ok(settingsFromTask.navTop >= 37.5, JSON.stringify(settingsFromTask))
    assert.ok(settingsFromTask.contentTop >= 37.5, JSON.stringify(settingsFromTask))
    assert.ok(settingsFromTask.button.width < settingsFromTask.available - 32, JSON.stringify(settingsFromTask))

    const hoverX = settingsFromTask.button.x + settingsFromTask.button.width - 4
    const hoverY = settingsFromTask.button.y + settingsFromTask.button.height / 2
    await page.mouse.move(hoverX, hoverY)
    assert.equal(await page.locator('.settings-nav .return').evaluate(button => button.matches(':hover')), true)
    assert.notEqual(await page.locator('.settings-nav .return').evaluate(button => getComputedStyle(button).backgroundColor),
      'rgba(0, 0, 0, 0)')
    await page.mouse.click(hoverX, hoverY)
    await page.waitForFunction(() => !document.getElementById('preferences').open)
    await page.waitForFunction(() => document.querySelector('body > #window-controls'))

    await page.evaluate(() => document.getElementById('board-back').click())
    await page.waitForSelector('#tasks', { state: 'hidden' })
    await page.evaluate(() => document.getElementById('settings').click())
    await page.waitForSelector('#preferences[open]')
    await page.waitForFunction(() => document.querySelector('#preferences > #window-controls'))
    const settingsFromWorkspace = await settingsLayout()
    assert.deepEqual(settingsFromWorkspace, settingsFromTask)
    const workspaceCaption = await captionLayout()
    assert.equal(workspaceCaption.parent, 'preferences')
    assert.deepEqual({ ...workspaceCaption, parent: 'body' }, taskCaption)
    await page.evaluate(() => document.querySelector('.settings-nav .return').click())
    await page.waitForFunction(() => !document.getElementById('preferences').open)
  }
})

test('selected select options keep the checkmark without a background', async t => {
  const { page } = await host(t, conversation(1))
  await page.click('#settings')
  assert.equal(await page.evaluate(() => CSS.supports('appearance', 'base-select')), true)
  const options = await page.locator('#preferences select').evaluateAll(selects => selects.flatMap(select => {
    const option = select.querySelector('option:checked')
    if (!option) return []
    return [{
      id: select.id,
      background: getComputedStyle(option).backgroundColor,
      checkmark: getComputedStyle(option, '::checkmark').content
    }]
  }))
  assert.ok(options.length >= 3)
  for (const option of options) {
    assert.equal(option.background, 'rgba(0, 0, 0, 0)', option.id)
    assert.match(option.checkmark, /✓/, option.id)
  }
})

test('sync interval validates choices, persists and reschedules polling', async t => {
  const { page } = await host(t, conversation(1))
  await page.click('#settings')
  const select = page.locator('#sync-interval')
  assert.deepEqual(await select.locator('option').evaluateAll(options => options.map(option => option.value)),
    ['500', '1000', '2000', '5000'])
  assert.equal(await select.inputValue(), '2000')
  const trackDelays = () => page.evaluate(() => {
    const native = window.setTimeout
    window.syncDelays = []
    window.setTimeout = (callback, delay, ...args) => {
      const value = Number(delay)
      if ([500, 1000, 2000, 5000].includes(value)) window.syncDelays.push(value)
      return native(callback, delay, ...args)
    }
  })
  await trackDelays()
  await select.selectOption('500')
  assert.equal(await page.evaluate(() => localStorage.getItem('modex.syncInterval')), '500')
  assert.ok(await page.evaluate(() => window.syncDelays.includes(500)))
  await page.reload()
  await page.click('#settings')
  assert.equal(await page.locator('#sync-interval').inputValue(), '500')
  await trackDelays()
  await page.selectOption('#sync-interval', '5000')
  assert.ok(await page.evaluate(() => window.syncDelays.includes(5000)))
  const validation = await page.evaluate(async () => {
    const module = await import('/sync-interval.js')
    localStorage.setItem('modex.syncInterval', '1234')
    return {
      invalid: module.isSyncInterval('0500'),
      fallback: module.readSyncInterval(),
      saved: module.saveSyncInterval('invalid'),
      stored: localStorage.getItem('modex.syncInterval')
    }
  })
  assert.deepEqual(validation, { invalid: false, fallback: 2000, saved: 2000, stored: '2000' })
})

test('a long mobile Ask panel scrolls its body while its actions stay visible', async t => {
  const thread = conversation(1)
  const { page, state, requests } = await host(t, thread)
  state.active = true
  await send(page, '/ask mobile layout')
  const turnId = thread.turns.at(-1).id
  const fields = Array.from({ length: 4 }, (_, field) => ({
    id: 'field-' + field,
    header: '问题组 ' + (field + 1),
    question: '请从下面选择一个适合当前手机布局的答案，并确认这一段较长的说明可以滚动。',
    options: Array.from({ length: 3 }, (_, option) => ({
      label: '选项 ' + (option + 1),
      description: '这是一段较长的选项说明，用来验证问答内容增多时只滚动正文区域。'
    }))
  }))
  state.emit('item/tool/requestUserInput', { turnId, questions: fields }, 810)
  await page.waitForSelector('#requests form')
  for (const [width, height, compact] of [[390, 740, false], [390, 430, true]]) {
    await page.setViewportSize({ width, height })
    await page.waitForFunction(expected => document.documentElement.classList.contains('compact') === expected, compact)
    const layout = await page.locator('#requests form').evaluate(form => {
      const rect = form.getBoundingClientRect()
      const body = form.querySelector('.request-body')
      const header = form.querySelector('header')
      const footer = form.querySelector('footer')
      const submit = form.querySelector('button[type=submit], button:not([type])')
      const primary = form.querySelector('button.primary')
      const initial = {
        header: header.getBoundingClientRect().top,
        footer: footer.getBoundingClientRect().top,
        clientHeight: body.clientHeight,
        scrollHeight: body.scrollHeight
      }
      body.scrollTop = body.scrollHeight
      const button = primary.getBoundingClientRect()
      const hit = document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)
      return {
        formTop: rect.top,
        formBottom: rect.bottom,
        viewport: innerHeight,
        overflow: getComputedStyle(document.getElementById('requests')).overflow,
        bodyOverflow: getComputedStyle(body).overflowY,
        scrollTop: body.scrollTop,
        headerMoved: Math.abs(header.getBoundingClientRect().top - initial.header),
        footerMoved: Math.abs(footer.getBoundingClientRect().top - initial.footer),
        scrollable: initial.scrollHeight > initial.clientHeight,
        buttonTop: button.top,
        buttonBottom: button.bottom,
        hit: hit === primary || Boolean(hit && primary.contains(hit)),
        submitExists: Boolean(submit)
      }
    })
    assert.ok(layout.formTop >= 0 && layout.formBottom <= layout.viewport + 1, JSON.stringify(layout))
    assert.equal(layout.overflow, 'hidden')
    assert.equal(layout.bodyOverflow, 'auto')
    assert.equal(layout.scrollable, true, JSON.stringify(layout))
    assert.ok(layout.scrollTop > 0)
    assert.ok(layout.headerMoved < 1 && layout.footerMoved < 1)
    assert.ok(layout.buttonTop >= layout.formTop && layout.buttonBottom <= layout.formBottom)
    assert.equal(layout.hit, true)
    assert.equal(layout.submitExists, true)
  }
  assert.equal(requests('answer').length, 0)
})

test('task board entry animates into the workspace only when motion is allowed', async t => {
  const { page } = await host(t, conversation(1))
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.click('#board')
  await page.waitForSelector('#tasks:not([hidden])')
  const motion = await page.locator('#board-enter').evaluate(button => {
    button.click()
    return document.querySelector('#workspace').getAnimations().map(animation => ({
      duration: animation.effect.getTiming().duration,
      frames: animation.effect.getKeyframes()
    }))
  })
  assert.equal(motion.length, 1)
  assert.equal(motion[0].duration, 220)
  assert.equal(motion[0].frames[0].opacity, '0')
  assert.equal(motion[0].frames.at(-1).opacity, '1')
  await page.waitForFunction(() => document.querySelector('#workspace').getAnimations().length === 0)
  await page.click('#board')
  await page.waitForSelector('#tasks:not([hidden])')
  const back = await page.locator('#board-back').evaluate(button => {
    button.click()
    return document.querySelector('#workspace').getAnimations().length
  })
  assert.equal(back, 0)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.click('#board')
  await page.waitForSelector('#tasks:not([hidden])')
  assert.equal(await page.locator('#board-enter').evaluate(button => {
    button.click()
    return document.querySelector('#workspace').getAnimations().length
  }), 0)
})

test('iPhone Safari tabs explain the Home Screen requirement instead of enabling push', async t => {
  const iosBrowser = () => {
    Object.defineProperty(Navigator.prototype, 'userAgent', {
      configurable: true,
      get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'
    })
    Object.defineProperty(Navigator.prototype, 'platform', { configurable: true, get: () => 'iPhone' })
    Object.defineProperty(Navigator.prototype, 'standalone', { configurable: true, get: () => false })
  }
  const { page } = await host(t, conversation(1), undefined, iosBrowser)
  await page.click('#settings')
  await page.click('[data-pane=notifications]')
  await page.waitForSelector('#push-info:not(:empty)')
  assert.match(await page.textContent('#push-info'), /Home Screen/)
  assert.equal(await page.isDisabled('#push'), true)
  assert.equal(await page.isChecked('#push'), false)
})

test('iPhone Home Screen mode allows push setup', async t => {
  const iosStandalone = () => {
    Object.defineProperty(Navigator.prototype, 'userAgent', {
      configurable: true,
      get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'
    })
    Object.defineProperty(Navigator.prototype, 'platform', { configurable: true, get: () => 'iPhone' })
    Object.defineProperty(Navigator.prototype, 'standalone', { configurable: true, get: () => true })
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'default' })
  }
  const { page } = await host(t, conversation(1), undefined, iosStandalone)
  await page.click('#settings')
  await page.click('[data-pane=notifications]')
  await page.waitForSelector('#push:not(:disabled)')
  assert.equal(await page.isChecked('#push'), false)
  assert.equal(await page.textContent('#push-info'), '')
})

test('a reconnecting page restores a missing browser push subscription and respects opt-out', async t => {
  const pushBrowser = () => {
    const state = window.pushState = { subscription: null, calls: 0, serial: 0 }
    window.pushActions = []
    window.pushReplies = {}
    const copyKey = value => {
      if (!value) return new ArrayBuffer(0)
      if (value instanceof ArrayBuffer) return value.slice(0)
      return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
    }
    const makeSubscription = (endpoint, key) => {
      const applicationServerKey = copyKey(key)
      const subscription = {
        endpoint,
        options: { applicationServerKey },
        toJSON: () => ({
          endpoint, expirationTime: null,
          keys: {
            p256dh: 'BLDp68QUZXCSg3NpoVCZY1HvUfZkjDYw-h4EpEk-9nd72h_jQwH1hn-9Rc6k-WPVHPz2suwKrWo06MEi5JBHDsA',
            auth: '_ppdbi5j_cdIMAfd6niDiw'
          }
        }),
        unsubscribe: async () => {
          if (state.subscription === subscription) state.subscription = null
          return true
        }
      }
      return subscription
    }
    const manager = {
      getSubscription: async () => state.subscription,
      subscribe: async options => {
        state.calls++
        state.serial++
        state.subscription = makeSubscription(
          'https://fcm.googleapis.com/modex-fake-' + Math.round(performance.timeOrigin) + '-' + state.serial,
          options.applicationServerKey
        )
        return state.subscription
      }
    }
    const registration = { pushManager: manager, showNotification: async () => undefined }
    const serviceWorker = {
      controller: null,
      ready: Promise.resolve(registration),
      register: async () => registration,
      getRegistration: async () => registration,
      addEventListener: () => undefined
    }
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorker })
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'granted' })
    Notification.requestPermission = async () => 'granted'

    const NativeWebSocket = window.WebSocket
    class TrackedWebSocket extends NativeWebSocket {
      constructor(...args) {
        super(...args)
        this.addEventListener('message', event => {
          try {
            const packet = JSON.parse(event.data)
            if (typeof packet.id === 'string') window.pushReplies[packet.id] = packet
          } catch {}
        })
      }
      send(data) {
        try {
          const packet = JSON.parse(data)
          if (packet.action === 'subscribe') window.pushActions.push(packet)
        } catch {}
        return super.send(data)
      }
    }
    Object.defineProperty(window, 'WebSocket', { configurable: true, value: TrackedWebSocket })
  }
  const { page } = await host(t, conversation(1), undefined, pushBrowser)
  await page.click('#settings')
  await page.click('[data-pane=notifications]')
  await page.waitForSelector('#push:not(:disabled)')
  await page.check('#push')
  await page.waitForFunction(() => {
    const action = window.pushActions.find(item => item.action === 'subscribe' && item.subscription)
    return action && window.pushReplies[action.id]
  })
  const first = await page.evaluate(() => {
    const action = window.pushActions.find(item => item.action === 'subscribe' && item.subscription)
    return {
      endpoint: action.subscription.endpoint,
      reply: window.pushReplies[action.id],
      enabled: localStorage.getItem('modex.push.enabled'),
      fingerprint: localStorage.getItem('modex.push.fingerprint')
    }
  })
  assert.equal(first.reply.result, true)
  assert.equal(first.enabled, 'on')
  assert.match(first.fingerprint, /^[a-f0-9]{64}$/)

  await page.reload()
  await page.waitForFunction(() => {
    const action = window.pushActions.find(item => item.action === 'subscribe' && item.subscription)
    return action && window.pushReplies[action.id]
  })
  const recovered = await page.evaluate(() => {
    const action = window.pushActions.find(item => item.action === 'subscribe' && item.subscription)
    return {
      endpoint: action.subscription.endpoint,
      reply: window.pushReplies[action.id],
      calls: window.pushState.calls,
      count: window.pushActions.filter(item => item.action === 'subscribe').length
    }
  })
  assert.notEqual(recovered.endpoint, first.endpoint)
  assert.equal(recovered.reply.result, true)
  assert.equal(recovered.calls, 1)
  assert.equal(recovered.count, 1)

  await page.click('#settings')
  await page.click('[data-pane=notifications]')
  await page.waitForSelector('#push:checked:not(:disabled)')
  await page.uncheck('#push')
  await page.waitForFunction(() => {
    const action = window.pushActions.find(item => item.action === 'subscribe' && item.subscription === null)
    return action && window.pushReplies[action.id]
  })
  assert.equal(await page.evaluate(() => localStorage.getItem('modex.push.enabled')), 'off')
  assert.equal(await page.evaluate(() => window.pushState.subscription), null)

  await page.reload()
  await page.waitForSelector('#connection[data-status=online]', { state: 'attached' })
  await delay(250)
  assert.equal(await page.evaluate(() => window.pushState.calls), 0)
  assert.equal(await page.evaluate(() => window.pushActions.length), 0)
})

test('font pickers follow language changes, search aliases, undo and restore independent choices', async t => {
  const { page } = await host(t, conversation(1))
  await page.click('#settings')
  await page.selectOption('#language', 'zh-CN')
  await page.click('[data-pane=visual]')
  await page.click('#font-family-toggle')
  const picker = page.locator('#font-family-panel')
  assert.deepEqual(await picker.locator('.segments button').allTextContents(), ['全部', '内置', '可下载', '已下载'])
  await picker.locator('input[type=search]').fill('LXGW')
  assert.deepEqual(await picker.locator('strong').allTextContents(), ['霞鹜文楷'])
  await picker.locator('input[type=search]').fill('pingfang')
  assert.equal(await picker.locator('strong').count(), 0)
  await page.evaluate(() => modexAppearance.update({ font: 'pingfang' }))
  assert.equal(await page.evaluate(() => modexAppearance.get().font), 'codex')
  assert.equal(await picker.locator('[data-action=download]').count(), 0)
  await picker.locator('input[type=search]').fill('')
  await picker.locator('[value=builtin]').click()
  await picker.locator('[data-id=serif] button').click()
  const fonts = () => page.evaluate(() => [modexAppearance.get().font, modexAppearance.get().codeFont])
  assert.deepEqual(await fonts(), ['serif', 'codex'])
  await page.click('.font-message button')
  assert.deepEqual(await fonts(), ['codex', 'codex'])
  await page.setViewportSize({ width: 375, height: 720 })
  await page.click('#font-family-toggle')
  await page.click('#code-font-family-toggle')
  assert.ok(await picker.isHidden())
  const code = page.locator('#code-font-family-panel')
  assert.ok(await code.evaluate(el => el.scrollWidth <= el.clientWidth))
  await code.locator('[data-id=consolas] button').click()
  assert.deepEqual(await fonts(), ['codex', 'consolas'])
  await page.click('#code-font-family-toggle')
  await page.keyboard.press('Escape')
  assert.ok(await code.isHidden())
  assert.ok(await page.isVisible('#preferences'))
  await page.click('#visual-reset')
  assert.deepEqual(await fonts(), ['codex', 'codex'])
})

test('local font import previews metadata, persists, rejects duplicates and restores both defaults on removal', async t => {
  const { page } = await host(t, conversation(1))
  const picker = page.locator('#font-family-panel')
  const modal = page.locator('#local-font')
  const file = picker.locator('input[type=file]')
  const fonts = () => page.evaluate(() => [modexAppearance.get().font, modexAppearance.get().codeFont])
  await page.click('#settings')
  await page.selectOption('#language', 'zh-CN')
  await page.click('[data-pane=visual]')
  assert.equal(await page.textContent('#visual .sample-content strong'), '永和九年，岁在癸丑。')
  await page.click('#font-family-toggle')
  await file.setInputFiles({ name: 'bad.ttf', mimeType: 'font/ttf', buffer: Buffer.from('bad') })
  await page.waitForFunction(() => document.querySelector('.font-message').textContent.includes('有效'))
  await file.setInputFiles('web/text-sample.woff2')
  await modal.waitFor()
  assert.equal(await modal.locator('[data-field=name]').textContent(), 'Modex Text Sample')
  assert.equal(await modal.locator('[data-field=weight]').textContent(), '400')
  assert.match(await modal.locator('[data-field=license]').textContent(), /Open Font License/)
  await modal.locator('[data-dismiss]').click()
  assert.deepEqual(await fonts(), ['codex', 'codex'])
  await file.setInputFiles('web/text-sample.woff2')
  await modal.locator('.primary').click()
  await picker.locator('[data-action=details]').waitFor()
  const [id] = await fonts()
  assert.match(id, /^local-/)
  await file.setInputFiles('web/text-sample.woff2')
  await page.waitForFunction(() => document.querySelector('.font-message').textContent.includes('此字体已导入'))
  await page.click('#code-font-family-toggle')
  await page.click('#code-font-family-panel [data-id="' + id + '"] .font-face')
  assert.deepEqual(await fonts(), [id, id])
  await page.reload()
  await page.waitForFunction(id => [...document.fonts].some(face => face.family === id && face.status === 'loaded'), id)
  assert.deepEqual(await fonts(), [id, id])
  await page.click('#settings')
  await page.click('[data-pane=visual]')
  await page.setViewportSize({ width: 375, height: 720 })
  await page.click('#font-family-toggle')
  await picker.locator('[data-action=details]').click()
  assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth))
  await modal.locator('[data-dismiss]').click()
  await picker.locator('[data-id="' + id + '"] [data-action=remove]').click()
  await modal.locator('.primary').click()
  await modal.waitFor({ state: 'hidden' })
  assert.deepEqual(await fonts(), ['codex', 'codex'])
})

test('font metadata failures and denied local writes leave the current appearance usable', async t => {
  const { page } = await host(t, conversation(1))
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/font-metadata.js', route => route.fulfill({
    contentType: 'text/javascript', body: 'throw new Error("font metadata unavailable")'
  }))
  await page.click('#settings')
  await page.selectOption('#language', 'zh-CN')
  await page.click('[data-pane=visual]')
  await page.click('#font-family-toggle')
  const file = page.locator('#font-family-panel input[type=file]')
  await file.setInputFiles('web/text-sample.woff2')
  const modal = page.locator('#local-font')
  await modal.waitFor()
  assert.equal(await modal.locator('[data-field=name]').textContent(), 'text-sample')
  assert.equal(await modal.locator('[data-field=weight]').textContent(), '未标注')
  await page.evaluate(() => {
    IDBObjectStore.prototype.add = () => { throw new DOMException('Storage denied', 'SecurityError') }
  })
  await modal.locator('.primary').click()
  await modal.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.querySelector('.font-message').textContent.includes('无法保存字体'))
  assert.deepEqual(await page.evaluate(() => [modexAppearance.get().font, modexAppearance.get().codeFont]), ['codex', 'codex'])
  assert.equal(await page.locator('#font-family-panel [data-action=details]').count(), 0)
  assert.deepEqual(errors, [])
})

test('appearance validation and malformed font status preserve independent theme settings', async t => {
  const { page } = await host(t, conversation(1))
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const state = await page.evaluate(() => {
    modexAppearance.update({ theme: 'light', fontSize: 99, darkColors: { link: '#123456' }, lightColors: { link: '#654321' } })
    for (const patch of [null, 42, 'dark', { theme: 'invalid', font: 'constructor', weight: '900', scale: null }]) modexAppearance.update(patch)
    const state = modexAppearance.get()
    return { theme: state.theme, font: state.font, fontSize: state.fontSize, weight: state.weight,
      scale: state.scale, dark: state.darkColors.link, light: state.lightColors.link }
  })
  assert.deepEqual(state, { theme: 'light', font: 'codex', fontSize: 24, weight: 400, scale: 100,
    dark: '#123456', light: '#654321' })
  await page.route('**/fonts', route => route.fulfill({ json: { wenkai: null } }))
  await page.reload()
  await page.waitForSelector('#messages section')
  await page.click('#settings')
  await page.selectOption('#language', 'zh-CN')
  await page.click('[data-pane=visual]')
  await page.click('#font-family-toggle')
  await page.waitForFunction(() => document.querySelector('#font-family-panel .font-caption').textContent.includes('暂时不可用'))
  assert.equal(await page.locator('#font-family-panel [data-action=download]').isDisabled(), true)
  await page.locator('#font-family-panel [data-id=serif] .font-face').click()
  assert.equal(await page.evaluate(() => modexAppearance.get().font), 'serif')
  assert.deepEqual(errors, [])
})

test('the updater renders grouped notes in the selected language and treats HTML as text', async t => {
  const { page } = await host(t, conversation())
  const notes = releaseNotes(await readFile('docs/releases/v0.1.2.md', 'utf8'))
  const verifyNotes = async locale => {
    const lines = notes[locale].split('\n')
    const headings = lines.filter(line => line.startsWith('### ')).map(line => line.slice(4))
    const bullets = lines.filter(line => line.startsWith('- ')).map(line => line.slice(2))
    assert.ok(headings.length >= 2 && bullets.length >= headings.length)
    assert.deepEqual(await page.locator('#update-notes h4').allTextContents(), headings)
    assert.deepEqual(await page.locator('#update-notes li').allTextContents(), bullets)
  }
  await page.setViewportSize({ width: 1060, height: 800 })
  await page.click('#settings')
  await page.selectOption('#language', 'zh-CN')
  await page.click('#preferences [data-dismiss]')
  await page.evaluate(notes => {
    return import('/updater.js').then(({ updateControls }) => {
      const updates = updateControls()
      const state = { current: '0.1.1', available: '0.1.2', status: 'available', notes,
        preferences: { autoCheck: true, autoInstall: false, hours: 6 } }
      updates.render(state)
      window.addEventListener('test-release-text', () => updates.render({ ...state, notes: { en: '<img src=x>' } }))
    })
  }, notes)
  const notice = page.locator('#update-notice')
  assert.equal(await notice.isVisible(), true)
  assert.equal(await notice.locator('#view-update').textContent(), 'Modex 0.1.2 · 查看更新')
  if (process.env.MODEX_UPDATER_NOTICE_SCREENSHOT) await page.screenshot({ path: process.env.MODEX_UPDATER_NOTICE_SCREENSHOT })
  await notice.locator('#view-update').click()
  assert.equal(await page.locator('#preferences #updates').isVisible(), true)
  assert.equal(await notice.isVisible(), false)
  await verifyNotes('zh-CN')
  if (process.env.MODEX_UPDATER_SCREENSHOT) await page.screenshot({ path: process.env.MODEX_UPDATER_SCREENSHOT })
  await page.locator('[data-pane="general"]').click()
  await page.selectOption('#language', 'en')
  await page.click('#update-tab')
  await verifyNotes('en')
  await page.evaluate(() => window.dispatchEvent(new Event('test-release-text')))
  assert.equal(await page.locator('#update-notes p').textContent(), '<img src=x>')
  assert.equal(await page.locator('#update-notes img').count(), 0)
})

test('the Host serves the compiled graph, worker and byte ranges', async t => {
  const { page } = await host(t)
  const { bytes, files, version } = compileAssets()
  const api = page.context().request
  for (const [route, content] of Object.entries(bytes)) {
    const url = new URL(route, page.url()).href
    const response = await api.get(url)
    assert.equal(response.status(), 200, route)
    assert.equal(response.headers()['content-type'], files[route][1], route)
    assert.ok(content.equals(await response.body()), route)
    if (route === '/sw.js') assert.equal(response.headers()['service-worker-allowed'], '/')
    else if (route !== '/') assert.equal(response.headers().etag, '"' + version + '"', route)
    await response.dispose()
  }
  const url = new URL('/compat.js', page.url()).href
  const partial = await api.get(url, { headers: { Range: 'bytes=2-6' } })
  assert.equal(partial.status(), 206)
  assert.deepEqual(await partial.body(), bytes['/compat.js'].subarray(2, 7))
  const cached = await api.get(url, { headers: { 'If-None-Match': '"' + version + '"' } })
  assert.equal(cached.status(), 304)
})

test('the authenticated Host WebSocket implements protocol V1 request and reply envelopes', async t => {
  const { page } = await host(t, conversation(1))
  const health = await page.evaluate(async () => {
    const response = await fetch('/health')
    return { status: response.status, body: await response.json() }
  })
  assert.deepEqual(health, { status: 200, body: { status: 'online' } })

  const requests = hostProtocol.requests.filter(({ id }) => [
    'fixture-list-001', 'fixture-network-006', 'fixture-cache-009', 'fixture-clear-010', 'fixture-folder-011'
  ].includes(id))
  const observed = await page.evaluate(requests => new Promise((resolve, reject) => {
    const address = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api'
    const channel = new WebSocket(address)
    const events = []
    const replies = new Map()
    const timer = setTimeout(() => reject(new Error('V1 Host fixture timed out')), 5000)
    channel.onerror = () => {
      clearTimeout(timer)
      reject(new Error('V1 Host WebSocket failed to connect'))
    }
    channel.onopen = () => {
      for (const request of requests) channel.send(JSON.stringify(request))
    }
    channel.onmessage = event => {
      const packet = JSON.parse(event.data)
      if (packet.event) {
        events.push(packet.event)
        return
      }
      replies.set(packet.id, packet)
      if (replies.size !== requests.length) return
      clearTimeout(timer)
      channel.close()
      resolve({ events, replies: [...replies.values()] })
    }
  }), requests)

  assert.deepEqual(observed.replies.map(packet => packet.id).sort(), requests.map(request => request.id).sort())
  assert.ok(observed.events.includes('inbox'))
  assert.ok(observed.events.includes('uploads'))
  const listedReply = observed.replies.find(packet => packet.id === 'fixture-list-001')
  const networkReply = observed.replies.find(packet => packet.id === 'fixture-network-006')
  assert.ok(listedReply?.result, JSON.stringify(listedReply))
  assert.ok(networkReply?.result, JSON.stringify(networkReply))
  const listed = listedReply.result
  const network = networkReply.result
  assert.ok(Array.isArray(listed.threads))
  assert.ok(Array.isArray(listed.projects))
  assert.equal(network.requested, '127.0.0.1')
  assert.ok(Array.isArray(network.addresses))
  assert.ok(Array.isArray(network.urls))
  for (const id of ['fixture-cache-009', 'fixture-clear-010']) {
    const reply = observed.replies.find(packet => packet.id === id)
    assert.ok(reply?.result, JSON.stringify(reply))
    assert.deepEqual(Object.fromEntries(['count', 'bytes', 'protected', 'removed', 'failed']
      .map(key => [key, reply.result[key]])), { count: 0, bytes: 0, protected: 0, removed: 0, failed: 0 })
    assert.equal(reply.result.limitMB, 64)
  }
  const folderReply = observed.replies.find(packet => packet.id === 'fixture-folder-011')
  assert.equal(typeof folderReply.error, 'string')
  assert.ok(folderReply.error.length > 0)
  assert.equal(Object.hasOwn(folderReply, 'result'), false)
})

async function send(page, text) {
  await page.fill('#draft', text)
  await page.click('#send')
  // The composer clears optimistically, then unlocks once the send is acknowledged.
  await page.waitForFunction(() => {
    const draft = document.querySelector('#draft')
    return !draft.value && !draft.readOnly
  })
}

test('Advanced reads the selected service, writes one versioned feature and reloads after a conflict', async t => {
  const { page, requests, state } = await host(t)
  await page.click('#settings')
  await page.click('[data-pane=advanced]')
  const toggle = page.locator('#ask-enabled')
  await toggle.waitFor()
  assert.equal(await toggle.isChecked(), false)
  assert.deepEqual(requests('config/value/write'), [])
  assert.equal(requests('experimentalFeature/list').at(-1).cursor, 'more')
  await page.click('[aria-controls=ask-details]')
  assert.equal(await page.isVisible('#ask-reset'), false)
  await toggle.click()
  await page.waitForSelector('#ask-reset:enabled')
  assert.deepEqual(requests('config/value/write'), [{
    keyPath: 'features.default_mode_request_user_input', value: true, mergeStrategy: 'replace', expectedVersion: 'v1'
  }])
  assert.equal(await toggle.isChecked(), true)
  state.version++
  await toggle.click()
  await page.waitForSelector('#ask-status[data-error]')
  assert.match(await page.textContent('#ask-status'), /Another client/)
  assert.equal(await toggle.isChecked(), true)
  await page.click('#ask-reset')
  await page.waitForSelector('#ask-reset', { state: 'hidden' })
  assert.equal(await toggle.isChecked(), false)
  assert.equal(requests('config/value/write').at(-1).value, null)
  assert.equal(requests('config/value/write').at(-1).expectedVersion, 'v3')
  state.disabledTool = true
  await page.click('#ask-refresh')
  await page.waitForSelector('#ask-status[data-warning]')
  assert.equal(await toggle.isDisabled(), true)
})

test('the first slash opens commands in existing and new chats while MCP status is pending', async t => {
  const { page, state } = await host(t, conversation())
  const draft = page.locator('#draft')
  const command = name => page.locator('#suggestions').getByText('/' + name, { exact: true })
  for (const fresh of [false, true]) {
    if (fresh) {
      await page.click('#new')
      await page.waitForSelector('#messages[data-thread-id=""]', { state: 'attached' })
    }
    const gate = Promise.withResolvers()
    state.mcpGate = gate.promise
    try {
      await draft.click()
      await draft.press('/')
      await command('new').waitFor()
      await draft.press('ArrowDown')
    } finally {
      gate.resolve()
    }
    await command('plan').waitFor()
    assert.equal(await command('status').isVisible(), !fresh)
    assert.equal(await page.textContent('#suggestions [aria-selected=true] kbd'), '/init')
    await draft.press('Escape')
  }
})

test('a built-in command works before the first command lookup finishes', async t => {
  const { page, state } = await host(t)
  const gate = Promise.withResolvers()
  state.mcpGate = gate.promise
  const draft = page.locator('#draft')
  try {
    await draft.click()
    await draft.press('/')
    await page.click('#suggestions button:has(kbd:text-is("/ask"))')
    await page.waitForSelector('#draft-ask')
    assert.equal(await draft.inputValue(), '')
    await draft.pressSequentially('/pl')
  } finally {
    gate.resolve()
  }
  await page.waitForSelector('#suggestions kbd:text-is("/plan")')
  assert.deepEqual(await page.locator('#suggestions kbd').allTextContents(), ['/plan'])
})

test('Ask and Plan share the toolbar, survive reload, and keep a pasted Skill and its UTF-8 range', async t => {
  const { page, requests } = await host(t)
  const select = async name => {
    await page.fill('#draft', '/' + name)
    await page.click('#suggestions button:has(kbd:text-is("/' + name + '"))')
  }
  await select('goal')
  assert.equal(await page.textContent('#draft-task'), 'Goal')
  await select('plan')
  await select('ask')
  await page.reload()
  await page.waitForSelector('#draft-ask')
  // Draft restoration can precede the separate model catalogue response.
  await page.waitForSelector('#tuning')
  assert.equal(await page.textContent('#draft-task'), 'Plan')
  for (const width of [320, 390, 1100]) {
    await page.setViewportSize({ width, height: 760 })
    const bounds = await page.locator('#composer .actions').evaluate(row => {
      const rect = selector => row.querySelector(selector).getBoundingClientRect()
      return ['#insert', '#draft-task', '#draft-ask', '#tuning', '#send'].map(selector => {
        const { left, right, top, bottom } = rect(selector)
        return [left, right, (top + bottom) / 2]
      })
    })
    assert.ok(bounds.every(([left, right, center], i) => right > left && right <= width &&
      Math.abs(center - bounds[0][2]) < 2 && (!i || left >= bounds[i - 1][1])), JSON.stringify(bounds))
  }
  await page.click('#draft-task')
  assert.equal(await page.isVisible('#draft-ask'), true)
  await page.click('#draft-ask')
  assert.equal(await page.isVisible('#draft-mode'), false)
  const body = '评审 $ask-matt 范围'
  await send(page, '/ask /plan ' + body)
  const [{ collaborationMode, input }] = requests('turn/start')
  assert.equal(collaborationMode.mode, 'plan')
  assert.ok(input[0].text.includes('request_user_input') && input[0].text.endsWith(body))
  assert.equal(input[1].type, 'skill')
  assert.equal(input[1].name, 'ask-matt')
  const { start, end } = input[0].text_elements[0].byteRange
  assert.equal(Buffer.from(input[0].text).subarray(start, end).toString(), '$ask-matt')
  await page.waitForSelector('#messages .user-bubble')
  assert.equal(await page.locator('#messages .user-bubble').last().textContent(), '评审 Ask Matt 范围')
  assert.equal(await page.isVisible('#draft-ask'), false)
  await send(page, 'next turn')
  assert.equal(requests('turn/start').at(-1).input[0].text, 'next turn')
})

test('bare Ask retains submitted decisions and clears unresolved request cards', async t => {
  const { page, state, requests } = await host(t)
  state.active = true
  await send(page, '/ask')
  const [start] = requests('turn/start')
  assert.equal(start.collaborationMode, undefined)
  assert.match(start.input[0].text, /request_user_input[\s\S]*\/ask$/)
  const question = { id: 'scope', header: 'Scope', question: 'Which scope?', isOther: true,
    options: [{ label: 'Basic' }, { label: 'Full' }] }
  const ask = id => state.emit('item/tool/requestUserInput', { turnId: 'turn0', questions: [question] }, id)
  ask(400)
  ask(400)
  await page.fill('#requests input[type=text]', 'Custom')
  await page.check('#requests input[value=Basic]')
  assert.equal(await page.inputValue('#requests input[type=text]'), '')
  await page.click('#requests button.primary')
  await page.waitForSelector('#requests form', { state: 'hidden' })
  ask(401)
  await page.check('#requests input[value=Basic]')
  await page.fill('#requests input[type=text]', 'Custom')
  assert.equal(await page.isChecked('#requests input[value=Basic]'), false)
  await page.click('#requests button.primary')
  await page.waitForSelector('#requests form', { state: 'hidden' })
  assert.deepEqual(state.calls.filter(item => item.result).map(item => [item.id, item.result.answers.scope.answers]),
    [[400, ['Basic']], [401, ['Custom']]])
  ask(402)
  await page.waitForSelector('#requests form')
  state.emit('serverRequest/resolved', { requestId: 402 })
  await page.waitForSelector('#requests form', { state: 'hidden' })
})

test('No Ask skips native input only for the selected turn, including after a reload', async t => {
  const { page, state, requests } = await host(t)
  await page.fill('#draft', '/no-ask')
  await page.click('#suggestions button:has(kbd:text-is("/no-ask"))')
  await page.reload()
  await page.waitForSelector('#draft-ask')
  assert.equal(await page.textContent('#draft-ask'), 'No Ask')
  assert.equal(await page.isDisabled('#send'), true)
  await page.fill('#draft', '/plan /ask /no-ask conflict')
  await page.click('#send')
  await page.waitForSelector('#toast:has-text("Choose either")')
  assert.equal(requests('turn/start').length, 0)
  state.active = true
  await send(page, '/plan /no-ask $ask-matt review')
  const [start] = requests('turn/start')
  assert.equal(start.collaborationMode.mode, 'plan')
  assert.match(start.input[0].text, /do not call request_user_input[\s\S]*\$ask-matt review$/)
  assert.equal(start.input[1].name, 'ask-matt')
  assert.equal(requests('config/value/write').length, 0)
  const question = { id: 'scope', header: 'Scope', question: 'Which scope?', options: [{ label: 'Standard' }] }
  const ask = (turnId, id) => state.emit('item/tool/requestUserInput', { turnId, questions: [question] }, id)
  const responses = () => state.calls.filter(item => item.result).map(({ id, result }) => [id, result])
  const skipped = Promise.withResolvers()
  state.onResponse = skipped.resolve
  ask('turn0', 501)
  ask('turn0', 501)
  state.emit('item/commandExecution/requestApproval', { turnId: 'turn0', itemId: 'command' }, 502)
  await Promise.race([skipped.promise, delay(3000, null, { ref: false })])
  assert.deepEqual(responses(), [[501, { answers: {} }]])
  assert.equal(await page.locator('#requests form').count(), 0)
  state.emit('serverRequest/resolved', { requestId: 502 })
  await page.reload()
  await page.waitForSelector('#messages .user-bubble')
  assert.equal(await page.textContent('#messages .user-bubble'), 'Ask Matt review')
  const resumed = Promise.withResolvers()
  state.onResponse = resumed.resolve
  ask('turn0', 503)
  await Promise.race([resumed.promise, delay(3000, null, { ref: false })])
  assert.deepEqual(responses().at(-1), [503, { answers: {} }])
  await page.click('#stop')
  await page.waitForSelector('#messages .outcome')
  await send(page, 'ordinary turn')
  assert.equal(requests('turn/start')[1].input[0].text, 'ordinary turn')
  ask('turn1', 504)
  await page.waitForSelector('#requests form')
  assert.equal(responses().length, 2)
})

test('an asynchronous Host error event tells the device when a No Ask record cannot be saved', async t => {
  // Load the existing history before blocking writes. A file in place of the
  // directory also prevents the initial read on Linux (ENOTDIR).
  const thread = conversation(1)
  const { page, state, cwd } = await host(t, thread)
  state.active = true
  await send(page, '/no-ask check a response')
  await mkdir(join(cwd, 'config'), { recursive: true })
  await writeFile(join(cwd, 'config', 'decisions'), 'storage failure fixture')
  state.emit('item/tool/requestUserInput', {
    turnId: thread.turns.at(-1).id,
    questions: [{ id: 'scope', header: 'Scope', question: 'Which scope?', options: [{ label: 'Mobile' }] }]
  }, 611)
  await page.waitForSelector('#toast:has-text("Unable to save the question record")')
  assert.equal(state.calls.some(call => call.id === 611 && call.result), false)
})

test('paired devices share Ask history across duplicate requests, reconnects and a Host restart', async t => {
  const thread = conversation(1)
  const fixture = await host(t, thread)
  const { state, open, newDevice, restart, cwd } = fixture
  let page = fixture.page
  state.active = true
  await send(page, '/ask choose a scope')
  const turnId = thread.turns.at(-1).id
  const other = await newDevice()
  const question = { id: 'scope', header: 'Scope', question: 'Which scope?', isOther: true, options: [{ label: 'Mobile' }] }
  const ask = id => state.emit('item/tool/requestUserInput', { turnId, questions: [question] }, id)
  ask(650)
  ask(650)
  await page.check('#requests input[value=Mobile]')
  await page.click('#requests button.primary')
  await other.waitForSelector('.decision > summary:has-text("Confirmed · Mobile")')
  assert.equal(await other.locator('#requests form').count(), 0)
  ask(651)
  if (rustHost) await handOver(page, other)
  await other.fill('#requests input[type=text]', 'Keyboard too')
  await other.click('#requests button.primary')
  await page.waitForSelector('.decision > summary:has-text("Confirmed · Keyboard too")')
  ask(650)
  state.emit('item/tool/requestUserInput', { turnId, questions: [{ ...question, isSecret: true, question: 'SECRET QUESTION' }] }, 652)
  state.emit('item/tool/requestUserInput', { turnId, questions: [question] }, 653)
  await page.waitForSelector('#requests form')
  state.emit('serverRequest/resolved', { requestId: 653 })
  await page.waitForSelector('#requests form', { state: 'hidden' })
  const active = thread.turns.at(-1)
  active.items.push({ id: 'after-decisions', type: 'agentMessage', phase: 'final_answer', text: 'Both choices are recorded.' })
  active.status = 'completed'
  thread.status = { type: 'idle' }
  state.emit('turn/completed', { turn: active })
  await page.waitForSelector('[data-item=after-decisions]')
  const order = () => page.locator('[data-turn=' + turnId + '] > .message').evaluateAll(nodes => nodes.map(node => node.dataset.item))
  const originalOrder = await order()
  const replies = () => state.calls.filter(packet => packet.result).map(packet => packet.id)
  assert.deepEqual(replies(), [650, 651])
  const reconnected = page.waitForEvent('websocket')
  await page.evaluate(() => {
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function () {
      WebSocket.prototype.send = send
      this.close()
    }
  })
  await page.locator('#refresh').evaluate(button => button.click())
  async function showDecision(answer) {
    const summary = page.locator('.decision > summary').filter({ hasText: answer })
    await summary.waitFor({ state: 'attached' })
    assert.ok(await summary.isHidden())
    await page.locator('.work-log[aria-expanded=false]').last().click()
    await summary.waitFor()
  }
  await reconnected
  await showDecision('Keyboard too')
  state.disconnect()
  await page.reload()
  await showDecision('Mobile')
  await restart()
  page = await open(true)
  await showDecision('Keyboard too')
  await page.reload()
  await showDecision('Mobile')
  assert.equal(await page.locator('.decision').count(), 2)
  assert.deepEqual(await order(), originalOrder)
  assert.deepEqual(replies(), [650, 651])
  const path = join(cwd, 'config', 'decisions')
  const files = await Promise.all((await readdir(path)).map(file => readFile(join(path, file), 'utf8')))
  const contents = files.join('')
  assert.equal(contents.includes('SECRET QUESTION'), false)
  assert.equal(files.flatMap(file => JSON.parse(file).records).some(record => record.requestId === 653), false)
  await page.locator('#manage').evaluate(button => button.click())
  await page.fill('#find', 'Which scope?')
  await page.locator('#matches .excerpt').first().click()
  await page.waitForSelector('.decision[open].located .decision-answer')
  assert.equal(await page.isVisible('.decision[open] button[aria-label="Copy questions and answers"]'), true)
})

test('live replay keeps reading position, keyboard access and precise exceptions on mobile and desktop', async t => {
  const thread = conversation(1)
  const { page, state } = await host(t, thread)
  state.active = true
  await send(page, 'Check the release')
  const active = thread.turns.at(-1)
  const turnId = active.id
  function complete(item) {
    active.items.push(item)
    state.emit('item/completed', { turnId, item })
  }
  complete({ id: 'early', type: 'agentMessage', phase: 'commentary', text: 'Reading release details' })
  complete({ id: 'failed-check', type: 'commandExecution', command: 'node check.js', status: 'completed', exitCode: 1 })
  complete({ id: 'partial-result', type: 'agentMessage', phase: 'partial_answer',
    text: Array.from({ length: 16 }, (_, i) => 'Verified paragraph ' + i + '. The preliminary result remains available.').join('\n\n') })
  const current = { id: 'running-check', type: 'commandExecution', command: 'node test.js', status: 'inProgress' }
  active.items.push(current)
  state.emit('item/started', { turnId, item: current })
  await page.waitForSelector('[data-item=partial-result] .answer-actions button')
  const selector = '[data-turn=' + turnId + ']'
  for (const width of [320, 360, 390, 1280]) {
    await page.setViewportSize({ width, height: 820 })
    const partial = page.locator('[data-item=partial-result]')
    await partial.evaluate(node => {
      const timeline = document.querySelector('#timeline')
      timeline.scrollTop += node.getBoundingClientRect().top - timeline.getBoundingClientRect().top + 90
    })
    const before = (await partial.boundingBox()).y
    complete({ id: 'progress-' + width, type: 'agentMessage', phase: 'commentary', text: 'Verifying viewport ' + width })
    await page.waitForSelector('[data-item=progress-' + width + ']')
    assert.ok(Math.abs((await partial.boundingBox()).y - before) < 2, 'reading position at ' + width)
    assert.equal(await page.locator(selector + ' > .work-log').count(), 1)
    assert.equal(await page.locator(selector + ' .message.agent:visible').count(), 2)
    assert.equal(await page.locator('#chat').evaluate(node => node.scrollWidth <= node.clientWidth), true)
  }
  const compact = { id: 'compaction', type: 'contextCompaction', status: 'inProgress' }
  active.items.push(compact)
  state.emit('item/started', { turnId, item: compact })
  await page.waitForSelector('#progress:has-text("Compressing context")')
  compact.status = 'completed'
  state.emit('item/completed', { turnId, item: compact })
  await page.waitForSelector('.compaction', { state: 'attached' })
  assert.equal(await page.isVisible('.compaction'), false)
  complete({ id: 'declined', type: 'commandExecution', command: 'git push', status: 'declined' })
  complete({ id: 'missing-file', type: 'mcpToolCall', server: 'files', tool: 'read', status: 'failed', error: 'ENOENT missing file' })
  complete({ id: 'tool-error', type: 'mcpToolCall', server: 'browser', tool: 'open', status: 'failed', error: 'server unavailable' })
  current.status = 'completed'
  state.emit('item/completed', { turnId, item: current })
  complete({ id: 'release-plan', type: 'plan', text: '# Release plan\n\nVerify mobile screens and keyboard navigation.' })
  complete({ id: 'release-final', type: 'agentMessage', phase: 'final_answer', text: 'Review finished. The command exit and declined authorization remain in the execution record.' })
  active.status = 'completed'
  thread.status = { type: 'idle' }
  state.emit('turn/completed', { turn: active })
  const log = page.locator(selector + ' > .work-log')
  await log.waitFor()
  for (const label of ['Nonzero command exit ×1', 'Approval declined ×1', 'File access error ×1', 'Tool error ×1']) {
    await page.waitForSelector(selector + ' .work-log .exceptions:has-text("' + label + '")')
  }
  const visible = () => page.locator(selector + ' > .message:visible').evaluateAll(nodes => nodes.map(node => node.dataset.item))
  const beforeReload = await visible()
  await page.reload()
  await page.waitForSelector('[data-item=release-final]')
  assert.deepEqual(await visible(), beforeReload)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.click('[data-item=partial-result] .answer-actions button[aria-label="Copy message"]')
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  assert.equal(copied.replaceAll('\r\n', '\n'), active.items.find(item => item.id === 'partial-result').text)
  await page.locator('[data-item=partial-result] p').first().evaluate(paragraph => {
    paragraph.scrollIntoView({ block: 'center' })
    const range = new Range()
    range.selectNodeContents(paragraph)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  })
  await page.click('#annotate-selection')
  await page.fill('#annotation-editor textarea', 'Check this preliminary result')
  await page.click('#annotation-editor .circle')
  assert.match(await page.textContent('#annotation-chip'), /Verified paragraph 0/)
  await page.click('.annotation-marker')
  await page.click('#delete-annotation')
  await log.focus()
  await page.keyboard.press('Enter')
  assert.equal(await log.getAttribute('aria-expanded'), 'true')
  assert.ok((await log.getAttribute('aria-controls')).length > 0)
  assert.equal(await page.isVisible('[data-item=early]'), true)
  await page.keyboard.press('Space')
  assert.equal(await log.getAttribute('aria-expanded'), 'false')
  assert.equal(await page.isVisible('[data-item=early]'), false)
  await page.locator('#manage').evaluate(button => button.click())
  await page.fill('#find', 'Reading release details')
  await page.click('#matches .excerpt')
  await page.waitForSelector('[data-item=early].located')
  assert.equal(await log.getAttribute('aria-expanded'), 'true')
  await log.click()
  const backend = rustHost ? process.env.MODEX_TEST_BACKEND : 'reference'
  const screenshots = join('build/target/playwright', backend)
  await mkdir(screenshots, { recursive: true })
  for (const width of [320, 360, 390, 1280]) {
    await page.setViewportSize({ width, height: 820 })
    await page.locator('[data-item=release-final]').scrollIntoViewIfNeeded()
    assert.equal(await page.locator('#chat').evaluate(node => node.scrollWidth <= node.clientWidth), true)
    await page.screenshot({ path: join(screenshots, 'timeline-' + width + '.png') })
  }
  await writeFile(join(screenshots, 'timeline-accessibility.txt'), await page.locator(selector).ariaSnapshot(), 'utf8')
  await page.locator('#board').evaluate(button => button.click())
  await page.locator('#task-tabs button').filter({ hasText: 'Issues' }).click()
  await page.locator('#task-detail .report-tabs > button[data-tab="异常事件"]').click()
  const issues = page.locator('#task-detail .task-report[data-tab="异常事件"] .event-card')
  await issues.nth(3).waitFor()
  assert.equal(await issues.count(), 4)
  const failedCommand = issues.filter({ hasText: 'Nonzero command exit' })
  await failedCommand.locator('summary').click()
  // The toggle event populates the fields after the browser sets the open attribute.
  const exitCode = failedCommand.locator('small:text-is("Exit code") + p')
  await exitCode.waitFor()
  assert.equal(await exitCode.textContent(), '1')
  await page.locator('#task-detail .report-tabs > button[data-tab="执行轨迹"]').click()
  await page.locator('#task-detail .task-report[data-tab="执行轨迹"] .event-card').nth(4).waitFor()
})

test('opening a long execution log keeps the summary in place and quick toggles settle on the last choice', async t => {
  const thread = conversation(5)
  thread.turns.at(-1).items.splice(1, 0,
    { id: 'progress', type: 'agentMessage', phase: 'commentary', text: 'Checking files. '.repeat(400) },
    { id: 'check', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0 })
  const { page } = await host(t, thread)
  await page.setViewportSize({ width: 390, height: 780 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const log = page.locator('.work-log')
  await log.scrollIntoViewIfNeeded()
  const top = (await log.boundingBox()).y
  const animated = await log.evaluate(button => {
    button.click()
    const detail = button.parentElement.querySelector('[data-item=progress]')
    const opening = detail.getAnimations().length > 0
    button.click()
    button.click()
    return opening
  })
  assert.equal(animated, true)
  await page.waitForFunction(() => !document.querySelector('.execution-detail[data-disclosing]'))
  assert.equal(await log.getAttribute('aria-expanded'), 'true')
  assert.equal(await page.isVisible('[data-item=progress]'), true)
  assert.ok(Math.abs((await log.boundingBox()).y - top) < 2)
  await log.click()
  await page.waitForSelector('[data-item=progress]', { state: 'hidden' })
  assert.equal(await log.getAttribute('aria-expanded'), 'false')
})

test('partial-only, failed and interrupted turns retain progress and show available follow-up actions', async t => {
  const thread = conversation(4)
  for (const [index, status] of ['completed', 'failed', 'interrupted', 'completed'].entries()) {
    const item = thread.turns[index]
    item.status = status
    item.items.splice(1, 1,
      { id: 'partial-' + index, type: 'agentMessage', phase: 'partial_answer', text: 'Preliminary result ' + index },
      { id: 'progress-' + index, type: 'agentMessage', phase: 'commentary', text: 'Last useful progress ' + index })
    if (status !== 'completed') item.error = { message: index === 1 ? 'Provider disconnected' : 'Stopped by user' }
  }
  const { page } = await host(t, thread)
  for (let i = 0; i < 4; i++) {
    assert.equal(await page.isVisible('[data-item=progress-' + i + ']'), true)
    assert.equal(await page.isVisible('[data-item=partial-' + i + '] .answer-actions button'), true)
  }
  assert.match(await page.textContent('[data-turn=turn0] .outcome'), /without a final result/)
  assert.doesNotMatch(await page.textContent('[data-turn=turn0] .outcome'), /follow-up/)
  assert.match(await page.textContent('[data-turn=turn1] .outcome'), /Turn failed.*Provider disconnected/)
  assert.match(await page.textContent('[data-turn=turn2] .outcome'), /Stopped.*Stopped by user/)
  assert.doesNotMatch(await page.textContent('[data-turn=turn3] .outcome'), /follow-up/)
  assert.equal(await page.locator('[data-turn=turn1] .outcome[role=status].attention').count(), 1)
})

test('completed plans fold commentary, preserve visible answers and navigate to full content', async t => {
  const thread = conversation(2)
  const plan = '# Release plan\n\n## Stages\n\n' + '1. Verify the release and record results.\n'.repeat(18) + 'End of plan.'
  thread.turns[0].items.splice(1, 0,
    { id: 'legacy', type: 'agentMessage', text: 'Unclassified reply' },
    { id: 'partial', type: 'agentMessage', phase: 'partial_answer', text: 'Partial result' },
    { id: 'update', type: 'agentMessage', phase: 'commentary', text: 'Working through details' },
    { id: 'command', type: 'commandExecution', status: 'failed', exitCode: 1, command: 'node check.js' })
  thread.turns[1].items.splice(1, 1,
    { id: 'compact', type: 'contextCompaction' },
    { id: 'checking', type: 'agentMessage', phase: 'commentary', text: 'Checking release notes' },
    { id: 'plan', type: 'plan', text: plan })
  const { page } = await host(t, thread)
  for (const id of ['legacy', 'partial', 'a0', 'plan']) assert.equal(await page.isVisible('[data-item=' + id + ']'), true)
  assert.equal(await page.isVisible('[data-item=update]'), false)
  assert.equal(await page.isVisible('.work-log .exceptions'), true)
  assert.equal(await page.isVisible('.compaction'), false)
  await page.click('[data-turn=turn0] .work-log')
  assert.equal(await page.isVisible('[data-item=update]'), true)
  await page.click('[data-turn=turn0] .activity > summary')
  await page.waitForSelector('[data-item=command]')
  await page.setViewportSize({ width: 360, height: 780 })
  await page.waitForSelector('.plan-clip.fade')
  const card = page.locator('#messages .plan')
  const previewHeight = (await card.boundingBox()).height
  assert.ok(previewHeight < 260)
  assert.equal(await card.evaluate(node => node.scrollWidth <= node.clientWidth), true)
  await page.click('.plan-toggle')
  assert.ok((await card.boundingBox()).height > previewHeight * 2)
  await page.click('.plan-toggle')
  const pending = page.waitForEvent('download')
  await page.click('.plan button[aria-label="Download plan"]')
  const download = await pending
  assert.equal(await readFile(await download.path(), 'utf8'), plan)
  await page.locator('#manage').evaluate(button => button.click())
  await page.fill('#find', 'Checking release notes')
  // Reopen in the same task, before the browser delivers the first dialog's close event.
  await page.locator('#matches .excerpt').evaluate(async result => {
    const dialog = result.closest('dialog')
    const closed = new Promise(resolve => dialog.addEventListener('close', () => resolve(), { once: true }))
    result.click()
    if (dialog.open) throw new Error('Selecting a search result must close the dialog')
    document.getElementById('manage').click()
    await closed
  })
  await page.waitForSelector('[data-expanded=true] .located')
  assert.ok(await page.locator('#matches .excerpt').count() > 0, 'reopening search preserves the new results')
  await page.fill('#find', 'End of plan')
  await page.click('#matches .excerpt')
  await page.waitForSelector('.located .plan-toggle[aria-expanded=true]')
})

test('streaming plan uses its final snapshot and leaves interrupted progress visible', async t => {
  const thread = conversation(1)
  const { page, state } = await host(t, thread)
  state.active = true
  await send(page, 'Make a plan')
  const active = thread.turns.at(-1)
  const turnId = active.id
  const note = { type: 'agentMessage', id: 'status', phase: 'commentary', text: 'Still working' }
  state.emit('item/completed', { turnId, item: note })
  state.emit('item/plan/delta', { turnId, itemId: 'draft-plan', delta: '# Draft' })
  await page.waitForSelector('#messages .plan h3:text-is("Draft")')
  state.emit('item/plan/delta', { turnId, itemId: 'draft-plan', delta: ' text' })
  await page.waitForSelector('#messages .plan h3:text-is("Draft text")')
  const item = { id: 'draft-plan', type: 'plan', text: '# Final snapshot' }
  state.emit('item/completed', { turnId, item })
  active.status = 'interrupted'
  active.items.push(note, item)
  thread.status = { type: 'idle' }
  state.emit('turn/completed', { turn: active })
  await page.waitForSelector('#messages .outcome')
  assert.equal(await page.textContent('.plan-body'), 'Final snapshot')
  assert.equal(await page.isVisible('.plan-toggle'), false)
  assert.equal(await page.isVisible('[data-item=status]'), true)
})

test('skill selection highlights the exact reference and draft history preserves it and the unsent text', async t => {
  const { page, requests } = await host(t, conversation(1))
  const draft = page.locator('#draft')
  await draft.fill('$ask')
  await page.waitForSelector('#suggestions button')
  await draft.press('ArrowUp')
  assert.equal(await draft.inputValue(), '$ask')
  await draft.press('Enter')
  await page.keyboard.insertText('查找位置 $ask-matt-extra')
  const text = '$ask-matt 查找位置 $ask-matt-extra'
  assert.equal(await draft.inputValue(), text)
  const highlight = page.locator('#draft-highlight .skill-mention')
  assert.equal(await highlight.isVisible(), true)
  assert.equal(await highlight.locator('i.wrench').isVisible(), true)
  assert.equal(await highlight.textContent(), '$ask-matt')
  const geometry = await highlight.locator('i.wrench').evaluate(icon => {
    const bounds = icon.getBoundingClientRect()
    const mirror = document.querySelector('#draft-highlight').getBoundingClientRect()
    const input = document.querySelector('#draft').getBoundingClientRect()
    return { inset: bounds.left - mirror.left, width: bounds.width, mask: getComputedStyle(icon).maskImage,
      overlay: [mirror.left, mirror.top, mirror.width], field: [input.left, input.top, input.width] }
  })
  assert.ok(geometry.inset >= 0 && geometry.width > 0, JSON.stringify(geometry))
  assert.deepEqual(geometry.overlay, geometry.field)
  assert.match(geometry.mask, /wrench\.svg/)
  await page.click('#send')
  const skill = page.locator('#messages .user-bubble .skill-mention')
  assert.equal(await skill.textContent(), 'Ask Matt')
  assert.equal(await skill.locator('i').isVisible(), true)
  assert.equal(requests('turn/start')[0].input[0].text, text)
  await draft.fill('保留草稿')
  await draft.press('ArrowUp')
  assert.equal(await draft.inputValue(), text)
  assert.equal(await highlight.isVisible(), true)
  await draft.press('ArrowUp')
  assert.equal(await draft.inputValue(), '检查示例 0')
  await draft.press('ArrowDown')
  assert.equal(await draft.inputValue(), text)
  await draft.press('ArrowDown')
  assert.equal(await draft.inputValue(), '保留草稿')
  await draft.fill('第一行\n第二行')
  await draft.press('ArrowUp')
  assert.equal(await draft.inputValue(), '第一行\n第二行')
  await draft.press('Control+Home')
  await draft.press('ArrowUp')
  assert.equal(await draft.inputValue(), text)
  await page.click('#send')
  await page.waitForSelector('[data-turn=turn2] .skill-mention')
  assert.deepEqual(requests('turn/start')[1].input, requests('turn/start')[0].input)
})

test('text-only skill echoes, stopped turns and older history keep the same wrench and label', async t => {
  const thread = conversation(2)
  thread.turns[0].items[0].content[0].text = '$ask-matt reply 1'
  thread.turns[1].items[0].content[0].text = '[$ask-matt](skills/ask-matt/SKILL.md) reply 1'
  const { page, state, requests } = await host(t, thread)
  const labels = page.locator('#messages .user-bubble .skill-mention')
  await labels.nth(1).waitFor()
  assert.deepEqual(await labels.allTextContents(), ['Ask Matt', 'Ask Matt'])
  const draft = page.locator('#draft')
  await draft.fill('$ask-matt reply 1 $HOME $ask-matt-extra')
  const icon = page.locator('#draft-highlight .skill-mention i.wrench')
  await icon.waitFor()
  assert.equal(await icon.count(), 1)
  await draft.fill('$ask')
  await page.click('#suggestions button')
  await page.keyboard.insertText('reply 1')
  state.active = state.textOnly = true
  await page.click('#send')
  await page.waitForSelector('#draft:not([readonly])')
  await page.click('#stop')
  await page.waitForSelector('#messages .outcome')
  assert.deepEqual(await labels.allTextContents(), ['Ask Matt', 'Ask Matt', 'Ask Matt'])
  await page.reload()
  await labels.nth(2).waitFor()
  assert.equal(await labels.locator('i.wrench').count(), 3)
  await draft.press('ArrowUp')
  await icon.waitFor()
  assert.equal(await draft.inputValue(), '$ask-matt reply 1')
  await draft.press('ArrowDown')
  state.active = false
  await page.locator('#messages .edit-message').last().click()
  await page.fill('.inline-edit textarea', '$ask-matt reply 2')
  await page.click('.inline-edit .primary')
  await page.waitForSelector('#messages .outcome', { state: 'detached' })
  assert.equal(requests('turn/start').at(-1).input[1].name, 'ask-matt')
  assert.equal(await labels.locator('i.wrench').count(), 3)
})

test('arrow history loads older messages without replacing the saved draft on navigation', async t => {
  const thread = conversation(41)
  thread.turns[0].items[0].content[0].text = '[$ask-matt](skills/ask-matt/SKILL.md) first'
  const { page } = await host(t, thread)
  const draft = page.locator('#draft')
  await draft.fill('keep this draft')
  for (let index = 0; index < 41; index++) await draft.press('ArrowUp')
  await page.waitForFunction(() => document.querySelector('#draft').value.endsWith(' first'))
  await draft.press('ArrowDown')
  assert.equal(await draft.inputValue(), '检查示例 1')
  await page.click('#new')
  await page.waitForSelector('#context:visible')
  assert.equal(await draft.inputValue(), '')
  await page.click('#previous')
  await page.waitForSelector('#messages section')
  assert.equal(await draft.inputValue(), 'keep this draft')
})

for (const duringCreation of [true, false]) {
  test('stopping ' + (duringCreation ? 'during creation' : 'before the first reply') + ' keeps an editable message', async t => {
    const { page, state, requests } = await host(t)
    state.active = state.noEcho = true
    state.omitTurn = duringCreation
    const gate = Promise.withResolvers()
    if (duringCreation) state.createGate = gate.promise
    await page.fill('#draft', 'reply 1')
    await page.click('#send')
    if (!duringCreation) await page.waitForSelector('#draft:not([readonly])')
    await page.click('#stop')
    gate.resolve()
    const user = page.locator('#messages .message.user')
    assert.equal(await page.locator('#messages .outcome').textContent(), 'Stopped after 0s')
    assert.equal(await user.locator('.user-bubble').textContent(), 'reply 1')
    assert.equal(requests('turn/interrupt').length, 1)
    assert.equal(requests('turn/interrupt')[0].turnId, 'turn0')
    await page.reload()
    await page.waitForSelector('#messages .outcome')
    assert.equal(await user.count(), 1)
    await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text } })
    await user.hover()
    await user.locator('.user-actions button:has(i.copy)').click()
    assert.equal(await page.evaluate(() => window.copied), 'reply 1')
    state.active = false
    await user.locator('.edit-message').click()
    assert.equal(await page.inputValue('.inline-edit textarea'), 'reply 1')
    await page.fill('.inline-edit textarea', 'reply 2')
    await page.click('.inline-edit .primary')
    await page.waitForSelector('#messages .agent')
    assert.equal(await user.locator('.user-bubble').textContent(), 'reply 2')
    assert.equal(requests('thread/start').length, 1)
    assert.equal(requests('thread/revert').length, duringCreation ? 0 : 1)
    assert.equal(requests('turn/start')[1].input[0].text, 'reply 2')
    assert.equal(await page.locator('#messages .outcome').count(), 0)
  })
}

test('language defaults to English and remembers whether to follow the system', async t => {
  const { page } = await host(t, conversation(1))
  assert.deepEqual(await page.evaluate(async () => {
    const { t, countLabel, chatTitle, errorMessage } = await import('/i18n.js')
    return {
      fallback: ['toString', 'constructor', '__proto__', 'unlisted label'].map(t),
      counts: [countLabel(1, ' 个文件'), countLabel(2, ' 个文件')],
      title: chatTitle({ title: '[Example](codex://threads/example)', automaticTitle: false }),
      error: errorMessage('还需删减 1 个字符。')
    }
  }), {
    fallback: ['toString', 'constructor', '__proto__', 'unlisted label'],
    counts: ['1 file', '2 files'], title: 'Example', error: 'Remove 1 character.'
  })
  const language = page.locator('#language')
  const label = page.locator('#language-title')
  async function changeSystemLanguage(tag) {
    await page.evaluate(value => {
      Object.defineProperty(navigator, 'language', { configurable: true, value })
      window.dispatchEvent(new Event('languagechange'))
    }, tag)
  }
  await page.click('#settings')
  assert.equal(await page.evaluate(() => navigator.language), 'zh-CN')
  assert.equal(await language.inputValue(), 'en')
  assert.equal(await language.locator('option[value=system]').textContent(), 'Follow system')
  assert.equal(await label.textContent(), 'Language')
  await language.selectOption('system')
  assert.equal(await label.textContent(), '语言')
  assert.equal(await language.locator('option:checked').textContent(), '跟随系统')
  await changeSystemLanguage('fr-FR')
  assert.equal(await page.getAttribute('html', 'lang'), 'en')
  assert.equal(await language.inputValue(), 'system')
  await changeSystemLanguage('zh-Hant-TW')
  assert.equal(await page.getAttribute('html', 'lang'), 'zh-CN')
  await language.selectOption('zh-CN')
  await changeSystemLanguage('en-US')
  assert.equal(await label.textContent(), '语言')
  await page.reload()
  await page.click('#settings')
  assert.equal(await language.inputValue(), 'zh-CN')
  await language.selectOption('system')
  await page.reload()
  await page.click('#settings')
  assert.equal(await language.inputValue(), 'system')
  assert.equal(await label.textContent(), '语言')
  await language.selectOption('en')
  assert.equal(await label.textContent(), 'Language')
})

test('quota failures during navigation keep the displayed thread and submission target together', async t => {
  const thread = conversation()
  const { page, requests } = await host(t, thread)
  await page.click('#new')
  await page.waitForSelector('#context:visible')
  await page.evaluate(() => {
    window.restoreWrites = Storage.prototype.setItem
    Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError') }
  })
  await page.click('#previous')
  await page.waitForSelector('#messages section')
  assert.equal(await page.textContent('#title'), thread.name)
  assert.equal(await page.getAttribute('#messages', 'data-thread-id'), thread.id)
  assert.equal(await page.isVisible('#context'), false)
  await send(page, 'quota test')
  assert.deepEqual(requests('turn/start').map(params => params.threadId), [thread.id])
  assert.equal(requests('thread/start').length, 0)
  await page.evaluate(() => { Storage.prototype.setItem = window.restoreWrites })
  await page.click('#next')
  await page.waitForSelector('#context:visible')
  await send(page, 'new thread')
  assert.equal(requests('thread/start').length, 1)
  const newThreadId = await page.getAttribute('#messages', 'data-thread-id')
  assert.notEqual(newThreadId, thread.id)
  assert.deepEqual(requests('turn/start').map(params => params.threadId), [thread.id, newThreadId])
})

test('sidebar brand expands in place and unchanged edits can retry a turn', async t => {
  const { page, requests } = await host(t, conversation(2))
  const top = (await page.locator('#new').boundingBox()).y
  await page.click('#toggle-search')
  assert.equal((await page.locator('#new').boundingBox()).y, top)
  await page.fill('#search', 'missing')
  await page.hover('#clear-search')
  assert.equal(await page.locator('#clear-search').evaluate(b => getComputedStyle(b).backgroundColor), 'rgba(0, 0, 0, 0)')
  await page.click('#clear-search')
  assert.equal(await page.inputValue('#search'), '')
  await page.press('#search', 'Escape')
  assert.ok(await page.isHidden('#searchbox'))
  await page.locator('.edit-message').last().evaluate(b => b.click())
  assert.ok(await page.isEnabled('.inline-edit .primary'))
  await page.fill('.inline-edit textarea', ' ')
  assert.ok(await page.isDisabled('.inline-edit .primary'))
  await page.fill('.inline-edit textarea', '检查示例 1')
  await page.click('.inline-edit .primary')
  await page.waitForSelector('.inline-edit', { state: 'detached' })
  assert.equal(requests('thread/revert').length, 1)
  assert.equal(requests('turn/start')[0].input[0].text, '检查示例 1')
})

test('a catalog timeout leaves the browser socket usable', async t => {
  const { page, requests } = await host(t, conversation(1))
  const before = requests('thread/list').length
  let opened = 0
  page.on('websocket', () => opened++)
  await page.evaluate(() => {
    const send = WebSocket.prototype.send
    const schedule = window.setTimeout
    window.setTimeout = (callback, delay, ...args) => schedule(callback, delay === 70000 ? 80 : delay, ...args)
    WebSocket.prototype.send = function (data) {
      if (JSON.parse(data).action !== 'list') return send.call(this, data)
      WebSocket.prototype.send = send
      window.setTimeout = schedule
    }
  })
  const warning = page.waitForEvent('console', message => message.text().includes('Modex request timeout list'))
  await page.click('#refresh')
  await warning
  await page.click('#refresh')
  await page.waitForSelector('#refresh:enabled')
  assert.ok(requests('thread/list').length > before)
  assert.equal(opened, 0)
})

test('service disconnect restores the current thread on the same browser socket', async t => {
  const { page, state, requests } = await host(t, conversation(2))
  let opened = 0
  page.on('websocket', () => opened++)
  await page.fill('#draft', 'still editing')
  const initial = requests('thread/resume').length
  state.disconnect()
  await page.waitForSelector('#notice:visible')
  await page.waitForSelector('#notice', { state: 'hidden' })
  assert.equal(opened, 0)
  assert.equal(requests('thread/resume').length, initial + 1)
  assert.equal(await page.inputValue('#draft'), 'still editing')
  assert.ok(await page.isEnabled('#send'))
})

test('a lost revert receipt preserves both the edit and the ordinary draft across reconnect', async t => {
  const thread = conversation()
  const { page, requests, state } = await host(t, thread)
  state.disconnectOnRevert = true
  await page.fill('#draft', 'ordinary draft')
  await page.locator('.edit-message').nth(1).evaluate(button => button.click())
  await page.fill('.inline-edit textarea', 'replacement text')
  await page.click('.inline-edit .primary')
  await page.waitForFunction(() => document.querySelectorAll('#messages section').length === 1)
  await page.waitForSelector('#saved-drafts:visible')
  assert.equal(await page.inputValue('#draft'), 'ordinary draft')
  const copies = await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('modex.draft.copy.'))
    .map(key => JSON.parse(localStorage.getItem(key)).text))
  assert.deepEqual(copies, ['replacement text'])
  assert.equal(requests('thread/revert').length, 1)
  assert.equal(requests('turn/start').length, 0)
})

test('an older tab saving its reading position cannot erase the other tab’s draft', async t => {
  const { page, open } = await host(t, conversation())
  const stale = await open()
  await page.fill('#draft', 'first draft')
  await page.close()
  await stale.close()
  const restored = await open()
  assert.equal(await restored.inputValue('#draft'), 'first draft')
})

test('clearing a second Host cache keeps files used by a running turn on the first Host', async t => {
  const a = await host(t, conversation())
  const b = await host(t, conversation(), a.cwd)
  a.state.active = true
  await a.page.setInputFiles('#files', { name: 'active.txt', mimeType: 'text/plain', buffer: Buffer.from('in use') })
  await a.page.waitForSelector('#attachments a')
  await send(a.page, 'read attachment')
  const prompt = a.requests('turn/start')[0].input.find(item => item.type === 'text').text
  const active = prompt.match(/^- (.*active\.txt)$/m)[1]
  assert.equal(await readFile(active, 'utf8'), 'in use')
  const id = await b.page.evaluate(async () => {
    const response = await fetch('/upload', { method: 'POST', headers: { 'X-File-Name': 'idle.txt' }, body: 'unused' })
    return (await response.json()).id
  })
  const idle = join(b.uploads, id, 'idle.txt')
  assert.equal(await readFile(idle, 'utf8'), 'unused')
  await b.page.click('#settings')
  await b.page.click('[data-pane=storage]')
  await b.page.click('#clear-cache')
  await b.page.click('#confirm-delete')
  await b.page.waitForFunction(() => document.querySelector('#cache-result').textContent.includes('Cleared 1'))
  await assert.rejects(stat(idle), { code: 'ENOENT' })
  assert.equal(await readFile(active, 'utf8'), 'in use')
})

test('new chats default to standalone and only an explicit project choice binds them', async t => {
  const { page, requests, cwd } = await host(t)
  const standalone = await page.inputValue('#project')
  assert.notEqual(standalone, cwd)
  await page.selectOption('#project', cwd)
  await send(page, 'first message')
  assert.equal(requests('thread/start')[0].cwd, cwd)
  await page.click('#new')
  await page.waitForSelector('#context:visible')
  assert.equal(await page.inputValue('#project'), standalone)
  await page.reload()
  await page.waitForSelector('#project option', { state: 'attached' })
  assert.equal(await page.inputValue('#project'), standalone)
  await send(page, 'standalone message')
  assert.equal(requests('thread/start')[1].cwd, standalone)
})

for (const [status, icon, label] of [['failed', 'failure', 'Failed'], ['interrupted', 'warning', 'Stopped']]) {
  test('sidebar hides historical ' + status + ' and shows a fresh occurrence until the next turn', async t => {
    const thread = conversation(1)
    thread.turns[0].status = status
    const { page, state } = await host(t, thread)
    await page.click('#recent')
    await page.mouse.move(0, 0)
    const row = page.locator('.recent-list .thread-row')
    await row.waitFor()
    assert.equal(await row.locator('.thread-issue').count(), 0)
    state.active = true
    await send(page, 'run again')
    await row.locator('.dot[data-status=active]').waitFor()
    const latest = thread.turns.at(-1)
    latest.status = status
    thread.status.type = 'idle'
    state.emit('turn/completed', { turn: latest })
    await row.locator('.thread-issue.' + icon).waitFor()
    assert.ok((await row.locator('.thread').getAttribute('aria-label')).includes(label))
    await row.hover()
    assert.equal(await row.locator('.thread-issue').isVisible(), false)
    await page.mouse.move(0, 0)
    state.active = true
    await send(page, 'try again')
    await row.locator('.dot[data-status=active]').waitFor()
    assert.equal(await row.locator('.thread-issue').count(), 0)
  })
}

test('a background completion and settings update use the selection blue', async t => {
  const thread = conversation(1)
  thread.status.type = 'active'
  const live = thread.turns[0]
  live.status = 'inProgress'
  const { page, state } = await host(t, thread)
  await page.click('#new')
  await page.waitForSelector('#context:visible')
  thread.status.type = 'idle'
  live.status = 'completed'
  state.emit('turn/completed', { turn: live })
  await page.click('#refresh')
  await page.click('#recent')
  await page.waitForSelector('.recent-list .thread-row.unread .name')
  assert.ok(await page.evaluate(() => {
    const tab = document.querySelector('#update-tab')
    tab.classList.add('available')
    const badge = getComputedStyle(tab, '::after').backgroundColor
    const button = document.querySelector('.recent-list .thread-row.unread .thread')
    const dot = getComputedStyle(button, '::after')
    tab.style.color = 'var(--text-selection)'
    return dot.display !== 'none' && dot.width === '7px' && badge === dot.backgroundColor &&
      badge === getComputedStyle(tab).color && button.lastElementChild.getBoundingClientRect().right < button.getBoundingClientRect().right - 7
  }))
  const unread = page.locator('.recent-list .thread-row.unread')
  await unread.hover()
  assert.ok(await unread.evaluate(row => getComputedStyle(row.querySelector('.thread'), '::after').display === 'none' &&
    [...row.querySelectorAll('.icon')].every(button => button.offsetWidth > 0 && getComputedStyle(button).zIndex === '1')))
  await unread.locator('.icon').first().focus()
  await page.mouse.move(0, 0)
  assert.equal(await unread.evaluate(row => getComputedStyle(row.querySelector('.thread'), '::after').display), 'none')
  const session = await page.context().newCDPSession(page)
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
  await page.setViewportSize({ width: 390, height: 820 })
  await page.click('#back')
  await unread.waitFor()
  assert.ok(await unread.evaluate(row => {
    const button = row.querySelector('.thread')
    const actions = [...row.querySelectorAll('.icon')]
    return getComputedStyle(button, '::after').display !== 'none' && actions.length === 2 &&
      actions.every(action => action.getBoundingClientRect().left >= button.getBoundingClientRect().right - 1)
  }))
  await page.click('.recent-list .thread-row.unread .thread')
  await page.waitForSelector('#messages section')
  assert.equal(await page.locator('.thread-row.unread').count(), 0)
})

test('running labels shine and nested command details smoothly reverse on repeated toggles', async t => {
  const thread = conversation(1)
  thread.status.type = 'active'
  const active = thread.turns[0]
  active.status = 'inProgress'
  delete active.completedAt
  active.items.pop()
  const { page, state } = await host(t, thread)
  const progress = page.locator('#progress .thinking')
  await progress.waitFor()
  const animation = node => getComputedStyle(node).animationName
  assert.equal(await progress.evaluate(animation), 'none')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  assert.equal(await progress.evaluate(animation), 'progress-shine')
  const item = { type: 'commandExecution', id: 'live', command: 'echo hello', status: 'inProgress' }
  active.items.push(item)
  state.emit('item/started', { turnId: active.id, item })
  for (const selector of ['.activity[data-first=live]', '.event[data-item=live]']) {
    const row = page.locator(selector)
    const label = row.locator(':scope > summary .thinking')
    await label.waitFor()
    assert.equal(await label.evaluate(animation), 'progress-shine')
    assert.ok(await row.evaluate(details => {
      const summary = details.firstElementChild
      summary.click()
      const opening = details.getAnimations().some(a => a.effect.getKeyframes().some(frame => frame.height))
      summary.click()
      const closing = details.hasAttribute('data-closing')
      summary.click()
      return opening && closing && !details.hasAttribute('data-closing')
    }))
    await row.evaluate(details => Promise.all(details.getAnimations().map(a => a.finished)))
    assert.equal(await row.evaluate(details => details.open), true)
  }
  await page.locator('.event[data-item=live] summary').press('Enter')
  await page.waitForSelector('.event[data-item=live]:not([open])')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.activity[data-first=live] > summary').click()
  assert.equal(await page.locator('.activity[data-first=live]').evaluate(node => node.open), false)
})

test('tool summaries only brighten finished labels on hover, with no pressed background', async t => {
  const thread = conversation(2)
  const command = { type: 'commandExecution', command: 'node --check example.js', status: 'completed' }
  thread.turns[0].items.splice(1, 0, { ...command, id: 'first' }, { ...command, id: 'second' })
  const active = thread.turns[1]
  thread.status = { type: 'active' }
  active.status = 'inProgress'
  delete active.completedAt
  active.items.splice(1, 1, { ...command, id: 'done', commandActions: [{ type: 'read', name: 'example.js' }] },
    { ...command, id: 'second-command' }, { ...command, id: 'current', status: 'inProgress' })
  const { page } = await host(t, thread)

  async function check(selector, running) {
    const summary = page.locator(selector)
    // Sample the style on the same element that has acquired the pointer state.
    const styles = state => page.locator(selector + state).evaluate(node => ({
      background: getComputedStyle(node).backgroundColor,
      color: getComputedStyle(node.querySelector('span')).color
    }))
    await page.mouse.move(0, 0)
    const idle = await styles(':not(:hover)')
    assert.equal(idle.background, 'rgba(0, 0, 0, 0)')
    // Keep the label clear of the scroll boundary when focus moves to the summary.
    await summary.evaluate(node => node.scrollIntoView({ block: 'center' }))
    await summary.locator('span').first().hover()
    const hovered = await styles(':hover')
    assert.equal(hovered.color === idle.color, running, selector)
    assert.equal(hovered.background, idle.background)
    await page.mouse.down()
    try {
      assert.deepEqual(await styles(':hover:active'), hovered, selector)
    } finally {
      await page.mouse.up()
    }
    await page.mouse.move(0, 0)
    assert.deepEqual(await styles(':not(:hover):not(:active)'), idle, selector)
  }
  assert.ok(await page.locator('[data-turn=turn0] .work-log').evaluate(row => {
    const icon = row.querySelector('.chevron').getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    return Math.abs(icon.top + icon.height / 2 - rect.top - rect.height / 2) < 1
  }))
  await page.click('[data-turn=turn0] .work-log')
  await check('[data-turn=turn0] .activity > summary', false)
  await check('[data-item=first] > summary', false)
  await check('[data-turn=turn1] .activity[data-first=done] > summary', true)
  assert.equal(await page.locator('[data-turn=turn1] .work-log').count(), 0)
  assert.match(await page.textContent('[data-turn=turn1] .activity > summary'), /1 file, Running 2 commands/)
  await check('[data-item=done] > summary', false)
  await check('[data-item=current] > summary', true)
})

test('the annotation button waits for mouse release and uses the final selection', async t => {
  const thread = conversation(1)
  thread.turns[0].items[1].text = '拖选这段文字后再松开鼠标'
  const { page } = await host(t, thread)
  const action = page.locator('#annotate-selection')
  const { x, y } = await page.locator('.agent[data-item=a0] p').boundingBox()
  await page.mouse.move(x + 1, y + 10)
  await page.mouse.down()
  await page.mouse.move(x + 48, y + 10, { steps: 5 })
  const first = await page.evaluate(() => getSelection().toString())
  assert.ok(first)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await action.isVisible(), false)
  await page.mouse.move(x + 128, y + 10, { steps: 5 })
  const final = await page.evaluate(() => getSelection().toString())
  assert.ok(final.length > first.length)
  assert.equal(await action.isVisible(), false)
  await page.mouse.up()
  await action.click()
  await page.fill('#annotation-editor textarea', '选区')
  await page.click('#annotation-editor .circle')
  assert.equal(await page.textContent('#annotation-chip span'), final)
  await page.locator('.agent[data-item=a0] p').evaluate(node => getSelection().selectAllChildren(node))
  await action.click()
  await page.fill('#annotation-editor textarea', '整段')
  await page.click('#annotation-editor .circle')
  await page.fill('#draft', '保留草稿')
  await page.locator('#annotation-chip .remove').first().click()
  assert.deepEqual(await page.locator('.annotation-chip strong').allTextContents(), ['整段'])
  assert.deepEqual(await page.locator('.annotation-marker').allTextContents(), ['1'])
  await page.reload()
  await page.waitForSelector('.annotation-chip')
  assert.deepEqual(await page.locator('.annotation-chip strong').allTextContents(), ['整段'])
  await page.locator('#annotation-chip .remove').press('Enter')
  assert.equal(await page.isVisible('#annotation-context'), false)
  assert.equal(await page.locator('.annotation-marker').count(), 0)
  assert.equal(await page.inputValue('#draft'), '保留草稿')
  assert.equal(await page.locator('#draft:focus').count(), 1)
})

test('a confirmed annotation can be canceled, updated or removed from its numbered bubble', async t => {
  const thread = conversation(1)
  thread.turns[0].items[1].text = '例'.repeat(1800)
  const { page, requests } = await host(t, thread)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.agent[data-item=a0] p').evaluate(paragraph => {
    paragraph.scrollIntoView({ block: 'end' })
    const range = new Range()
    range.selectNodeContents(paragraph)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  })
  await page.click('#annotate-selection')
  assert.equal(await page.isVisible('#annotation-editor .circle'), true)
  assert.equal(await page.isVisible('#annotation-actions'), false)
  const comment = page.locator('#annotation-editor textarea')
  await comment.fill('第一稿')
  await page.click('#annotation-editor .circle')
  await page.fill('#draft', '字'.repeat(14500))
  await page.waitForSelector('#draft-limit:visible')
  assert.equal(await page.isDisabled('#send'), true)
  assert.equal(requests('turn/start').length, 0)
  // Reopen at the start of the passage. Typing can scroll to the editor before the next frame.
  await page.click('#annotation-chip')
  await comment.evaluate(field => {
    field.addEventListener('focus', () => {
      const bounds = document.getElementById('timeline').getBoundingClientRect()
      const rect = field.getBoundingClientRect()
      field.visibleOnFocus = rect.top >= bounds.top && rect.bottom <= bounds.bottom
    }, { once: true })
  })
  await page.click('.annotation-marker')
  assert.ok(await comment.evaluate(field => field.visibleOnFocus), 'The editor must be in view when it receives focus')
  assert.equal(await page.isVisible('#annotation-editor .circle'), false)
  await comment.fill('撤销修改')
  await page.click('#cancel-annotation')
  await page.click('.annotation-marker')
  assert.equal(await comment.inputValue(), '第一稿')
  await comment.fill('第二稿')
  await page.click('#annotation-actions .primary')
  await page.click('.annotation-marker')
  assert.equal(await comment.inputValue(), '第二稿')
  await page.click('#delete-annotation')
  assert.equal(await page.locator('.annotation-marker').count(), 0)
  assert.equal(await page.isVisible('#draft-limit'), false)
  assert.equal(await page.isEnabled('#send'), true)
  await page.reload()
  await page.waitForSelector('#messages section')
  assert.equal(await page.isVisible('#annotation-context'), false)
  assert.equal((await page.inputValue('#draft')).length, 14500)
})

test('turn summary groups paths, previews with the wheel and opens the right revision on mobile', async t => {
  const thread = conversation(2)
  const diff = '@@ -1 +1,60 @@\n-old\n' + Array.from({ length: 60 }, (_, i) => '+line' + i).join('\n')
  thread.turns[0].items.push({ id: 'edit', type: 'fileChange', status: 'completed', changes: [
    { path: 'src/test.txt', diff, kind: { type: 'update' } },
    { path: 'src/test.txt', diff: '@@ -1 +1 @@\n-before\n+after', kind: { type: 'update' } },
    { path: 'other.txt', diff: 'new', kind: { type: 'add' } }
  ] })
  const { page } = await host(t, thread)
  const card = page.locator('[data-turn=turn0] .turn-changes')
  assert.deepEqual(await card.locator('header button').allTextContents(), ['Review changes'])
  assert.equal(await card.locator('.change-row').count(), 2)
  assert.equal(await card.locator('.change-toggle').count(), 0)
  assert.match(await card.locator('strong').textContent(), /2 files\+62−2/)
  const file = card.locator('.change-row button').first()
  const preview = card.locator('.change-preview')
  await file.hover()
  await delay(250)
  assert.equal(await preview.count(), 0)
  await page.mouse.move(0, 0)
  await delay(850)
  assert.equal(await preview.count(), 0)
  const start = await page.evaluate(() => performance.now())
  await file.hover()
  await preview.waitFor()
  assert.ok(await page.evaluate(() => performance.now()) - start >= 990)
  assert.ok(await preview.locator('pre').first().evaluate(block => {
    const style = getComputedStyle(block)
    return parseFloat(style.paddingLeft) >= 12 && parseFloat(style.paddingRight) >= 12
  }))
  await preview.hover()
  await page.mouse.wheel(0, 140)
  await page.waitForFunction(() => document.querySelector('.change-preview')?.scrollTop > 0)
  await page.mouse.move(0, 0)
  await preview.waitFor({ state: 'detached' })
  await page.setViewportSize({ width: 375, height: 760 })
  await file.click()
  await page.waitForSelector('#patches details[data-path="src/test.txt"][open]')
  assert.equal(await page.inputValue('#revision'), 'turn0')
})

test('file summaries show three paths and animate the remaining files on demand', async t => {
  const thread = conversation(2)
  for (const [index, count] of [3, 14].entries()) {
    const changes = Array.from({ length: count }, (_, number) => ({
      path: 'src/file-' + number + '.txt', diff: 'new', kind: { type: 'add' }
    }))
    thread.turns[index].items.push({ id: 'edit' + index, type: 'fileChange', status: 'completed', changes })
  }
  const { page } = await host(t, thread)
  assert.equal(await page.locator('[data-turn=turn0] .change-toggle').count(), 0)
  const card = page.locator('[data-turn=turn1] .turn-changes')
  const rows = card.locator('.change-row:visible')
  const toggle = card.locator('.change-toggle')
  assert.equal(await rows.count(), 3)
  assert.match(await card.locator('strong').textContent(), /14 files\+14−0/)
  assert.equal(await toggle.textContent(), 'Show 11 more files')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const animated = await toggle.evaluate(button => {
    button.click()
    const extra = document.getElementById(button.getAttribute('aria-controls'))
    return extra.getAnimations().length > 0
  })
  assert.equal(animated, true)
  await card.locator('[data-disclosing]').waitFor({ state: 'detached' })
  assert.equal(await rows.count(), 14)
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  await toggle.press('Enter')
  await card.locator('[data-disclosing]').waitFor({ state: 'detached' })
  assert.equal(await rows.count(), 3)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 375, height: 760 })
  await toggle.click()
  assert.equal(await rows.count(), 14)
  await rows.last().locator('button').click()
  await page.waitForSelector('#patches details[data-path="src/file-13.txt"][open]')
  assert.equal(await page.inputValue('#revision'), 'turn1')
})

test('diff questions keep old and new line numbers separate for click, shift and text ranges', async t => {
  const thread = conversation(100)
  const diff = '@@ -7,5 +7,1 @@\n-one\n-two\n-three\n-four\n-last\n+added\n@@ -27,1 +23,1 @@\n-old\n+new'
  thread.turns[2].items.push({ id: 'change', type: 'fileChange', status: 'completed',
    changes: [{ path: 'test.txt', diff, kind: { type: 'update' } }] })
  const { page } = await host(t, thread)
  async function openDiff() {
    await page.locator('#library').evaluate(button => button.click())
    await page.click('#resource-list .asset')
  }
  await openDiff()
  const removed = page.locator('#patches [data-old="11"]')
  const added = page.locator('#patches [data-new="7"]')
  const selection = page.locator('#selection span')
  await removed.click()
  assert.equal(await page.inputValue('#revision'), 'turn2')
  assert.equal(await page.locator('#revision option').count(), 100)
  assert.match(await selection.textContent(), /Original line 11$/)
  await added.click()
  assert.match(await selection.textContent(), /New line 7$/)
  await removed.click()
  await added.click({ modifiers: ['Shift'] })
  assert.match(await selection.textContent(), /Original line 11, New line 7$/)
  await page.click('#ask')
  assert.match(await page.inputValue('#draft'), /-last\n\+added\n/)
  await page.fill('#draft', '')
  await openDiff()
  await page.locator('#patches code').evaluate(code => {
    const range = new Range()
    const text = selector => document.createTreeWalker(code.querySelector(selector), NodeFilter.SHOW_TEXT).nextNode()
    range.setStart(text('[data-old="11"]'), 0)
    range.setEnd(text('[data-new="23"]'), 2)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  })
  await page.waitForFunction(() => document.querySelector('#selection span').textContent.includes('11, 27'))
  await page.click('#ask')
  const draft = await page.inputValue('#draft')
  assert.match(draft, /Original lines 11, 27, New lines 7, 23/)
  assert.match(draft, /-last\n\+added\n-old\n\+ne\n/)
})

test('paged history keeps the reading anchor, favorites, live tail and editing of a distant turn', async t => {
  const thread = conversation(1000)
  const { page, requests, state } = await host(t, thread)
  const rows = page.locator('#messages section')
  assert.equal(await rows.count(), 40)
  const [resume] = requests('thread/resume')
  assert.equal(resume.excludeTurns, true)
  assert.deepEqual(resume.initialTurnsPage, { limit: 40, sortDirection: 'desc', itemsView: 'full' })
  assert.equal(requests('thread/read').some(params => params.includeTurns), false)
  const anchor = await page.evaluate(() => {
    document.querySelector('#timeline').scrollTop = 100
    return document.querySelector('[data-turn=turn960]').getBoundingClientRect().top
  })
  await page.waitForSelector('[data-turn=turn920]', { state: 'attached' })
  const top = await page.locator('[data-turn=turn960]').evaluate(row => row.getBoundingClientRect().top)
  assert.ok(Math.abs(top - anchor) < 2)
  assert.equal(await rows.count(), 80)
  await page.locator('#manage').evaluate(button => button.click())
  await page.fill('#find', '检查示例 123')
  await page.click('#matches .match-actions button[aria-pressed]')
  await page.click('#favorites')
  await page.click('#matches .excerpt')
  await page.waitForSelector('[data-turn=turn123] .located')
  assert.equal(await rows.count(), 80)
  await page.reload()
  await page.waitForSelector('[data-turn=turn123]')
  const active = { ...turn(1000), status: 'inProgress', items: [] }
  thread.turns.push(active)
  state.emit('turn/started', { turn: active })
  state.emit('item/agentMessage/delta', { turnId: active.id, itemId: 'stream', delta: '实时接续' })
  await page.click('#jump')
  await page.waitForSelector('[data-turn=turn1000] [data-item=stream]')
  assert.equal(await page.textContent('[data-item=stream] p'), '实时接续')
  active.status = 'completed'
  state.emit('turn/completed', { turn: active })
  await page.locator('#manage').evaluate(button => button.click())
  await page.click('#favorites')
  await page.click('#matches .excerpt')
  await page.waitForSelector('[data-turn=turn123] .located')
  await page.locator('[data-turn=turn123] .edit-message').evaluate(button => button.click())
  await page.fill('.inline-edit textarea', '修改很早的一轮')
  await page.click('.inline-edit .primary')
  await page.waitForFunction(() => document.querySelector('#messages').textContent.includes('修改很早的一轮'))
  assert.equal(requests('thread/revert')[0].beforeTurnId, 'turn123')
  assert.equal(requests('turn/start').length, 1)
  assert.equal(thread.turns.length, 124)
  assert.equal(thread.turns.at(-1).items[0].content[0].text, '修改很早的一轮')
  assert.ok(await rows.count() <= 80)
})

test('the thread menu fits a zoomed mobile header and keeps every action keyboard accessible', async t => {
  const { page } = await host(t, conversation(1))
  const summary = page.locator('#info summary')
  const menu = page.locator('#info .menu')
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 700 })
    await page.keyboard.press('Control+0')
    await summary.press('Enter')
    await menu.waitFor()
    for (let scale = 100; scale <= 150; scale += 5) {
      if (scale > 100) await page.keyboard.press('Control+=')
      const fits = await menu.evaluate((element, scale) => {
        const rect = element.getBoundingClientRect()
        return Number(document.documentElement.style.zoom) === scale / 100 &&
          rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
          element.scrollWidth === element.clientWidth && element.clientWidth > 0
      }, scale)
      assert.ok(fits, width + 'px at ' + scale + '%')
    }
    for (const button of await menu.locator('button:visible').all()) {
      await page.keyboard.press('Tab')
      assert.ok(await button.evaluate(element => document.activeElement === element))
    }
    await page.keyboard.press('Escape')
    assert.ok(await menu.isHidden())
    assert.ok(await summary.evaluate(element => document.activeElement === element))
  }
})

test('chat titles retain reference labels through refresh and streaming updates', async t => {
  const thread = conversation(1)
  const label = 'reply 1 what is in this chat?'
  thread.name = '[reply 1](codex://threads/' + randomUUID() + ') what is in this chat?'
  thread.turns[0].items[0].content[0].text = thread.name
  const { page, state } = await host(t, thread)
  assert.equal(await page.textContent('#title'), label)
  await page.evaluate(() => {
    const title = document.querySelector('#title')
    window.titles = []
    new MutationObserver(() => window.titles.push(title.textContent)).observe(title, { childList: true })
  })
  thread.name = ''
  state.active = true
  await send(page, 'next')
  await page.click('#refresh')
  await page.waitForSelector('#refresh:enabled')
  await page.waitForSelector('#messages [data-turn=turn1]')
  assert.equal(await page.textContent('#title'), label)
  assert.deepEqual(await page.evaluate(() => [...new Set(window.titles)]), [label])
})

test('dragging chats, dropping files, navigating creation cards and returning to the source', async t => {
  const thread = conversation(1)
  const { page, state, cwd, requests } = await host(t, thread)
  const child = { ...conversation(1), cwd, createdAt: now - 6, name: 'Start implementation', preview: 'Build the client', attachedThreadParentId: thread.id }
  state.related = [child]
  await page.reload()
  const card = page.locator('#messages .thread-card')
  await card.waitFor()
  assert.match(await card.textContent(), /Start implementationBuild the client/)
  const source = page.locator('.thread-row').filter({ hasText: child.name }).first()
  await page.click('#toggle-search')
  await page.fill('#search', child.name)
  await source.dragTo(page.locator('#messages'))
  await page.locator('#draft-highlight .thread-mention').waitFor()
  assert.equal(await page.locator('#draft-highlight a').count(), 0)
  assert.equal(await page.inputValue('#draft'), '@Start implementation ')
  const reference = page.locator('#draft-highlight .thread-mention')
  const normal = await reference.evaluate(label => getComputedStyle(label).color)
  await page.locator('#draft').selectText()
  await page.waitForSelector('#draft-highlight .thread-mention.selected')
  assert.notEqual(await reference.evaluate(label => getComputedStyle(label).color), normal)
  assert.ok(await page.evaluate(() => {
    const mention = document.querySelector('#draft-highlight .thread-mention')
    const icon = mention.querySelector('i')
    return icon.getBoundingClientRect().left >= mention.getBoundingClientRect().left - 0.5 &&
      getComputedStyle(mention).color === getComputedStyle(icon).color &&
      getComputedStyle(document.querySelector('#draft'), '::selection').color === 'rgba(0, 0, 0, 0)'
  }))
  await page.locator('.input-surface').click({ position: { x: 40, y: 6 } })
  assert.equal(await page.locator('#draft:focus').count(), 0)
  assert.deepEqual(await reference.evaluate(label => [getComputedStyle(label).color,
    getComputedStyle(label.querySelector('i')).color]), [normal, normal])
  await page.locator('#draft').click()
  await page.waitForSelector('#draft-highlight .thread-mention:not(.selected)')
  await page.locator('#draft').selectText()
  await page.waitForSelector('#draft-highlight .thread-mention.selected')
  await page.locator('#messages .user-bubble').click()
  assert.equal(await reference.evaluate(label => getComputedStyle(label).color), normal)
  await page.evaluate(() => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(['hello'], 'notes.txt'))
    const node = document.querySelector('.chat-head')
    node.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer }))
    if (document.getElementById('chat-drop').hidden) throw new Error('drop hint missing')
    node.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }))
  })
  await page.waitForSelector('#attachments a')
  await page.click('#send')
  const link = page.locator('#messages .user .thread-link')
  await link.waitFor()
  assert.ok(requests('turn/start').at(-1).input[0].text.includes('codex://threads/' + child.id))
  let resume
  state.resumeGate = new Promise(resolve => { resume = resolve })
  await link.click()
  await page.waitForSelector('#chat-loading')
  assert.ok(await page.locator('#draft').evaluate(input => input.readOnly))
  resume()
  await page.waitForSelector('#chat-origin a')
  assert.match(await page.textContent('#chat-origin'), /Created by ChatGPT from/)
  await page.click('#chat-origin a')
  await card.waitFor()
  await card.click()
  await page.waitForSelector('#chat-origin a')
})

test('disclosure reversals settle on the latest visibility and release inert and animation state', async t => {
  const { page } = await host(t, conversation(1))
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const result = await page.evaluate(async () => {
    const { disclose } = await import('/disclosure.js')
    const node = document.createElement('div')
    node.textContent = 'Disclosure reversal fixture'
    node.hidden = true
    document.body.append(node)
    for (const show of [true, false, true, false, true]) {
      disclose([node], show)
      await new Promise(requestAnimationFrame)
    }
    await Promise.all(node.getAnimations().map(animation => new Promise(resolve => {
      animation.addEventListener('finish', resolve, { once: true })
    })))
    const visible = !node.hidden && !node.inert && !node.hasAttribute('data-disclosing') && !node.getAnimations().length
    disclose([node], false)
    disclose([node], true)
    disclose([node], false, false)
    const hidden = node.hidden && !node.inert && !node.hasAttribute('data-disclosing') && !node.getAnimations().length
    node.remove()
    return { visible, hidden }
  })
  assert.deepEqual(result, { visible: true, hidden: true })
})

test('cache settings handle legacy verification, malformed reports and unavailable folder actions', async t => {
  const { page } = await host(t, conversation(1), undefined, () => {
    window.cacheReport = { count: 2, bytes: 20, protected: 0, removed: 0, failed: 0, limitMB: 1024, verified: false }
    const Socket = window.WebSocket
    window.WebSocket = class extends Socket {
      send(data) {
        const packet = JSON.parse(data)
        if (!['cacheInfo', 'clearCache', 'openCacheFolder'].includes(packet.action)) return super.send(data)
        const result = packet.action === 'openCacheFolder' ? undefined : window.cacheReport
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ id: packet.id, result })
        })))
      }
    }
  })
  await page.click('#settings')
  await page.click('[data-pane=storage]')
  await page.waitForSelector('#cache-refresh:enabled')
  assert.ok(await page.isDisabled('#clear-cache'))
  assert.match(await page.textContent('#cache-result'), /Could not check active uploads/)
  await page.evaluate(() => { window.cacheReport.unknown = 0 })
  await page.click('#cache-refresh')
  await page.waitForSelector('#clear-cache:enabled')
  assert.equal(await page.textContent('#cache-free'), '2 files')
  assert.equal(await page.textContent('#cache-result'), '')
  await page.evaluate(() => { window.cacheReport.bytes = '20' })
  await page.click('#cache-refresh')
  await page.waitForSelector('#cache-refresh:enabled')
  assert.ok(await page.isDisabled('#clear-cache'))
  assert.equal(await page.textContent('#cache-info strong'), '—')
  await page.waitForSelector('#toast:visible')
  await page.click('#toast button')
  await page.evaluate(() => {
    window.cacheReport.bytes = 20
    window.cacheReport.retained = [{ id: 'old-file', name: 'old.txt', reason: 'unknown' }]
  })
  await page.click('#cache-refresh')
  await page.waitForSelector('#clear-cache:enabled')
  await page.click('#cache-retained summary')
  await page.locator('#cache-files button').click()
  await page.waitForSelector('#toast:has-text("Could not open the cache folder")')
  assert.ok(await page.locator('#cache-files button').isEnabled())
})

test('50 MB upload, persistent cache cap and indexed attachment above the upload limit', async t => {
  const { page, state, cwd, requests } = await host(t, conversation(1))
  const name = 'large sample.txt'
  const path = join(cwd, name)
  await writeFile(path, '')
  await truncate(path, 50 * 1048576 + 1)
  state.files = [{ match_type: 'file', path: name }]
  await page.setInputFiles('#files', path)
  await page.locator('#attachments .attachment').filter({ hasText: 'Project reference' }).waitFor()
  await page.click('#send')
  await page.waitForSelector('#messages section:nth-child(2)')
  assert.match(requests('turn/start').at(-1).input[0].text, /@"large sample.txt"/)
  const upload = size => page.evaluate(async size => (await fetch('/upload', {
    method: 'POST', body: new Blob([new Uint8Array(size)])
  })).status, size)
  assert.equal(await upload(50 * 1048576), 201)
  state.hiddenIds = [randomUUID()]
  await page.click('#settings')
  await page.click('[data-pane=storage]')
  await page.waitForSelector('#cache-limit:enabled')
  assert.match(await page.textContent('#cache-info'), /50.0 MB/)
  for (const selector of ['#cache-limit-title', '#cache-limit-title + p', '#cache-unit']) {
    await page.click(selector)
    assert.equal(await page.locator('#cache-limit:focus').count(), 0)
  }
  await page.click('#cache-limit')
  assert.equal(await page.locator('#cache-limit:focus').count(), 1)
  assert.ok(await page.isEnabled('#clear-cache'))
  await page.fill('#cache-limit', '50')
  await page.press('#cache-limit', 'Tab')
  await page.waitForSelector('#cache-limit:enabled')
  assert.equal(await upload(1), 507)
  await page.click('#cache-refresh')
  await page.waitForSelector('#cache-limit:enabled')
  assert.equal(await page.inputValue('#cache-limit'), '50')
  await page.fill('#cache-limit', '2048')
  await page.press('#cache-limit', 'Tab')
  await page.waitForSelector('#cache-limit:enabled')
  assert.equal(await page.inputValue('#cache-limit'), '1024')
})

test('the first task renders desktop Markdown and keeps highlighted commands inside the disclosure', async t => {
  const thread = conversation(1)
  thread.turns[0] = turn(0, ['**Verify**\\', '\\> npm test', '&#x20;  \\+ Details', '',
    '```js', 'const value = 42', '```'].join('\n'))
  const command = '"C:\\Program Files\\' + 'Runtime.'.repeat(18) + 'pwsh.exe" -Command "Get-Content sample.js"'
  thread.turns[0].items.splice(1, 0, { id: 'read', type: 'commandExecution', status: 'completed', command })
  thread.turns[0].items.splice(1, 0, { id: 'lookup', type: 'mcpToolCall', server: 'docs', tool: 'lookup', status: 'completed' })
  const { page } = await host(t, thread)
  await page.click('#board')
  const report = page.locator('#task-detail .report-events')
  const request = report.locator('.user-content')
  assert.equal(await request.locator('strong').textContent(), 'Verify')
  assert.doesNotMatch(await request.textContent(), /\\|&#x20;/)
  await request.locator('.snippet .hljs-keyword').waitFor()
  const card = report.locator('.event-card[data-id="turn0/read"]')
  assert.equal(await report.locator('[data-id="turn0/lookup"] summary strong').textContent(), 'Call tool · docs · lookup')
  assert.equal(await card.locator('summary strong').textContent(), 'Run command')
  assert.equal(await card.locator('pre').count(), 0)
  await card.locator('summary').click()
  const code = card.locator('small:text-is("Content") + pre code')
  await code.scrollIntoViewIfNeeded()
  await code.locator('span[class^=hljs-]').first().waitFor()
  assert.match(await code.textContent(), /Get-Content sample.js/)
  assert.equal(await code.locator('span').first().evaluate(node => getComputedStyle(node).display), 'inline')
  await card.locator('summary').click()
  assert.ok(await code.isHidden())
})

test('selected task metadata stays readable across both themes and accent extremes', async t => {
  const { page } = await host(t, conversation(1))
  await page.click('#board')
  const ratios = await page.locator('#task-list [aria-current=true]').evaluate(row => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    function luminance(color) {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, v => v / 255)
        .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
      return .2126 * r + .7152 * g + .0722 * b
    }
    const root = document.documentElement
    const accent = root.style.getPropertyValue('--accent')
    const ratios = []
    for (const theme of ['light', 'dark']) {
      root.dataset.theme = theme
      for (const color of [accent, '#000000', '#ffffff']) {
        root.style.setProperty('--accent', color)
        const bg = luminance(getComputedStyle(row).backgroundColor)
        const fg = luminance(getComputedStyle(row.querySelector('small span')).color)
        ratios.push((Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05))
      }
    }
    return ratios
  })
  assert.ok(Math.min(...ratios) >= 4.5, ratios.join(', '))
})

test('board reuses issue history after reload, scans new pages and discards rewound turns', async t => {
  const thread = conversation(25)
  function fail(item) {
    item.status = 'failed'
    item.error = { message: 'Example error' }
  }
  fail(thread.turns[1])
  fail(thread.turns[22])
  const { page, requests } = await host(t, thread)
  const cursors = () => requests('thread/turns/list').filter(p => p.limit === 6 && p.cursor).map(p => p.cursor)
  const count = page.locator('#task-tabs button').filter({ hasText: 'Issues' }).locator('small')
  async function check(total) {
    await page.waitForSelector('#board-sync:has-text("Updated")')
    assert.equal(await count.textContent(), String(total))
  }
  await page.click('#board')
  await check(2)
  const initial = cursors()
  assert.equal(initial.length, 4)
  await page.reload()
  await check(2)
  assert.deepEqual(cursors(), initial)
  for (let i = 25; i <= 32; i++) thread.turns.push(turn(i))
  fail(thread.turns[30])
  thread.updatedAt++
  await page.reload()
  await check(3)
  assert.deepEqual(cursors().slice(initial.length), ['turn32', 'turn26'])
  await page.click('#task-detail .report-tabs > button[data-tab="异常事件"]')
  const jump = page.locator('#task-detail .task-report > select')
  assert.equal(await jump.locator('option').count(), 4)
  await jump.selectOption('turn1')
  await page.waitForSelector('#task-detail .task-report[data-turn="turn1"]')
  thread.turns.splice(10)
  thread.updatedAt++
  await page.reload()
  await check(1)
})

test('board cache handles zero issues, changed overlap and invalid local data', async t => {
  const thread = conversation(19)
  const { page, requests } = await host(t, thread)
  const reads = () => requests('thread/turns/list').filter(p => p.limit === 6 && p.cursor).length
  async function check(total, pages) {
    await page.waitForSelector('#board-sync:has-text("Updated")')
    const count = page.locator('#task-tabs button').filter({ hasText: 'Issues' }).locator('small')
    assert.equal(await count.textContent(), String(total))
    assert.equal(reads(), pages)
  }
  await page.click('#board')
  await check(0, 3)
  await page.reload()
  await check(0, 3)
  thread.turns[17].status = 'failed'
  thread.turns[17].error = { message: 'Example error' }
  thread.turns.push(turn(19))
  thread.updatedAt++
  await page.reload()
  await check(1, 4)
  thread.turns[17] = turn(17)
  thread.turns.push(turn(20))
  thread.updatedAt++
  await page.reload()
  await check(0, 5)
  await page.evaluate(id => {
    const key = Object.keys(localStorage).find(key => key.endsWith('issues.v1.' + id))
    localStorage.setItem(key, '{')
  }, thread.id)
  await page.reload()
  await check(0, 9)
  for (const [index, entry] of [null, { turnId: 'old', count: 1, startedAt: 'bad' },
    { turnId: 'old', count: 1, cursor: 23 }].entries()) {
    await page.evaluate(({ id, entry }) => {
      const key = Object.keys(localStorage).find(key => key.endsWith('issues.v1.' + id))
      const saved = JSON.parse(localStorage.getItem(key))
      saved.entries = [entry]
      localStorage.setItem(key, JSON.stringify(saved))
    }, { id: thread.id, entry })
    await page.reload()
    await check(0, 13 + index * 4)
  }
})

test('board history pauses on close and resumes across a reconnect without skipping a page', async t => {
  const thread = conversation(121)
  for (const item of thread.turns) {
    item.status = 'failed'
    item.error = { message: '测试错误' }
  }
  const { page, requests } = await host(t, thread)
  const cursors = () => requests('thread/turns/list').filter(p => p.limit === 6 && p.cursor).map(p => p.cursor)
  const count = page.locator('#task-tabs button').filter({ hasText: 'Issues' }).locator('small')
  await page.click('#board')
  await count.filter({ hasText: /^(?:[2-9]|\d{2,})$/ }).waitFor()
  await page.click('#board-back')
  await delay(80)
  const paused = cursors()
  assert.ok(paused.length > 0 && paused.length < 20)
  await delay(180)
  assert.deepEqual(cursors(), paused)
  // Drop the first pending history request on return, as when a browser suspends the tab.
  await page.evaluate(() => {
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (data) {
      const { action, cursor } = JSON.parse(data)
      if (action !== 'board' || !cursor) return send.call(this, data)
      WebSocket.prototype.send = send
      this.close()
    }
  })
  const reconnected = page.waitForEvent('websocket')
  await page.click('#board')
  await reconnected
  await count.filter({ hasText: '121' }).waitFor()
  assert.deepEqual(cursors(), Array.from({ length: 20 }, (_, i) => 'turn' + (120 - i * 6)))
})

test('console exit accepts either flag order on a custom Host port', async t => {
  for (const flags of [['--console', '--exit'], ['--exit', '--console']]) {
    const { port, shared, exited } = await host(t, conversation(1))
    const executable = rustHost ? rustExecutable : process.execPath
    const args = rustHost ? [] : [resolve('src/service.mjs')]
    const command = spawn(executable, [...args, ...flags,
      '--port', String(port), '--shared-port', String(shared)], { windowsHide: true })
    const [code] = await once(command, 'exit')
    assert.equal(code, 0)
    assert.deepEqual(await Promise.race([exited, delay(3000, null, { ref: false })]), [0, null])
  }
})

async function handOver(owner, receiver) {
  await receiver.click('#thread-control[data-mode=remote] #control-action')
  await owner.click('#control-transfer')
  await receiver.waitForSelector('#stop:enabled', { state: 'attached' })
}

if (rustHost) {
  test('font library checks pairing, origin, package names, license and corrupt files', async t => {
    const { page, cwd, port } = await host(t, conversation(1))
    const base = 'http://' + loopback + ':' + port
    assert.equal((await fetch(base + '/fonts')).status, 401)
    assert.equal((await fetch(base + '/fonts/wenkai')).status, 401)
    const api = page.context().request
    const url = base + '/fonts/wenkai/remove'
    assert.equal((await api.post(url, { headers: { Origin: 'https://other.invalid' } })).status(), 403)
    assert.equal((await api.post(base + '/fonts/unknown/install', { headers: { Origin: base } })).status(), 404)
    await page.click('#settings')
    await page.click('[data-pane=visual]')
    await page.click('#font-family-toggle')
    await page.click('[data-id=wenkai] [data-action=download]')
    await page.click('#font-license')
    await page.waitForFunction(() => document.querySelector('#font-notice pre').textContent.includes('The Klee Project Authors'))
    await page.keyboard.press('Escape')
    await page.uncheck('#font-auto')
    assert.equal(await page.textContent('#font-confirm'), 'Download')
    await page.click('#confirm-font [data-dismiss]')
    const dir = join(cwd, 'config', 'fonts')
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'LXGWWenKai-Regular.ttf')
    await writeFile(path, 'invalid')
    await truncate(path, 25928940)
    assert.equal((await api.get(base + '/fonts/wenkai')).status(), 404)
    assert.equal((await (await api.get(base + '/fonts')).json()).wenkai.failed, true)
    assert.equal((await api.post(url, { headers: { Origin: base } })).status(), 204)
    await assert.rejects(stat(path), { code: 'ENOENT' })
  })

  async function historyDatabase(cwd) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(cwd, 'thread_history_1.sqlite'))
    db.exec(`CREATE TABLE thread_turns(thread_id,turn_id,status,completed_at,started_at,rollout_ordinal);
      CREATE TABLE thread_items(thread_id,turn_id,created_at_ms,item_type,item_json,rollout_ordinal)`)
    return db
  }

  test('sidebar reads only the latest background exception and supersedes the blue dot', async t => {
    let db
    t.after(() => db?.close())
    const { page, cwd, state } = await host(t, conversation(1))
    const other = { ...conversation(1), cwd }
    state.related = [other]
    db = await historyDatabase(cwd)
    const insert = db.prepare('INSERT INTO thread_turns VALUES(?,?,?,unixepoch(),unixepoch(),?)')
    insert.run(other.id, 'first', 'failed', 1)
    await page.evaluate(id => localStorage.setItem('modex.unread', JSON.stringify([id])), other.id)
    await page.click('#refresh')
    await page.click('#recent')
    const row = page.locator('.recent-list .thread[data-thread="' + other.id + '"]')
    await row.locator('.thread-issue.failure').waitFor()
    assert.equal(await row.evaluate(button => getComputedStyle(button, '::after').content), 'none')
    insert.run(other.id, 'second', 'interrupted', 2)
    await page.click('#refresh')
    await row.locator('.thread-issue.warning').waitFor()
    insert.run(other.id, 'final', 'completed', 3)
    await page.click('#refresh')
    await row.locator('.thread-issue').waitFor({ state: 'detached' })
  })

  async function notifyHook(cwd, thread, event, turnId) {
    const child = spawn(rustExecutable, ['--modex-hook-v1'], {
      cwd, windowsHide: true, env: { ...process.env, CODEX_HOME: cwd }
    })
    const exit = once(child, 'exit')
    child.stdin.end(JSON.stringify({ session_id: thread.id, turn_id: turnId, hook_event_name: event, prompt: 'private text' }))
    assert.equal((await exit)[0], 0)
  }

  test('Codex hooks require confirmation, report trust, repair a moved executable and preserve other hooks', async t => {
    const { page, cwd, state } = await host(t, conversation(1))
    const path = join(cwd, 'hooks.json')
    const original = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'other' }] }] } }
    await writeFile(path, JSON.stringify(original))
    const config = async () => JSON.parse(await readFile(path, 'utf8'))
    await page.click('#settings')
    await page.click('[data-pane=advanced]')
    await page.click('#hook-change')
    await page.click('#confirm-hook [data-dismiss]')
    assert.deepEqual(await config(), original)
    await page.click('#hook-change')
    await page.click('#hook-apply')
    await page.waitForSelector('#hook-change:enabled')
    const installed = await config()
    assert.equal(Object.keys(installed.hooks).length, 7)
    const command = installed.hooks.Stop[1].hooks[0].command
    assert.equal(command.toLowerCase(), ('"' + rustExecutable + '" --modex-hook-v1').toLowerCase())
    state.hooks = Object.keys(installed.hooks).map(eventName => ({ eventName, command, source: 'user', enabled: true, trustStatus: 'untrusted' }))
    await page.click('#hook-check')
    await page.locator('#hook-status').filter({ hasText: /Review|检查并信任/ }).waitFor()
    for (const row of state.hooks) row.trustStatus = 'trusted'
    await page.click('#hook-check')
    await page.locator('#hook-status').filter({ hasText: /trusts|已信任/ }).waitFor()
    const moved = structuredClone(installed)
    moved.hooks.Stop[1].hooks[0].command = '"' + join(cwd, 'old.exe') + '" --modex-hook-v1'
    await writeFile(path, JSON.stringify(moved))
    await page.click('#hook-check')
    await page.click('#hook-repair')
    await page.click('#hook-apply')
    await page.waitForSelector('#hook-repair', { state: 'hidden' })
    assert.deepEqual(await config(), installed)
    await page.click('#hook-change')
    await page.click('#hook-apply')
    await page.waitForSelector('#hook-change:enabled')
    assert.deepEqual(await config(), original)
    await writeFile(path, '{broken')
    await page.click('#hook-check')
    await page.locator('#hook-status').filter({ hasText: 'hooks.json' }).waitFor()
    assert.equal(await readFile(path, 'utf8'), '{broken')
  })

  test('Codex hooks recover a background completion after restart without replaying a read badge', async t => {
    const thread = conversation(1)
    const { page: first, cwd, restart, open, newDevice, state } = await host(t, conversation(1))
    state.related = [{ ...thread, cwd, name: 'Background chat' }]
    await first.close()
    const dir = join(cwd, '.modex-events')
    await mkdir(dir)
    const db = await historyDatabase(cwd)
    const id = randomUUID()
    db.prepare("INSERT INTO thread_turns VALUES(?,?,'completed',unixepoch(),unixepoch(),2)").run(thread.id, id)
    db.close()
    const finished = { ...turn(1), id }
    thread.turns.push(finished)
    await restart(async () => {
      await notifyHook(cwd, thread, 'Stop', id)
      const hint = JSON.parse(await readFile(join(dir, 'modex-' + thread.id + '.json'), 'utf8'))
      assert.deepEqual(Object.keys(hint).sort(), ['at', 'event', 'thread', 'turn'])
    })
    const page = await open(true)
    await page.click('#recent')
    const other = await newDevice()
    await other.fill('#draft', 'keep this draft')
    await page.waitForSelector('.recent-list .thread-row.unread .thread', { timeout: 15000 })
    assert.equal(await other.inputValue('#draft'), 'keep this draft')
    await page.click('.recent-list .thread-row.unread .thread')
    await page.waitForSelector('#messages section')
    await notifyHook(cwd, thread, 'Stop', id)
    await page.click('#new')
    await page.click('#refresh')
    assert.equal(await page.locator('.thread-row.unread').count(), 0)
  })

  test('Codex hooks show a short external turn on both devices even when the server still returns the previous turn', async t => {
    const thread = conversation(1)
    const { page, cwd, newDevice, requests } = await host(t, thread)
    const other = await newDevice()
    await other.fill('#draft', 'local draft')
    await mkdir(join(cwd, '.modex-events'))
    const db = await historyDatabase(cwd)
    const last = turn(1, 'short external request')
    db.prepare("INSERT INTO thread_turns VALUES(?,?,'completed',unixepoch(),unixepoch(),2)").run(thread.id, last.id)
    const insert = db.prepare('INSERT INTO thread_items VALUES(?,?,unixepoch()*1000,?,?,?)')
    last.items.forEach((item, index) => insert.run(thread.id, last.id, item.type, JSON.stringify(item), index))
    db.close()
    await notifyHook(cwd, thread, 'Stop', last.id)
    for (const device of [page, other]) {
      await device.getByText('short external request', { exact: true }).first().waitFor()
      await device.getByText('测试回答 1', { exact: true }).first().waitFor()
      assert.equal(await device.locator('#messages .outcome').count(), 0)
    }
    assert.equal(await other.inputValue('#draft'), 'local draft')
    assert.equal(requests('turn/start').length, 0)
  })

  test('a previously loaded chat tracks an external turn while an older server snapshot says stopped', async t => {
    const thread = conversation(2)
    const { page, cwd } = await host(t, thread)
    const last = turn(2)
    last.status = 'interrupted'
    last.durationMs = 0
    last.items.pop()
    thread.turns.push(last)
    thread.status.type = 'active'
    const db = await historyDatabase(cwd)
    db.prepare("INSERT INTO thread_turns VALUES(?,?,'inProgress',NULL,unixepoch(),431)").run(thread.id, last.id)
    db.close()
    await page.waitForSelector('#thread-control[data-mode=external]', { timeout: 14000 })
    await page.waitForSelector('[data-turn=turn2]')
    assert.equal(await page.locator('[data-turn=turn2] .outcome').count(), 0)
    await page.fill('#draft', 'keep typing')
    assert.ok(await page.isDisabled('#send'))
  })

  test('Desktop live history replaces a stale interrupted preview and preserves the draft through resume', async t => {
    const thread = conversation(1)
    const { page, state, requests, cwd } = await host(t, thread)
    state.unloaded = state.requirePath = true
    thread.path = join(cwd, 'test-rollout.jsonl')
    thread.status.type = 'notLoaded'
    const last = turn(1)
    last.status = 'interrupted'
    delete last.completedAt
    last.items.pop()
    thread.turns.push(last)
    const db = await historyDatabase(cwd)
    db.prepare("INSERT INTO thread_turns VALUES(?,?,'inProgress',NULL,unixepoch(),1)").run(thread.id, last.id)
    const insert = db.prepare('INSERT INTO thread_items VALUES(?,?,unixepoch()*1000,?,?,?)')
    const note = { type: 'agentMessage', id: 'note', phase: 'commentary', text: 'Desktop progress' }
    insert.run(thread.id, last.id, note.type, JSON.stringify(note), 1)
    db.close()
    await page.reload()
    await page.waitForSelector('#thread-control[data-mode=external]')
    const resumeCount = requests('thread/resume').length
    assert.ok(await page.isHidden('#resume'))
    assert.ok(await page.isHidden('#control-action'))
    await page.getByText('Desktop progress', { exact: true }).first().waitFor()
    assert.equal(await page.locator('#messages .outcome').count(), 0)
    await page.fill('#draft', 'next instruction')
    assert.ok(await page.isDisabled('#send'))
    const { DatabaseSync } = await import('node:sqlite')
    const update = new DatabaseSync(join(cwd, 'thread_history_1.sqlite'))
    const command = { type: 'commandExecution', id: 'cmd', command: 'node --version', status: 'inProgress' }
    update.prepare('INSERT INTO thread_items VALUES(?,?,unixepoch()*1000,?,?,?)').run(thread.id, last.id, command.type, JSON.stringify(command), 2)
    update.close()
    await page.waitForSelector('.activity[data-first=cmd]', { timeout: 12000 })
    const done = new DatabaseSync(join(cwd, 'thread_history_1.sqlite'))
    done.exec("UPDATE thread_turns SET status='completed', completed_at=unixepoch()")
    done.close()
    last.status = 'completed'
    last.completedAt = now
    last.items.push(note, { ...command, status: 'completed' }, turn(1).items[1])
    thread.status.type = 'idle'
    await page.waitForSelector('#resume:enabled', { timeout: 14000 })
    assert.equal(requests('thread/resume').length, resumeCount)
    assert.ok(await page.isDisabled('#send'))
    await page.click('#resume')
    await page.waitForSelector('#send:enabled')
    assert.equal(await page.inputValue('#draft'), 'next instruction')
    await page.getByText('测试回答 1', { exact: true }).first().waitFor()
    await send(page, 'next instruction')
    assert.equal(requests('turn/start').at(-1).threadId, thread.id)
  })

  test('partial scan clears finished uploads and historical references while retaining active and unknown files', async t => {
    const thread = conversation(1)
    const { page, cwd, uploads } = await host(t, thread)
    await page.setInputFiles('#files', { name: 'finished.txt', mimeType: 'text/plain', buffer: Buffer.from('done') })
    await page.waitForSelector('#attachments a')
    await send(page, 'use attachment')
    const db = await historyDatabase(cwd)
    try {
      for (const [i, status] of ['completed', 'inProgress', 'unknown'].entries()) {
        const folder = join(uploads, String(i).repeat(32))
        await mkdir(folder, { recursive: true })
        const path = join(folder, 'old.txt')
        await writeFile(path, 'old')
        if (status === 'unknown') continue
        db.prepare('INSERT INTO thread_turns VALUES(?,?,?,NULL,unixepoch(),1)').run('other' + i, 'old', status)
        // History and the Host can spell the same Windows temp directory differently.
        const historyPath = path.replace('modex-browser-', 'MODEX-BROWSER-')
        const item = { type: 'userMessage', content: [{ type: 'localImage', path: historyPath }] }
        db.prepare('INSERT INTO thread_items VALUES(?,?,unixepoch()*1000,?,?,1)').run('other' + i, 'old', item.type, JSON.stringify(item))
      }
    } finally { db.close() }
    thread.status.type = 'active'
    await page.click('#settings')
    await page.click('[data-pane=storage]')
    await page.waitForSelector('#clear-cache:enabled')
    assert.equal(await page.textContent('#cache-free'), '2 files')
    assert.equal(await page.textContent('#cache-unknown'), '1 file')
    assert.ok(await page.isHidden('#cache-files'))
    await page.click('#cache-retained summary')
    assert.deepEqual((await page.locator('#cache-files small').allTextContents()).sort(), ['In use · 3 B', 'Unverified · 3 B'])
    assert.deepEqual(await page.locator('#cache-files bdi').allTextContents(), ['old.txt', 'old.txt'])
    await page.click('#clear-cache')
    await page.click('#confirm-delete')
    await page.waitForFunction(() => document.querySelector('#cache-result').textContent.includes('Cleared 2'))
    assert.deepEqual((await readdir(uploads)).filter(id => id.length === 32).sort(), ['1'.repeat(32), '2'.repeat(32)])
  })
  test('simultaneous sends from the same revision commit only once and keep the losing draft', async t => {
    const { page, newDevice, requests } = await host(t, conversation(1))
    const other = await newDevice()
    const devices = [page, other]
    await Promise.all(devices.map((device, index) => device.evaluate(index => {
      const send = WebSocket.prototype.send
      WebSocket.prototype.send = function (data) {
        if (JSON.parse(data).action !== 'send') return send.call(this, data)
        window.submitHeld = () => send.call(this, data)
      }
      const draft = document.querySelector('#draft')
      draft.value = 'device ' + index
      draft.dispatchEvent(new Event('input'))
      document.querySelector('#send').click()
    }, index)))
    await Promise.all(devices.map(device => device.waitForFunction(() => !!window.submitHeld)))
    await Promise.all(devices.map(device => device.evaluate(() => window.submitHeld())))
    await Promise.all(devices.map(device => device.waitForSelector('#draft:not([readonly])')))
    assert.equal(requests('turn/start').length, 1)
    const winner = requests('turn/start')[0].input[0].text
    const drafts = await Promise.all(devices.map(device => device.inputValue('#draft')))
    assert.deepEqual(drafts.sort(), ['', winner === 'device 0' ? 'device 1' : 'device 0'])
  })

  test('external completion without an event returns to idle without offering takeover', async t => {
    const thread = conversation(1)
    const live = thread.turns.at(-1)
    live.status = 'inProgress'
    thread.status.type = 'active'
    const { page, requests } = await host(t, thread)
    await page.waitForSelector('#thread-control[data-mode=external]')
    assert.ok(await page.isHidden('#control-action'))
    assert.ok(await page.isHidden('#thread-release'))
    assert.ok(await page.isHidden('#control-transfer'))
    live.status = 'completed'
    thread.status.type = 'idle'
    await page.waitForSelector('#thread-control', { state: 'hidden', timeout: 12000 })
    assert.equal(requests('turn/start').length, 0)
  })

  test('control follows paired devices through reload, release, reservation and cancellation', async t => {
    const thread = conversation(1)
    const { page, state, newDevice, requests } = await host(t, thread)
    const mobile = await newDevice()
    state.active = true
    await send(page, 'hold')
    await mobile.waitForSelector('#thread-control[data-mode=remote]')
    await mobile.fill('#draft', 'next turn')
    assert.ok(await mobile.isDisabled('#send'))
    assert.ok(await mobile.isDisabled('#stop'))
    await mobile.click('#control-action')
    await mobile.waitForSelector('#thread-control[data-mode=waiting]')
    await mobile.reload()
    await mobile.click('#thread-control[data-mode=waiting] #control-action')
    await mobile.click('#thread-control[data-mode=remote] #control-action')
    await page.click('#info summary')
    await page.click('#thread-release')
    await page.click('#release-dialog [value=after]')
    await page.waitForSelector('#control-action[data-operation=keep]')
    const turn = thread.turns.at(-1)
    turn.status = 'completed'
    thread.status.type = 'idle'
    state.emit('turn/completed', { turn })
    await page.waitForSelector('#thread-control[data-mode=readonly]')
    await mobile.waitForSelector('#thread-control[data-mode=reserved]')
    assert.equal(await mobile.inputValue('#draft'), 'next turn')
    assert.equal(requests('turn/start').length, 1)
    await page.click('#control-action')
    await page.waitForSelector('#thread-control[data-mode=held]')
    await mobile.click('#send')
    await page.waitForSelector('#thread-control[data-mode=remote]')
    await mobile.click('#info summary')
    await mobile.click('#thread-release')
    await mobile.click('#release-dialog [value=stop]')
    await mobile.waitForSelector('#thread-control[data-mode=readonly]')
    assert.equal(requests('turn/interrupt').length, 1)
    assert.equal(requests('turn/start').length, 2)
  })

  test('external turn protects the draft and releases without a focus change', async t => {
    const thread = conversation(1)
    const { page, state, requests } = await host(t, thread)
    const live = { ...turn(1), status: 'inProgress' }
    thread.turns.push(live)
    thread.status.type = 'active'
    state.emit('turn/started', { turn: live })
    await page.waitForSelector('#thread-control[data-mode=external]')
    await page.fill('#draft', 'keep draft')
    assert.ok(await page.isDisabled('#send'))
    thread.status.type = 'idle'
    live.status = 'completed'
    state.emit('turn/completed', { turn: live })
    await page.waitForSelector('#send:enabled')
    assert.equal(await page.inputValue('#draft'), 'keep draft')
    assert.equal(requests('turn/start').length, 0)
  })

  test('image views support verbatim drive paths and retry after a missing file appears', async t => {
    const thread = conversation(1)
    const { page, cwd, state } = await host(t, thread)
    const path = join(cwd, '测试 100%ab.png')
    thread.turns[0].items.splice(1, 0, { type: 'imageView', id: 'view', path: '\\\\?\\' + path })
    state.emit('thread/closed', {})
    await page.click('#refresh')
    await page.locator('#messages .activity > summary').click()
    const retry = page.locator('#messages .unavailable button')
    await retry.waitFor()
    assert.equal(await retry.textContent(), '')
    await writeFile(path, await page.screenshot({ clip: { x: 0, y: 0, width: 20, height: 20 } }))
    await retry.click()
    await page.waitForFunction(() => document.querySelector('#messages .thumbnail img')?.naturalWidth === 20)
    await page.click('#messages .thumbnail')
    await page.waitForFunction(() => document.querySelector('#media img')?.naturalWidth === 20)
  })

  test('partial cache verification preserves prior uploads and clears only idle files', async t => {
    const thread = conversation(1)
    const { page, uploads } = await host(t, thread)
    const folder = join(uploads, 'a'.repeat(32))
    await mkdir(folder, { recursive: true })
    const old = join(folder, 'previous.txt')
    await writeFile(old, 'unknown')
    const id = await page.evaluate(async () => (await (await fetch('/upload', {
      method: 'POST', body: 'unused', headers: { 'X-File-Name': 'idle.txt' }
    })).json()).id)
    thread.status = { type: 'active' }
    await page.click('#settings')
    await page.click('[data-pane=storage]')
    await page.waitForSelector('#clear-cache:enabled')
    assert.equal(await page.textContent('#cache-free'), '1 file')
    assert.equal(await page.textContent('#cache-unknown'), '1 file')
    assert.match(await page.textContent('#cache-result'), /pending verification/)
    await page.click('#clear-cache')
    await page.click('#confirm-delete')
    await page.waitForFunction(() => document.querySelector('#cache-result').textContent.includes('Cleared 1'))
    await assert.rejects(stat(join(uploads, id, 'idle.txt')), { code: 'ENOENT' })
    assert.equal(await readFile(old, 'utf8'), 'unknown')
    thread.status = { type: 'idle' }
    await page.click('#cache-refresh')
    await page.waitForSelector('#clear-cache:enabled')
    assert.equal(await page.textContent('#cache-result'), '')
    assert.ok(await page.isHidden('#cache-retained'))
  })
  test('retained uploads scroll on phones and report folders removed after the scan', async t => {
    const thread = conversation(1)
    const { page, uploads } = await host(t, thread)
    for (let i = 0; i < 8; i++) {
      const folder = join(uploads, String(i).repeat(32))
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, i + '-long-name'.repeat(8) + '.txt'), 'unknown')
    }
    thread.status.type = 'active'
    await page.setViewportSize({ width: 360, height: 720 })
    await page.click('#back')
    await page.click('#settings')
    await page.click('#settings-menu')
    await page.click('[data-pane=storage]')
    await page.click('#cache-retained summary')
    const list = page.locator('#cache-files')
    assert.ok(await list.evaluate(node => node.scrollHeight > node.clientHeight && node.scrollWidth === node.clientWidth))
    await rm(join(uploads, '7'.repeat(32)), { recursive: true })
    await list.locator('li').filter({ hasText: '7-long-name' }).locator('button').click()
    await page.waitForSelector('#toast:has-text("Could not open the cache folder")')
    await page.click('#toast button')
    await page.click('#cache-refresh')
    await page.waitForFunction(() => document.querySelectorAll('#cache-files li').length === 7)
    assert.ok(await list.isVisible())
  })
  test('a large active transcript stays connected across UTF-8 continuation frames', async t => {
    const thread = conversation(2)
    thread.status.type = 'active'
    const live = thread.turns.at(-1)
    live.status = 'inProgress'
    live.items.pop()
    for (let index = 0; index < 56; index++) {
      live.items.push({ id: 'cmd' + index, type: 'commandExecution', command: 'test',
        aggregatedOutput: '日志'.repeat(7000), status: 'completed' })
    }
    const { page, state } = await host(t, thread)
    state.emit('item/started', { turnId: live.id, item: { id: 'tail', type: 'agentMessage', text: '回复继续' } })
    await page.getByText('回复继续', { exact: true }).waitFor()
    assert.equal(await page.locator('#messages section').count(), 2)
  })

  test('continue a preview when Codex rejects the optional initial page', async t => {
    const thread = conversation(3)
    const { page, state, requests } = await host(t, thread)
    state.unloaded = state.rejectInitialPage = true
    await page.reload()
    await page.click('#resume')
    await page.waitForSelector('#composer')
    assert.deepEqual(requests('thread/resume').at(-1), { threadId: thread.id })
    assert.equal(await page.locator('#messages section').count(), 3)
    await send(page, 'continue in place')
    assert.equal(requests('turn/start').at(-1).threadId, thread.id)
    assert.equal(requests('thread/start').length, 0)
  })

  test('paired clients replace an interrupted turn in both directions without reloading', async t => {
    const thread = conversation(1)
    const { page, state, newDevice } = await host(t, thread)
    const mobile = await newDevice()
    await mobile.setViewportSize({ width: 390, height: 820 })
    state.active = state.uniqueIds = true
    await send(page, 'first attempt')
    state.noEcho = true
    for (const [sender, receiver, replacement] of [[page, mobile, 'second attempt'], [mobile, page, 'third attempt']]) {
      if (sender === mobile) await handOver(receiver, sender)
      await sender.click('#stop')
      await receiver.waitForSelector('#messages .outcome')
      await sender.locator('#messages .edit-message').last().click()
      await sender.fill('.inline-edit textarea', replacement)
      await sender.click('.inline-edit .primary')
      await receiver.locator('#messages .user-bubble').filter({ hasText: replacement }).waitFor()
      assert.equal(await receiver.locator('#messages .outcome').count(), 0)
      assert.equal(await receiver.locator('#messages .user-bubble').count(), 2)
    }
    const latest = thread.turns.at(-1)
    const echo = turn(1, 'third attempt').items[0]
    latest.items.push(echo)
    state.emit('item/completed', { turnId: latest.id, item: echo })
    await handOver(mobile, page)
    await page.click('#stop')
    await mobile.waitForSelector('#messages .outcome')
    for (const device of [page, mobile]) {
      const bubbles = await device.locator('#messages .user-bubble').allTextContents()
      assert.deepEqual(bubbles.slice(1), ['third attempt'])
    }
  })

  test('approval and skip use one pending request on the original connection', async t => {
    const thread = conversation(1)
    const { page, state, newDevice } = await host(t, thread)
    state.active = true
    await send(page, 'approval test')
    const other = await newDevice()
    await other.setViewportSize({ width: 360, height: 780 })
    const turnId = thread.turns.at(-1).id
    const permissions = { network: { enabled: true } }
    const reply = id => state.calls.filter(item => item.id === id && item.result).map(item => item.result)
    for (const [id, type, params, decision] of [
      [710, 'commandExecution', { command: 'Write-Output hello' }, 'accept'],
      [711, 'fileChange', { grantRoot: 'example' }, 'decline'],
      [712, 'permissions', { permissions }, 'accept'],
      [713, 'permissions', { permissions }, 'decline'],
      [715, 'commandExecution', { commandActions: [{ command: 'Write-Output check' }], availableDecisions: ['accept', 'cancel'] }, 'cancel']
    ]) {
      state.emit('item/' + type + '/requestApproval', { turnId, itemId: 'item', ...params }, id)
      await page.waitForSelector('#requests article')
      await other.waitForSelector('#requests article')
      if (id === 710) {
        await other.reload()
        await other.waitForSelector('#requests article:has-text("Write-Output hello")')
      }
      if (id === 715) {
        assert.equal(await page.locator('#requests [data-decision=decline]').count(), 0)
        assert.match(await page.textContent('#requests'), /Write-Output check/)
      }
      assert.equal(await page.isVisible('#composer'), false)
      const selector = '#requests [data-decision=' + decision + ']'
      await Promise.all([page, other].map(tab => tab.evaluate(selector => document.querySelector(selector)?.click(), selector)))
      await page.waitForSelector('#requests article', { state: 'detached' })
      await other.waitForSelector('#requests article', { state: 'detached' })
      const expected = type === 'permissions' ? { permissions: decision === 'accept' ? permissions : {}, scope: 'turn' } : { decision }
      assert.deepEqual(reply(id), [expected])
    }
    await page.fill('#draft', 'unfinished draft')
    state.emit('item/tool/requestUserInput', { turnId, questions: [{ id: 'test', question: 'Which?' }] }, 714)
    await page.click('#requests footer button:first-child')
    await page.waitForSelector('#composer')
    assert.deepEqual(reply(714), [{ answers: {} }])
    assert.equal(await page.inputValue('#draft'), 'unfinished draft')
  })

  test('mobile Ultra actions stack and a long model list scrolls below the last option', async t => {
    const { page, state } = await host(t, conversation(1))
    state.models = Array.from({ length: 20 }, (_, i) => ({
      model: i ? 'model-' + i : 'demo', displayName: 'Example model ' + i, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'ultra'].map(reasoningEffort => ({ reasoningEffort }))
    }))
    await page.setViewportSize({ width: 402, height: 730 })
    await page.reload()
    await page.click('#permissions summary')
    await page.click('#permissions [data-mode=full]')
    await page.click('#permission-warning [value=confirm]')
    await page.click('#tuning summary')
    await page.press('#strength', 'End')
    await page.waitForSelector('#permission-warning [value=ask]')
    assert.ok(await page.locator('#permission-warning footer').evaluate(footer => {
      const boxes = [...footer.children].map(button => button.getBoundingClientRect())
      return boxes.every((box, i) => box.width === boxes[0].width && box.height >= 44 &&
        (!i || box.top > boxes[i - 1].bottom)) && footer.scrollWidth <= footer.clientWidth
    }))
    await page.click('#permission-warning [value=cancel]')
    await page.click('#tuning summary')
    await page.click('#pick-model')
    assert.ok(await page.locator('#models').evaluate(list => {
      const menu = list.closest('.menu')
      list.scrollTop = list.scrollHeight
      const last = list.lastElementChild.getBoundingClientRect()
      return list.scrollTop > 0 && menu.scrollHeight <= menu.clientHeight &&
        list.getBoundingClientRect().bottom - last.bottom >= 19 && last.top > list.getBoundingClientRect().top
    }))
  })

  test('mobile composer protects the effort label and only selects typed text', async t => {
    const { page, state } = await host(t, conversation(1))
    state.models = [{ model: 'demo', displayName: 'DeepSeek-V4.1-Flash-1214 · very long name for mobile', defaultReasoningEffort: 'ultra',
      supportedReasoningEfforts: ['low', 'ultra', 'persistent'].map(reasoningEffort => ({ reasoningEffort })) }]
    await page.setViewportSize({ width: 360, height: 800 })
    await page.reload()
    await page.waitForSelector('#draft-placeholder')
    assert.equal(await page.locator('#draft-placeholder').evaluate(n => getComputedStyle(n).userSelect), 'none')
    await page.fill('#draft', 'draft')
    assert.ok(await page.isHidden('#draft-placeholder'))
    await page.click('#tuning summary')
    for (const name of ['Ultra', 'Persistent']) {
      if (name === 'Persistent') await page.click('#persistent')
      assert.equal(await page.textContent('#effort'), name)
      assert.ok(await page.evaluate(() => {
        const model = document.querySelector('#model')
        const effort = document.querySelector('#effort')
        return model.scrollWidth > model.clientWidth && effort.clientWidth >= effort.scrollWidth &&
          getComputedStyle(effort).color === getComputedStyle(document.querySelector('#intensity')).color
      }))
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    assert.equal(await page.evaluate(() => {
      document.querySelector('#pick-model').click()
      return document.querySelector('#model-page').getAnimations()[0].effect.getKeyframes()[0].transform
    }), 'translateY(-14px)')
  })

  test('unknown reasoning effort labels remain visible', async t => {
    const { page, state } = await host(t, conversation(1))
    state.models = [{ model: 'demo', displayName: 'demo', defaultReasoningEffort: 'future',
      supportedReasoningEfforts: [{ reasoningEffort: 'future' }] }]
    await page.reload()
    await page.click('#tuning summary')
    assert.equal(await page.textContent('#intensity'), 'future')
    assert.equal(await page.textContent('#effort'), 'future')
  })

  test('touch drag aligns the fill and knob with the regular reasoning rail', async t => {
    const { page, state } = await host(t, conversation(1))
    state.models = [{ model: 'demo', displayName: 'demo', defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'persistent'].map(reasoningEffort => ({ reasoningEffort })) }]
    await page.setViewportSize({ width: 390, height: 820 })
    const session = await page.context().newCDPSession(page)
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await page.reload()
    await page.click('#tuning summary')
    const rail = await page.locator('.effort-rail').boundingBox()
    const touch = (type, x) => session.send('Input.dispatchTouchEvent', {
      type, touchPoints: x == null ? [] : [{ x: rail.x + x, y: rail.y + rail.height / 2 }]
    })
    await touch('touchStart', rail.width / 2)
    await touch('touchMove', rail.width - 14)
    await page.waitForSelector('.effort-rail.dragging')
    assert.ok(await page.locator('.effort-rail').evaluate(node => {
      const knob = node.querySelector('.knob').getBoundingClientRect()
      const fill = parseFloat(getComputedStyle(node, '::before').width)
      return Math.abs(knob.x + knob.width / 2 - node.getBoundingClientRect().x - fill) < 1
    }))
    await touch('touchEnd')
    assert.equal(await page.inputValue('#strength'), '2')
    await touch('touchStart', 15)
    await touch('touchEnd')
    assert.equal(await page.inputValue('#strength'), '0')
  })

  test('model effort capabilities, full access confirmations and bookmarks', async t => {
    const { page, state, requests } = await host(t, conversation(3))
    state.models = ['demo', 'basic'].map(model => ({ model, displayName: model, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: (model === 'demo' ? ['low', 'medium', 'ultra', 'persistent'] : ['low', 'high']).map(reasoningEffort => ({ reasoningEffort })) }))
    await page.reload()
    const tick = page.locator('.turn-tick').first()
    await tick.hover()
    await tick.locator('.turn-preview .icon').click()
    assert.ok(await tick.evaluate(row => row.classList.contains('saved')))
    await page.reload()
    await page.waitForSelector('.turn-tick.saved')
    await page.click('#permissions summary')
    await page.click('#permissions [data-mode=full]')
    await page.click('#permission-warning [value=cancel]')
    assert.equal(await page.locator('#permissions.full').count(), 0)
    await page.click('#permissions summary')
    await page.click('#permissions [data-mode=full]')
    await page.click('#permission-warning [value=confirm]')
    await page.click('#tuning summary')
    const rail = await page.locator('#strength').boundingBox()
    await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height / 2)
    await page.mouse.down()
    await page.mouse.move(rail.x + 5, rail.y + rail.height / 2, { steps: 6 })
    await page.mouse.up()
    assert.equal(await page.inputValue('#strength'), '0')
    assert.equal(await page.locator('.effort-rail').evaluate(n => getComputedStyle(n, '::before').backgroundColor), 'rgb(0, 136, 255)')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const slide = async selector => page.evaluate(selector => {
      const knob = document.querySelector('.effort-rail .knob')
      const before = knob.getBoundingClientRect().left
      const target = document.querySelector(selector)
      if (selector === '#persistent') target.click()
      else target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }))
      const transition = knob.getAnimations().find(a => a.transitionProperty === 'left')
      if (!transition) throw new Error('Missing knob slide')
      transition.currentTime = transition.effect.getTiming().duration / 3
      const middle = knob.getBoundingClientRect().left
      transition.finish()
      const after = knob.getBoundingClientRect().left
      return (middle - before) / (after - before)
    }, selector)
    for (const selector of ['#persistent', '#strength']) {
      const fraction = await slide(selector)
      assert.ok(fraction > 0 && fraction < 1)
    }
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.click('#persistent')
    assert.equal(await page.textContent('#intensity'), 'Persistent')
    await page.click('#persistent')
    assert.equal(await page.textContent('#intensity'), 'Persistent')
    const knob = await page.locator('.effort-rail .knob').boundingBox()
    const infinity = await page.locator('#persistent').boundingBox()
    const glyph = await page.locator('#persistent i').boundingBox()
    assert.equal(glyph.width, 16)
    assert.equal(glyph.x + glyph.width / 2, infinity.x + infinity.width / 2)
    assert.equal(glyph.y + glyph.height / 2, infinity.y + infinity.height / 2)
    assert.equal(await page.evaluate(async () => (await fetch('/icons/infinity.svg')).status), 200)
    assert.ok(Math.abs(knob.x - infinity.x) < 1)
    await page.mouse.click(rail.x + 5, rail.y + rail.height / 2)
    assert.equal(await page.textContent('#intensity'), 'Low')
    await page.click('#persistent')
    await page.press('#strength', 'End')
    await page.click('#permission-warning [value=ask]')
    await page.click('#tuning summary')
    await send(page, 'restrict access')
    const restricted = requests('turn/start').at(-1)
    assert.equal(restricted.effort, 'ultra')
    assert.equal(restricted.approvalsReviewer, 'user')
    assert.equal(restricted.sandboxPolicy.type, 'workspaceWrite')
    await page.click('#tuning summary')
    await page.click('#pick-model')
    await page.click('#models button:has-text("basic")')
    assert.equal(await page.isVisible('#persistent'), false)
    await page.click('#tuning summary')
    await page.click('#permissions summary')
    await page.click('#permissions [data-mode=full]')
    await page.click('#permission-warning [value=confirm]')
    await send(page, 'full access')
    assert.equal(requests('turn/start').at(-1).sandboxPolicy.type, 'dangerFullAccess')
  })
}

test('long user messages expand and collapse while copy and edit keep every line', async t => {
  const thread = conversation(2)
  const message = Array.from({ length: 32 }, (_, i) => 'line ' + i).join('\n')
  thread.turns[1] = turn(1, message)
  const { page } = await host(t, thread)
  const user = page.locator('#messages .message.user').last()
  const toggle = user.locator('.user-toggle')
  await toggle.waitFor()
  assert.equal(await toggle.textContent(), 'Show more')
  assert.equal(await page.locator('.user-toggle').count(), 1)
  const clipped = () => user.locator('.user-content').evaluate(n => n.scrollHeight > n.clientHeight)
  assert.ok(await clipped())
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await clipped(), false)
  await toggle.click()
  assert.ok(await clipped())
  await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text } })
  await user.hover()
  await user.locator('.user-actions button:has(i.copy)').click()
  assert.equal(await page.evaluate(() => window.copied), message)
  await user.locator('.edit-message').click()
  assert.equal(await page.inputValue('.inline-edit textarea'), message)
})

test('menu hover transfers focus and pointer navigation leaves no focus ring', async t => {
  const { page } = await host(t, conversation())
  const menus = page.locator('.window-bar > details.popup')
  await menus.first().locator('summary').click()
  await menus.nth(2).locator('summary').hover()
  assert.equal(await menus.first().evaluate(n => n.open), false)
  assert.equal(await menus.nth(2).evaluate(n => n.open), true)
  await page.keyboard.press('Escape')
  const permissions = page.locator('#permissions summary')
  await permissions.click()
  await page.keyboard.press('Escape')
  assert.equal(await permissions.evaluate(n => getComputedStyle(n).outlineStyle), 'none')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  assert.equal(await permissions.evaluate(n => getComputedStyle(n).outlineStyle), 'solid')
})

test('turn rail follows the pointer and wheel and bookmarks the previewed turn', async t => {
  const { page } = await host(t, conversation(39))
  const marks = page.locator('.turn-tick')
  await marks.nth(30).hover()
  await page.waitForFunction(() => {
    const row = document.querySelector('.turn-tick.active')
    const width = node => parseFloat(getComputedStyle(node.firstElementChild, '::before').width)
    return row && width(row) > width(row.previousElementSibling) && width(row.previousElementSibling) > width(row.previousElementSibling.previousElementSibling)
  })
  const preview = page.locator('.turn-tick.active .turn-preview')
  assert.equal(await preview.locator('strong').textContent(), '检查示例 30')
  await page.mouse.wheel(0, 100)
  await page.waitForFunction(() => document.querySelector('.turn-tick.active strong')?.textContent === '检查示例 31')
  assert.equal(await preview.locator('button').count(), 1)
  await preview.locator('button').click()
  assert.equal(await marks.nth(31).locator('.icon').getAttribute('aria-pressed'), 'true')
  await page.mouse.move(0, 0)
  assert.equal(await page.locator('.turn-tick.active').count(), 0)
})
