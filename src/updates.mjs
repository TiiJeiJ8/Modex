import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { dataDirectory } from './network.mjs'
import { DisplayError } from './rpc.mjs'

const repository = 'TiiJeiJ8/Modex'
const latest = 'https://api.github.com/repos/' + repository + '/releases/latest'
const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Modex/' + pkg.version }
const intervals = [1, 6, 24]

export function releaseNotes(body) {
  const parts = { 'zh-CN': [], en: [] }
  let language
  for (const line of String(body ?? '').split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) {
      const heading = line.replace(/^#+\s*/, '').trim()
      language = heading === '简体中文' ? 'zh-CN' : heading === 'English' ? 'en' : undefined
    } else if (language) parts[language].push(line)
  }
  return Object.fromEntries(Object.entries(parts).map(([key, lines]) => [key, lines.join('\n').trim().slice(0, 16000)]))
}

function versionParts(version) {
  if (!/^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(version)) throw Error('version')
  return version.replace(/^v/, '').split('.').map(Number)
}

export function newRelease(release, current = pkg.version) {
  if (release.draft || release.prerelease) return
  const tag = release.tag_name
  const target = versionParts(tag)
  const existing = versionParts(current)
  const difference = target.findIndex((value, index) => value !== existing[index])
  if (difference === -1 || target[difference] < existing[difference]) return
  const asset = release.assets?.find(asset => asset.name === 'Modex.exe')
  const url = 'https://github.com/' + repository + '/releases/download/' + tag + '/Modex.exe'
  if (asset?.browser_download_url !== url || !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
      !Number.isSafeInteger(asset.size) || asset.size < 2 || asset.size > 128 * 1024 * 1024) {
    throw Error('asset')
  }
  return { version: target.join('.'), notes: releaseNotes(release.body), url, digest: asset.digest.slice(7), size: asset.size }
}

export async function downloadRelease(release, destination, signal) {
  const response = await fetch(release.url, { signal })
  const url = new URL(response.url)
  if (!response.ok || url.protocol !== 'https:' ||
      !(url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com'))) throw Error('download')
  const buffer = Buffer.alloc(release.size)
  let offset = 0
  for await (const chunk of response.body) {
    if (chunk.length > buffer.length - offset) throw Error('integrity')
    buffer.set(chunk, offset)
    offset += chunk.length
  }
  if (offset !== release.size || buffer[0] !== 77 || buffer[1] !== 90 ||
      createHash('sha256').update(buffer).digest('hex') !== release.digest) throw Error('integrity')
  await writeFile(destination, buffer, { flag: 'wx', mode: 0o600 })
}

export async function createUpdater(publish) {
  const launcher = process.env.MODEX_LAUNCHER
  const pid = Number(process.env.MODEX_LAUNCHER_PID)
  if (!launcher || !Number.isSafeInteger(pid) || pid < 1) return
  const original = await stat(launcher).catch(() => undefined)
  if (!original?.isFile()) return
  const config = join(dataDirectory, 'updates.json')
  const failure = join(dataDirectory, 'update-failed')
  let saved
  try { saved = JSON.parse(await readFile(config, 'utf8')) } catch {}
  const preferences = {
    autoCheck: saved?.autoCheck !== false,
    autoInstall: saved?.autoInstall === true,
    hours: intervals.includes(saved?.hours) ? saved.hours : 6
  }
  let checked = saved?.version === pkg.version && Number.isSafeInteger(saved.checked) && saved.checked > 0 &&
    saved.checked <= Date.now() ? saved.checked : 0
  let status = checked && ['current', 'unpublished'].includes(saved?.status) ? saved.status : 'idle'
  let error
  try {
    await rm(failure)
    error = 'install'
    status = 'failed'
  } catch {}
  let release
  let staged
  let timer
  let closing = false
  let installing = false
  let writing = Promise.resolve()
  const lifetime = new AbortController()
  function snapshot() {
    return { current: pkg.version, preferences: { ...preferences }, status, error, checked,
      available: release?.version, notes: release?.notes }
  }
  function notify() {
    if (!closing) publish(snapshot())
  }
  function persist() {
    const json = JSON.stringify({ ...preferences, version: pkg.version, status, checked: release ? 0 : checked })
    const temporary = config + '.' + randomUUID()
    const next = writing.then(async () => {
      await mkdir(dataDirectory, { recursive: true })
      await writeFile(temporary, json, { flag: 'wx' })
      await rename(temporary, config)
    })
    writing = next.catch(() => rm(temporary, { force: true }).catch(() => {}))
    return next
  }
  function schedule() {
    clearTimeout(timer)
    if (!closing && preferences.autoCheck && !staged && !['checking', 'downloading'].includes(status)) {
      const due = (error ? Date.now() : checked) + preferences.hours * 3600000
      timer = setTimeout(check, Math.max(5000, due - Date.now())).unref()
    }
  }
  async function check() {
    if (closing || staged || status === 'checking' || status === 'downloading') return
    clearTimeout(timer)
    status = 'checking'
    error = undefined
    notify()
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15000)])
      const response = await fetch(latest, { headers, signal, redirect: 'error' })
      if (!response.ok && response.status !== 404) throw Error('network')
      const unpublished = response.status === 404
      release = unpublished ? undefined : newRelease(await response.json())
      checked = Date.now()
      status = unpublished ? 'unpublished' : release ? 'available' : 'current'
      void persist().catch(() => {})
    } catch (reason) {
      release = undefined
      error = ['asset', 'version'].includes(reason.message) ? 'asset' : 'check'
      status = 'failed'
    }
    if (release && preferences.autoInstall) return download()
    notify()
    schedule()
  }
  async function download() {
    if (closing || !release || staged || status === 'downloading' || status === 'checking') return
    clearTimeout(timer)
    status = 'downloading'
    error = undefined
    notify()
    const path = launcher + '.' + randomUUID() + '.download'
    try {
      await downloadRelease(release, path, AbortSignal.any([lifetime.signal, AbortSignal.timeout(180000)]))
      if (closing) return await rm(path, { force: true })
      staged = path
      status = 'ready'
    } catch (reason) {
      await rm(path, { force: true }).catch(() => {})
      status = 'failed'
      error = reason.message === 'integrity' ? 'integrity' : 'download'
    }
    notify()
    schedule()
  }
  async function install(restart) {
    if (!staged || installing) return
    installing = true
    clearTimeout(timer)
    try {
      const helper = fileURLToPath(new URL('./install-update.mjs', import.meta.url))
      const args = process.argv.slice(2)
      if (args[0] === '--auto-shared') args.shift()
      const job = { launcher, pid, staged, digest: release.digest, failure, restart, args,
        originalSize: original.size, originalTime: original.mtimeMs }
      const child = spawn(process.execPath, [helper, JSON.stringify(job)], {
        windowsHide: true, detached: true, stdio: 'ignore'
      })
      await once(child, 'spawn')
      child.unref()
      if (restart) console.log('MODEX_RESTART')
    } catch {
      installing = false
      error = 'install'
      notify()
      if (closing) await rm(staged, { force: true }).catch(() => {})
    }
  }
  schedule()
  return {
    snapshot,
    async handle(message) {
      if (closing || installing) return
      if (message.action === 'saveUpdates') {
        const { autoCheck, autoInstall, hours } = message
        if (typeof autoCheck !== 'boolean' || typeof autoInstall !== 'boolean' || !intervals.includes(hours)) {
          throw new DisplayError('更新设置无效。')
        }
        const previous = { ...preferences }
        Object.assign(preferences, { autoCheck, autoInstall, hours })
        try { await persist() } catch {
          Object.assign(preferences, previous)
          notify()
          throw new DisplayError('无法保存更新设置，请检查目录权限。')
        }
        notify()
        schedule()
        if (autoInstall && !previous.autoInstall && release) void download()
      } else if (message.action === 'checkUpdates') void check()
      else if (message.action === 'downloadUpdate') void download()
      else if (message.action === 'restartUpdate') await install(true)
    },
    close() {
      closing = true
      clearTimeout(timer)
      lifetime.abort()
      if (!staged || installing) return
      if (preferences.autoInstall) void install(false)
      else void rm(staged, { force: true }).catch(() => {})
    }
  }
}
