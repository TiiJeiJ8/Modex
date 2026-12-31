import { launchServer } from './control.mjs'
import { once } from 'node:events'
import { Duplex } from 'node:stream'
import WebSocket from 'ws'
import pkg from '../package.json' with { type: 'json' }

export class DisplayError extends Error {}

export function rpcError(detail) {
  const conflict = /active writer/i.test(detail.message)
  const error = new DisplayError(conflict
    ? 'Codex 正在使用此会话，请在原窗口继续或稍后重试。'
    : 'Codex 未接受操作，请刷新会话或在 Codex 中查看详情。')
  error.writerConflict = conflict
  error.invalidParams = detail.code === -32602
  error.configConflict = detail.data?.config_write_error_code === 'configVersionConflict'
  error.unsupported = detail.code === -32601 || /unknown (?:variant|method)|method not found/i.test(detail.message)
  error.missingThread = /thread not found|no rollout found|unknown thread/i.test(detail.message)
  return error
}

function proxyStream() {
  const proxy = launchServer(['proxy'], true)
  const stream = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin })
  proxy.on('error', error => stream.destroy(error))
  proxy.on('exit', () => stream.destroy())
  stream.on('close', () => {
    if (proxy.connected) proxy.disconnect()
  })
  return stream
}

export async function connect(name, address, receive, disconnect, startupTimeout = 30000) {
  const socket = new WebSocket(address ?? 'ws://127.0.0.1/', {
    createConnection: address ? undefined : proxyStream,
    handshakeTimeout: Math.min(4000, startupTimeout),
    allowSynchronousEvents: false
  })
  let sequence = 0
  let ready = false
  const pending = new Map()
  const uncertain = new DisplayError('连接中断或超时，请刷新会话核对操作结果。')

  uncertain.uncertain = true

  function send(packet) {
    if (socket.readyState !== WebSocket.OPEN) throw uncertain
    socket.send(JSON.stringify(packet))
  }

  function call(method, params) {
    const id = ++sequence
    return new Promise((resolve, reject) => {
      send({ id, method, params })
      const timeout = setTimeout(() => {
        pending.delete(id)
        reject(uncertain)
        socket.terminate()
      }, method === 'initialize' ? startupTimeout : 30000)
      pending.set(id, { resolve, reject, timeout })
    })
  }

  const peer = { name, send, call, close: () => socket.terminate() }
  socket.on('error', () => socket.terminate())
  socket.on('close', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timeout)
      request.reject(uncertain)
    }
    pending.clear()
    if (ready) disconnect(peer)
  })
  socket.on('message', bytes => {
    try {
      const packet = JSON.parse(bytes)
      if (packet.method) return receive(peer, packet)
      const request = pending.get(packet.id)
      if (!request) return
      clearTimeout(request.timeout)
      pending.delete(packet.id)
      if (packet.error) {
        const error = rpcError(packet.error)
        request.reject(error)
      } else {
        request.resolve(packet.result)
      }
    } catch {
      socket.terminate()
    }
  })
  try {
    await once(socket, 'open')
    const info = await call('initialize', {
      clientInfo: { name: 'modex', version: pkg.version },
      capabilities: { experimentalApi: true }
    })
    send({ method: 'initialized' })
    peer.home = info.codexHome
    ready = true
    return peer
  } catch (error) {
    peer.close()
    throw error
  }
}
