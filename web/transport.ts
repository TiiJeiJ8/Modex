import { randomId } from './compat.js'
import { errorMessage, t } from './i18n.js'
import type { Action, HostCall, HostEvent, HostResults, View } from './host.js'

export interface HostRequestError extends Error {
  rejected: boolean
  recoveryView: unknown
}

interface PendingRequest {
  resolve: (result: unknown) => void
  reject: (reason: unknown) => void
  timeout: ReturnType<typeof setTimeout>
  channel: WebSocket
}

interface Reply {
  id: string
  error?: string
  uncertain?: boolean
  recoverEdit?: boolean
  recoveryView?: unknown
  result?: unknown
}

interface ConnectionContext {
  getSocket: () => WebSocket | undefined
  setSocket: (socket: WebSocket | undefined) => void
  view: () => View | undefined
}

interface ConnectionHandlers {
  event: (packet: HostEvent, channel: WebSocket) => void
  close: (event: CloseEvent) => void
  open: () => void | Promise<void>
  retry: () => void
}

const readActions = new Set<Action>([
  'list', 'history', 'board', 'models', 'commands', 'complete', 'skillNames', 'agents',
  'cacheInfo', 'receipt', 'askSettings'
])

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

// Validate the fields needed to route an event. Action results and nested Host
// payloads retain the V1 contract, including extension fields and explicit nulls.
function hostEvent(packet: Record<string, unknown>): packet is Record<string, unknown> & HostEvent {
  switch (packet.event) {
    case 'host':
      return strings(packet.urls) && typeof packet.sharedReady === 'boolean' &&
        typeof packet.code === 'string' && typeof packet.devices === 'number'
    case 'updates': return record(packet.state)
    case 'inbox':
      return Array.isArray(packet.items) && typeof packet.publicKey === 'string' && typeof packet.subscribed === 'boolean'
    case 'alert': return record(packet.item)
    case 'uploads': return strings(packet.ids)
    case 'error': return typeof packet.message === 'string'
    case 'disconnected': return packet.threadId === undefined || typeof packet.threadId === 'string'
    case 'hookActivity': return true
    case 'threadChanged':
    case 'archiveChanged': return typeof packet.threadId === 'string'
    case 'control':
      return typeof packet.threadId === 'string' && record(packet.access) &&
        typeof packet.access.mode === 'string' && typeof packet.access.revision === 'number'
    case 'update': return record(packet.view) && typeof packet.view.id === 'string'
    case 'delta':
      return typeof packet.threadId === 'string' && typeof packet.turnId === 'string' &&
        typeof packet.itemId === 'string' && typeof packet.delta === 'string' &&
        (packet.resources === undefined || Array.isArray(packet.resources))
    default: return false
  }
}

function parsePacket(data: unknown): HostEvent | Reply | undefined {
  if (typeof data !== 'string') return undefined
  let packet: unknown
  try {
    packet = JSON.parse(data) as unknown
  } catch {
    return undefined
  }
  if (!record(packet)) return undefined
  if (typeof packet.event === 'string') return hostEvent(packet) ? packet : undefined
  if (typeof packet.id !== 'string' || (packet.error !== undefined && typeof packet.error !== 'string')) return undefined
  // Keep missing result distinct from null. Failure extensions stay available
  // on the wire while rejected and recoveryView follow the existing UI error.
  return { ...packet, id: packet.id }
}

export function createTransport(context: ConnectionContext) {
  const pending = new Map<WebSocket, Map<string, PendingRequest>>()

  function forget(channel: WebSocket, id: string) {
    const jobs = pending.get(channel)
    const job = jobs?.get(id)
    if (!job) return
    jobs!.delete(id)
    if (!jobs!.size) pending.delete(channel)
    clearTimeout(job.timeout)
    return job
  }

  function connected() {
    return context.getSocket()?.readyState === WebSocket.OPEN
  }

  function request<A extends Action>(...[action, fields = {}, id = randomId()]: HostCall<A>): Promise<HostResults[A]> {
    return new Promise<HostResults[A]>((resolve, reject) => {
      const channel = context.getSocket()
      if (!channel || !connected()) return reject(new Error(t('正在重新连接…')))
      let jobs = pending.get(channel)
      if (!jobs) pending.set(channel, jobs = new Map())
      // An explicit operation ID may be reused after reconnect, but two live
      // promises on one connection cannot share the same reply.
      if (jobs.has(id)) return reject(new Error('Request ID is already pending'))
      // A host request may perform several sequential Codex calls within its 65 s deadline.
      const timeout = setTimeout(() => {
        if (!forget(channel, id)) return
        console.warn('Modex request timeout', action)
        reject(new Error(t('连接中断或超时，请刷新会话核对操作结果。')))
        // Late mutations and selections require reconciliation on a fresh socket.
        if (!readActions.has(action)) channel.close()
      }, 70000)
      jobs.set(id, {
        // Request action determines its successful result. V1 permits omitted
        // results, so the runtime value is forwarded without normalization.
        resolve: result => resolve(result as HostResults[A]),
        reject, timeout, channel
      })
      try {
        const view = context.view()
        const threadId = 'threadId' in fields ? fields.threadId : undefined
        const revision = threadId && threadId === view?.id ? view.access?.revision : undefined
        channel.send(JSON.stringify({ id, action, revision, ...fields }))
      } catch (error) {
        forget(channel, id)
        reject(error)
      }
    })
  }

  function open(handlers: ConnectionHandlers) {
    if (context.getSocket()) return
    let channel: WebSocket
    try {
      channel = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api')
    } catch {
      handlers.retry()
      return
    }
    context.setSocket(channel)
    const handshake = setTimeout(() => {
      if (context.getSocket() !== channel || channel.readyState !== WebSocket.CONNECTING) return
      context.setSocket(undefined)
      channel.close()
      handlers.retry()
    }, 10000)

    channel.onmessage = event => {
      if (channel !== context.getSocket()) return
      const packet = parsePacket(event.data)
      if (!packet) return
      if ('event' in packet) {
        handlers.event(packet, channel)
        return
      }
      const job = forget(channel, packet.id)
      if (!job) return
      if (packet.error) job.reject(Object.assign(new Error(errorMessage(packet.error)), {
        rejected: !packet.uncertain, recoveryView: packet.recoveryView
      } satisfies Pick<HostRequestError, 'rejected' | 'recoveryView'>))
      else job.resolve(packet.result)
    }
    channel.onclose = event => {
      clearTimeout(handshake)
      for (const [id, job] of pending.get(channel) ?? []) {
        forget(channel, id)
        job.reject(new Error(t('连接已中断，请核对会话后再操作。')))
      }
      if (context.getSocket() !== channel) return
      context.setSocket(undefined)
      console.warn('Modex WebSocket closed', event.code)
      handlers.close(event)
    }
    channel.onopen = () => {
      clearTimeout(handshake)
      if (channel !== context.getSocket()) return channel.close()
      return handlers.open()
    }
  }

  return { connected, request, open }
}
