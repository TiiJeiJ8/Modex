import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { WebSocketServer } from 'ws'

const executable = process.env.MODEX_TEST_DESKTOP_EXE
const run = promisify(execFile)

async function port() {
  for (let attempt = 1; ; attempt++) {
    const value = randomInt(49152, 65536)
    const server = createServer().listen(value, '127.0.0.1')
    try {
      await once(server, 'listening')
    } catch (error) {
      if (attempt >= 10 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
      continue
    }
    await new Promise(resolve => server.close(resolve))
    return value
  }
}

async function eventually(action, timeout = 15000) {
  const deadline = Date.now() + timeout
  let failure
  while (Date.now() < deadline) {
    try { return await action() } catch (error) { failure = error }
    await delay(100)
  }
  throw failure
}

test('the isolated Windows WebView2 panel handles settings, window controls and tray recovery', {
  skip: process.platform !== 'win32' || !executable,
  timeout: 90000
}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'modex-desktop-'))
  await mkdir(join(cwd, 'config'))
  await writeFile(join(cwd, 'config', 'updates.json'), JSON.stringify({ autoCheck: false, autoInstall: false, hours: 24 }))
  const service = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(service, 'listening')
  service.on('connection', socket => socket.on('message', raw => {
    const message = JSON.parse(raw)
    if (message.id == null) return
    let result = { data: [], nextCursor: null }
    if (message.method === 'initialize') result = { codexHome: cwd, userAgent: 'desktop-fixture' }
    if (message.method === 'config/read') result = { config: { model_provider: 'fixture', model: 'demo' }, layers: [] }
    socket.send(JSON.stringify({ id: message.id, result }))
  }))
  const webPort = await port()
  const env = { ...process.env, MODEX_CONFIG_DIR: join(cwd, 'config'),
    LOCALAPPDATA: cwd, APPDATA: cwd, USERPROFILE: cwd, CODEX_HOME: cwd, TEMP: cwd, TMP: cwd,
    PSModuleAnalysisCachePath: join(cwd, 'ModuleAnalysisCache'),
    MODEX_WEBVIEW_TRACE: '1',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--force-renderer-accessibility' }
  for (const key of ['MODEX_PANEL', 'MODEX_LAUNCHER', 'MODEX_LAUNCHER_PID', 'MODEX_UPDATE_READY']) delete env[key]
  const args = ['--lan', '127.0.0.1', '--port', String(webPort), '--shared-only', '--shared-port', String(service.address().port)]
  const child = spawn(resolve(executable), args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  await mkdir('build/target', { recursive: true })
  await writeFile('build/target/desktop-runtime.json', JSON.stringify({ pid: child.pid, cwd, webPort }))
  let diagnostics = ''
  child.stdout.on('data', chunk => { diagnostics += chunk })
  child.stderr.on('data', chunk => { diagnostics += chunk })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null) {
      const stop = spawn(resolve(executable), ['--exit', '--port', String(webPort), '--shared-port', String(service.address().port)],
        { cwd, env, windowsHide: true, stdio: 'ignore' })
      await Promise.race([once(stop, 'exit'), delay(4000)])
      if (stop.exitCode === null) stop.kill()
    }
    await Promise.race([exited, delay(5000)])
    if (child.exitCode === null) child.kill()
    await exited
    for (const socket of service.clients) socket.terminate()
    await new Promise(resolve => service.close(resolve))
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  const processes = await eventually(async () => {
    assert.equal(child.exitCode, null, 'desktop process exited: ' + diagnostics)
    const result = await run('powershell.exe', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "msedgewebview2.exe" -and $_.CommandLine -and $_.CommandLine.Contains($env:MODEX_DESKTOP_WORKSPACE) } | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; isolated=$_.CommandLine.Contains($env:MODEX_DESKTOP_WORKSPACE); version=$_.ExecutablePath.Split([char]92)[-2] } } | ConvertTo-Json -Compress'],
    { windowsHide: true, env: { ...env, MODEX_DESKTOP_WORKSPACE: cwd } })
    assert.ok(result.stdout.trim())
    return result
  })
  let checks
  try {
    const result = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', resolve('tests/desktop-panel.ps1'), '-TestProcess', String(child.pid),
      '-Workspace', cwd, '-Executable', resolve(executable), '-WebPort', String(webPort),
      '-SharedPort', String(service.address().port)], { windowsHide: true, cwd, env, timeout: 70000 })
    checks = JSON.parse(result.stdout)
  } catch (error) {
    const tree = await readFile(join(cwd, 'desktop-tree.json'), 'utf8').catch(() => '')
    await writeFile('build/target/desktop-failure.json', tree)
    throw error
  }
  const trace = (await readFile(join(cwd, 'Modex', 'webview-lifecycle.jsonl'), 'utf8'))
    .trim().split('\n').map(JSON.parse)
  assert.ok(trace.some(event => event.operation === 'callback' && event.success))
  assert.ok(trace.some(event => event.operation === 'resume' && event.success))
  const webviews = JSON.parse(processes.stdout)
  assert.ok([webviews].flat().length > 0)
  await mkdir('build/target', { recursive: true })
  await writeFile('build/target/desktop-validation.json', JSON.stringify({
    observedAt: new Date().toISOString(), executable: resolve(executable), engine: [webviews].flat()[0].version,
    isolatedProfile: true, webviews, trace, checks
  }, null, 2))
  assert.equal((await exited)[0], 0)
})
