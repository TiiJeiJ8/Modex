import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rmdir, stat } from 'node:fs/promises'
import { DisplayError } from '../../src/rpc.mjs'
import { basename, isAbsolute, join, normalize } from 'node:path'

const keys = [
  'local-projects', 'project-order', 'thread-project-assignments', 'projectless-thread-ids',
  'pinned-thread-ids', 'app-server-pinned-thread-order-v1', 'unified-sidebar-project-order-v1',
  'app-server-project-id-by-legacy-project-id-by-host', 'electron-saved-workspace-roots',
  'electron-workspace-root-labels'
]

let profileReader
export function setProfileReader(reader) {
  profileReader = reader
}

async function readState(home) {
  if (!home) return {}
  if (profileReader) return await profileReader(home, 'settings') ?? {}
  const file = join(home, '.codex-global-state.sqlite')
  try {
    await stat(file)
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const rows = db.prepare('SELECT key, value FROM settings WHERE key IN (' + keys.map(() => '?').join(',') + ')').all(...keys)
      const data = {}
      for (const row of rows) {
        if (row.key in data) continue
        data[row.key] = JSON.parse(row.value)
      }
      if (rows.length) return data
    } finally {
      db.close()
    }
  } catch {}
  try {
    const state = JSON.parse(await readFile(join(home, '.codex-global-state.json'), 'utf8'))
    return { ...state['electron-persisted-atom-state'], ...state }
  } catch {
    return {}
  }
}

// Desktop and Modex can have separate app-servers sharing the same Codex home.
export async function runningTurns(home) {
  if (!home) return new Map()
  if (profileReader) return new Map(await profileReader(home, 'active'))
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(home, 'thread_history_1.sqlite'), { readOnly: true })
    try {
      // Ignore superseded turns and abandoned writes after a crash. A long-running
      // turn stays visible while Codex continues to append items to it.
      const rows = db.prepare(`
        SELECT t.thread_id, t.turn_id, (
          SELECT MAX(i.created_at_ms) FROM thread_items i
          WHERE i.thread_id = t.thread_id AND i.turn_id = t.turn_id
        ) AS last_item_ms
        FROM thread_turns t
        WHERE t.status = 'inProgress' AND t.completed_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM thread_turns newer
            WHERE newer.thread_id = t.thread_id AND newer.rollout_ordinal > t.rollout_ordinal
          )
          AND (t.started_at >= ? OR last_item_ms >= ?)
      `)
      const since = Math.floor(Date.now() / 1000) - 24 * 60 * 60
      return new Map(rows.all(since, since * 1000).map(row => [
        row.thread_id, { turnId: row.turn_id, lastItemMs: row.last_item_ms }
      ]))
    } finally {
      db.close()
    }
  } catch {
    // Older versions of Codex may only provide the app-server's own state.
    return new Map()
  }
}

const array = value => Array.isArray(value) ? value : []
export const pathKey = path => {
  const key = normalize(path.replace(/^\\\\\?\\/, ''))
  return process.platform === 'win32' ? key.toLowerCase() : key
}

export async function projectList(peer) {
  const entries = []
  let cursor
  do {
    const page = await peer.call('project/list', { cursor, limit: 100 })
    entries.push(...page.data)
    cursor = page.nextCursor
  } while (cursor)
  return entries
}

const adding = new Set()

export async function createProject(peer, { path, createFolder }) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) {
    throw new DisplayError('请填写本机文件夹的完整路径。')
  }
  const key = pathKey(path)
  if (adding.has(key)) throw new DisplayError('正在添加这个项目。')
  adding.add(key)
  let created = false
  try {
    if (createFolder === true) {
      await mkdir(path)
      created = true
    }
    const root = await realpath(path)
    const name = basename(root)
    if (!name || !(await stat(root)).isDirectory()) throw new DisplayError('请选择一个项目文件夹。')
    const existing = (await projectList(peer)).find(project =>
      project.roots.some(entry => pathKey(entry.path) === pathKey(root)))
    if (existing) return { path: root, name: existing.name, existing: true }
    const { project } = await peer.call('project/create', {
      name, roots: [{ path: root }], idempotencyKey: randomUUID()
    })
    return { path: root, name: project.name }
  } catch (error) {
    if (created && !error.uncertain) await rmdir(path).catch(() => {})
    if (error instanceof DisplayError) throw error
    if (error.code === 'EEXIST') throw new DisplayError('文件夹已存在，请选择「添加已有文件夹」。')
    throw new DisplayError('无法打开或创建文件夹，请检查路径和目录权限。')
  } finally {
    adding.delete(key)
  }
}

export async function desktopCatalog(home, explicit, threads, serverProjects = []) {
  if (profileReader) {
    const summaries = Array.from(threads.values(), ({ id, projectId, cwd }) => ({ id, projectId, cwd }))
    const { workspaces, pinned, threads: grouped } = await profileReader(home, 'workspaces', {
      explicit, projects: serverProjects, threads: summaries
    })
    for (const { id, project, workspace } of grouped) Object.assign(threads.get(id), { project, workspace })
    return { workspaces, pinned }
  }
  const state = await readState(home)
  const pinned = state['app-server-pinned-thread-order-v1'] ?? state['pinned-thread-ids']
  const assignments = state['thread-project-assignments'] ?? {}
  const standalone = new Set(array(state['projectless-thread-ids']))
  const projects = state['local-projects'] ?? {}
  const aliases = state['app-server-project-id-by-legacy-project-id-by-host'] ?? {}
  const ids = new Map()
  const roots = new Map()
  const workspaces = []

  function add(id, name, paths) {
    const valid = array(paths).filter(path => typeof path === 'string' && isAbsolute(path))
    if (!valid.length || ids.has(id)) return
    const path = valid[0]
    let group = roots.get(pathKey(path))
    if (!group) {
      group = { path, name: name || basename(path) || path, roots: valid }
      workspaces.push(group)
    }
    ids.set(id, group)
    for (const root of valid) roots.set(pathKey(root), group)
  }

  const order = array(state['unified-sidebar-project-order-v1']).map(id => String(id).replace(/^codex:project:/, ''))
  for (const id of [...order, ...array(state['project-order']), ...Object.keys(projects)]) {
    const project = projects[id]
    if (project) add(id, project.name, project.rootPaths)
  }
  for (const map of Object.values(aliases)) {
    for (const [legacy, id] of Object.entries(map ?? {})) if (ids.has(legacy)) ids.set(id, ids.get(legacy))
  }
  for (const project of serverProjects) {
    add(project.id, project.name, project.roots.map(root => root.path))
  }
  for (const path of array(state['electron-saved-workspace-roots'])) {
    add(path, state['electron-workspace-root-labels']?.[path], [path])
  }
  for (const path of explicit) add(path, undefined, [path])
  for (const thread of threads.values()) {
    const assigned = assignments[thread.id]?.projectId
    const group = standalone.has(thread.id) ? undefined :
      ids.get(thread.projectId) ?? ids.get(assigned) ?? roots.get(pathKey(thread.cwd))
    thread.workspace = group?.path
    thread.project = group?.name ?? '单独会话'
  }
  return { workspaces, pinned: array(pinned).filter(id => threads.has(id)) }
}
