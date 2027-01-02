import type { CacheReport } from './cache.js'
import type { DraftAnnotation, DraftMode, DraftReference } from './types/draft.js'
import type { Resource, Turn, BoardEvent } from './types/message.js'
export type { Message, Resource, Turn, BoardEvent } from './types/message.js'

// Host V1 names follow the websocket schema. Payloads follow socket.rs,
// session.rs, native.rs and tests/reference, with upstream passthroughs left unknown.

export interface Access {
  mode: 'checking' | 'readonly' | 'reserved' | 'held' | 'idle' | 'local' | 'waiting' | 'remote' | 'external'
  revision: number
  release?: boolean
  queued?: boolean
}
export interface Thread {
  id: string
  title?: string
  project?: string
  created?: number | undefined
  updated?: number
  automaticTitle?: boolean | undefined
  cwd?: string
  source?: string
  archived?: boolean
  status?: string
  owner?: string | null
  workspace?: string | undefined
  originalWorkspace?: string | undefined
  local?: boolean
  lastIssue?: string
  finishedTurn?: string
  model?: string | null
  effort?: string | null
  createdFromId?: string | null
  preview?: string
  historyMode?: string | null
}
export interface Workspace {
  path: string
  name: string
  roots?: string[]
  originalName?: string
}
export interface Catalog {
  threads: Thread[]
  sources: string[]
  projects: string[]
  archived?: Thread[]
  workspaces?: Workspace[]
  pinned?: string[]
  standalone?: string
  local?: boolean
  hookSettings?: boolean
}
export interface Goal {
  objective: string
  status: string
}
export interface View extends Thread {
  turns: Turn[]
  turn?: Turn | null | undefined
  following: boolean
  access?: Access
  historyCursor?: string | null
  retainBefore?: boolean
  externalTurnId?: string | null | undefined
  desktop?: boolean | undefined
  inferredActivity?: boolean | undefined
  goal?: Goal | null
  mode?: DraftMode | null
  model?: string | null
  effort?: string | null
  permission?: Permission | null
  questions?: Question[] | undefined
  approvals?: Approval[]
}
export interface Question {
  id: string | number
  turnId: string
  fields: {
    id: string
    question: string
    header?: string | null
    options?: { label: string, description?: string | null }[] | null
    isOther?: boolean
  }[]
  afterItemId?: string | null
  position?: number
  createdAtMs?: number
}
export interface Approval {
  id: string | number
  turnId?: string
  itemId?: string
  method?: string
  command?: string
  reason?: string | null
  cwd?: string
  grantRoot?: string
  availableDecisions?: unknown[] | null
  permissions?: unknown
  additionalPermissions?: unknown
  networkApprovalContext?: unknown
  kind?: unknown
}
export interface BoardTask {
  turnId?: string
  status?: string
  issues?: number
  startedAt?: number | null
  completedAt?: number | null
  durationMs?: number | null
  activity?: string
  request?: string
  tools?: number
  paths?: string[]
  fileCount?: number
  added?: number
  removed?: number
  events?: BoardEvent[]
}
export interface BoardPage extends BoardTask {
  id: string
  nextCursor?: string | null
  title?: string
  state?: string
  issueTurns?: { turnId: string, startedAt?: number | null, count: number }[]
  recent?: BoardTask[]
}
export interface Network {
  requested: string
  configured?: string
  address?: string
  addresses: string[]
  adapters?: Record<string, string>
  urls: string[]
  origin?: string | null
  caFingerprint?: string | null
  computer?: string
  override?: boolean
}
export interface UpdatePreferences {
  autoCheck: boolean
  autoInstall: boolean
  hours: 1 | 6 | 24
}
export interface UpdateState {
  current: string
  status: 'idle' | 'checking' | 'current' | 'unpublished' | 'available' | 'downloading' | 'ready' | 'failed'
  preferences: UpdatePreferences
  checked?: number | null
  available?: string | null
  notes?: { 'zh-CN'?: string, en?: string } | null
  error?: string | null
}
export interface Notice {
  id: string
  threadId: string
  title: string
  automaticTitle?: boolean
  kind: 'completed' | 'failed' | 'waiting' | 'approval'
  time: number
}

export type Permission = 'ask' | 'auto' | 'full'
type ThreadTarget = { threadId: string }
type ProjectTarget = { source: string, cwd: string }
type Target = ThreadTarget | ProjectTarget
type TurnTarget = ThreadTarget & { turnId: string }
type Selection = ThreadTarget & { refreshResources?: boolean | undefined }
type Decision = TurnTarget & { requestId: string | number }
type Tuning = { model?: string | undefined, effort?: string | undefined }
type Options = Tuning & (
  { permission?: 'ask' | 'auto' | undefined, confirmFullAccess?: boolean } |
  { permission: 'full', confirmFullAccess: true }
)
type Empty = Record<string, never>
type NoResult = null | undefined

export interface HostParams {
  list: { includeArchived?: boolean }
  history: ThreadTarget & { cursor: string }
  open: Selection
  resume: Selection
  previewArchive: Selection
  create: ProjectTarget & Tuning
  leave: Empty
  send: ThreadTarget & Options & {
    text: string
    turnId?: string | null | undefined
    mode?: DraftMode | null | undefined
    ask?: boolean | undefined
    annotations?: DraftAnnotation[]
    attachments?: string[]
    // Thread references are expanded into text by app.ts before transmission.
    mentions?: (Pick<DraftReference, 'type' | 'name'> & { marker?: string })[]
  }
  stop: TurnTarget
  answer: Decision & ({ answers: Record<string, string>, skip?: never } | { skip: true, answers?: never })
  approve: Decision & { decision: 'accept' | 'decline' | 'cancel' }
  edit: TurnTarget & Options & { latest: string | undefined, original: string, text: string, branch: boolean }
  receipt: { operation: string }
  control: ThreadTarget & { operation: 'release' | 'restore' | 'after' | 'keep' | 'wait' | 'cancel' | 'transfer' }
  fork: TurnTarget
  forkThread: ThreadTarget
  archive: ThreadTarget
  unarchive: ThreadTarget
  delete: ThreadTarget
  rename: ThreadTarget & { text: string }
  openProject: { path: string }
  createProject: { path: string, createFolder: boolean }
  models: Target
  commands: Target
  complete: Target & { kind: '@' | '$', query: string, size?: number }
  skillNames: Target
  board: { ids: string[], detailed?: boolean, cursor?: string | null | undefined }
  agents: ThreadTarget & { agentId?: string | undefined, transcriptOnly?: boolean }
  compact: ThreadTarget
  shell: ThreadTarget & { text: string }
  exitPlan: ThreadTarget
  pauseGoal: ThreadTarget
  hookSettings: { operation: 'status' | 'enable' | 'repair' | 'remove' }
  askSettings: { source: string }
  saveAskSettings: { source: string, version: string, value: boolean | null }
  network: Empty
  saveNetwork: { address: string }
  subscribe: { subscription: PushSubscriptionJSON | null }
  cacheInfo: { limitMB?: number }
  clearCache: { limitMB?: number }
  openCacheFolder: { uploadId: string }
  saveUpdates: UpdatePreferences
  checkUpdates: Empty
  downloadUpdate: Empty
  restartUpdate: Empty
  renewCode: Empty
  revokeGuests: Empty
  revokeDevice: { deviceId: string }
}

export interface HostResults {
  list: Catalog
  history: { turns: Turn[], historyCursor: string | null }
  open: View
  resume: View
  previewArchive: View
  create: View
  leave: NoResult
  send: { turnId: string } | NoResult
  stop: NoResult
  answer: NoResult
  approve: NoResult
  edit: View
  receipt: 'pending' | 'accepted' | 'failed' | 'unknown'
  control: Access
  fork: View
  forkThread: View
  archive: NoResult
  unarchive: NoResult
  delete: NoResult
  rename: NoResult
  openProject: Empty
  createProject: { path: string, name: string, existing?: boolean }
  models: { model?: string | null, effort?: string | null,
    models: { id: string, name: string, efforts: string[], defaultEffort?: string | null, isDefault?: boolean | null }[], permission?: Permission | null }
  commands: { names: string[], goal?: Goal | null, servers?: { name: string, tools: number }[] }
  complete: ({ type: 'file', path: string, name: string, indices?: number[] | null, size?: number | null } | { type: 'skill', name: string, description?: string })[]
  skillNames: string[]
  board: BoardPage[]
  agents: { id: string, name: string, role?: string | null, status?: string, preview?: string }[] | Turn[]
  compact: unknown
  shell: unknown
  exitPlan: NoResult
  pauseGoal: Goal | null
  hookSettings: { installed: boolean, repair: boolean, last?: number, trust?: 'pending' | 'trusted' | 'unknown' }
  askSettings: { enabled: boolean, configured: boolean | null, version: string | null, toolDisabled: boolean }
  saveAskSettings: unknown
  network: Network
  saveNetwork: Network
  subscribe: boolean
  cacheInfo: CacheReport
  clearCache: CacheReport
  openCacheFolder: true
  saveUpdates: NoResult
  checkUpdates: NoResult
  downloadUpdate: NoResult
  restartUpdate: NoResult
  renewCode: NoResult
  revokeGuests: NoResult
  revokeDevice: NoResult
}

export type Action = keyof HostParams
type Revision = { revision?: number | undefined }
type RequestFields<A extends Action> = (HostParams[A] extends Empty ? object : HostParams[A]) & Revision
// Distribute the entire call tuple so an action union cannot mix unrelated fields.
export type HostCall<A extends Action> = A extends Action
  ? {} extends HostParams[A]
    ? [action: A, fields?: RequestFields<A>, id?: string]
    : [action: A, fields: RequestFields<A>, id?: string]
  : never
export type HostRequest = <A extends Action>(...args: HostCall<A>) => Promise<HostResults[A]>
export type WireRequest<A extends Action = Action> = A extends Action
  ? { action: A, id: string } & Revision & (HostParams[A] extends Empty ? object : HostParams[A]) : never
export interface HostFailure {
  id: string
  error: string
  uncertain?: boolean
  recoverEdit?: boolean
  // A wire recovery payload must be narrowed before it is used as a View.
  recoveryView?: unknown
  result?: never
}
// V1 only requires id. Node omits undefined results and older peers may omit result.
// Typed results describe successful action data, not validation of received JSON.
export type HostReply<A extends Action = Action> = HostFailure | { id: string, error?: never, result?: HostResults[A] }

export interface HostEvents {
  host: { event: 'host', urls: string[], port?: number, sharedReady: boolean, code: string, ticket?: string,
    until?: number, guests?: { id: string, name: string, expires: number }[], devices: number, message?: string,
    fingerprint?: string | null, caFingerprint?: string | null, localUrl?: string,
    adapters?: Record<string, string>, computer?: string, discoveryHostname?: string | null }
  updates: { event: 'updates', state: UpdateState }
  inbox: { event: 'inbox', items: Notice[], publicKey: string, subscribed: boolean }
  alert: { event: 'alert', item: Notice }
  uploads: { event: 'uploads', ids: string[] }
  error: { event: 'error', message: string }
  disconnected: { event: 'disconnected', threadId?: string }
  hookActivity: { event: 'hookActivity' }
  threadChanged: { event: 'threadChanged' } & ThreadTarget
  archiveChanged: { event: 'archiveChanged' } & ThreadTarget
  control: { event: 'control', access: Access } & ThreadTarget
  update: { event: 'update', view: Partial<View> & { id: string } }
  delta: { event: 'delta', itemId: string, delta: string, resources?: Resource[] } & TurnTarget
}
export type HostEvent = HostEvents[keyof HostEvents]
