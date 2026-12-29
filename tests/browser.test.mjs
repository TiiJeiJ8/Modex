import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { WebSocketServer } from 'ws'

const loopback = '127.0.0.1'
const now = Math.floor(Date.now() / 1000)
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
  const state = { calls: [], disconnectOnRevert: false, active: false }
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
      case 'model/list': return list([{ model: 'demo', displayName: 'Demo', isDefault: true,
        defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }])
      case 'config/read': return { config: { model_provider: 'fixture', model: 'demo', model_reasoning_effort: 'medium' } }
      case 'thread/list': return list(thread && !params.archived ? [metadata] : [])
      case 'thread/loaded/list': return list(thread ? [thread.id] : [])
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
      if (message.method === 'thread/start') await state.createGate
      const result = reply(message.method, message.params)
      if (message.method === 'thread/revert' && state.disconnectOnRevert) socket.terminate()
      else socket.send(JSON.stringify({ id: message.id, result }))
    })
  })
  state.emit = (method, params) => {
    for (const socket of server.clients) socket.send(JSON.stringify({ method, params: { threadId: thread.id, ...params } }))
  }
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
  const child = spawn(process.execPath, [resolve('src/host.mjs'), '--lan', loopback, '--port', String(port),
    '--shared-only', '--shared-port', String(shared)], { env, cwd, windowsHide: true })
  const exited = once(child, 'exit')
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
  const code = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Host startup timed out')), 10000)
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      const match = line.match(/^配对码 (\d{8})/)
      if (match) {
        clearTimeout(timeout)
        resolve(match[1])
      }
    })
  })
  async function open(pair = false) {
    const page = await context.newPage()
    await page.goto('http://' + loopback + ':' + port + '/' + (thread ? '#thread=' + thread.id : ''))
    if (pair) {
      await page.fill('#code', code)
      await page.click('#pair-form button')
    }
    await page.waitForSelector('#connection[data-status=online]', { state: 'attached' })
    await page.waitForSelector(thread ? '#messages section' : '#project option', { state: 'attached' })
    return page
  }
  const page = await open(true)
  const requests = method => state.calls.filter(call => call.method === method).map(call => call.params)
  const uploads = join(cache, 'modex-uploads', 'host-' + port + '-' + shared + '-shared')
  return { page, state, open, requests, cwd, uploads, port, shared, exited }
}

async function send(page, text) {
  await page.fill('#draft', text)
  await page.click('#send')
  // The composer clears optimistically, then unlocks once the send is acknowledged.
  await page.waitForFunction(() => {
    const draft = document.querySelector('#draft')
    return !draft.value && !draft.readOnly
  })
}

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
    await summary.hover()
    const hovered = await styles()
    assert.equal(hovered.color === idle.color, running, selector)
    assert.equal(hovered.background, idle.background)
    await page.mouse.down()
    assert.deepEqual(await styles(), hovered)
    await page.mouse.up()
    await page.mouse.move(0, 0)
    assert.deepEqual(await styles(), idle)
  }
  await check('[data-turn=turn0] .activity > summary', false)
  await check('[data-item=first] > summary', false)
  await check('[data-turn=turn1] .activity > summary', true)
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
    const command = spawn(process.execPath, [resolve('src/service.mjs'), ...flags,
      '--port', String(port), '--shared-port', String(shared)], { windowsHide: true })
    const [code] = await once(command, 'exit')
    assert.equal(code, 0)
    assert.deepEqual(await Promise.race([exited, delay(3000, null, { ref: false })]), [0, null])
  }
})
