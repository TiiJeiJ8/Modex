import { watch } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { DisplayError } from './rpc.mjs'

const ignored = /^(?:\.|node_modules$|vendor$|dist$|build$|target$|out$|coverage$|__pycache__$)/i
const sensitive = /^(?:secrets?|credentials?|keys?)(?:\.(?:json|ya?ml|toml|ini|txt|env|xml))?$/i
const forbidden = /(?:^|\/)(?:id_(?:rsa|ed25519)|[^/]*\.(?:pem|pfx|p12|key|exe|dll|bin|so|dylib|db|sqlite|zip|7z|rar|tar|gz))$/i
const indexes = new Map()

function allowed(path) {
  return typeof path === 'string' && path.length <= 1024 && !/[:\\\x00-\x1f"]/u.test(path) &&
    path.split('/').every(part => part && !ignored.test(part) && !sensitive.test(part)) && !forbidden.test(path)
}

async function valid(root, path) {
  if (!allowed(path)) return false
  const file = resolve(root, path)
  try {
    const actual = await realpath(file)
    if (relative(root, actual) !== relative(root, file) || isAbsolute(relative(root, actual))) return false
    const info = await stat(actual)
    return info.isFile() && info.size <= 20 * 1024 * 1024
  } catch { return false }
}

async function scan(root) {
  const files = []
  const dirs = ['']
  for (const dir of dirs) {
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = dir + entry.name
      if (!allowed(path)) continue
      if (entry.isDirectory() && dirs.length < 10000) dirs.push(path + '/')
      if (entry.isFile()) files.push(path)
      if (files.length >= 50000) return files
    }
  }
  return files
}

// Older servers have no fuzzy search. Share only names within the same real root.
function index(root) {
  const cached = indexes.get(root)
  if (cached) return cached
  if (indexes.size >= 6) indexes.values().next().value.dispose()
  let watcher
  const expire = setTimeout(dispose, 60000).unref()
  function dispose() {
    clearTimeout(expire)
    watcher?.close()
    if (indexes.get(root) === entry) indexes.delete(root)
  }
  const entry = { files: scan(root), dispose }
  indexes.set(root, entry)
  try {
    watcher = watch(root, { recursive: true, persistent: false }, (type, path) => {
      if (type === 'rename' && (!path || allowed(path.replaceAll('\\', '/')))) dispose()
    })
    watcher.on('error', dispose)
  } catch {}
  return entry
}

async function search(peer, cwd, query) {
  const root = await realpath(cwd)
  let matches
  if (query && !peer.noFileSearch) {
    try {
      const { files } = await peer.call('fuzzyFileSearch', { query, roots: [cwd], cancellationToken: null })
      matches = files.filter(file => file.match_type === 'file').map(file => ({
        path: file.path.replaceAll('\\', '/'), indices: file.indices
      }))
    } catch (error) {
      if (error.uncertain) throw error
      peer.noFileSearch = error.unsupported
    }
  }
  if (!matches) {
    const term = query.toLowerCase()
    matches = []
    for (const path of await index(root).files) {
      const position = path.toLowerCase().indexOf(term)
      if (position < 0) continue
      const start = Array.from(path.slice(0, position)).length
      matches.push({ path, indices: Array.from(term, (_, i) => start + i) })
      if (matches.length >= 80) break
    }
  }
  const results = await Promise.all(matches.slice(0, 80).map(async file => {
    if (await valid(root, file.path)) return { ...file, name: basename(file.path), type: 'file' }
  }))
  return results.filter(Boolean).slice(0, 30)
}

async function skills(peer, cwd) {
  const { data } = await peer.call('skills/list', { cwds: [cwd] })
  return data.flatMap(entry => entry.skills).filter(item => item.enabled !== false && item.name && item.path)
}

export async function complete(peer, cwd, { kind, query }) {
  if (typeof query !== 'string' || query.length > 200) return []
  if (kind === '@') return search(peer, cwd, query)
  if (kind !== '$') return []
  return (await skills(peer, cwd)).filter(skill => skill.name.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 40).map(skill => ({
      type: 'skill', name: skill.name, description: (skill.shortDescription || skill.description || '').slice(0, 140)
    }))
}

function referenceMarker(prefix, name) {
  return prefix + (/\s/.test(name) ? '"' + name + '"' : name)
}

// Scan only the visible request. Byte ranges are relative to the full wire text.
function matchReferences(part, selected, bodyStart) {
  const matches = new Set()
  // Match the full selected path first. Punctuation may also belong to a filename.
  const markers = [...selected.keys()].sort((a, b) => b.length - a.length)
  const tokens = /(?:^|[\s，。！？、；：（【“‘(])[@$]/gu
  let match
  let previousEnd = 0
  let bytes = 0
  tokens.lastIndex = Math.max(0, bodyStart - 1)
  while ((match = tokens.exec(part.text))) {
    const offset = tokens.lastIndex - 1
    const marker = markers.find(value => part.text.startsWith(value, offset) &&
      /^(?:$|[\s，。！？、；：）】”’,!?;:)\]}]|\.(?:\s|$))/u.test(part.text.slice(offset + value.length)))
    if (!marker) continue
    tokens.lastIndex = offset + marker.length
    const start = bytes + Buffer.byteLength(part.text.slice(previousEnd, offset))
    bytes = start + Buffer.byteLength(marker)
    previousEnd = tokens.lastIndex
    part.text_elements.push({ byteRange: { start, end: bytes }, placeholder: marker })
    matches.add(selected.get(marker))
  }
  return matches
}

export function editedReferences(part, original, bodyStart) {
  const selected = new Map()
  for (const item of original) {
    if (item.type === 'skill' || item.type === 'mention') {
      selected.set(referenceMarker(item.type === 'skill' ? '$' : '@', item.name), item)
    } else if (item.type === 'text') {
      for (const { placeholder } of item.text_elements ?? []) {
        if (placeholder?.startsWith('@') && !selected.has(placeholder)) selected.set(placeholder, null)
      }
    }
  }
  return [...matchReferences(part, selected, bodyStart)].filter(Boolean)
}

export async function addMentions(input, cwd, peer, mentions = [], body = '') {
  if (!Array.isArray(mentions) || mentions.length > 64) throw new DisplayError('每次最多引用 64 项。')
  const part = input.find(item => item.type === 'text')
  if (!mentions.length || !part) return input
  const root = await realpath(cwd)
  const selected = new Map()
  for (const ref of mentions) {
    const { type, name } = ref ?? {}
    if (!name || typeof name !== 'string' || !['file', 'skill'].includes(type)) throw new DisplayError('引用无效。')
    const prefix = type === 'skill' ? '$' : '@'
    selected.set(referenceMarker(prefix, name), ref)
  }
  let available
  const bodyStart = body ? part.text.length - body.trim().length : 0
  for (const { type, name } of matchReferences(part, selected, bodyStart)) {
    if (type === 'file') {
      if (!await valid(root, name)) throw new DisplayError('引用文件已移动、过大或不在可用项目范围内。')
    } else {
      available ??= await skills(peer, cwd)
      const skill = available.find(entry => entry.name === name)
      if (!skill) throw new DisplayError('所选技能已不可用，请重新选择。')
      input.push({ type, name, path: skill.path })
    }
  }
  return input
}

export async function commands(peer, current) {
  const threadId = current?.id ?? '00000000-0000-4000-8000-000000000000'
  const [modes, goal, servers] = await Promise.all([
    peer.call('collaborationMode/list', {}).then(result => result.data).catch(() => []),
    peer.call('thread/goal/get', { threadId }).catch(error => {
      if (!current && error.missingThread) return { goal: null }
    }),
    peer.call('mcpServerStatus/list', { limit: 100 }).then(result => result.data).catch(() => null)
  ])
  const names = ['new', 'init', 'model']
  if (modes.some(item => item.mode === 'plan') && modes.some(item => item.mode === 'default')) names.push('plan')
  if (goal) names.push('goal')
  if (servers) names.push('mcp')
  if (current) {
    names.push('status', 'diff', 'pin', 'rename')
    if (current.status === 'idle') {
      names.push('archive', 'delete')
      if (current.turn) names.push('fork', 'compact')
    }
  }
  return { names, goal: goal?.goal, servers: servers?.map(item => ({ name: item.name, tools: Object.keys(item.tools ?? {}).length })) }
}
