import { randomBytes } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { isUpload } from './uploads.mjs'
import { runtimeModule } from '../runtime.mjs'

const { linkTargets } = await import(runtimeModule('markup.js'))

const media = {
  '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.avif': 'image/avif', '.webm': 'video/webm', '.mp4': 'video/mp4',
  '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4'
}
const documents = new Set(['.md', '.txt', '.pdf', '.csv', '.docx', '.pptx', '.xlsx', '.js', '.mjs', '.jsx',
  '.ts', '.tsx', '.vue', '.css', '.html', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.cs', '.json'])

function inside(root, file) {
  const path = relative(root, file)
  return path && !isAbsolute(path) && !path.split(sep).some(part => part.startsWith('.') || /^(?:secrets?|credentials?)(?:\.|$)/i.test(part))
}

export class Resources {
  files = new Map()

  constructor(cwd, urls = new Map()) {
    this.cwd = cwd
    this.urls = urls
  }

  register(target, explicitImage = false) {
    if (!target || target.length > 2048) return
    let path = target
    const upload = isUpload(target)
    if (!explicitImage && !upload) {
      try {
        path = decodeURIComponent(target).replace(/(?:#L\d+(?:C\d+)?|:\d+(?::\d+)?)$/, '')
      } catch {
        return
      }
    }
    if (/^[\\/]{2}|[\x00-\x1f]/.test(path) || path.replace(/^[a-z]:[\\/]/i, '').includes(':')) return
    const file = resolve(this.cwd, path)
    const extension = extname(file).toLowerCase()
    const mime = upload && !explicitImage ? undefined : media[extension]
    const kind = mime?.split('/')[0] ?? 'file'
    if (explicitImage ? kind !== 'image' : !upload && !mime && !documents.has(extension)) return
    let root = this.cwd
    if (!inside(root, file)) {
      if (explicitImage || upload) root = undefined
      else if (mime && inside(tmpdir(), file)) root = tmpdir()
      else return
    }
    let url = this.urls.get(file)
    if (!url) {
      url = '/resource/' + randomBytes(18).toString('base64url')
      this.urls.set(file, url)
    }
    this.files.set(url, { file, root, mime })
    return { target, url, kind, name: basename(file), uploadId: upload ? basename(dirname(file)) : undefined }
  }

  links(text) {
    if (!text.includes('](')) return
    return [...new Set(linkTargets(text))].map(target => this.register(target)).filter(Boolean)
  }
}

export function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || !size || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (start <= end) return { start, end }
}

export async function serveResource(request, response, { file, root, mime }) {
  const path = await realpath(file)
  if (root && !inside(await realpath(root), path)) return response.writeHead(404).end()
  if (!root && relative(file, path)) return response.writeHead(404).end()
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) return response.writeHead(404).end()
    const { size } = info
    const range = byteRange(request.headers.range, size)
    if (request.headers.range && !range) {
      return response.writeHead(416, { 'Content-Range': 'bytes */' + size }).end()
    }
    const disposition = mime ? 'inline' : 'attachment'
    response.setHeader('Content-Disposition', disposition + "; filename*=UTF-8''" + encodeURIComponent(basename(file)))
    response.setHeader('Content-Type', mime ?? 'application/octet-stream')
    response.setHeader('Accept-Ranges', 'bytes')
    response.setHeader('Content-Length', range ? range.end - range.start + 1 : size)
    if (range) response.setHeader('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + size)
    response.writeHead(range ? 206 : 200)
    if (request.method === 'HEAD') return response.end()
    await pipeline(handle.createReadStream(range), response)
  } finally {
    await handle.close()
  }
}
