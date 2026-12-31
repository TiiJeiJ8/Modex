import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { WebSocketServer } from 'ws'
import { releaseNotes } from '../build/release.mjs'

const loopback = '127.0.0.1'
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
      case 'thread/list': return list(thread && !params.archived ? [metadata] : [])
      case 'thread/loaded/list': return list(thread && !state.unloaded ? [thread.id] : [])
      case 'thread/goal/get': return { goal: null }
      case 'thread/read': return { thread: params.includeTurns ? thread : metadata }
      case 'thread/resume': return {
        thread: params.excludeTurns ? metadata : thread, model: 'demo',
        initialTurnsPage: params.initialTurnsPage && page(params.initialTurnsPage)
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
        if (state.rejectInitialPage && message.params.initialTurnsPage) {
          socket.send(JSON.stringify({ id: message.id, error: { code: -32600, message: 'Cannot include initial page' } }))
          return
        }
        state.unloaded = false
      }
      if (message.method === 'thread/start') await state.createGate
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

async function host(t, thread, sharedCache) {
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
  const rust = process.env.MODEX_TEST_BACKEND === 'rust'
  const executable = rust ? resolve('build/target/release/modex.exe') : process.execPath
  const args = rust ? ['--console'] : [resolve('tests/reference/host.mjs')]
  const launch = () => spawn(executable, [...args, '--lan', loopback, '--port', String(port),
    '--shared-only', '--shared-port', String(shared)], { env, cwd, windowsHide: true })
  let child = launch()
  let exited = once(child, 'exit')
  const errors = []
  const context = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce' })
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
  async function newDevice() {
    const nextCode = pairingCode(child)
    child.stdin.write('p\n')
    code = await nextCode
    const device = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce' })
    device.setDefaultTimeout(8000)
    device.on('page', page => page.on('pageerror', error => errors.push(error.message)))
    t.after(() => device.close())
    return open(true, device)
  }
  async function restart() {
    child.stdin.end('q\n')
    await exited
    child = launch()
    exited = once(child, 'exit')
    code = await pairingCode(child)
  }
  return { page, state, open, newDevice, restart, requests, cwd, uploads, port, shared, exited }
}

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
  assert.equal(await page.locator('#font-family [value=codex], #code-font-family [value=codex]').count(), 0)
  await page.evaluate(() => window.modexAppearance.update({ accent: '#3b82f6', weight: 550 }))
  assert.deepEqual(await readAfterReload(), { accent: '#3b82f6', weight: 550, fontSize: 16 })
})

test('the updater renders grouped notes in the selected language and treats HTML as text', async t => {
  const { page } = await host(t, conversation())
  const notes = releaseNotes(await readFile('docs/releases/v0.1.1.md', 'utf8'))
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
      const state = { current: '0.1.0', available: '0.1.1', status: 'available', notes,
        preferences: { autoCheck: true, autoInstall: false, hours: 6 } }
      updates.render(state)
      window.addEventListener('test-release-text', () => updates.render({ ...state, notes: { en: '<img src=x>' } }))
    })
  }, notes)
  const notice = page.locator('#update-notice')
  assert.equal(await notice.isVisible(), true)
  assert.equal(await notice.locator('#view-update').textContent(), 'Modex 0.1.1 · 查看更新')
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

test('the authenticated Host WebSocket implements protocol V1 request and reply envelopes', async t => {
  const { page } = await host(t, conversation(1))
  const health = await page.evaluate(async () => {
    const response = await fetch('/health')
    return { status: response.status, body: await response.json() }
  })
  assert.deepEqual(health, { status: 200, body: { status: 'online' } })

  const requests = hostProtocol.requests.filter(({ id }) => ['fixture-list-001', 'fixture-network-006'].includes(id))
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

  assert.deepEqual(observed.replies.map(packet => packet.id), requests.map(request => request.id))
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
  const backend = process.env.MODEX_TEST_BACKEND === 'rust' ? 'rust' : 'reference'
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

test('first send uses the launch directory, then honors an explicit standalone preference', async t => {
  const { page, requests, cwd } = await host(t)
  assert.equal(await page.inputValue('#project'), cwd)
  await send(page, 'first message')
  assert.equal(requests('thread/start')[0].cwd, cwd)
  await page.click('#new')
  await page.locator('#no-project').evaluate(button => button.click())
  const standalone = await page.inputValue('#project')
  assert.notEqual(standalone, cwd)
  await page.reload()
  await page.waitForSelector('#project option', { state: 'attached' })
  assert.equal(await page.inputValue('#project'), standalone)
  await send(page, 'standalone message')
  assert.equal(requests('thread/start')[1].cwd, standalone)
})

test('tool summaries only brighten finished labels on hover, with no pressed background', async t => {
  const thread = conversation(2)
  const command = { type: 'commandExecution', command: 'node --check example.js', status: 'completed' }
  thread.turns[0].items.splice(1, 0, { ...command, id: 'first' }, { ...command, id: 'second' })
  const active = thread.turns[1]
  thread.status = { type: 'active' }
  active.status = 'inProgress'
  delete active.completedAt
  active.items.splice(1, 1, { ...command, id: 'done' }, { ...command, id: 'current', status: 'inProgress' })
  const { page } = await host(t, thread)

  async function check(selector, running) {
    const summary = page.locator(selector)
    const styles = () => summary.evaluate(node => ({
      background: getComputedStyle(node).backgroundColor,
      color: getComputedStyle(node.querySelector('span')).color
    }))
    await page.mouse.move(0, 0)
    const idle = await styles()
    assert.equal(idle.background, 'rgba(0, 0, 0, 0)')
    // Keep the label clear of the scroll boundary when focus moves to the summary.
    await summary.evaluate(node => node.scrollIntoView({ block: 'center' }))
    await summary.locator('span').first().hover()
    const hovered = await styles()
    assert.equal(hovered.color === idle.color, running, selector)
    assert.equal(hovered.background, idle.background)
    await page.mouse.down()
    try {
      assert.equal(await summary.evaluate(node => node.matches(':hover:active')), true, selector)
      assert.deepEqual(await styles(), hovered, selector)
    } finally {
      await page.mouse.up()
    }
    await page.mouse.move(0, 0)
    assert.deepEqual(await styles(), idle)
  }
  await page.click('[data-turn=turn0] .work-log')
  await check('[data-turn=turn0] .activity > summary', false)
  await check('[data-item=first] > summary', false)
  await check('[data-turn=turn1] .activity[data-first=current] > summary', true)
  await page.click('[data-turn=turn1] .work-log')
  await page.click('[data-turn=turn1] .activity[data-first=done] > summary')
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
    const rust = process.env.MODEX_TEST_BACKEND === 'rust'
    const executable = rust ? resolve('build/target/release/modex.exe') : process.execPath
    const args = rust ? [] : [resolve('src/service.mjs')]
    const command = spawn(executable, [...args, ...flags,
      '--port', String(port), '--shared-port', String(shared)], { windowsHide: true })
    const [code] = await once(command, 'exit')
    assert.equal(code, 0)
    assert.deepEqual(await Promise.race([exited, delay(3000, null, { ref: false })]), [0, null])
  }
})

if (process.env.MODEX_TEST_BACKEND === 'rust') {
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
    await page.click('#persistent')
    assert.equal(await page.textContent('#intensity'), 'Persistent')
    await page.click('#persistent')
    assert.equal(await page.inputValue('#strength'), '0')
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
