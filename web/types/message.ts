import type { DraftAnnotation } from './draft.js'

export type ExceptionCategory = 'approvalDenied' | 'permissionDenied' | 'fileAccess' | 'commandError' |
  'commandExit' | 'toolError' | 'turnError' | 'interrupted'

export interface Resource {
  target: string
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
  image?: unknown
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
  startedAt?: number | null
  completedAt?: number | null
  durationMs?: number | null
  thinking?: boolean
  summary?: string | null
  activeStep?: string | null
}
