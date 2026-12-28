import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomInt, randomUUID, X509Certificate } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { isIP } from 'node:net'
import { hostname as computerName, homedir } from 'node:os'
import { join } from 'node:path'
import { getResponder } from '@homebridge/ciao'
import { activateHost, attachShared, commands, ensureShared } from './control.mjs'
import { accessAddresses, dataDirectory, isLocal, network } from './network.mjs'
import { parseArgs } from 'node:util'
import { WebSocket, WebSocketServer } from 'ws'
import pkg from '../package.json' with { type: 'json' }
import { DisplayError } from './rpc.mjs'
import { Session } from './sessions.mjs'
import { serveResource } from './resources.mjs'
import { uploadCache, withUploads } from './uploads.mjs'
import { monitor, inbox, subscribe, pushKeys, restorePushKeys } from './notifications.mjs'
import { createUpdater } from './updates.mjs'

const { values } = parseArgs({ options: {
  lan: { type: 'string' }, port: { type: 'string', default: '4521' },
  cert: { type: 'string' }, key: { type: 'string' }, hostname: { type: 'string' },
  project: { type: 'string', multiple: true },
  ui: { type: 'boolean' }, console: { type: 'boolean' }, 'auto-shared': { type: 'boolean' },
  'shared-port': { type: 'string', default: '4522' }, 'shared-only': { type: 'boolean' }
} })
// Consume the one-shot path before launching any services or desktop processes.
let updateSignal = process.env.MODEX_UPDATE_READY
delete process.env.MODEX_UPDATE_READY
function confirmLaunch() {
  if (!updateSignal) return
  writeFileSync(updateSignal, 'ready', { flag: 'wx', mode: 0o600 })
  updateSignal = undefined
}

const settings = await network(values.lan)
let address = settings.requested
for (const port of [values.port, values['shared-port']]) {
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('端口应为 1 至 65535。')
}
if (await activateHost(values.port)) {
  confirmLaunch()
  console.log('Modex 已在运行，已通知现有实例。')
  process.exit(0)
}
const projects = []
for (const path of values.project ?? []) {
  const project = await realpath(path)
  if (!(await stat(project)).isDirectory()) throw new Error('--project 需要目录路径。')
  projects.push(project)
}
const sources = [{ name: 'shared', address: 'ws://127.0.0.1:' + Number(values['shared-port']) }]
if (!values['shared-only']) sources.push({ name: 'cli' })
let uploads = uploadCache(values.port, values['shared-port'], values['shared-only'])

async function hostIdentity() {
  const path = join(dataDirectory, 'host-id')
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
  if (!existsSync(path)) {
    try {
      await writeFile(path, randomBytes(12).toString('hex'), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  const id = (await readFile(path, 'utf8')).trim()
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('Modex 设备编号无效。')
  return id
}

const hostId = isLocal(address) ? undefined : await hostIdentity()
const discoveryHostname = hostId && 'modex-' + hostId + '.local'

async function credentials(ips) {
  if (values.cert || values.key) {
    if (!values.cert || !values.key) throw new Error('请同时指定 --cert 和 --key。')
    return { cert: await readFile(values.cert), key: await readFile(values.key) }
  }
  if (isLocal(address)) return
  const names = [...ips, discoveryHostname]
  if (process.env.MODEX_LAUNCHER) {
    const output = execFileSync(process.env.MODEX_LAUNCHER, ['--certificate', ...names], {
      encoding: 'utf8', windowsHide: true
    })
    return JSON.parse(output)
  }
  return opensslCredentials(names)
}

function openssl(...args) {
  execFileSync('openssl', args, { windowsHide: true, stdio: 'ignore' })
}

async function opensslCredentials(names) {
  const base = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Modex', 'certificates')
  const root = join(base, 'root')
  await mkdir(base, { recursive: true, mode: 0o700 })
  const temp = await mkdtemp(join(base, '.issue-'))
  try {
    const config = join(temp, 'request.conf')
    await writeFile(config, '[req]\ndistinguished_name = dn\n[dn]\n')
    if (!existsSync(root)) {
      const staging = join(temp, 'root')
      await mkdir(staging, { mode: 0o700 })
      openssl('req', '-config', config, '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-sha256',
        '-subj', '/CN=Modex Local CA', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
        '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
        '-keyout', join(staging, 'root-ca-key.pem'), '-out', join(staging, 'root-ca.pem'))
      // Concurrent launches publish one complete root directory and reuse the winner.
      try {
        await rename(staging, root)
      } catch (error) {
        if (!(await stat(root)).isDirectory()) throw error
      }
    }
    const caPath = join(root, 'root-ca.pem')
    const keyPath = join(temp, 'leaf.key')
    const request = join(temp, 'leaf.csr')
    const extensions = join(temp, 'leaf.conf')
    const leaf = join(temp, 'leaf.pem')
    await writeFile(extensions, [
      'basicConstraints = critical,CA:FALSE',
      'keyUsage = critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage = serverAuth',
      'subjectAltName = ' + names.map(name => (isIP(name) ? 'IP:' : 'DNS:') + name).join(',')
    ].join('\n'))
    openssl('req', '-config', config, '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=Modex',
      '-keyout', keyPath, '-out', request)
    openssl('x509', '-req', '-in', request, '-CA', caPath, '-CAkey', join(root, 'root-ca-key.pem'),
      '-set_serial', '0x' + randomBytes(16).toString('hex'), '-days', '365', '-sha256',
      '-extfile', extensions, '-out', leaf)
    const ca = await readFile(caPath, 'utf8')
    const cert = await readFile(leaf, 'utf8') + '\n' + ca
    return { key: await readFile(keyPath), cert, ca }
  } catch {
    throw new Error('签发局域网证书失败，请检查 OpenSSL 和本地 CA 文件，或提供 --cert 和 --key。')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

let tls
let caFingerprint
try {
  tls = await credentials(accessAddresses(address))
  if (tls?.ca) {
    const ca = new X509Certificate(tls.ca)
    const leaf = new X509Certificate(tls.cert)
    if (!ca.ca || Date.now() >= ca.validToDate.getTime() || !leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) {
      throw new Error('本地 CA 已过期或与签发的证书不匹配，请检查证书目录。')
    }
    caFingerprint = ca.fingerprint256
  }
} catch (error) {
  if (address !== '0.0.0.0' || values.cert || values.key) throw error
  tls = undefined
  address = '127.0.0.1'
  console.warn(error.message, '已回退到 127.0.0.1。')
}
const stableDiscovery = Boolean(tls && discoveryHostname && new X509Certificate(tls.cert).checkHost(discoveryHostname, { subject: 'never' }))
const hostname = values.hostname?.toLowerCase()
if (hostname !== undefined) {
  const valid = hostname.length <= 253 && hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  if (!valid || !/[a-z]/.test(hostname.split('.').at(-1)) || hostname === 'localhost') {
    throw new Error('--hostname 需要局域网 DNS 名称，例如 modex.example.com。')
  }
  if (!values.cert || !new X509Certificate(tls.cert).checkHost(hostname, { subject: 'never' })) {
    throw new Error('请使用 --cert 和 --key 提供覆盖 --hostname 的证书和私钥。')
  }
}
const server = tls ? https(tls, handle) : http(handle)
const origins = new Map()
const lanAddresses = new Set()
let localOrigin
let responder
const localServer = tls ? http(handle) : server

function requestOrigin(request) {
  const url = localOrigin?.host === request.headers.host ? localOrigin : origins.get(request.headers.host)
  if (!url) return
  const ip = request.socket.localAddress
  const namedLanHost = url.hostname === hostname || stableDiscovery && url.hostname === discoveryHostname
  if (namedLanHost ? !lanAddresses.has(ip) : url.hostname !== ip) return
  if (url.protocol !== (request.socket.encrypted ? 'https:' : 'http:')) return
  if (Number(url.port || (request.socket.encrypted ? 443 : 80)) !== request.socket.localPort) return
  return url
}
const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 })
const devices = new Map()
const tasks = monitor(sources, projects, devices, broadcast, persistDevices)
const lifetime = 12 * 60 * 60
// A cookie is a bearer credential. Only its digest is needed to restore LAN access.
const deviceFile = join(dataDirectory, 'devices-' + Number(values.port) + '.json')
const tokenKey = token => createHash('sha256').update(token).digest('hex')
let deviceWrites = Promise.resolve()
let pairing
let launch

function newDevice(id, name, expires, panel = false) {
  return { id, name, expires, panel, operations: new Map(), uploads: new Map(), alerts: [] }
}

function persistDevices() {
  const operation = deviceWrites.then(async () => {
    const guests = []
    for (const [key, device] of devices) {
      if (device.persistent && device.expires > Date.now()) {
        const { id, name, expires, subscription } = device
        guests.push({ key, id, name, expires, subscription })
      }
    }
    const temp = deviceFile + '.' + randomUUID()
    try {
      const push = guests.some(guest => guest.subscription) ? pushKeys() : undefined
      await writeFile(temp, JSON.stringify({ hostId, guests, push }), { flag: 'wx', mode: 0o600 })
      await rename(temp, deviceFile)
    } finally {
      await rm(temp, { force: true }).catch(() => {})
    }
  })
  deviceWrites = operation.catch(error => console.warn('无法保存设备授权。', error.code))
  return operation
}

async function restoreDevices() {
  if (!stableDiscovery || isLocal(address)) return
  try {
    const saved = JSON.parse(await readFile(deviceFile, 'utf8'))
    if (saved?.hostId !== hostId || !Array.isArray(saved.guests)) return
    const hasKeys = restorePushKeys(saved.push)
    let invalid = false
    const now = Date.now()
    for (const guest of saved.guests) {
      if (!guest || !/^[a-f0-9]{64}$/.test(guest.key) || !/^[a-f0-9]{24}$/.test(guest.id) ||
          typeof guest.name !== 'string' || !Number.isSafeInteger(guest.expires) ||
          guest.expires <= now || guest.expires > now + lifetime * 1000) continue
      const device = newDevice(guest.id, guest.name, guest.expires)
      device.persistent = true
      if (guest.subscription) {
        try {
          if (hasKeys) subscribe(device, guest.subscription)
          else invalid = true
        } catch { invalid = true }
      }
      devices.set(guest.key, device)
    }
    if (invalid || devices.size !== saved.guests.length) await persistDevices()
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('无法恢复设备授权。', error.code)
  }
}

const panel = process.env.MODEX_PANEL === '1'
let sharedReady = false
let updater
function publishUpdates(state) {
  for (const [token, device] of devices) if (device.panel) broadcast(token, { event: 'updates', state })
}
function updatePanel(message) {
  if (!panel) return
  const urls = [...origins.values()].map(url => url.origin)
  const fingerprint = tls && new X509Certificate(tls.cert).fingerprint256
  const active = pairing?.tries > 0 && pairing.until > Date.now()
  const guests = [...devices.values()].filter(device => !device.panel)
    .map(({ id, name, expires }) => ({ id, name, expires }))
  const data = { event: 'host', urls, port: Number(values.port), sharedReady, fingerprint,
    localUrl: localOrigin.origin, adapters: settings.info().adapters,
    caFingerprint, discoveryHostname: stableDiscovery ? discoveryHostname : undefined,
    code: active ? pairing.code : '', until: active ? pairing.until : 0,
    ticket: active ? pairing.ticket : '', computer: computerName(), guests, devices: guests.length, message }
  for (const [token, device] of devices) if (device.panel) broadcast(token, data)
}

function revokeGuests() {
  for (const [token, device] of devices) if (!device.panel) disconnectDevice(token)
  launch = undefined
  issueCode()
  if (stableDiscovery && !isLocal(address)) return persistDevices()
}

// Keep the embedded window and local browser on a loopback-only origin, separate from LAN TLS.
async function startLocal() {
  if (localServer === server) return origins.values().next().value
  const preferred = Number(values.port) + 2
  const listen = port => new Promise((resolve, reject) => {
    localServer.once('error', reject)
    localServer.listen(port, '127.0.0.1', () => {
      localServer.off('error', reject)
      resolve()
    })
  })
  try {
    await listen(preferred > 65535 || preferred === Number(values['shared-port']) ? 0 : preferred)
  } catch (error) {
    if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
    await listen(0)
  }
  return new URL('http://127.0.0.1:' + localServer.address().port)
}

function openInterface(target = '/') {
  const url = new URL(localOrigin)
  launch = { path: '/open/' + randomBytes(24).toString('hex'), target, until: Date.now() + 60000 }
  url.pathname = launch.path
  if (panel) return console.log('MODEX ' + url.href)
  const app = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url.href], {
    windowsHide: true, detached: true, stdio: 'ignore'
  })
  app.on('error', () => {
    const error = '请手动打开本机地址并输入配对码。'
    console.warn(error)
    updatePanel(error)
  })
  app.unref()
}

function issueCode() {
  const code = String(randomInt(100000000)).padStart(8, '0')
  pairing = { code, ticket: randomBytes(24).toString('base64url'), tries: 5, until: Date.now() + 300000 }
  updatePanel()
  if (!panel) console.log('配对码 ' + code + '  ·  5 分钟内有效，使用一次后失效')
}

function broadcast(token, packet) {
  for (const client of sockets.clients) {
    if (client.token === token) client.publish(packet)
  }
}

function disconnectDevice(token) {
  devices.delete(token)
  for (const client of sockets.clients) {
    if (client.token === token) {
      client.session.close()
      client.close(4401)
    }
  }
}

function revoke(token) {
  const device = devices.get(token)
  if (!device) return
  disconnectDevice(token)
  updatePanel()
  if (device.persistent) return persistDevices()
}

function cookieName(request) {
  return request.socket.encrypted ? 'modex' : 'modexLocal' + request.socket.localPort
}

function tokenOf(request) {
  const prefix = cookieName(request) + '='
  const cookieValue = request.headers.cookie?.split(/;\s*/).find(part => part.startsWith(prefix))?.slice(prefix.length)
  if (!cookieValue) return
  const token = tokenKey(cookieValue)
  const device = devices.get(token)
  if (device?.persistent && requestOrigin(request)?.hostname !== discoveryHostname) return
  if (device?.panel && (!isLocal(request.socket.remoteAddress) || request.headers.host !== localOrigin.host)) return
  if (device && device.expires > Date.now()) return token
  if (device) revoke(token)
}

function cookie(request, token, age) {
  const lifetime = age == null ? '' : '; Max-Age=' + age
  return cookieName(request) + '=' + token + '; Path=/' + lifetime + '; HttpOnly; SameSite=Strict' + (request.socket.encrypted ? '; Secure' : '')
}

async function pair(request, response) {
  let input = ''
  for await (const chunk of request) {
    input += chunk
    if (input.length > 32) return response.writeHead(400).end()
  }
  if (!pairing || Date.now() >= pairing.until || pairing.tries <= 0) return response.writeHead(410).end()
  if (pairing.code !== input && pairing.ticket !== input) {
    if (--pairing.tries === 0) console.log('尝试次数已用完，输入 p 并回车生成新码。')
    if (!pairing.tries) updatePanel()
    return response.writeHead(403).end()
  }
  pairing = undefined
  if (panel) issueCode()
  return authorize(request, response)
}

function deviceName(agent = '') {
  const platform = ['iPhone', 'iPad', 'Android', 'Windows', 'Macintosh', 'Linux'].find(name => agent.includes(name))
  const browser = agent.match(/(Edg|Firefox|CriOS|Chrome|Safari)\//)?.[1]
  const names = { Edg: 'Edge', CriOS: 'Chrome', Macintosh: 'macOS' }
  return [platform, browser].filter(Boolean).map(name => names[name] || name).join(' · ') || '浏览器'
}

async function authorize(request, response, redirect) {
  const owner = Boolean(panel && redirect)
  const token = randomBytes(32).toString('base64url')
  const key = tokenKey(token)
  const device = newDevice(randomBytes(12).toString('hex'), deviceName(request.headers['user-agent']),
    owner ? Infinity : Date.now() + lifetime * 1000, owner)
  device.persistent = !owner && stableDiscovery && requestOrigin(request)?.hostname === discoveryHostname
  devices.set(key, device)
  if (device.persistent) {
    try {
      await persistDevices()
    } catch {
      devices.delete(key)
      return response.writeHead(500).end()
    }
    if (!devices.has(key)) return response.writeHead(401).end()
  }
  tasks.check().catch(() => {})
  console.log('设备已配对。当前授权设备数 ' + devices.size)
  updatePanel()
  response.setHeader('Set-Cookie', cookie(request, token, owner ? undefined : lifetime))
  if (redirect) return response.writeHead(303, { Location: redirect }).end()
  response.writeHead(204).end()
}

const assets = new Map([
  ['/modex.svg', ['../web/modex.svg', 'image/svg+xml']],
  ['/', ['../web/index.html', 'text/html; charset=utf-8']],
  ['/inspector.js', ['../web/inspector.js', 'text/javascript; charset=utf-8']],
  ['/terminal.js', ['../web/terminal.js', 'text/javascript; charset=utf-8']],
  ['/composer.js', ['../web/composer.js', 'text/javascript; charset=utf-8']],
  ['/activity.js', ['../web/activity.js', 'text/javascript; charset=utf-8']],
  ['/welcome.js', ['../web/welcome.js', 'text/javascript; charset=utf-8']],
  ['/workspace.js', ['../web/workspace.js', 'text/javascript; charset=utf-8']],
  ['/review.js', ['../web/review.js', 'text/javascript; charset=utf-8']],
  ['/workspace.css', ['../web/workspace.css', 'text/css; charset=utf-8']],
  ['/markup.js', ['../web/markup.js', 'text/javascript; charset=utf-8']],
  ['/transcript.js', ['../web/transcript.js', 'text/javascript; charset=utf-8']],
  ['/progress.js', ['../web/progress.js', 'text/javascript; charset=utf-8']],
  ['/preferences.js', ['../web/preferences.js', 'text/javascript; charset=utf-8']],
  ['/drafts.js', ['../web/drafts.js', 'text/javascript; charset=utf-8']],
  ['/annotations.js', ['../web/annotations.js', 'text/javascript; charset=utf-8']],
  ['/prompt.js', ['../web/prompt.js', 'text/javascript; charset=utf-8']],
  ['/storage.js', ['../web/storage.js', 'text/javascript; charset=utf-8']],
  ['/sw.js', ['../web/sw.js', 'text/javascript; charset=utf-8']],
  ['/app.webmanifest', ['../web/app.webmanifest', 'application/manifest+json']],
  ['/app.js', ['../web/app.js', 'text/javascript; charset=utf-8']],
  ['/palette.css', ['../web/palette.css', 'text/css; charset=utf-8']],
  ['/i18n.js', ['../web/i18n.js', 'text/javascript; charset=utf-8']],
  ['/en.js', ['../web/en.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['../web/style.css', 'text/css; charset=utf-8']],
  ['/appearance.js', ['../web/appearance.js', 'text/javascript']],
  ['/updater.js', ['../web/updater.js', 'text/javascript']],
  ['/panel.js', ['../web/panel.js', 'text/javascript']],
  ['/interface.css', ['../web/interface.css', 'text/css']],
  ['/sidebar.js', ['../web/sidebar.js', 'text/javascript']],
  ['/snippets.js', ['../web/snippets.js', 'text/javascript']],
  ['/diagram.html', ['../web/diagram.html', 'text/html; charset=utf-8']],
  ['/diagram.js', ['../web/diagram.js', 'text/javascript']],
  ['/vendor/highlight.js', ['../node_modules/@highlightjs/cdn-assets/es/highlight.min.js', 'text/javascript']],
  ['/vendor/powershell.js', ['../node_modules/@highlightjs/cdn-assets/es/languages/powershell.min.js', 'text/javascript']],
  ['/vendor/mermaid.js', ['../node_modules/mermaid/dist/mermaid.min.js', 'text/javascript']],
  ['/vendor/qr.js', ['../node_modules/qrcode-generator/dist/qrcode.mjs', 'text/javascript']],
  ['/vendor/qr-scanner.js', ['../node_modules/qr-scanner/qr-scanner.min.js', 'text/javascript']],
  ['/vendor/qr-scanner-worker.min.js', ['../node_modules/qr-scanner/qr-scanner-worker.min.js', 'text/javascript']],
  ['/font/wenkai.css', ['../node_modules/lxgw-wenkai-screen-webfont/lxgwwenkaigbscreen.css', 'text/css']]
])

async function handle(request, response) {
  const origin = requestOrigin(request)
  if (!origin) return response.writeHead(403).end()
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'no-referrer')
  const policy = request.url === '/diagram.html'
    ? "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox allow-scripts"
    : "default-src 'self'; worker-src 'self' blob:; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'; connect-src 'self' " + (request.socket.encrypted ? 'wss://' : 'ws://') + origin.host
  response.setHeader('Content-Security-Policy', policy)
  if (request.method === 'GET' && request.url === launch?.path && Date.now() < launch.until &&
      origin === localOrigin && isLocal(request.socket.remoteAddress)) {
    const location = launch.target
    launch = undefined
    if (!panel && tokenOf(request)) return response.writeHead(303, { Location: location }).end()
    return authorize(request, response, location)
  }
  try {
    if (request.method === 'POST') {
      if (request.headers.origin !== origin.origin) return response.writeHead(403).end()
      if (request.url === '/pair') return await pair(request, response)
      if (request.url === '/upload') {
        const token = tokenOf(request)
        const device = devices.get(token)
        if (!device) return response.writeHead(401).end()
        await uploads.upload(request, response, device)
        if (response.statusCode === 201) broadcast(token, { event: 'uploads', ids: [...device.uploads.keys()] })
        return
      }
      if (request.url === '/logout') {
        try { await revoke(tokenOf(request)) }
        catch { return response.writeHead(500).end() }
        return response.writeHead(204, { 'Set-Cookie': cookie(request, '', 0) }).end()
      }
    }
    if (request.url.startsWith('/upload/') && ['GET', 'HEAD'].includes(request.method)) {
      const device = devices.get(tokenOf(request))
      if (!device) return response.writeHead(401).end()
      const file = device.uploads.get(request.url.slice(8))
      if (!file) return response.writeHead(404).end()
      return await serveResource(request, response, file)
    }
    if (request.url.startsWith('/resource/') && ['GET', 'HEAD'].includes(request.method)) {
      const token = tokenOf(request)
      if (!token) return response.writeHead(401).end()
      for (const client of sockets.clients) {
        if (client.token !== token || client.readyState !== WebSocket.OPEN) continue
        const resource = client.session.current?.resources.files.get(request.url)
        if (resource) return await serveResource(request, response, resource)
      }
      return response.writeHead(404).end()
    }
    if (request.url === '/ca.crt' && request.method === 'GET') {
      if (!tls?.ca || !devices.has(tokenOf(request))) return response.writeHead(401).end()
      return response.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="modex-local-ca.crt"'
      }).end(tls.ca)
    }
    if (request.url === '/ca.mobileconfig' && request.method === 'GET') {
      if (!tls?.ca || !devices.has(tokenOf(request))) return response.writeHead(401).end()
      const uuid = randomUUID()
      const certificate = new X509Certificate(tls.ca).raw.toString('base64')
      const profile = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>PayloadContent</key><array><dict>
<key>PayloadCertificateFileName</key><string>modex-local-ca.cer</string>
<key>PayloadContent</key><data>${certificate}</data>
<key>PayloadDisplayName</key><string>Modex Local CA</string>
<key>PayloadIdentifier</key><string>app.modex.localca.${caFingerprint.replaceAll(':', '')}</string>
<key>PayloadType</key><string>com.apple.security.root</string>
<key>PayloadUUID</key><string>${uuid}</string>
<key>PayloadVersion</key><integer>1</integer>
</dict></array>
<key>PayloadDescription</key><string>Trust Modex local HTTPS certificates.</string>
<key>PayloadDisplayName</key><string>Modex Local CA</string>
<key>PayloadIdentifier</key><string>app.modex.profile.${caFingerprint.replaceAll(':', '')}</string>
<key>PayloadOrganization</key><string>Modex</string>
<key>PayloadRemovalDisallowed</key><false/>
<key>PayloadType</key><string>Configuration</string>
<key>PayloadUUID</key><string>${randomUUID()}</string>
<key>PayloadVersion</key><integer>1</integer>
</dict></plist>`
      return response.writeHead(200, {
        'Content-Type': 'application/x-apple-aspen-config',
        'Content-Disposition': 'attachment; filename="modex-local-ca.mobileconfig"'
      }).end(profile)
    }
    if (request.url === '/health' && ['GET', 'HEAD'].includes(request.method)) {
      return response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ id: hostId, status: 'online' }))
    }
    if (request.method !== 'GET') return response.writeHead(405).end()
    if (request.url === '/auth') {
      if (stableDiscovery && lanAddresses.has(request.socket.localAddress) && origins.has(discoveryHostname + (origin.port ? ':' + origin.port : ''))) {
        response.setHeader('X-Modex-Host', hostId)
      }
      const device = devices.get(tokenOf(request))
      if (!device) return response.writeHead(401).end()
      return response.writeHead(204, { 'X-Modex-Device': device.id, 'X-Modex-Version': pkg.version }).end()
    }
    let asset = assets.get(request.url)
    if (/^\/font\/files\/lxgwwenkaigbscreen-subset-\d+\.woff2$/.test(request.url)) {
      asset = ['../node_modules/lxgw-wenkai-screen-webfont' + request.url.slice(5), 'font/woff2']
      response.setHeader('Cache-Control', 'private, max-age=604800')
    }
    if (/^\/icons\/[a-z0-9-]+\.svg$/.test(request.url)) {
      asset = ['../node_modules/lucide-static' + request.url, 'image/svg+xml']
    }
    if (/^\/icons\/modex-\d+(?:-maskable)?\.png$/.test(request.url)) {
      asset = ['../web' + request.url, 'image/png']
    }
    if (!asset) return response.writeHead(404).end()
    const bytes = await readFile(new URL(asset[0], import.meta.url))
    response.writeHead(200, { 'Content-Type': asset[1] }).end(bytes)
  } catch {
    if (response.headersSent) return response.destroy()
    response.writeHead(404).end()
  }
}

for (const listener of new Set([server, localServer])) listener.on('upgrade', (request, socket, head) => {
  const token = tokenOf(request)
  const origin = requestOrigin(request)
  if (!token || !origin || request.url !== '/api' || request.headers.origin !== origin.origin) {
    return socket.destroy()
  }
  sockets.handleUpgrade(request, socket, head, client => attach(client, token, request.socket.remoteAddress === request.socket.localAddress))
})

async function execute(session, device, message, token) {
  const { action, id } = message
  if (['saveUpdates', 'checkUpdates', 'downloadUpdate', 'restartUpdate'].includes(action)) {
    if (!device.panel || !updater) throw new DisplayError('请在 Modex 桌面窗口管理更新。')
    return updater.handle(message)
  }
  if (device.panel && action === 'renewCode') return issueCode()
  if (device.panel && action === 'revokeGuests') return revokeGuests()
  if (device.panel && action === 'revokeDevice') {
    for (const [token, guest] of devices) {
      if (!guest.panel && guest.id === message.deviceId) return revoke(token)
    }
    return
  }
  if (action === 'network' || action === 'saveNetwork') {
    if (action === 'saveNetwork') await settings.save(message.address)
    const urls = [...origins.values()].map(url => url.origin)
    return { ...settings.info(), address, origin: urls[0], urls, caFingerprint }
  }
  if (action === 'cacheInfo') {
    const verified = await tasks.check(true).catch(() => false)
    return { ...await uploads.cacheInfo(), verified }
  }
  if (action === 'clearCache') {
    if (!await tasks.check(true)) throw new DisplayError('暂时无法核对附件占用，请在会话服务恢复后重试。')
    const report = await uploads.cacheInfo(uploadId => {
      for (const authorized of devices.values()) authorized.uploads.delete(uploadId)
    })
    for (const [token, authorized] of devices) {
      broadcast(token, { event: 'uploads', ids: [...authorized.uploads.keys()] })
    }
    return report
  }
  if (action === 'subscribe') {
    const previous = device.subscription
    subscribe(device, message.subscription)
    if (device.persistent) {
      try {
        await persistDevices()
      } catch (error) {
        if (device.subscription === (message.subscription || null)) device.subscription = previous
        throw error
      }
    }
    broadcast(token, inbox(device))
    return Boolean(device.subscription)
  }
  if (action === 'receipt') return device.operations.get(message.operation) ?? 'unknown'
  const operations = device.operations
  if (!['resume', 'create', 'send', 'answer', 'stop', 'fork', 'forkThread', 'edit', 'createProject', 'archive', 'unarchive', 'delete', 'rename', 'shell', 'compact', 'exitPlan', 'pauseGoal'].includes(action)) return session.execute(message)
  if (operations.has(id)) throw new DisplayError('此操作已提交，请刷新核对结果。')
  operations.set(id, 'pending')
  if (operations.size > 500) operations.delete(operations.keys().next().value)
  try {
    const result = action === 'send'
      ? await withUploads(device, message, files => session.execute(message, files))
      : await session.execute(message)
    operations.set(id, 'accepted')
    return result
  } catch (error) {
    operations.set(id, error.uncertain ? 'unknown' : 'failed')
    throw error
  }
}

function attach(client, token, local) {
  const publish = data => {
    if (client.readyState !== WebSocket.OPEN || !devices.has(token)) return
    if (client.bufferedAmount > 4 * 1024 * 1024) return client.terminate()
    client.send(JSON.stringify(data))
  }
  const session = new Session(sources, projects, publish, tasks.track)
  client.publish = publish
  client.session = session
  client.token = token
  client.alive = true
  client.on('pong', () => { client.alive = true })
  const device = devices.get(token)
  if (device.panel) {
    // The bundled WebView has loaded the JS shell and opened its paired socket.
    confirmLaunch()
    updatePanel()
    if (updater) publish({ event: 'updates', state: updater.snapshot() })
  }
  publish(inbox(device))
  publish({ event: 'uploads', ids: [...device.uploads.keys()] })
  client.on('close', () => Promise.allSettled([queue, historyReads]).then(() => session.close()))
  client.on('error', () => client.terminate())
  let queue = Promise.resolve()
  let historyReads = Promise.resolve()
  let pending = 0
  client.on('message', bytes => {
    if (++pending > 12) return client.terminate()
    let message
    try { message = JSON.parse(bytes) } catch { return client.terminate() }
    const run = async () => {
      const id = message?.id
      try {
        const device = devices.get(token)
        if (!device || device.expires <= Date.now()) return revoke(token)
        if (typeof id !== 'string' || id.length > 64) return client.terminate()
        if (message.action === 'shell' && !local) throw new DisplayError('请在运行 Modex 的电脑上执行终端命令。')
        if (message.action === 'openProject' && !local) throw new DisplayError('请在运行 Modex 的电脑上打开项目文件夹。')
        if (message.action === 'createProject' && !local) throw new DisplayError('请在运行 Modex 的电脑上创建项目。')
        const result = await execute(session, device, message, token)
        if (message.action === 'list') result.local = local
        if (['archive', 'unarchive', 'delete'].includes(message.action)) {
          for (const other of sockets.clients) {
            if (other === client) continue
            other.session.forget(message.threadId)
            other.publish({ event: 'archiveChanged', threadId: message.threadId })
          }
        }
        publish({ id, result })
      } catch (error) {
        publish({ id, uncertain: error.uncertain, recoverEdit: error.recoverEdit, recoveryView: error.recoveryView,
          error: error instanceof DisplayError ? error.message : '操作失败，请刷新后重试。' })
      } finally {
        pending--
      }
    }
    // Read-only history pages may take seconds. Keep them serial without blocking user actions.
    if (message?.action === 'history' || (message?.action === 'board' && message.cursor && !message.detailed)) historyReads = historyReads.then(run)
    else queue = queue.then(run)
  })
}

setInterval(() => {
  for (const [token, device] of devices) {
    if (device.expires <= Date.now()) revoke(token)
  }
  for (const client of sockets.clients) {
    if (!client.alive) client.terminate()
    else {
      client.alive = false
      client.ping()
    }
  }
}, 25000).unref()

server.on('error', async error => {
  if (error.code === 'EADDRINUSE') {
    // A simultaneous launch can bind HTTP just before its control pipe opens.
    for (let attempt = 0; attempt < 6; attempt++) {
      if (await activateHost(values.port)) {
        confirmLaunch()
        process.exit(0)
      }
      await new Promise(resolve => setTimeout(resolve, 120))
    }
  }
  if (['EADDRNOTAVAIL', 'EACCES', 'EADDRINUSE'].includes(error.code) && !isLocal(address)) {
    console.warn('系统无法绑定 ' + address + '，尝试回退到 127.0.0.1。')
    address = '127.0.0.1'
    server.listen(Number(values.port), address)
    return
  }
  console.error('Host 启动失败，无法监听端口 ' + values.port + '，请检查端口占用或使用 --port 更换端口。', error.code)
  process.exit(1)
})
function setOrigins(ips, advertised) {
  origins.clear()
  lanAddresses.clear()
  for (const ip of ips) if (!isLocal(ip)) lanAddresses.add(ip)
  const names = []
  if (hostname && lanAddresses.size) names.push(hostname)
  if (advertised) names.push(discoveryHostname)
  for (const name of [...names, ...ips]) {
    const url = new URL((tls ? 'https://' : 'http://') + name + ':' + values.port)
    origins.set(url.host, url)
  }
}

async function publishHost(ips, isClosing) {
  const previous = responder
  responder = undefined
  if (previous) await previous.shutdown()
  const addresses = ips.filter(ip => !isLocal(ip))
  if (isClosing() || !stableDiscovery || !addresses.length) return
  const instance = getResponder({ interface: addresses, disableIpv6: true })
  responder = instance
  let timer
  try {
    const service = instance.createService({
      name: 'Modex ' + hostId.slice(0, 8) + ' ' + Number(values.port), type: 'modex',
      hostname: 'modex-' + hostId, port: Number(values.port), txt: { id: hostId, health: 'online' },
      restrictedAddresses: addresses, disabledIpv6: true
    })
    service.on('hostname-change', name => {
      if (responder !== instance || name + '.local' === discoveryHostname) return
      setOrigins(ips, false)
      updatePanel()
      console.warn('局域网设备名冲突，请使用网卡地址。')
      responder = undefined
      instance.shutdown().catch(error => console.warn(error.message))
    })
    // Discovery must not hold up the local UI when multicast is unavailable.
    await Promise.race([
      service.advertise(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('局域网广播超时。')), 5000)
      })
    ])
  } catch (error) {
    if (responder === instance) {
      responder = undefined
      instance.shutdown().catch(reason => console.warn(reason.message))
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

server.once('listening', async () => {
  let ips = accessAddresses(address)
  setOrigins(ips, false)
  await restoreDevices()
  localOrigin = await startLocal()
  let sharedPort = values['shared-port']
  let detach
  let shared
  let closing = false
  let networkTimer
  const stop = commands('host', values.port, () => {
    closing = true
    updater?.close()
    if (shared?.connected) shared.disconnect()
    clearTimeout(networkTimer)
    const previous = responder
    responder = undefined
    previous?.shutdown().catch(error => console.warn(error.message))
    for (const listener of new Set([server, localServer])) {
      listener.close()
      listener.closeAllConnections()
    }
    tasks.close()
    for (const client of sockets.clients) {
      client.session.close()
      client.terminate()
    }
    sockets.close()
    deviceWrites.then(() => devices.clear())
    detach?.()
    setTimeout(() => process.exit(), 1500).unref()
  }, command => {
    if (command === 'r') {
      Promise.resolve(revokeGuests()).then(() => console.log('已撤销所有设备。')).catch(() => {})
    }
    if (command === 'show') {
      if (panel) console.log('MODEX_SHOW')
      else console.log('Modex 已在运行，本机地址 ' + localOrigin.href)
    }
    if (command === 'p') issueCode()
    if (command === 'm') openInterface()
    if (command === 'b') openInterface('/#tasks')
    if (command === 'd') {
      import('./desktop.mjs').then(module => module.openDesktop(sharedPort)).catch(error => console.error(error.message))
    }
  })
  if (process.env.MODEX_LAUNCHER_PID) {
    const launcher = Number(process.env.MODEX_LAUNCHER_PID)
    setInterval(() => {
      try { process.kill(launcher, 0) } catch { stop() }
    }, 1000).unref()
  }
  if (values['auto-shared']) {
    try {
      const autoPort = !process.argv.slice(2).some(arg => arg === '--shared-port' || arg.startsWith('--shared-port='))
      const service = await ensureShared(sharedPort, autoPort)
      sharedPort = service.port
      shared = service.server
      sources[0].address = 'ws://127.0.0.1:' + sharedPort
      uploads = uploadCache(values.port, sharedPort, values['shared-only'])
      sharedReady = true
      if (closing) {
        if (shared?.connected) shared.disconnect()
        return
      }
      shared?.on('exit', () => {
        sharedReady = false
        if (!closing) updatePanel('共享服务已结束，请重启 Modex。')
        if (!closing) console.warn('共享服务已结束，请检查 Codex 并重启 Modex。')
      })
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
      return stop()
    }
  }
  if (panel) {
    updater = await createUpdater(publishUpdates)
    if (closing) return updater?.close()
  }
  detach = attachShared(sharedPort)
  let retryDiscovery = false
  async function refreshNetwork(initial = false) {
    const next = accessAddresses(address)
    const changed = next.join() !== ips.join()
    try {
      if (!initial && !changed && !retryDiscovery) return
      if (changed && tls?.ca) {
        const renewed = await credentials(next)
        if (closing) return
        server.setSecureContext(renewed)
        tls = renewed
      }
      ips = next
      setOrigins(ips, stableDiscovery && ips.some(ip => !isLocal(ip)))
      await publishHost(ips, () => closing)
      retryDiscovery = false
    } catch (error) {
      setOrigins(ips, false)
      if (!retryDiscovery) console.warn('无法刷新局域网地址。', error.message)
      retryDiscovery = true
    } finally {
      if (!closing && (address === '0.0.0.0' || retryDiscovery)) {
        networkTimer = setTimeout(refreshNetwork, retryDiscovery ? 10000 : 5000).unref()
      }
    }
    if (!closing && !initial) updatePanel()
  }
  await refreshNetwork(true)
  if (closing) return
  console.log('Modex  监听 ' + address + ':' + Number(values.port))
  console.log('本机  ', localOrigin.href)
  for (const url of origins.values()) if (!isLocal(url.hostname)) console.log('局域网  ', url.href)
  if (tls) console.log('证书 SHA-256  ' + new X509Certificate(tls.cert).fingerprint256)
  if (caFingerprint) console.log('根 CA SHA-256  ' + caFingerprint)
  issueCode()
  console.log('输入 m 打开主界面，d 打开共享 Codex Desktop，p 换码，r 撤销全部设备并换码，q 或 exit 退出。按回车执行。')
  if (panel) openInterface(values.ui ? '/' : '/#tasks')
  else {
    confirmLaunch()
    if (values.ui && !values.console) openInterface()
  }
})
server.listen(Number(values.port), address)
