import type { BoardPage } from './host.js'
import type { IssueEntry, IssueHistory } from './activity.js'
import { local, prefix, readRecord } from './storage.js'

interface IssueBaseline {
  head: string
  latest: string | undefined
  entries: Map<string, IssueEntry> | IssueEntry[]
}
export interface History extends IssueHistory, Omit<IssueBaseline, 'entries'> {
  key: string
  next: string | null | undefined
  saved?: IssueBaseline | undefined
  visited: Set<string | null | undefined>
  failed?: boolean
}
// The desktop panel gets a new device ID on launch. Remote indexes follow
// the paired device's draft lifetime and are cleared on unpairing.
export function issuePrefix(desktop: boolean | undefined) {
  return desktop ? 'modex.issues.v1.' : prefix + 'issues.v1.'
}

export function saveIssues(history: History) {
  if (!history.latest) return
  const record = JSON.stringify({ head: history.head, latest: history.latest, entries: [...history.entries.values()] })
  local.set(history.key, record.length <= 64000 ? record : null)
}

function savedIssues(key: string): IssueBaseline | undefined {
  const value = readRecord(key)
  if (!value || typeof value !== 'object') return undefined
  const saved = value as Record<string, unknown>
  if (typeof saved.latest !== 'string' || typeof saved.head !== 'string' || !Array.isArray(saved.entries)) return undefined
  const entries: IssueEntry[] = []
  for (const value of saved.entries) {
    if (!value || typeof value !== 'object') return undefined
    const entry = value as Record<string, unknown>
    if (typeof entry.turnId !== 'string' || typeof entry.count !== 'number' ||
        !Number.isSafeInteger(entry.count) || entry.count <= 0 ||
        (entry.cursor != null && typeof entry.cursor !== 'string') ||
        (entry.startedAt != null && typeof entry.startedAt !== 'number')) return undefined
    entries.push({ turnId: entry.turnId, count: entry.count,
      ...(typeof entry.cursor === 'string' ? { cursor: entry.cursor } : {}),
      ...(typeof entry.startedAt === 'number' ? { startedAt: entry.startedAt } : {}) })
  }
  return { latest: saved.latest, head: saved.head, entries }
}

function addIssues(history: History, entries: Iterable<IssueEntry> | null | undefined, cursor?: string | null) {
  for (const entry of entries ?? []) {
    if (!entry.count || entry.turnId === history.latest || history.entries.has(entry.turnId)) continue
    history.entries.set(entry.turnId, cursor ? { ...entry, cursor } : entry)
    history.count += entry.count
  }
}

export function issueHistory(detail: BoardPage, previous: History | undefined, key: string): History {
  const head = JSON.stringify([detail.turnId, detail.nextCursor, detail.issueTurns])
  if (previous?.head === head) {
    previous.failed = false
    return previous
  }
  const history: History = { key, head, latest: detail.turnId, next: detail.nextCursor,
    entries: new Map(), visited: new Set(), count: 0 }
  addIssues(history, detail.issueTurns)
  if (!history.next) {
    local.set(key)
    return history
  }
  // Incomplete scans may still have a completed baseline from an earlier visit.
  const saved = previous?.next ? previous.saved : previous ?? savedIssues(key)
  if (saved?.head === head) {
    addIssues(history, saved.entries.values())
    history.next = null
  } else if (saved?.latest && saved.latest !== detail.turnId) {
    history.saved = saved
  }
  return history
}

export function scanPage(history: History, result: BoardPage, cursor: string | null | undefined) {
  history.visited.add(cursor)
  history.next = result.nextCursor
  const turns = result.issueTurns ?? []
  addIssues(history, turns, cursor)
  // A page may straddle the previous head. Prefer fresh counts (including zero)
  // for every overlapping turn and retain the older jump cursors.
  const saved = history.saved
  if (history.next && saved && turns.some(turn => turn.turnId === saved.latest)) {
    const seen = new Set(turns.map(turn => turn.turnId))
    const older = Array.from(saved.entries.values()).filter(entry => !seen.has(entry.turnId))
    addIssues(history, older)
    history.next = null
  }
  if (!history.next) history.saved = undefined
}
