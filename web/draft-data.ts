import { randomId } from './compat.js'
import type { AnnotationSource, DraftAnnotation, DraftAttachment, DraftMention, DraftRecord } from './types/draft.js'

export interface StoredDraft extends DraftRecord {
  threadId?: string | undefined
  turnId?: string | undefined
  previous?: string | undefined
  latest?: string | undefined
  branch?: boolean | undefined
  state?: 'pending' | 'accepted' | 'failed' | 'unknown' | undefined
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function annotationSource(value: unknown): AnnotationSource | undefined {
  const source = object(value)
  if (!source) return undefined
  const result: AnnotationSource = {}
  for (const key of ['messageId', 'turnId'] as const) {
    if (typeof source[key] === 'string') result[key] = source[key]
  }
  for (const key of ['startOffset', 'endOffset'] as const) {
    const offset = source[key]
    if (typeof offset === 'number' && Number.isInteger(offset) && offset >= 0) result[key] = offset
  }
  for (const key of ['bodyOffsets', 'contentOffsets'] as const) {
    const offsets = object(source[key])
    if (offsets && typeof offsets.startOffset === 'number' && typeof offsets.endOffset === 'number' &&
        Number.isInteger(offsets.startOffset) && Number.isInteger(offsets.endOffset) &&
        offsets.startOffset >= 0 && offsets.endOffset > offsets.startOffset) {
      result[key] = { startOffset: offsets.startOffset, endOffset: offsets.endOffset }
    }
  }
  return result
}

export function restoreAnnotations(value: unknown): DraftAnnotation[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry: unknown): DraftAnnotation[] => {
    if (typeof entry === 'string') return [{ id: randomId(), text: entry, annotation: '' }]
    const note = object(entry)
    if (!note || typeof note.text !== 'string' || note.annotation != null && typeof note.annotation !== 'string') return []
    return [{ text: note.text, annotation: typeof note.annotation === 'string' ? note.annotation : null,
      id: typeof note.id === 'string' ? note.id : undefined, source: annotationSource(note.source) }]
  })
}

export function restoreAttachment(value: unknown): DraftAttachment | undefined {
  const file = object(value)
  if (!file || typeof file.id !== 'string' || !file.id) return undefined
  const result: DraftAttachment = { id: file.id }
  for (const key of ['name', 'kind', 'url', 'path', 'cwd'] as const) {
    if (typeof file[key] === 'string') result[key] = file[key]
  }
  if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0) result.size = file.size
  if (typeof file.indexed === 'boolean') result.indexed = file.indexed
  return result
}

function restoreMentions(value: unknown): DraftMention[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry: unknown): DraftMention[] => {
    const mention = object(entry)
    if (!mention || typeof mention.marker !== 'string') return []
    if (mention.type === 'thread' && typeof mention.id === 'string') return [{ type: 'thread', id: mention.id, marker: mention.marker }]
    if ((mention.type === 'file' || mention.type === 'skill') && typeof mention.name === 'string') {
      return [{ type: mention.type, name: mention.name, marker: mention.marker }]
    }
    return []
  })
}

export function restoreDraft(value: unknown): StoredDraft | undefined {
  const record = object(value)
  if (!record) return undefined
  const result: StoredDraft = { text: typeof record.text === 'string' ? record.text : '',
    files: Array.isArray(record.files) ? record.files.flatMap((file: unknown) => {
      const attachment = restoreAttachment(file)
      return attachment ? [attachment] : []
    }) : [], annotations: restoreAnnotations(record.annotations), mentions: restoreMentions(record.mentions) }
  for (const key of ['operation', 'threadId', 'turnId', 'previous', 'latest'] as const) {
    if (typeof record[key] === 'string') result[key] = record[key]
  }
  if (record.mode === 'default' || record.mode === 'plan' || record.mode === 'goal') result.mode = record.mode
  if (typeof record.ask === 'boolean') result.ask = record.ask
  if (typeof record.branch === 'boolean') result.branch = record.branch
  if (record.state === 'pending' || record.state === 'accepted' || record.state === 'failed' || record.state === 'unknown') result.state = record.state
  if (typeof record.top === 'number' && Number.isFinite(record.top)) result.top = record.top
  const top = object(record.top)
  if (top && typeof top.turnId === 'string' && typeof top.offset === 'number' && Number.isFinite(top.offset)) {
    result.top = { turnId: top.turnId, offset: top.offset,
      ...(typeof top.itemId === 'string' || top.itemId === null ? { itemId: top.itemId } : {}),
      ...(typeof top.turnOffset === 'number' && Number.isFinite(top.turnOffset) || top.turnOffset === null ? { turnOffset: top.turnOffset } : {}) }
  }
  return result
}
