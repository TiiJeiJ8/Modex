import type { Access, HostEvents, HostParams, HostRequest, Message, Turn, View } from './host.js'

export type SessionView = View
export type SessionUpdate = HostEvents['update']['view']
export type ControlOperation = HostParams['control']['operation'] | 'stop'

export function appendSessionDelta(view: SessionView | undefined, packet: HostEvents['delta'], thinking: () => void) {
  const turn = view?.turn
  if (!view || turn?.status !== 'inProgress' || packet.threadId !== view.id || packet.turnId !== turn.id) return
  const item = turn.items.find(item => item.id === packet.itemId && (item.role === 'agent' || item.role === 'plan'))
  if (!item) return
  if (turn.thinking) {
    turn.thinking = false
    thinking()
  }
  // Preserve the original append semantics, including the old missing-text case.
  item.text = item.text + packet.delta
  if (packet.resources) item.resources = packet.resources
  return { turn, item }
}

export function retainSessionHistory(current: SessionView | undefined, view: SessionUpdate | undefined) {
  if (!view?.turns || !view.retainBefore || current?.id !== view.id || view === current) return
  const overlap = current.turns.findIndex(turn => turn.id === view.turns?.[0]?.id)
  if (overlap > 0) view.turns.unshift(...current.turns.slice(0, overlap))
}

export function assignSessionUpdate(current: SessionView, view: SessionUpdate) {
  if (current.title && !current.automaticTitle && (view.automaticTitle || !view.title)) {
    view.title = current.title
    view.automaticTitle = false
  }
  Object.assign(current, view)
}

// Called after entry-level model/owner effects, retaining their original order.
export function mergeSessionTurns(current: SessionView, view: SessionUpdate, appended: () => void) {
  if (view.turns) current.turn = view.turns.at(-1)
  if (view.turn && !view.turns) {
    const index = current.turns.findIndex(turn => turn.id === view.turn?.id)
    if (index >= 0) current.turns[index] = view.turn
    else {
      appended()
      current.turns.push(view.turn)
    }
  }
}

export function applySessionAccess(view: SessionView, access: Access) {
  if (view.access && access.revision < view.access.revision) return false
  view.access = access
  return true
}

export function sessionProtected(view: SessionView | undefined) {
  return Boolean(view?.access && !['idle', 'local', 'reserved'].includes(view.access.mode))
}

interface HistoryContext {
  request: HostRequest
  current: () => SessionView | undefined
  prepended: (count: number) => void
  error: (message: string) => void
}

export function createSessionHistory(context: HistoryContext) {
  let loading: { view: SessionView, promise: Promise<void> } | undefined

  async function previousPage(view: SessionView) {
    if (loading?.view === view) return loading.promise
    const cursor = view.historyCursor
    // Callers only page a view with a live cursor. Reject invalid direct calls
    // before they can transmit an invalid Host history request.
    if (typeof cursor !== 'string') throw new Error('Missing history cursor')
    const promise = context.request('history', { threadId: view.id, cursor }).then(page => {
      if (view !== context.current() || cursor !== view.historyCursor) return
      view.turns.unshift(...page.turns)
      context.prepended(page.turns.length)
      view.historyCursor = page.historyCursor
    }).finally(() => {
      if (loading?.promise === promise) loading = undefined
    })
    loading = { view, promise }
    return promise
  }

  async function loadHistory(view: SessionView | undefined, turnId?: string) {
    try {
      while (view === context.current() && view?.historyCursor && (!turnId || !view.turns.some(turn => turn.id === turnId))) {
        await previousPage(view)
      }
      return view === context.current() && Boolean(view)
    } catch (error) {
      if (view === context.current()) context.error(error instanceof Error ? error.message : String(error))
      return false
    }
  }

  return { previousPage, loadHistory }
}

export async function changeSessionAccess(
  request: HostRequest,
  view: SessionView,
  operation: ControlOperation,
  target: { threadId: string, turnId: string | null },
  current: () => SessionView | undefined,
  generating: () => boolean | undefined
) {
  const access = await request('control', { threadId: view.id, operation: operation === 'stop' ? 'after' : operation })
  if (current() !== view) return
  // A missing local revision originally compares as undefined and does not
  // accept a reply. Unsolicited control events use applySessionAccess instead.
  if (access.revision >= (view.access?.revision ?? NaN)) view.access = access
  if (operation === 'stop' && view.turn?.id === target.turnId && generating() && target.turnId !== null) {
    try {
      await request('stop', { threadId: target.threadId, turnId: target.turnId })
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'rejected' in error && error.rejected &&
          view.access?.release && view.turn?.id === target.turnId) {
        await request('control', { threadId: view.id, operation: 'keep' })
      }
      throw error
    }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function message(value: unknown): value is Message {
  return record(value) && typeof value.id === 'string' && typeof value.role === 'string' &&
    (value.text === undefined || typeof value.text === 'string')
}

function turn(value: unknown): value is Turn {
  return record(value) && typeof value.id === 'string' && typeof value.status === 'string' &&
    Array.isArray(value.items) && value.items.every(message)
}

// Recovery is untrusted on HostFailure. Check its session identity and transcript
// before the entry can select it, preserving extension fields and explicit nulls.
function sessionView(value: unknown): value is SessionView {
  return record(value) && typeof value.id === 'string' && typeof value.following === 'boolean' &&
    Array.isArray(value.turns) && value.turns.every(turn) &&
    (value.turn == null || turn(value.turn)) &&
    (value.questions === undefined || Array.isArray(value.questions)) &&
    (value.approvals === undefined || Array.isArray(value.approvals))
}

export function recoverySession(value: unknown): SessionView | undefined {
  return sessionView(value) ? value : undefined
}
