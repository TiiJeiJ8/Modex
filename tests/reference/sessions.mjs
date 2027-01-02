import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { basename, join } from 'node:path'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect, DisplayError } from '../../src/rpc.mjs'
import { askPrefix, noAskPrefix, questionPrefix, readAskSettings, writeAskSettings } from './ask.mjs'
import { holdEditUploads, isUpload, releaseUploads, restoreUploads } from './uploads.mjs'
import { activity, redact, trace } from './activity.mjs'
import { addMentions, commands, complete, editedReferences, skills, visibleMentions } from './completion.mjs'
import { runtimeModule } from '../runtime.mjs'
import { DecisionHistory, mergeDecisions } from './decisions.mjs'
import { Resources } from './resources.mjs'
import { createProject, desktopCatalog, pathKey, projectList, runningTurns } from './catalog.mjs'

const { annotationHeader, excessCharacters } = await import(runtimeModule('prompt.js'))
const { eventLayer } = await import(runtimeModule('timeline.js'))

const listParams = {
  limit: 100,
  sortKey: 'updated_at',
  modelProviders: [],
  sourceKinds: ['cli', 'exec', 'vscode', 'appServer']
}
const changed = () => new DisplayError('会话状态已变化，请刷新后再操作。')

function statusOf(status) {
  if (status?.type === 'active') {
    if (status.activeFlags?.includes('waitingOnApproval')) return 'approval'
    if (status.activeFlags?.includes('waitingOnUserInput')) return 'waiting'
    return 'active'
  }
  if (status?.type === 'idle') return 'idle'
  return 'unknown'
}

function threadTitle(thread) {
  const name = thread.name?.trim()
  if (name) return { title: name.slice(0, 120) }
  const preview = thread.preview?.trim() ?? ''
  const { text, annotations } = promptParts(preview)
  const request = text.trim() || annotations?.[0]?.annotation || annotations?.[0]?.text
  if (request && !/^# (?:Response annotations|Files mentioned by the user):/.test(request)) return { title: request.slice(0, 120) }
  return { title: preview ? '附件会话' : '新会话', automaticTitle: true }
}

function setTitle(thread, title) {
  thread.title = title
  thread.automaticTitle = false
}

function summary(thread) {
  return {
    createdFromId: thread.attachedThreadParentId ?? thread.createdFromId,
    preview: thread.attachedThreadParentId || thread.createdFromId ? redact(thread.preview ?? '').slice(0, 160) : undefined,
    id: thread.id,
    ...threadTitle(thread),
    cwd: thread.cwd,
    project: basename(thread.cwd) || thread.cwd,
    projectId: thread.projectId,
    historyMode: thread.historyMode,
    desktop: thread.originator === 'Codex Desktop',
    model: thread.model,
    effort: thread.reasoningEffort,
    created: thread.createdAt,
    updated: thread.updatedAt,
    status: statusOf(thread.status)
  }
}

async function availableModels(peer, modelProvider) {
  const models = []
  let cursor
  do {
    const page = await peer.call('model/list', { modelProvider, cursor, limit: 100 })
    for (const entry of page.data) {
      if (entry.hidden || !entry.model) continue
      models.push({
        id: entry.model,
        name: entry.displayName || entry.model,
        efforts: entry.supportedReasoningEfforts.map(option => option.reasoningEffort),
        defaultEffort: entry.defaultReasoningEffort,
        isDefault: entry.isDefault
      })
    }
    cursor = page.nextCursor
  } while (cursor)
  return models
}

function selectedOptions({ model, effort }, models) {
  if (model === undefined && effort === undefined) return {}
  const entry = models?.find(option => option.id === model)
  if (!entry || (effort !== undefined && !entry.efforts.includes(effort))) {
    throw new DisplayError('所选模型或推理强度不可用，请刷新后重新选择。')
  }
  return { model, effort }
}

function collaborationMode(current, options, mode) {
  const model = options.model ?? current.model ?? current.models?.find(item => item.isDefault)?.id
  if (!model) throw new DisplayError('请先选择可用模型。')
  const effort = options.effort ?? current.effort ?? null
  return { mode, settings: { model, reasoning_effort: effort, developer_instructions: null } }
}

async function loadedIds(peer) {
  const ids = new Set()
  let cursor
  do {
    const result = await peer.call('thread/loaded/list', { cursor, limit: 100 })
    for (const id of result.data) ids.add(id)
    cursor = result.nextCursor
  } while (cursor)
  return ids
}

async function listThreads(peer, full, archived = false) {
  const threads = new Map()
  let cursor
  do {
    const page = await peer.call('thread/list', { ...listParams, archived, useStateDbOnly: true, cursor })
    for (const thread of page.data) threads.set(thread.id, summary(thread))
    cursor = page.nextCursor
  } while (full && cursor)
  return threads
}

async function refresh(peer, full) {
  peer.loaded = await loadedIds(peer)
  const threads = await listThreads(peer, full)
  // A state-only page can omit live status even for loaded threads.
  const loaded = [...peer.loaded]
  while (loaded.length) {
    const page = await peer.call('thread/list', {
      ...listParams, includedThreadIds: loaded.splice(0, listParams.limit)
    })
    for (const thread of page.data) threads.set(thread.id, summary(thread))
  }
  peer.threads = threads
}

function fileView({ path, diff, kind = { type: 'update' } }) {
  let added = 0
  let removed = 0
  if (kind.type === 'update') {
    for (const line of diff.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++ ')) added++
      if (line.startsWith('-') && !line.startsWith('--- ')) removed++
    }
  } else {
    const count = diff ? diff.replace(/\n$/, '').split('\n').length : 0
    if (kind.type === 'add') added = count
    if (kind.type === 'delete') removed = count
  }
  return { path, kind: kind.type, added, removed, diff: diff.slice(0, 50000), clipped: diff.length > 50000 }
}

function commandLabel(command) {
  const wrapped = command.match(/^(?:"[^"]+"|\S+)\s+(?:-\w+\s+)*-(?:command|lc|c)\s+(["'])([\s\S]+)\1$/i)
  const label = (wrapped?.[2] ?? command).trim()
    .replace(/^@['"]\r?\n[\s\S]*?\n['"]@\s*\|\s*/, '')
    .replace(/\b(Bearer\s+)(\S+)/gi, '$1…')
    .replace(/((?:key|token|password|secret)["']?\s*(?:[=:]\s*|\s+))(["'][^"']*["']|[^\s,;]+)/gi, '$1…')
  return label.length > 512 ? label.slice(0, 512) + '…' : label
}

function progressText(value) {
  if (typeof value !== 'string') return
  const text = redact(value).replace(/\s+/g, ' ').trim()
  return text.length > 120 ? text.slice(0, 119) + '…' : text || undefined
}

// Only the server's display summary belongs in the live status line.
function summaryLabel(text) {
  if (typeof text !== 'string') return
  const heading = text.trim().replace(/^#{1,6}\s*|^\*{1,2}/, '').split(/\*\*|\r?\n|[。！？]|[.!?]\s/, 1)[0]
  return progressText(heading)
}

// Keep only the classified action and a display name, never the action's raw command or query.
function commandAction(actions) {
  const action = actions?.findLast(entry => ['read', 'listFiles', 'search'].includes(entry.type))
  if (!action) return
  const name = action.type === 'read' ? (action.name || action.path)?.split(/[\\/]/).pop() : undefined
  return { type: action.type, name: progressText(name) }
}

function itemView(item, resources, running = false, detailed = false) {
  const view = basicItem(item, resources, running)
  if (!view) return
  Object.assign(view, { sourceType: item.type, layer: eventLayer(view),
    status: item.status ?? (running ? 'inProgress' : 'completed'),
    startedAtMs: item.startedAtMs, completedAtMs: item.completedAtMs })
  if (!detailed && view.role !== 'tool' && view.role !== 'changes') return view
  const data = activity(item)
  // The current turn can arrive before thread/turns/list catches up. Keep its
  // trace on the host without including arguments and results in chat updates.
  Object.defineProperty(view, 'activity', { value: data, enumerable: detailed })
  if (!detailed) {
    view.issue = data.issue
    view.issueCategory = data.issueCategory
    if (view.kind === 'command' || data.issue) view.output = data.output?.slice(-16000)
  }
  return view
}

// Desktop stores selection comments inside the user message, ahead of the request.
// Keeping the envelope turn-local also works for turn/steer and archived snapshots.
function promptParts(text) {
  const policy = questionPrefix(text)
  if (policy) {
    const original = promptParts(text.slice(policy.length))
    return { ...original, ask: policy === askPrefix, prefix: policy + (original.prefix ?? ''), files: original.files ?? [] }
  }
  const envelope = /^\s*# (?:Files mentioned by the user|Response annotations):\r?\n/.test(text)
  if (!envelope) return { text }
  const boundary = /\r?\n\r?\n## My request:[ \t]*(?:\r?\n|$)/.exec(text)
  if (!boundary) return { text }
  let header = text.slice(0, boundary.index).trim()
  let annotations
  const section = /(?:^|\r?\n)# Response annotations:\r?\n[\s\S]*?<response-annotations>([\s\S]*?)<\/response-annotations>$/.exec(header)
  if (section) {
    try { annotations = JSON.parse(section[1]) } catch { return { text } }
    if (!Array.isArray(annotations) || !annotations.length || !annotations.every(validAnnotation)) return { text }
    header = header.slice(0, section.index).trim()
  }
  if (header && !header.startsWith('# Files mentioned by the user:')) return { text }
  const files = header.replace(/^# Files mentioned by the user:\s*/, '').split(/\r?\n/).map(line => line.replace(/^- /, ''))
  const prefix = text.slice(0, boundary.index + boundary[0].length)
  return { text: text.slice(prefix.length), prefix, files: header ? files : [], annotations }
}

function validAnnotation(note) {
  return typeof note?.text === 'string' && note.text.trim() &&
    (note.annotation == null || typeof note.annotation === 'string') &&
    (note.id == null || typeof note.id === 'string')
}

function validateAnnotations(annotations) {
  if (!Array.isArray(annotations) || annotations.length > 8 || !annotations.every(validAnnotation) ||
      annotations.some(note => note.text.length > 2000 || note.annotation?.length > 2000) ||
      annotations.reduce((n, note) => n + note.text.length, 0) > 8000) throw changed()
}

function basicItem(item, resources, running) {
  const { id, type } = item
  if (type === 'userMessage') {
    const images = []
    const parts = []
    for (const part of item.content) {
      if (part.type === 'skill' || part.type === 'mention') continue
      const image = part.type === 'localImage' && resources.register(part.path, true)
      if (image) images.push(image)
      else parts.push(part.type === 'text' ? part.text : '[附件]')
    }
    const original = parts.join('\n')
    const { text, files = [], annotations, ask } = promptParts(original)
    const uploads = files.every(isUpload)
    if (uploads) {
      for (const file of files) {
        const asset = resources.register(file)
        if (asset) images.push(asset)
      }
    }
    const visible = uploads || images.length || annotations ? text : original
    return { id, role: 'user', text: visible, ask, annotations, images, mentions: visibleMentions(item.content),
      attachments: images.length + item.content.filter(part => part.type === 'image').length }
  }
  if (type === 'agentMessage' || type === 'plan') {
    return {
      id, role: type === 'plan' ? 'plan' : 'agent', text: item.text, phase: item.phase,
      completedAtMs: item.completedAtMs, resources: resources.links(item.text)
    }
  }
  const status = item.status ?? (running ? 'inProgress' : 'completed')
  if (type === 'fileChange') return { id, role: 'changes', status, files: item.changes.map(fileView) }
  const tool = { id, role: 'tool', status, durationMs: item.durationMs }
  if (type === 'contextCompaction') return { ...tool, kind: type }
  if (type === 'commandExecution') {
    return { ...tool, kind: 'command', label: commandLabel(item.command), exitCode: item.exitCode,
      action: commandAction(item.commandActions) }
  }
  if (type === 'imageView' || type === 'imageGeneration') {
    const path = item.path ?? item.savedPath
    return { ...tool, kind: type, label: path && basename(path), image: resources.register(path, true) }
  }
  if (type === 'subAgentActivity') {
    return { ...tool, kind: 'call', label: '子智能体 · ' + item.agentPath, agentTool: item.kind }
  }
  if (type === 'webSearch') return { ...tool, kind: 'search', label: item.query?.slice(0, 300) }
  if (['mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall'].includes(type)) {
    const label = [item.server ?? item.namespace, item.tool].filter(Boolean).join(' · ')
    return { ...tool, kind: 'call', label, agentTool: type === 'collabAgentToolCall' ? item.tool : undefined }
  }
  if (type === 'reasoning') return
  return { id, role: 'system', kind: 'unknown', label: type,
    text: typeof item.text === 'string' ? item.text : typeof item.message === 'string' ? redact(item.message) : undefined }
}

function rememberAgents(current, item) {
  if (item.type === 'subAgentActivity') {
    const status = ['completed', 'interrupted'].includes(item.kind) ? item.kind : 'running'
    current.agents.set(item.agentThreadId, { name: item.agentPath, status })
  }
  if (item.type !== 'collabAgentToolCall') return
  for (const id of item.receiverThreadIds ?? []) {
    if (id === current.id) continue
    const previous = current.agents.get(id)
    current.agents.set(id, {
      ...previous, status: item.agentsStates?.[id]?.status ?? previous?.status ?? 'unknown',
      preview: previous?.preview || item.prompt?.slice(0, 160)
    })
  }
}

const standalone = join(homedir(), '.modex', 'standalone')

function turnView(turn, resources, detailed = false) {
  const tail = turn.items.at(-1)
  const compacting = turn.status === 'inProgress' && tail?.type === 'contextCompaction'
  const items = turn.items.map(item => itemView(item, resources, compacting && item === tail, detailed))
    .filter(Boolean).map((item, sequence) => Object.assign(item, { sequence }))
  if (turn.error?.message && turn.status === 'failed' && !items.some(item => item.sourceType === 'error')) {
    const error = { id: turn.id + '-error', type: 'error', status: 'failed', error: turn.error.message }
    items.push({ id: error.id, sourceType: 'error', role: 'tool', kind: 'error', layer: 'execution',
      sequence: items.length, status: 'failed', label: redact(error.error), issue: '本轮执行失败', issueCategory: 'turnError',
      activity: detailed ? activity(error) : undefined })
  }
  const thinking = turn.status === 'inProgress' && (!tail || tail.type === 'userMessage' || tail.type === 'reasoning')
  const summary = thinking && tail?.type === 'reasoning' ? summaryLabel(tail.summary?.at(-1)) : undefined
  return { id: turn.id, status: turn.status, error: turn.error?.message && redact(turn.error.message),
    startedAt: turn.startedAt, completedAt: turn.completedAt, durationMs: turn.durationMs, items, thinking, summary }
}

function textInput(text, attachments = [], annotations = []) {
  validateAnnotations(annotations)
  const notes = annotationHeader(annotations)
  const hasComment = annotations.some(note => note.annotation?.trim())
  if (typeof text !== 'string' || (!text.trim() && !attachments.length && !hasComment)) {
    throw new DisplayError('请添加附件或输入 1 至 16000 个字符。')
  }
  checkLength(text, notes.length)
  const input = []
  const files = []
  for (const attachment of attachments) {
    if (attachment.kind === 'image') input.push({ type: 'localImage', path: attachment.file })
    else files.push('- ' + attachment.file)
  }
  const fileHeader = files.length ? '# Files mentioned by the user:\n\n' + files.join('\n') + '\n\n' : ''
  const prefix = fileHeader || notes ? fileHeader + notes + '## My request:\n' : ''
  if (prefix || text.trim()) input.push({ type: 'text', text: prefix + text.trim(), text_elements: [] })
  return input
}

function messageInput(message, attachments, current) {
  const hasPolicy = typeof message.ask === 'boolean'
  if (hasPolicy && (message.mode === 'goal' || current.goal?.status === 'active')) {
    throw new DisplayError('请单独使用目标模式。')
  }
  const { text, annotations, mentions } = message
  const input = textInput(text, attachments, annotations)
  if (hasPolicy) {
    const prefix = message.ask ? askPrefix : noAskPrefix
    const part = input.find(item => item.type === 'text')
    if (part) part.text = prefix + part.text
    else input.push({ type: 'text', text: prefix + (message.ask ? '/ask' : ''), text_elements: [] })
  }
  return addMentions(input, current.cwd, current.peer, mentions, text, hasPolicy)
}

function checkLength(text, annotationLength) {
  const excess = excessCharacters(text, annotationLength)
  if (excess > 0) throw new DisplayError('还需删减 ' + excess + ' 个字符。')
}

const editing = new Set()
const stoppedInputs = new Map()

function finishInput(current) {
  const { turn, submitted } = current
  if (submitted?.id !== turn.id) return
  let message = turn.items.find(item => item.role === 'user')
  if (message && submitted.mentions && message.text === submitted.text) message.mentions = submitted.mentions
  if (turn.status === 'inProgress') return
  current.submitted = undefined
  if (turn.status !== 'interrupted') return
  if (message && turn.items.some(item => item.role === 'agent' && item.text)) return
  if (!message) {
    message = itemView(submitted.message, current.resources)
    turn.items.unshift(message)
  }
  turn.startedAt ??= submitted.startedAt
  turn.completedAt ??= Math.floor(Date.now() / 1000)
  turn.durationMs ??= Math.max(0, turn.completedAt - turn.startedAt) * 1000
  if (current.automaticTitle && message.text) setTitle(current, message.text.slice(0, 120))
  const { id, startedAt, completedAt, durationMs, status } = turn
  stoppedInputs.set(current.id, { first: submitted.first, id, startedAt, completedAt, durationMs, status,
    items: [{ ...submitted.message, id: message.id }] })
  if (stoppedInputs.size > 100) stoppedInputs.delete(stoppedInputs.keys().next().value)
}

function restoreStopped(threadId, turns, firstPage = false) {
  const stopped = stoppedInputs.get(threadId)
  if (!stopped) return turns
  if (firstPage && stopped.first && !turns.length) return [stopped]
  return turns.map(turn => {
    if (turn.id !== stopped.id || turn.status !== 'interrupted') return turn
    const user = turn.items.find(item => item.type === 'userMessage')
    let items = turn.items
    if (!user) items = [...stopped.items, ...items]
    else if (!user.content.some(part => part.type === 'skill')) {
      const original = stopped.items[0].content
      const refs = original.filter(part => part.type === 'skill')
      if (refs.length && original.find(part => part.type === 'text')?.text === user.content.find(part => part.type === 'text')?.text) {
        items = items.map(item => item === user ? { ...user, content: [...user.content, ...refs] } : item)
      }
    }
    return { ...turn, startedAt: turn.startedAt ?? stopped.startedAt, completedAt: turn.completedAt ?? stopped.completedAt,
      durationMs: turn.durationMs ?? stopped.durationMs, items }
  })
}

async function editedInput(message, text) {
  const [replacement] = textInput(text)
  const input = []
  const bodyLength = replacement.text.length
  let annotationLength = 0
  for (const part of message.content) {
    if (part.type === 'localImage') {
      const file = await stat(part.path).catch(() => null)
      if (!file?.isFile()) throw new DisplayError('原始图片已失效，请重新添加后发送。')
    }
    if (part.type !== 'text') {
      if (part.type !== 'skill' && part.type !== 'mention') input.push(part)
      continue
    }
    const { prefix, files, annotations } = promptParts(part.text)
    if (!prefix) continue
    if (!annotations && !files.every(isUpload) && !message.content.some(item => item.type === 'localImage')) continue
    for (const file of files.filter(isUpload)) {
      if (!await stat(file).catch(() => null)) throw new DisplayError('原始附件已失效，请重新添加后发送。')
    }
    if (annotations) annotationLength += annotationHeader(annotations).length
    replacement.text = prefix + replacement.text
  }
  checkLength(text, annotationLength)
  const refs = editedReferences(replacement, message.content, replacement.text.length - bodyLength)
  return [...input, replacement, ...refs]
}

function issueCount(turn) {
  return turn.items.filter(item => item.issue || item.activity?.issue).length
}

function issueTurns(turns) {
  return turns.map(turn => ({ turnId: turn.id, startedAt: turn.startedAt, count: issueCount(turn) }))
}

function taskDetail(turn, detailed) {
  const last = turn.items.findLast(item => item.text || item.label || item.files?.length)
  let files = turn.items.flatMap(item => item.files ?? [])
  if (turn.diff !== undefined) {
    files = turn.diff.split(/(?=^diff --git )/m).filter(Boolean).map(diff => fileView({ path: diff.split('\n', 1)[0], diff }))
  }
  return {
    turnId: turn.id, events: detailed ? trace(turn) : undefined,
    issues: issueCount(turn),
    status: turn.status, startedAt: turn.startedAt, completedAt: turn.completedAt,
    activity: redact(last?.text || last?.label || last?.files?.[0]?.path || '').trim().slice(0, detailed ? 1400 : 150),
    durationMs: turn.durationMs,
    request: detailed ? redact(turn.items.find(item => item.role === 'user')?.text ?? '').slice(0, 600) : undefined,
    tools: detailed ? turn.items.filter(item => item.activity?.tool).length : undefined,
    paths: detailed ? [...new Set(files.map(file => file.path))].slice(0, 18) : undefined,
    fileCount: new Set(files.map(file => file.path)).size,
    added: files.reduce((total, file) => total + file.added, 0),
    removed: files.reduce((total, file) => total + file.removed, 0)
  }
}

// A second app-server can see the replacement turn in the rollout before
// thread_history catches up. In that window Codex reports interrupted with
// neither a completion time nor a duration, even while the writer is working.
function pendingPreview(turn, updated) {
  if (!turn || turn.completedAt != null || turn.durationMs != null) return
  if (turn.status !== 'interrupted' && turn.status !== 'inProgress') return
  const recent = Math.max(turn.startedAt ?? 0, updated ?? 0) * 1000
  if (Date.now() - recent < 24 * 60 * 60 * 1000) return { turnId: turn.id, inferred: true }
}

// A different app-server can report the live tail as interrupted while the
// history database still identifies this exact turn as running.
export function externalTurn(turn, turnId) {
  if (turnId && turn?.id === turnId && turn.status === 'interrupted') return { ...turn, status: 'inProgress' }
  return turn
}

function mergeLiveTurn(saved, live) {
  const items = new Map(saved.items.map(item => [item.id, item]))
  for (const item of live.items) {
    const stored = items.get(item.id)
    if (!stored || stored.status === 'inProgress' || item.text?.length > stored.text?.length) items.set(item.id, item)
  }
  const latest = saved.status === 'inProgress' ? live : saved
  return { ...latest, diff: live.diff, items: [...items.values()] }
}

const pageSize = 40
const recentTurns = { limit: pageSize, sortDirection: 'desc', itemsView: 'full' }

async function turnPage(peer, threadId, cursor, itemsView = recentTurns.itemsView) {
  const page = await peer.call('thread/turns/list', { threadId, cursor, ...recentTurns, itemsView })
  if (!Array.isArray(page?.data)) throw Object.assign(changed(), { unsupported: true })
  if (cursor && page.nextCursor === cursor) throw changed()
  return page
}

async function readThread(peer, threadId, resume = false, itemsView = recentTurns.itemsView) {
  let result
  if (resume) {
    try {
      result = await peer.call('thread/resume', { threadId, excludeTurns: true, initialTurnsPage: { ...recentTurns, itemsView } })
    } catch (error) {
      if (!error.invalidParams && !error.unsupported) throw error
      result = await peer.call('thread/resume', { threadId })
    }
  } else result = await peer.call('thread/read', { threadId, includeTurns: false })
  // Older servers may ignore excludeTurns or not implement the paging method.
  if (!result.initialTurnsPage && result.thread.turns?.length) return result
  let page = result.initialTurnsPage
  if (!page) {
    try {
      page = await turnPage(peer, threadId, undefined, itemsView)
    } catch (error) {
      if (!error.unsupported && !error.invalidParams && result.thread.historyMode !== 'legacy') throw error
      const { thread } = await peer.call('thread/read', { threadId, includeTurns: true })
      return { ...result, thread }
    }
  }
  result.thread.turns = page.data.slice().reverse()
  result.historyCursor = page.nextCursor
  return result
}

export class Session {
  peers = new Map()
  projects = new Set()
  external = new Map()
  closed = false

  constructor(sources, projects, publish, track = () => {}, decisions = new DecisionHistory()) {
    this.track = track
    this.defaults = projects
    this.sources = sources
    this.publish = publish
    this.decisions = decisions
    this.onDecision = (peer, threadId, record) => {
      const current = this.current
      if (current?.id !== threadId || decisions.key(current.peer, threadId) !== decisions.key(peer, threadId)) return
      if (record.status !== 'uncertain') current.questions = current.questions.filter(request =>
        request.turnId !== record.turnId || request.id !== record.requestId)
      if (current.turn?.id === record.turnId) {
        current.turn = this.withDecisions(current.turn, current.peer, current.id)
        this.update(true)
      } else this.publish({ event: 'threadChanged', threadId })
    }
    decisions.listeners.add(this.onDecision)
  }

  withDecisions(turn, peer, threadId) {
    return mergeDecisions(turn, this.decisions.records(peer, threadId))
  }

  async decisionTurnIds(peer, threadId) {
    const result = await readThread(peer, threadId, false, 'notLoaded')
    const ids = new Set(result.thread.turns.map(turn => turn.id))
    let cursor = result.historyCursor
    while (cursor) {
      const page = await turnPage(peer, threadId, cursor, 'notLoaded')
      for (const turn of page.data) ids.add(turn.id)
      cursor = page.nextCursor
    }
    return ids
  }

  async forkDecisions(peer, threadId, targetId) {
    if (!this.decisions.records(peer, threadId).length) return
    await this.decisions.flush()
    const ids = await this.decisionTurnIds(peer, targetId)
    await this.decisions.fork(peer, threadId, targetId, ids)
  }

  close() {
    this.closed = true
    this.decisions.listeners.delete(this.onDecision)
    clearTimeout(this.timer)
    for (const peer of this.peers.values()) peer.close()
    this.peers.clear()
  }

  async list(full = true, includeArchived = false) {
    const results = await Promise.allSettled(this.sources.map(async ({ name, address, dial = connect }) => {
      let peer = this.peers.get(name)
      if (!peer) {
        peer = await dial(name, address, (source, packet) => this.receive(source, packet), source => {
          if (source !== this.peers.get(name)) return
          this.peers.delete(name)
          if (source === this.current?.peer) {
            this.current = undefined
            this.publish({ event: 'disconnected' })
          }
        })
        if (this.closed) return peer.close()
        peer.threads = new Map()
        this.peers.set(name, peer)
      }
      await refresh(peer, full)
      if (full) {
        peer.projects = await projectList(peer).catch(() => [])
      }
      return peer
    }))
    const peers = results.filter(result => result.status === 'fulfilled' && result.value).map(result => result.value)
    const homes = [...new Set(peers.map(peer => peer.home))]
    const running = await Promise.all(homes.map(runningTurns))
    this.external = new Map(running.flatMap(turns => [...turns]))
    const threads = new Map()
    this.projects = new Set(this.defaults)
    for (const peer of peers) {
      for (const thread of peer.threads.values()) {
        if (thread.id === this.current?.id && thread.automaticTitle) {
          thread.title = this.current.title
          thread.automaticTitle = this.current.automaticTitle
        }
        const previous = threads.get(thread.id)
        if (peer.loaded.has(thread.id)) {
          threads.set(thread.id, previous?.owner
            ? { ...thread, status: 'conflict', owner: 'conflict' }
            : { ...thread, owner: peer.name })
        } else if (!previous || (!previous.owner && previous.updated < thread.updated)) {
          const active = this.external.get(thread.id)
          threads.set(thread.id, { ...thread, status: active ? 'active' : 'history', externalTurnId: active?.turnId })
        }
      }
    }
    const serverProjects = peers.flatMap(peer => peer.projects ?? [])
    let archive
    if (includeArchived) {
      const pages = await Promise.all(peers.map(peer => listThreads(peer, true, true)))
      archive = new Map(pages.flatMap(page => [...page]))
    }
    const all = archive ? new Map([...threads, ...archive]) : threads
    const catalog = full ? await desktopCatalog(peers[0]?.home, this.defaults, all, serverProjects) : {}
    if (archive) {
      catalog.pinned = catalog.pinned.filter(id => threads.has(id))
      catalog.archived = [...archive.values()].sort((a, b) => b.updated - a.updated)
    }
    if (full) {
      for (const group of catalog.workspaces) for (const path of group.roots) this.projects.add(path)
      if (!this.projects.size) this.projects.add(process.cwd())
    }
    const preview = this.current
    if (preview && !preview.archived && peers.includes(preview.peer)) {
      const latest = threads.get(preview.id)
      const active = this.external.get(preview.id)
      const changed = active?.turnId !== preview.external?.turnId || active?.lastItemMs !== preview.external?.lastItemMs
      const switched = latest?.owner && latest.owner !== 'conflict' && latest.owner !== preview.owner
      const unloaded = preview.following && !preview.peer.loaded.has(preview.id)
      if (switched || unloaded || preview.closedByServer) {
        const view = await this.open({ threadId: preview.id, action: 'open' }).catch(() => null)
        if (view) this.publish({ event: 'update', view })
      } else if (preview.reverted || (!preview.following && !latest?.owner &&
          (changed || latest && (latest.updated !== preview.updated || latest.status !== preview.status)))) {
        await this.refreshSnapshot(preview).catch(() => {})
      } else if (preview.turn?.status === 'interrupted' && latest?.owner !== 'conflict') {
        // A stop, revert and resend can share one second in the thread list.
        const page = await preview.peer.call('thread/turns/list', {
          threadId: preview.id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded'
        }).catch(() => null)
        const last = page?.data[0]
        if (page && (last?.id !== preview.turn?.id || last?.status !== preview.turn?.status)) {
          await this.refreshSnapshot(preview).catch(() => {})
        }
      }
      // Keep the list result consistent with the snapshot just sent to the client.
      const selected = this.current
      if (latest && !latest.owner && selected?.id === preview.id && !selected.following) {
        latest.status = selected.status
        latest.externalTurnId = selected.external?.turnId
      }
    }
    return {
      ...catalog, standalone, sources: peers.map(peer => peer.name), projects: [...this.projects],
      threads: [...threads.values()].sort((left, right) => right.updated - left.updated)
    }
  }

  async refreshSnapshot(preview) {
    const revision = preview.revision
    const result = await readThread(preview.peer, preview.id)
    if (this.current !== preview || revision !== preview.revision) return
    const tail = result.thread.turns.at(-1)
    if (preview.external?.inferred && !this.external.has(preview.id) &&
        pendingPreview(tail, result.thread.updatedAt) && tail.id === preview.turn.id &&
        result.thread.updatedAt === preview.updated &&
        isDeepStrictEqual(turnView({ ...tail, status: 'inProgress' }, preview.resources), preview.turn)) return
    const view = this.select(result.thread, preview.peer, preview.following, result)
    this.publish({ event: 'update', view })
  }

  async board(ids, detailed = false, cursor) {
    if (!Array.isArray(ids) || ids.length > (detailed || cursor ? 1 : 20)) throw changed()
    if (cursor != null && (typeof cursor !== 'string' || !cursor || cursor.length > 4096)) throw changed()
    const results = await Promise.allSettled([...new Set(ids)].map(async id => {
      const peers = [...this.peers.values()].filter(peer => peer.threads.has(id))
      const peer = peers.find(source => source.loaded.has(id)) ?? peers[0]
      if (!peer) return
      const thread = peer.threads.get(id)
      const current = !cursor && this.current?.id === id && this.current.peer === peer ? this.current : undefined
      const { data, nextCursor } = await peer.call('thread/turns/list', {
        threadId: id, cursor, limit: detailed || cursor ? 6 : 1, itemsView: 'full', deferImages: true
      }).catch(error => {
        if (!current?.following || current.turn?.status !== 'inProgress') throw error
        return { data: [] }
      })
      const resources = new Resources(thread.cwd)
      const turns = data.map(turn => this.withDecisions(turnView(turn, resources, detailed), peer, id))
      if (!detailed && cursor) return { id, nextCursor, issueTurns: issueTurns(turns) }
      if (current?.following && current.turn) {
        if (current.turn.id === turns[0]?.id) turns[0] = mergeLiveTurn(turns[0], current.turn)
        else if (!turns.length || current.turnIds.has(turns[0].id) || current.turn.status === 'inProgress') turns.unshift(current.turn)
        if (detailed && current.turn.id === turns[0].id && current.approvals.length) {
          const first = turns[0] = { ...turns[0], items: [...turns[0].items, ...current.approvals] }
          first.items.sort((a, b) => (a.activity?.startedAtMs ?? 0) - (b.activity?.startedAtMs ?? 0))
        }
      }
      if (!turns.length) return detailed ? undefined : { id }
      const result = { id, nextCursor, ...taskDetail(turns[0], detailed) }
      if (current?.following) {
        if (!current.automaticTitle) result.title = current.title
        result.state = current.turn?.status === 'inProgress' && current.approvals.some(item => item.activity.status === 'pending') ? 'approval' :
          current.questions.length ? 'waiting' : current.status
      }
      if (detailed) result.recent = turns.slice(1).map(turn => taskDetail(turn, true))
      else result.issueTurns = issueTurns(turns.slice(1))
      return result
    }))
    if ((detailed || cursor) && results[0]?.status === 'rejected') throw results[0].reason
    return results.flatMap(result => result.value ? [result.value] : [])
  }

  async agents(threadId, agentId, transcriptOnly = false) {
    const current = this.current
    if (!current || current.id !== threadId) throw changed()
    const { peer } = current
    const children = new Map()
    let cursor
    do {
      const page = await peer.call('thread/list', {
        ...listParams, parentThreadId: threadId, sourceKinds: ['subAgent', 'subAgentThreadSpawn'], cursor
      })
      for (const thread of page.data) {
        const spawn = thread.source?.subagent?.thread_spawn
        if ((thread.parentThreadId ?? spawn?.parent_thread_id) !== threadId) continue
        children.set(thread.id, {
          id: thread.id, name: thread.agentNickname || spawn?.agent_nickname || thread.agentRole || thread.id,
          role: thread.agentRole, status: thread.status?.type === 'systemError' ? 'failed' : statusOf(thread.status),
          preview: threadTitle(thread).title
        })
      }
      cursor = page.nextCursor
    } while (cursor)
    for (const [id, fallback] of current.agents) {
      const child = children.get(id)
      if (!child) children.set(id, { id, name: fallback.name || id, ...fallback })
      else {
        if (child.status === 'unknown' && fallback.status) child.status = fallback.status
        if (fallback.name) child.name = fallback.name
      }
    }
    if (!agentId) return [...children.values()]
    if (!children.has(agentId)) throw changed()
    const { thread } = await peer.call('thread/read', { threadId: agentId, includeTurns: true })
    const parent = thread.parentThreadId ?? thread.source?.subagent?.thread_spawn?.parent_thread_id
    if (parent && parent !== threadId) throw changed()
    return thread.turns.map(turn => {
      const view = turnView(turn, current.resources)
      // The read-only agent transcript shows the command and exit code, without a terminal.
      if (transcriptOnly) {
        for (const item of view.items) if (item.kind === 'command') delete item.output
      }
      return view
    })
  }

  async projectPeer(source, cwd) {
    const peer = this.peers.get(source)
    if (!peer || (cwd !== standalone && !this.projects.has(cwd))) throw changed()
    if (cwd === standalone) await mkdir(cwd, { recursive: true })
    return peer
  }

  async modelChoices({ threadId, source, cwd }) {
    if (threadId) {
      const current = this.current
      if (!current?.following || current.id !== threadId) throw changed()
      current.models = await availableModels(current.peer, current.provider)
      return { models: current.models, model: current.model, effort: current.effort }
    }
    const peer = await this.projectPeer(source, cwd)
    const { config } = await peer.call('config/read', { cwd, includeLayers: false })
    const models = await availableModels(peer, config.model_provider)
    peer.newChat = { cwd, models }
    return {
      models,
      model: config.model ?? models.find(entry => entry.isDefault)?.id,
      effort: config.model_reasoning_effort
    }
  }

  async owner(threadId) {
    const peers = [...this.peers.values()]
    const owners = (await Promise.all(peers.map(async peer => {
      const ids = await loadedIds(peer)
      return ids.has(threadId) ? peer : null
    }))).filter(Boolean)
    if (owners.length > 1) throw new DisplayError('多个服务已加载此会话，请先在 Codex 中确认归属。')
    return owners[0]
  }

  detach() {
    const previous = this.current
    this.current = undefined
    clearTimeout(this.timer)
    this.timer = undefined
    if (previous?.following) {
      previous.peer.call('thread/unsubscribe', { threadId: previous.id }).catch(() => {})
    }
  }

  async reader(threadId, archived = false) {
    if (typeof threadId !== 'string' || !threadId) throw changed()
    const peers = [...this.peers.values()]
    const known = peers.find(peer => peer.threads.has(threadId))
    if (known && !archived) return known
    for (const peer of peers) {
      const page = await peer.call('thread/list', { ...listParams, archived, includedThreadIds: [threadId] })
      if (page.data.some(thread => thread.id === threadId)) return peer
    }
    throw changed()
  }

  async archive(threadId, restore, remove = false) {
    if (editing.has(threadId)) throw changed()
    editing.add(threadId)
    try {
      if (restore) {
        const peer = await this.reader(threadId, true)
        await peer.call('thread/unarchive', { threadId })
      } else {
        const reader = await this.reader(threadId)
        const peer = await this.owner(threadId) ?? reader
        const { thread } = await peer.call('thread/read', { threadId, includeTurns: false })
        if (thread.status?.type === 'active' || (await runningTurns(peer.home)).has(threadId)) {
          throw new DisplayError('请在任务结束后归档此会话。')
        }
        await peer.call(remove ? 'thread/delete' : 'thread/archive', { threadId })
        if (remove) {
          stoppedInputs.delete(threadId)
          await this.decisions.remove(peer, threadId)
        }
      }
      this.forget(threadId)
    } finally {
      editing.delete(threadId)
    }
  }

  forget(threadId) {
    if (this.current?.id === threadId) this.detach()
    for (const peer of this.peers.values()) peer.threads.delete(threadId)
  }

  async open({ threadId, action }) {
    if (action === 'previewArchive') {
      const peer = await this.reader(threadId, true)
      const result = await readThread(peer, threadId)
      return this.select(result.thread, peer, false, { ...result, archived: true })
    }
    const reader = await this.reader(threadId)
    const owner = await this.owner(threadId)
    const peer = owner ?? reader
    if (!owner && action === 'resume' && (await runningTurns(peer.home)).has(threadId)) {
      throw new DisplayError('此会话仍在 Codex 中运行，请在任务结束后继续。')
    }
    const following = Boolean(owner) || action === 'resume'
    const result = await readThread(peer, threadId, following)
    if (this.decisions.records(peer, threadId).length && result.thread.status?.type !== 'active') {
      await this.decisions.retain(peer, threadId, await this.decisionTurnIds(peer, threadId))
    }
    const view = this.select(result.thread, peer, following, result)
    if (following) {
      const data = await peer.call('thread/goal/get', { threadId }).catch(() => null)
      if (data && this.current?.id === threadId) view.goal = this.current.goal = data.goal
    }
    return view
  }

  async history({ threadId, cursor }) {
    const view = this.current
    if (!cursor || view?.id !== threadId || cursor !== view.historyCursor) throw changed()
    let older, nextCursor
    if (view.legacyTurns) {
      const end = Number(cursor)
      const start = Math.max(0, end - pageSize)
      older = view.legacyTurns.slice(start, end)
      nextCursor = start ? String(start) : null
    } else {
      const page = await turnPage(view.peer, threadId, cursor)
      older = page.data.reverse()
      nextCursor = page.nextCursor
    }
    if (view !== this.current || view.historyCursor !== cursor) throw changed()
    const unseen = restoreStopped(threadId, older).filter(turn => !view.turnIds.has(turn.id))
    const turns = unseen.map(turn => this.withDecisions(turnView(turn, view.resources), view.peer, threadId))
    for (const turn of unseen) {
      for (const item of turn.items) rememberAgents(view, item)
    }
    view.turnIds = new Set([...turns.map(turn => turn.id), ...view.turnIds])
    view.historyCursor = nextCursor ?? null
    return { turns, historyCursor: view.historyCursor }
  }

  select(thread, peer, following, result = {}) {
    thread = { ...thread, turns: restoreStopped(thread.id, thread.turns, !result.historyCursor) }
    const info = summary(thread)
    info.model = result.model ?? info.model
    info.effort = result.reasoningEffort ?? info.effort
    if (result.archived) info.archived = true
    else peer.threads.set(thread.id, info)
    const sameThread = this.current?.id === thread.id && this.current.cwd === thread.cwd
    let historyCursor = result.historyCursor ?? null
    let legacyTurns
    if (!historyCursor && thread.turns.length > pageSize) {
      legacyTurns = thread.turns
      historyCursor = String(legacyTurns.length - pageSize)
      thread = { ...thread, turns: legacyTurns.slice(-pageSize) }
    }
    const prior = sameThread && this.current.peer === peer ? this.current : undefined
    // Keep resource URLs usable for older pages only while the previous tail is still present.
    const retainBefore = Boolean(historyCursor && !legacyTurns && !prior?.legacyTurns && !prior?.reverted &&
      prior?.turnIds.has(thread.turns[0]?.id) && thread.turns.some(entry => entry.id === prior.turn?.id))
    const resources = retainBefore ? prior.resources : new Resources(thread.cwd, sameThread ? this.current.resources.urls : undefined)
    const tail = thread.turns.at(-1)
    const external = following || info.archived ? undefined :
      this.external.get(thread.id) ?? pendingPreview(tail, info.updated)
    const turns = thread.turns.map(turn => {
      return this.withDecisions(turnView(turn === tail ? externalTurn(turn, external?.turnId) : turn, resources), peer, thread.id)
    })
    const turn = turns.at(-1)
    if (info.automaticTitle && !historyCursor) {
      const first = turns[0]?.items.find(item => item.role === 'user')
      const title = first?.text.trim().slice(0, 120) || first?.images[0]?.name
      if (title) setTitle(info, title)
    }
    const ids = retainBefore ? [...prior.turnIds] : []
    if (retainBefore) {
      ids.length = ids.indexOf(turns[0].id)
      historyCursor = prior.historyCursor
    }
    const current = {
      ...info, following, peer, turn, resources, external,
      questions: [], approvals: [], agents: retainBefore ? prior.agents : new Map(),
      mode: result.collaborationMode?.mode, goal: undefined,
      turnIds: new Set([...ids, ...turns.map(entry => entry.id)]), historyCursor, legacyTurns,
      provider: result.modelProvider ?? thread.modelProvider,
      status: following ? info.status : external ? 'active' : 'history',
      owner: following ? peer.name : null
    }
    for (const entry of thread.turns) for (const item of entry.items) rememberAgents(current, item)
    if (following && turn?.status === 'inProgress') {
      if (current.status === 'idle') current.status = 'active'
      current.noAsk = turn.items.findLast(item => item.ask != null)?.ask === false
      restoreUploads(thread.id, thread.turns.at(-1))
    }
    if (this.current?.id === thread.id && this.current.peer === peer) {
      current.goal = this.current.goal
      current.mode ??= this.current.mode
      if (following && current.turn?.id === this.current.turn?.id) {
        current.submitted = this.current.submitted
        if (current.turn) finishInput(current)
        current.noAsk = this.current.noAsk
        current.skippedQuestions = this.current.skippedQuestions
        current.questions = this.current.questions
        current.approvals = this.current.approvals
      }
      if (current.provider === this.current.provider) current.models = this.current.models
    } else {
      this.detach()
    }
    this.current = current
    if (following) this.track(current)
    return { ...info, ...this.state(), turns, historyCursor, retainBefore, following, owner: current.owner,
      externalTurnId: external?.turnId, inferredActivity: Boolean(external?.inferred) }
  }

  state() {
    const { id, status, turn, questions, model, effort, title, automaticTitle, goal, mode, updated } = this.current
    return { id, status, turn, questions, model, effort, title, automaticTitle, goal, mode, updated }
  }

  update(immediate = false) {
    if (immediate) {
      clearTimeout(this.timer)
      this.timer = undefined
      if (this.current) this.publish({ event: 'update', view: this.state() })
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.update(true), 60)
    }
  }

  receive(peer, packet) {
    const { method, params } = packet
    const current = this.current
    if (!current?.following || peer !== current.peer || params?.threadId !== current.id) return
    const turn = current.turn
    current.revision = (current.revision ?? 0) + 1
    current.updated = Math.floor(Date.now() / 1000)
    if (method === 'thread/reverted' || method === 'thread/closed') {
      if (method === 'thread/reverted') {
        current.reverted = true
        stoppedInputs.delete(current.id)
      } else current.closedByServer = true
      this.publish({ event: 'threadChanged', threadId: current.id })
      return
    }
    if (method === 'thread/goal/updated') {
      current.goal = params.goal
    } else if (method === 'thread/goal/cleared') {
      current.goal = null
    } else if (method === 'thread/settings/updated') {
      const settings = params.threadSettings
      current.mode = settings.collaborationMode?.mode ?? current.mode
      current.model = settings.model
      current.effort = settings.effort
    } else if (method === 'thread/name/updated') {
      if (params.threadName != null) setTitle(current, params.threadName)
    } else if (method === 'thread/status/changed') {
      current.status = statusOf(params.status)
      if (current.noAsk && current.status === 'waiting') current.status = 'active'
    } else if (method === 'turn/started') {
      if (turn?.id === params.turn.id) {
        current.turn = mergeLiveTurn(turnView(params.turn, current.resources), turn)
      } else {
        current.status = 'active'
        current.reasoningSummary = undefined
        current.turn = turnView(params.turn, current.resources)
        const policy = current.turn.items.findLast(item => item.ask != null)?.ask
        current.noAsk = policy == null ? current.startingNoAsk : !policy
        current.skippedQuestions = undefined
        current.turn.startedAt ??= Math.floor(Date.now() / 1000)
        current.turnIds.add(params.turn.id)
        current.approvals = []
        current.questions = []
      }
    } else if (method === 'serverRequest/resolved') {
      current.questions = current.questions.filter(request => request.id !== params.requestId)
      const approval = current.approvals.find(item => item.id === params.requestId)
      if (approval) approval.activity.status = 'resolved'
    } else if (method === 'turn/completed' && turn?.id === params.turn.id) {
      turn.thinking = false
      turn.summary = undefined
      current.reasoningSummary = undefined
      turn.activeStep = undefined
      turn.status = params.turn.status
      turn.completedAt = params.turn.completedAt
      turn.durationMs = params.turn.durationMs
      turn.error = params.turn.error?.message && redact(params.turn.error.message)
      // After a mid-turn resume Codex can send only the items seen since subscribing.
      if (params.turn.items.length || params.turn.error) {
        for (const item of params.turn.items) rememberAgents(current, item)
        const savedUser = params.turn.items.some(item => item.type === 'userMessage')
        const items = new Map(turn.items.filter(item => !savedUser || item.id !== turn.id + '-input').map(item => [item.id, item]))
        for (const item of turnView(params.turn, current.resources).items) items.set(item.id, item)
        turn.items = [...items.values()]
      }
      current.turn = this.withDecisions(turn, peer, current.id)
      finishInput(current)
      current.status = 'idle'
      current.noAsk = false
      current.skippedQuestions = undefined
      current.questions = []
      for (const item of current.approvals) item.activity.status = 'resolved'
    } else if (!turn || turn.id !== params.turnId || turn.status !== 'inProgress') {
      return
    } else if (method === 'thread/compacted') {
      const item = turn.items.findLast(item => item.kind === 'contextCompaction')
      if (item) item.status = 'completed'
    } else if (method.endsWith('/requestApproval') && packet.id != null) {
      current.approvals.push({ id: packet.id, role: 'approval', activity: activity({ type: 'approval', status: 'pending',
        startedAtMs: Date.now(), arguments: { reason: params.reason, command: params.command, cwd: params.cwd } }) })
    } else if (method === 'turn/plan/updated') {
      turn.activeStep = progressText(params.plan.find(step => step.status === 'inProgress')?.step)
    } else if (method === 'item/mcpToolCall/progress') {
      const tool = turn.items.find(item => item.id === params.itemId && item.kind === 'call')
      if (tool?.status !== 'inProgress') return
      tool.progress = progressText(params.message)
    } else if (method === 'item/commandExecution/outputDelta') {
      const command = turn.items.find(item => item.id === params.itemId && item.kind === 'command')
      if (!command) return
      command.output = redact((command.output ?? '') + params.delta).slice(-16000)
    } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/summaryPartAdded') {
      const { itemId, summaryIndex, delta } = params
      const previous = current.reasoningSummary
      const samePart = previous?.turnId === turn.id && previous.itemId === itemId && previous.index === summaryIndex
      const text = ((samePart ? previous.text : '') + (delta ?? '')).slice(0, 300)
      current.reasoningSummary = { turnId: turn.id, itemId, index: summaryIndex, text }
      const label = summaryLabel(text)
      if (turn.thinking && turn.summary === label) return
      turn.summary = label
      turn.thinking = true
    } else if (method.startsWith('item/reasoning/')) {
      if (turn.thinking) return
      turn.thinking = true
      return this.update(true)
    } else if (method === 'item/agentMessage/delta' || method === 'item/plan/delta') {
      turn.thinking = false
      turn.summary = undefined
      let item = turn.items.find(entry => entry.id === params.itemId)
      if (!item) {
        const role = method === 'item/plan/delta' ? 'plan' : 'agent'
        item = { role, sourceType: role === 'plan' ? 'plan' : 'agentMessage',
          layer: 'output', sequence: (turn.items.at(-1)?.sequence ?? -1) + 1, status: 'inProgress', id: params.itemId, text: '' }
        turn.items.push(item)
      }
      const first = !item.text
      item.text += params.delta
      if (params.delta.includes(')')) item.resources = current.resources.links(item.text)
      if (first || this.timer) return this.update(true)
      this.publish({
        event: 'delta', threadId: current.id, turnId: turn.id, itemId: item.id, delta: params.delta,
        resources: params.delta.includes(')') ? item.resources : undefined
      })
      return
    } else if (method === 'item/started' || method === 'item/completed') {
      const started = method === 'item/started'
      rememberAgents(current, params.item)
      if (params.item.type === 'reasoning') {
        current.reasoningSummary = undefined
        turn.summary = started ? summaryLabel(params.item.summary?.at(-1)) : undefined
        turn.thinking = started
        return this.update(true)
      }
      if (started) {
        turn.thinking = false
        turn.summary = undefined
      }
      const item = itemView(params.item, current.resources, started)
      if (!item) return
      if (item.role === 'user' && current.automaticTitle) {
        const title = item.text.trim().slice(0, 120) || item.images[0]?.name
        if (title) setTitle(current, title)
        else current.title = '附件会话'
      }
      const index = turn.items.findIndex(entry => entry.id === item.id)
      item.sequence = index < 0 ? (turn.items.at(-1)?.sequence ?? -1) + 1 : turn.items[index].sequence
      if (index < 0) turn.items.push(item)
      else if (method === 'item/completed') turn.items[index] = item
      if (item.role === 'user') {
        if (item.ask != null) current.noAsk = !item.ask
        finishInput(current)
      }
    } else if (method === 'turn/diff/updated') {
      turn.diff = params.diff.slice(0, 100000)
      turn.clipped = params.diff.length > 100000
    } else if (method === 'item/tool/requestUserInput' && packet.id != null) {
      let stored
      try {
        stored = this.decisions.find(peer, current.id, turn.id, packet.id)
      } catch {
        this.publish({ event: 'error', message: '无法读取提问记录，请刷新后核对。' })
        return
      }
      if (stored && stored.status !== 'uncertain') return
      const secret = params.questions.some(question => question.isSecret)
      const fields = params.questions.map(({ id, header, question, options, isOther }) => ({ id, header, question, options, isOther }))
      const request = { id: packet.id, turnId: turn.id, fields, afterItemId: turn.items.at(-1)?.id,
        position: turn.items.length, createdAtMs: Date.now() }
      if (current.noAsk) {
        // An empty answer map declines the questionnaire without choosing for the user.
        current.skippedQuestions ??= new Set()
        if (!current.skippedQuestions.has(packet.id)) {
          current.skippedQuestions.add(packet.id)
          const send = () => {
            if (this.current !== current || current.turn?.id !== request.turnId || current.turn.status !== 'inProgress') throw changed()
            return peer.send({ id: packet.id, result: { answers: {} } })
          }
          if (secret) Promise.resolve(send()).catch(() => current.skippedQuestions?.delete(packet.id))
          else this.decisions.submit(peer, current.id, request, {}, send, true).catch(() => {
            current.skippedQuestions?.delete(packet.id)
            this.publish({ event: 'error', message: '无法保存提问记录，请刷新后核对。' })
          })
        }
        return
      }
      if (secret) return
      if (current.questions.some(request => request.id === packet.id)) return
      current.questions.push(request)
    } else {
      return
    }
    if (['turn/started', 'turn/completed', 'thread/status/changed', 'item/tool/requestUserInput',
      'serverRequest/resolved'].includes(method) || method.endsWith('/requestApproval')) {
      this.track(current, method)
    }
    this.update(method === 'turn/completed' || method === 'turn/started' ||
      params.item?.type === 'userMessage' || params.item?.type === 'contextCompaction')
  }

  async edit({ threadId, turnId, latest, original, text, branch }) {
    const current = this.current
    if (current?.archived || current?.id !== threadId || !current.turnIds.has(turnId) || latest !== current.turn?.id) throw changed()
    if (editing.has(threadId)) throw changed()
    editing.add(threadId)
    let release
    try {
      const owner = await this.owner(threadId)
      const peer = owner ?? current.peer
      const result = await readThread(peer, threadId, true)
      const { thread } = result
      const empty = !thread.turns.length && !result.historyCursor
      thread.turns = restoreStopped(threadId, thread.turns, empty)
      const last = thread.turns.at(-1)
      if (last?.id !== latest || last.status === 'inProgress' || statusOf(thread.status) !== 'idle') throw changed()
      if (branch !== (thread.historyMode !== 'paginated')) throw changed()
      let index = thread.turns.findIndex(entry => entry.id === turnId)
      const needsHistory = index <= 0 && result.historyCursor
      // Keep only the target and its immediate history while checking a distant edit.
      while (index <= 0 && result.historyCursor) {
        const target = index === 0 ? thread.turns[0] : undefined
        const page = await turnPage(peer, threadId, result.historyCursor)
        thread.turns = restoreStopped(threadId, page.data.reverse())
        if (target) thread.turns.push(target)
        result.historyCursor = page.nextCursor
        index = thread.turns.findIndex(entry => entry.id === turnId)
      }
      if (index < 0) throw changed()
      const message = thread.turns[index].items.find(item => item.type === 'userMessage')
      if (!message || itemView(message, current.resources).text !== original) throw changed()
      release = holdEditUploads(message)
      const input = await editedInput(message, text)
      let view
      if (branch) {
        const fork = index > 0
          ? await peer.call('thread/fork', { threadId, lastTurnId: thread.turns[index - 1].id })
          : await peer.call('thread/start', { cwd: thread.cwd, model: thread.model, historyMode: 'paginated' })
        if (index > 0) await this.forkDecisions(peer, threadId, fork.thread.id)
        view = this.select(fork.thread, peer, true, fork)
      } else {
        // Fetching older pages can take long enough for another client to start a turn.
        if (needsHistory) {
          const page = await peer.call('thread/turns/list', {
            threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded'
          })
          const newest = page.data?.[0]
          if (newest?.id !== latest || newest.status === 'inProgress') throw changed()
        }
        if (this.closed || this.current !== current || current.turn?.id !== latest || current.reverted || current.closedByServer) throw changed()
        if (!empty) await peer.call('thread/revert', { threadId, beforeTurnId: turnId })
        if (this.decisions.records(peer, threadId).length) {
          await this.decisions.retain(peer, threadId, await this.decisionTurnIds(peer, threadId))
        }
        if (stoppedInputs.get(threadId)?.id === turnId) stoppedInputs.delete(threadId)
        thread.turns.length = index
        view = this.select(thread, peer, true, result)
      }
      const selected = this.current
      const edited = { type: 'userMessage', content: input }
      restoreUploads(selected.id, { items: [edited] })
      try {
        await this.startTurn(selected, input)
      } catch (error) {
        if (!error.uncertain) releaseUploads(selected.id)
        const message = error.uncertain ? '发送结果待确认，请刷新后核对。' : '发送失败，请从修改副本恢复。'
        const failure = new DisplayError((branch ? '已创建新会话。' : '已撤回原消息和后续轮次。') + message)
        failure.uncertain = error.uncertain
        failure.recoverEdit = true
        failure.recoveryView = view
        throw failure
      }
      return { ...view, ...this.state(), turns: [...view.turns, selected.turn] }
    } finally {
      release?.()
      editing.delete(threadId)
    }
  }

  async startTurn(current, input, options = {}) {
    const { peer, id: threadId, turn } = current
    // turn/started and the first question can arrive before the start acknowledgement.
    const noAsk = input.some(part => part.type === 'text' && part.text.startsWith(noAskPrefix))
    current.startingNoAsk = noAsk
    let result
    try {
      result = await peer.call('turn/start', { threadId, input, ...options })
    } finally {
      current.startingNoAsk = undefined
    }
    if (options.collaborationMode) current.mode = options.collaborationMode.mode
    if (options.model) {
      current.model = options.model
      current.effort = options.effort
    }
    if (current.turn === turn || current.turn?.id === result.turn.id) {
      const started = turnView(result.turn, current.resources)
      if (current.turn?.id !== started.id) {
        current.noAsk = started.status === 'inProgress' && noAsk
        current.skippedQuestions = undefined
      }
      current.turn = current.turn?.id === result.turn.id
        ? mergeLiveTurn(started, current.turn)
        : started
      current.turn.startedAt ??= Math.floor(Date.now() / 1000)
      const message = { id: result.turn.id + '-input', type: 'userMessage', content: input }
      const mentions = visibleMentions(input)
      current.submitted = { id: result.turn.id, first: !turn && !current.historyCursor, startedAt: current.turn.startedAt,
        message, mentions, text: mentions && itemView(message, current.resources).text }
      finishInput(current)
      current.turnIds.add(result.turn.id)
      if (current.turn.status !== 'inProgress') current.status = 'idle'
      else if (!['approval', 'waiting'].includes(current.status)) current.status = 'active'
      this.track(current, current.turn.status === 'inProgress' ? 'turn/started' : 'turn/completed')
    }
    this.update(true)
    return { turnId: result.turn.id }
  }

  async useDefaultMode(current, options = {}) {
    const mode = collaborationMode(current, options, 'default')
    await current.peer.call('thread/settings/update', { threadId: current.id, collaborationMode: mode })
    current.mode = mode.mode
    current.model = mode.settings.model
    current.effort = mode.settings.reasoning_effort
    this.update(true)
  }

  async execute(message, attachments = []) {
    const { action, threadId, turnId, text, cwd, source } = message
    if (this.closed) throw changed()
    if (action === 'list') return this.list(true, message.includeArchived === true)
    if (action === 'history') return this.history(message)
    if (action === 'openProject') {
      const path = message.path
      if (process.platform !== 'win32' || !this.projects.has(path) || !/^[A-Za-z]:[\\/]/.test(path)) throw changed()
      try {
        const directory = await realpath(path)
        if (!/^[A-Za-z]:[\\/]/.test(directory) || !(await stat(directory)).isDirectory()) throw changed()
        const explorer = spawn(join(process.env.SystemRoot, 'explorer.exe'), [directory], { stdio: 'ignore' })
        await once(explorer, 'spawn')
        explorer.unref()
        return {}
      } catch {
        throw new DisplayError('无法打开项目文件夹，请检查目录是否存在。')
      }
    }
    if (action === 'createProject') {
      const peer = this.peers.get('shared') ?? this.peers.get('cli')
      if (!peer) throw changed()
      return createProject(peer, message)
    }
    if (action === 'rename') {
      const peer = await this.owner(threadId) ?? await this.reader(threadId)
      if (typeof text !== 'string' || !text.trim() || text.length > 120) throw new DisplayError('请输入 1 至 120 个字符的名称。')
      await peer.call('thread/name/set', { threadId, name: text.trim() })
      if (this.current?.id === threadId) setTitle(this.current, text.trim())
      return
    }
    if (['archive', 'unarchive', 'delete'].includes(action)) return this.archive(threadId, action === 'unarchive', action === 'delete')
    if (action === 'agents') return this.agents(threadId, message.agentId, message.transcriptOnly === true)
    if (action === 'commands' || action === 'complete' || action === 'skillNames') {
      const live = threadId ? this.current : undefined
      if (threadId && (live?.id !== threadId || (!live.following && action !== 'skillNames'))) throw changed()
      const peer = live?.peer ?? await this.projectPeer(source, cwd)
      if (action === 'skillNames') return (await skills(peer, live?.cwd ?? cwd)).map(skill => skill.name)
      if (action === 'commands') {
        const result = await commands(peer, live)
        if (live && result.goal !== undefined) live.goal = result.goal
        return result
      }
      return complete(peer, live?.cwd ?? cwd, message)
    }
    if (action === 'askSettings' || action === 'saveAskSettings') {
      const peer = this.peers.get(source)
      if (!peer) throw changed()
      if (action === 'saveAskSettings') {
        const previous = this.askSettings
        if (previous?.peer !== peer || !previous.version || previous.version !== message.version) {
          throw new DisplayError('提问设置无效，请重新读取。')
        }
        this.askSettings = undefined
        return writeAskSettings(peer, message.value, previous.version)
      }
      this.askSettings = undefined
      const result = await readAskSettings(peer)
      this.askSettings = { peer, version: result.version }
      return result
    }
    if (action === 'models') return this.modelChoices(message)
    if (action === 'board') return this.board(message.ids, message.detailed === true, message.cursor)
    if (action === 'edit') return this.edit(message)
    if (action === 'forkThread') {
      const peer = await this.reader(threadId)
      const result = await peer.call('thread/fork', { threadId })
      await this.forkDecisions(peer, threadId, result.thread.id)
      return this.select(result.thread, peer, true, result)
    }
    if (action === 'fork') {
      const parent = this.current
      if (parent?.id !== threadId || !parent?.turnIds.has(turnId)) throw changed()
      if (parent.turn.id === turnId && parent.turn.status === 'inProgress') throw changed()
      const result = await parent.peer.call('thread/fork', { threadId, lastTurnId: turnId })
      await this.forkDecisions(parent.peer, threadId, result.thread.id)
      return this.select(result.thread, parent.peer, true, result)
    }
    if (['open', 'resume', 'previewArchive'].includes(action)) return this.open(message)
    if (action === 'leave') return this.detach()
    if (action === 'create') {
      const peer = await this.projectPeer(source, cwd)
      const models = peer.newChat?.cwd === cwd ? peer.newChat.models : undefined
      const { model } = selectedOptions(message, models)
      const key = pathKey(cwd)
      const projectId = peer.projects?.find(project => project.roots.some(root => pathKey(root.path) === key))?.id
      const result = await peer.call('thread/start', { cwd, projectId, model, historyMode: 'paginated' })
      const view = this.select(result.thread, peer, true, result)
      this.current.models = models
      return view
    }
    const current = this.current
    if (!current?.following || current.id !== threadId || current.peer !== await this.owner(threadId)) throw changed()
    const { peer, turn, status } = current
    if (action === 'exitPlan') {
      if (current.mode !== 'plan') return
      try {
        await this.useDefaultMode(current)
      } catch (error) {
        if (!error.unsupported) throw error
        // Older servers apply the mode on the next turn/start.
      }
      return
    }
    if (action === 'pauseGoal') {
      const { goal } = await peer.call('thread/goal/set', { threadId, status: 'paused', origin: 'user' })
      current.goal = goal
      this.update()
      return goal
    }
    if (action === 'compact' || action === 'shell') {
      if (status !== 'idle' || turn?.status === 'inProgress') throw changed()
      if (action === 'compact') return peer.call('thread/compact/start', { threadId })
      if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw changed()
      return peer.call('thread/shellCommand', { threadId, command: text })
    }
    if (action === 'send' && !turnId) {
      if (turn?.status === 'inProgress' || status !== 'idle') throw changed()
      if (editing.has(threadId)) throw changed()
      const input = await messageInput(message, attachments, current)
      const options = selectedOptions(message, current.models)
      if (message.mode === 'goal') {
        if (attachments.length || message.annotations?.length || input.length !== 1) throw new DisplayError('请使用文字和项目文件引用设置目标。')
        // Codex starts the goal's first turn itself, but only in default mode.
        if (current.mode === 'plan' || options.model) await this.useDefaultMode(current, options)
        const { goal } = await peer.call('thread/goal/set', { threadId, objective: text.trim(), status: 'active', origin: 'user' })
        current.goal = goal
        this.update(true)
        return
      }
      if (message.mode === 'plan' || current.mode === 'plan') {
        options.collaborationMode = collaborationMode(current, options, message.mode === 'plan' ? 'plan' : 'default')
      }
      return this.startTurn(current, input, options)
    }
    if (!turnId || turn?.id !== turnId || turn.status !== 'inProgress') throw changed()
    if (action === 'send') {
      if (message.model !== undefined || message.effort !== undefined) throw changed()
      const input = await messageInput(message, attachments, current)
      await peer.call('turn/steer', { threadId, expectedTurnId: turnId, input })
      if (current.turn?.id === turnId && current.turn.status === 'inProgress' && typeof message.ask === 'boolean') {
        current.noAsk = !message.ask
      }
    } else if (action === 'stop') {
      await peer.call('turn/interrupt', { threadId, turnId })
    } else if (action === 'answer') {
      const request = current.questions.find(entry => entry.id === message.requestId)
      if (!request) throw changed()
      const answers = Object.create(null)
      for (const field of request.fields) {
        const value = textInput(message.answers?.[field.id])[0].text
        if (field.options?.length && !field.isOther && !field.options.some(choice => choice.label === value)) throw changed()
        answers[field.id] = { answers: [value] }
      }
      await this.decisions.submit(peer, threadId, request, answers, () => {
        if (this.current !== current || current.turn?.id !== turnId || current.turn.status !== 'inProgress' ||
            !current.questions.includes(request)) throw changed()
        return peer.send({ id: request.id, result: { answers } })
      })
      current.questions = current.questions.filter(entry => entry !== request)
      this.update()
    } else {
      throw changed()
    }
  }
}
