import type { DraftAnnotation, DraftMention } from './draft.js'

export type ExceptionCategory = 'approvalDenied' | 'permissionDenied' | 'fileAccess' | 'commandError' |
  'commandExit' | 'toolError' | 'turnError' | 'interrupted'

export interface Resource {
  target?: string
  url: string
  kind: string
  name: string
  uploadId?: string
}

export interface FileChange {
  path: string
  diff: string
  kind?: string
  movePath?: string | null
  added?: number
  removed?: number
  clipped?: boolean
}

export interface ExceptionInput {
  role?: string
  kind?: string
  type?: string
  sourceType?: string
  status?: string
  output?: string
  issueCategory?: ExceptionCategory
  issue?: string
  success?: boolean
  error?: unknown
  exitCode?: number | null
}

export interface Message extends ExceptionInput {
  id: string
  role: string
  text?: string
  phase?: string | null
  annotations?: DraftAnnotation[]
  resources?: Resource[]
  image?: Resource
  attachments?: number
  images?: Resource[]
  mentions?: DraftMention[]
  durationMs?: number | null
  createdAtMs?: number | null
  completedAtMs?: number | null
  fields?: { id: string, question?: string, header?: string }[]
  answers?: Record<string, { answers?: string[] }>
  files?: FileChange[]
  action?: { type: string, name?: string } | null
  label?: string
  agentTool?: string
  progress?: string
}

export interface Turn {
  id: string
  status: string
  items: Message[]
  error?: string | null | undefined
  startedAt?: number | null
  completedAt?: number | null
  durationMs?: number | null
  diff?: string | null
  clipped?: boolean
  thinking?: boolean
  summary?: string | null
  activeStep?: string | null
}

export interface BoardEvent extends Omit<Message, 'role'> {
  type: string
  label: string
  role?: string
  tool?: boolean | null
  customLabel?: boolean
  cwd?: string
  args?: string
  startedAtMs?: number | null
}
