import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { DisplayError } from '../../src/rpc.mjs'

const root = join(await realpath(tmpdir()), 'modex-uploads')
const idPattern = /^[a-f0-9]{32}$/
const scopePattern = /^host-[0-9]+-[0-9]+(-shared)?$/
const limit = 50 * 1024 * 1024
const writing = new Set()
const inUse = new Map()
const clearing = new Set()

function safeName(name) {
  const cleaned = name.normalize('NFC').replace(/[\\/:*?"<>|\x00-\x1f\x7f\u2028\u2029]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '').replace(/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i, '_$1$2')
  return [...cleaned].slice(-100).join('') || 'file'
}

function imageType(bytes) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return ['png', 'image/png']
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return ['jpg', 'image/jpeg']
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return ['gif', 'image/gif']
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return ['webp', 'image/webp']
}

// The host control endpoint is unique per user and port. Keep the directory
// across restarts, and leave legacy uploads of unknown ownership untouched.
export function uploadCache(port, sharedPort, sharedOnly) {
  const scope = 'host-' + Number(port) + '-' + Number(sharedPort) + (sharedOnly ? '-shared' : '')
  if (!scopePattern.test(scope)) throw new Error('Invalid upload scope')
  const directory = join(root, scope)
  let pending = Promise.resolve()
  return {
    upload(request, response, device) {
      const next = pending.then(() => upload(directory, request, response, device))
      pending = next.catch(() => {})
      return next
    },
    limit: value => cacheLimit(directory, value),
    cacheInfo: onRemove => cacheInfo(directory, onRemove)
  }
}

async function ensureRoot(directory) {
  for (const path of [root, directory]) {
    await mkdir(path, { recursive: true, mode: 0o700 })
    const info = await lstat(path)
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error('Invalid upload directory')
  }
}

async function cacheLimit(directory, value) {
  await ensureRoot(directory)
  const path = join(directory, 'limit-mb')
  if (value === undefined) {
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.size > 4) throw new Error('Invalid limit')
      value = Number(await readFile(path, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return 1024
      throw error
    }
  } else if (Number.isInteger(value) && value >= 1 && value <= 1024) {
    const staging = path + '-' + randomBytes(12).toString('hex')
    await writeFile(staging, String(value), { flag: 'wx', mode: 0o600 })
    await rename(staging, path)
  }
  if (!Number.isInteger(value) || value < 1 || value > 1024) throw new Error('Invalid limit')
  return value
}

async function upload(directory, request, response, device) {
  const size = Number(request.headers['content-length'])
  if (!Number.isSafeInteger(size) || size < 1 || size > limit) return response.writeHead(413).end()
  let name
  try {
    name = safeName(decodeURIComponent(request.headers['x-file-name'] || 'file'))
  } catch {
    return response.writeHead(400).end()
  }
  const capacity = await cacheLimit(directory)
  if ((await cacheInfo(directory)).bytes + size > capacity * 1048576) return response.writeHead(507).end()
  const chunks = []
  let length = 0
  for await (const chunk of request) {
    length += chunk.length
    if (length > size) return response.writeHead(413).end()
    chunks.push(chunk)
  }
  if (length !== size) return response.writeHead(400).end()
  const bytes = Buffer.concat(chunks, length)
  const image = imageType(bytes)
  if (image && !name.toLowerCase().endsWith('.' + image[0]) && !(image[0] === 'jpg' && /\.jpeg$/i.test(name))) {
    name += '.' + image[0]
  }
  const id = randomBytes(16).toString('hex')
  const folder = join(directory, id)
  const file = join(folder, name)
  await ensureRoot(directory)
  writing.add(id)
  try {
    await mkdir(folder, { mode: 0o700 })
    try {
      await writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      await unlink(file).catch(() => {})
      await rmdir(folder).catch(() => {})
      throw error
    }
    const kind = image ? 'image' : 'file'
    device.uploads.set(id, { id, file, name, kind, mime: image?.[1] })
    response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, name, kind, size, url: '/upload/' + id }))
  } finally {
    writing.delete(id)
  }
}

export function isUpload(path) {
  if (typeof path !== 'string' || !path.startsWith(root) || !idPattern.test(basename(dirname(path)))) return false
  const scope = relative(root, dirname(dirname(path)))
  return (!scope || scopePattern.test(scope)) &&
    !/[\\/:\x00-\x1f]/.test(basename(path))
}

function uploadIds(turn) {
  const pins = new Set()
  for (const item of turn.items) {
    if (item.type !== 'userMessage') continue
    for (const part of item.content) {
      const paths = part.type === 'localImage' ? [part.path] : part.text?.split('\n') ?? []
      for (const line of paths) {
        const path = line.replace(/^- /, '')
        if (isUpload(path)) pins.add(basename(dirname(path)))
      }
    }
  }
  return pins
}

export function restoreUploads(threadId, turn) {
  const pins = inUse.get(threadId) ?? new Set()
  for (const id of uploadIds(turn)) pins.add(id)
  if (pins.size) inUse.set(threadId, pins)
}

// A completion event can release the previous turn while its successor is
// awaiting an RPC. Keep the submitted files pinned independently until it settles.
function hold(ids) {
  for (const id of ids) {
    if (clearing.has(id)) throw new DisplayError('附件已失效，请移除后重新选择。')
  }
  const key = Symbol()
  inUse.set(key, ids)
  return () => inUse.delete(key)
}

export function holdEditUploads(message) {
  return hold(uploadIds({ items: [message] }))
}

// The native file owner takes a snapshot after monitor.check(true).
export function pinnedUploads() {
  const pins = new Set()
  for (const ids of inUse.values()) for (const id of ids) pins.add(id)
  return [...pins]
}

export function releaseUploads(threadId) {
  inUse.delete(threadId)
}

export async function withUploads(device, message, send) {
  const { attachments = [], threadId } = message
  if (!Array.isArray(attachments) || attachments.length > 8) throw new DisplayError('每次最多发送 8 个附件。')
  if (!attachments.length) return send([])
  const missing = new DisplayError('附件已失效，请移除后重新选择。')
  const files = attachments.map(id => {
    const entry = device.uploads.get(id)
    if (!entry) throw missing
    return entry
  })
  const pins = inUse.get(threadId) ?? new Set()
  const release = hold(new Set(attachments))
  const added = attachments.filter(id => !pins.has(id))
  for (const id of added) pins.add(id)
  inUse.set(threadId, pins)
  try {
    for (const { file } of files) {
      const path = await realpath(file).catch(() => null)
      if (!path || relative(file, path)) throw missing
    }
    return await send(files)
  } catch (error) {
    if (!error.uncertain) {
      for (const id of added) pins.delete(id)
      if (!pins.size && inUse.get(threadId) === pins) inUse.delete(threadId)
    }
    throw error
  } finally {
    release()
  }
}

async function cacheInfo(directory, onRemove) {
  await ensureRoot(directory)
  const report = { count: 0, bytes: 0, protected: 0, removed: 0, failed: 0 }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const id = entry.name
    if (!entry.isDirectory() || !idPattern.test(id) || writing.has(id) || clearing.has(id)) continue
    const folder = join(directory, id)
    try {
      const entries = await readdir(folder, { withFileTypes: true })
      if (entries.length !== 1 || !entries[0].isFile()) continue
      const file = join(folder, entries[0].name)
      if (relative(file, await realpath(file))) continue
      const info = await lstat(file)
      if (!info.isFile()) continue
      const pinned = [...inUse.values()].some(pins => pins.has(id))
      if (pinned) report.protected++
      if (onRemove && !pinned) {
        if (clearing.has(id)) continue
        clearing.add(id)
        try {
          await unlink(file)
          report.removed++
          onRemove(id)
          await rmdir(folder).catch(() => {})
          continue
        } finally {
          clearing.delete(id)
        }
      }
      report.count++
      report.bytes += info.size
    } catch (error) {
      if (error.code !== 'ENOENT') report.failed++
    }
  }
  return report
}
