import { createECDH } from 'node:crypto'
import { generateRequestDetails, generateVAPIDKeys, sendNotification } from 'web-push'
import { externalTurn, Session } from './sessions.mjs'
import { DisplayError } from '../../src/rpc.mjs'
import { releaseUploads, restoreUploads } from './uploads.mjs'

const vapidDetails = { subject: 'mailto:modex@localhost.localdomain', ...generateVAPIDKeys() }
const options = { vapidDetails, TTL: 300, timeout: 8000 }

export function pushKeys() {
  const { publicKey, privateKey } = vapidDetails
  return { publicKey, privateKey }
}

export function restorePushKeys(keys) {
  if (!keys?.publicKey || !keys.privateKey) return false
  try {
    const key = createECDH('prime256v1')
    key.setPrivateKey(Buffer.from(keys.privateKey, 'base64url'))
    if (key.getPublicKey().toString('base64url') !== keys.publicKey) return false
    Object.assign(vapidDetails, { publicKey: keys.publicKey, privateKey: keys.privateKey })
    return true
  } catch {
    return false
  }
}
const providers = ['fcm.googleapis.com', 'push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com']
const running = new Set(['active', 'waiting', 'approval'])

export function subscribe(device, subscription) {
  if (subscription) {
    try {
      const url = new URL(subscription.endpoint)
      const supported = providers.some(host => url.hostname === host || url.hostname.endsWith('.' + host))
      if (!supported || url.protocol !== 'https:' || url.port || url.username || url.password ||
          JSON.stringify(subscription).length > 4096) throw new Error()
      generateRequestDetails(subscription, 'Modex', options)
    } catch {
      throw new DisplayError('当前浏览器的推送服务不可用。')
    }
  }
  device.subscription = subscription || null
}

export function inbox(device) {
  return { event: 'inbox', items: device.alerts, publicKey: vapidDetails.publicKey, subscribed: Boolean(device.subscription) }
}

export function monitor(sources, projects, devices, broadcast, saveDevices, onTask) {
  const active = new Map()
  const seen = new Set()
  let reader
  let previous
  let since
  let checking
  let occurrence = 0

  function notify(thread, turnId, kind, request, alreadySent = false) {
    const id = [thread.id, turnId, kind].join(':') + (request ? ':' + request : '')
    if (seen.has(id)) return
    seen.add(id)
    if (seen.size > 500) seen.delete(seen.values().next().value)
    if (alreadySent) return
    const { title, automaticTitle } = thread
    const item = { id, threadId: thread.id, title, automaticTitle, kind, time: Date.now() }
    for (const [token, device] of devices) {
      if (device.expires <= item.time) continue
      device.alerts.unshift(item)
      device.alerts.length = Math.min(device.alerts.length, 30)
      broadcast(token, { event: 'alert', item })
      const subscription = device.subscription
      if (!subscription) continue
      const payload = JSON.stringify({ kind, threadId: thread.id })
      sendNotification(subscription, payload, options).catch(error => {
        if (device.subscription !== subscription || ![404, 410].includes(error.statusCode)) return
        device.subscription = null
        if (device.persistent) saveDevices?.().catch(() => {})
        broadcast(token, inbox(device))
      })
    }
  }

  function track(thread, method) {
    const { id, turn } = thread
    const known = active.get(id)
    if (turn?.status === 'inProgress' || (!turn && running.has(thread.status))) {
      const turnId = turn?.id ?? known?.turnId ?? thread.updated
      const approvals = thread.approvals?.filter(item => item.activity.status === 'pending')
      const waiting = thread.questions?.length ? 'waiting' : approvals?.length ? 'approval' : thread.status
      const same = known?.status === waiting && known.turnId === turnId
      const state = { turnId, status: waiting, source: thread.owner, updated: thread.updated }
      active.set(id, state)
      const requests = waiting === 'waiting' ? thread.questions : approvals
      const ids = requests?.map(request => request.id).filter(id => id != null) ?? []
      if (onTask) return onTask({ id, turnId, status: waiting, requests: ids, title: thread.title, automaticTitle: thread.automaticTitle })
      if (waiting !== 'waiting' && waiting !== 'approval') return
      // A list poll can precede the corresponding request on a live connection.
      state.anonymous = same && known.anonymous
      if (!ids.length && !same) {
        state.anonymous = true
        notify(thread, turnId, waiting, 'event-' + ++occurrence)
      }
      for (const id of ids) {
        notify(thread, turnId, waiting, 'request-' + id, state.anonymous)
        state.anonymous = false
      }
      return
    }
    if (!turn || !['completed', 'failed', 'interrupted'].includes(turn.status)) return
    if (!known && method !== 'turn/completed' && method !== 'changed') return
    if (known && typeof known.turnId === 'string' && known.turnId !== turn.id) return
    active.delete(id)
    releaseUploads(id)
    if (onTask) return onTask({ id, turnId: turn.id, status: turn.status, title: thread.title, automaticTitle: thread.automaticTitle })
    if (turn.status !== 'interrupted') notify(thread, turn.id, turn.status)
  }

  async function check(forCleanup = false) {
    if (forCleanup && checking) await checking
    if (checking) return checking
    checking = scan(forCleanup).finally(() => { checking = undefined })
    return checking
  }

  async function scan(forCleanup) {
    if (!forCleanup && !onTask && !devices.size && !active.size) {
      reader?.close()
      reader = previous = since = undefined
      return
    }
    since ??= Math.floor(Date.now() / 1000)
    reader ??= new Session(sources, projects, () => {})
    const { sources: online, threads } = await reader.list(false)
    if (!online.length) return false
    let complete = online.length === sources.length
    if (forCleanup) {
      // A running thread can be older than the first history page. Ask for that
      // exact thread through reader() below and verify its turn before clearing.
      const listed = new Set(threads.map(thread => thread.id))
      for (const [id, turn] of reader.external) {
        if (!listed.has(id)) threads.push({ id, status: 'active', externalTurnId: turn.turnId })
      }
      for (const peer of reader.peers.values()) {
        for (const id of peer.loaded ?? []) {
          if (!peer.threads.has(id)) threads.push({ id, owner: peer.name, status: 'unknown' })
        }
      }
    }
    const snapshot = new Map()
    for (const thread of threads) {
      if (thread.owner === 'conflict') {
        complete = false
        continue
      }
      const id = thread.id
      snapshot.set(id, thread.updated)
      const known = active.get(id)
      if (known?.source && !online.includes(known.source)) continue
      const changed = previous && (previous.has(id) ? previous.get(id) < thread.updated : thread.created >= since)
      const unknown = forCleanup && thread.owner && thread.status === 'unknown'
      if (!known && !running.has(thread.status) && !unknown && !(thread.owner && changed)) continue
      try {
        const peer = reader.peers.get(thread.owner) ?? await reader.reader(id)
        // Two turns can share both status and second-resolution timestamp. Poll just
        // the latest ID in that case, but always rebuild the pins before cleanup.
        if (!forCleanup && known && known.source === thread.owner && known.status === thread.status &&
            known.updated === thread.updated && running.has(thread.status)) {
          const page = await peer.call('thread/turns/list', {
            threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded'
          }).catch(() => null)
          const latest = page?.data?.[0]
          if (latest?.id === known.turnId && latest.status === 'inProgress') continue
        }
        let turns
        if (thread.historyMode === 'paginated') {
          const page = await peer.call('thread/turns/list', {
            threadId: id, limit: 2, sortDirection: 'desc', itemsView: 'full'
          }).catch(() => null)
          if (page?.data && (!known || !page.nextCursor || page.data.some(turn => turn.id === known.turnId))) {
            turns = page.data.reverse()
          }
        }
        if (!turns) {
          const result = await peer.call('thread/read', { threadId: id, includeTurns: true })
          turns = result.thread.turns
        }
        if (active.get(id) !== known) {
          complete = false
          continue
        }
        const turn = externalTurn(turns.at(-1), thread.externalTurnId)
        if ((running.has(thread.status) && turn?.status !== 'inProgress') ||
            (thread.externalTurnId && turn?.id !== thread.externalTurnId)) {
          complete = false
          continue
        }
        if (!turn || (!known && turn.status !== 'inProgress' && (!changed || !turn.completedAt || turn.completedAt < since))) continue
        const switched = known && known.turnId !== turn.id
        if (switched) {
          const prior = turns.find(entry => entry.id === known.turnId)
          if (prior?.status === 'inProgress') {
            complete = false
            continue
          }
          if (prior) track({ ...thread, turn: prior })
          else {
            active.delete(id)
            releaseUploads(id)
          }
        }
        if (turn.status === 'inProgress') restoreUploads(id, turn)
        track({ ...thread, turn }, changed || switched ? 'changed' : undefined)
      } catch {
        complete = false
        if (previous?.has(id)) snapshot.set(id, previous.get(id))
      }
    }
    previous = snapshot
    return complete
  }

  const timer = setInterval(() => check().catch(() => {}), 5000).unref()
  function close() {
    clearInterval(timer)
    reader?.close()
    active.clear()
  }
  return { track, check, close }
}
