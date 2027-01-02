export interface ReadingAnchor {
  turnId: string
  offset: number
  itemId?: string | null | undefined
  turnOffset?: number | null | undefined
}

export type ReadingPosition = number | ReadingAnchor
export type DraftMode = 'default' | 'plan' | 'goal'

export interface AnnotationOffsets {
  startOffset: number
  endOffset: number
}

export interface AnnotationSource {
  messageId?: string | undefined
  turnId?: string | undefined
  bodyOffsets?: AnnotationOffsets
  contentOffsets?: AnnotationOffsets
  startOffset?: number
  endOffset?: number
}

export interface DraftAnnotation {
  id?: string | undefined
  text: string
  annotation?: string | null | undefined
  source?: AnnotationSource | undefined
}

export interface DraftReference {
  type: 'skill' | 'file'
  name: string
  marker: string
}

export type DraftMention = DraftReference | { type: 'thread', id: string, marker: string }

export interface DraftAttachment {
  id?: string | undefined
  name?: string | undefined
  kind?: string | undefined
  size?: number | undefined
  url?: string | undefined
  indexed?: boolean | undefined
  path?: string | undefined
  cwd?: string | undefined
  source?: File | undefined
  controller?: AbortController | undefined
  failed?: boolean | undefined
  matches?: string[] | undefined
}

// These shapes describe recognized records after unknown storage input is checked.
// Earlier records may have only text, file IDs, a numeric top, or string annotations.
export interface DraftRecord {
  text?: string | undefined
  files?: DraftAttachment[] | undefined
  operation?: string | undefined
  mode?: DraftMode | undefined
  ask?: boolean | undefined
  mentions?: DraftMention[] | undefined
  annotations?: (DraftAnnotation | string)[] | undefined
  top?: ReadingPosition | undefined
}

export interface DraftEntry extends DraftRecord {
  threadId: string
  key: string
  saved: string | null
  text: string
  files: DraftAttachment[]
  annotations: DraftAnnotation[]
  mentions: DraftMention[]
  dirty?: boolean | undefined
  retry?: ReturnType<typeof setTimeout> | undefined
}

export interface EditRecovery {
  threadId: string
  turnId: string
  operation: string
  text: string
  previous?: string | undefined
  latest?: string | undefined
  branch?: boolean | undefined
}

// saveEdit persists this alongside ordinary drafts, keyed by the operation ID.
export interface EditRecoveryRecord extends EditRecovery {
  files: DraftAttachment[]
  annotations?: DraftAnnotation[] | undefined
  state: 'pending' | 'accepted' | 'failed' | 'unknown'
}

export interface EditRecoveryItem {
  images?: EditRecoveryImage[] | undefined
  annotations?: DraftAnnotation[] | undefined
}

export interface EditRecoveryImage {
  uploadId?: string | undefined
  name?: string | undefined
  kind?: string | undefined
}

export interface EditDeliveryView {
  id: string
  turns: { id: string, items: { role: string, text?: string | undefined }[] }[]
}
