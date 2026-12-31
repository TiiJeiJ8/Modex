import { fork } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'
import { createServer, connect } from 'node:net'
import { once } from 'node:events'
import { userInfo } from 'node:os'
import { createInterface } from 'node:readline'

function endpoint(role, port) {
  const name = 'modex-' + userInfo().username + '-' + role + '-' + Number(port)
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + name : '\0' + name
}

export function launchServer(args, proxy = false) {
  return fork(new URL('./codex-child.mjs', import.meta.url), args, {
    windowsHide: true,
    execArgv: [],
    stdio: proxy ? ['pipe', 'pipe', 'ignore', 'ipc'] : ['ignore', 'inherit', 'inherit', 'ipc']
  })
}

async function canBind(port) {
  const probe = createServer()
  try {
    probe.listen(Number(port), '127.0.0.1')
    await once(probe, 'listening')
    return probe.address().port
  } catch (error) {
    if (['EADDRINUSE', 'EACCES'].includes(error.code)) return
    throw error
  } finally {
    if (probe.listening) await new Promise(resolve => probe.close(resolve))
  }
}

export async function ensureShared(port, allowFallback = false) {
  let address = '127.0.0.1:' + Number(port)
  // Check the same protocol used by a session. Some older servers lack /readyz,
  // and an unrelated HTTP listener can also return 200 on that path.
  const { connect: connectCodex } = await import('./rpc.mjs')
  async function ready() {
    try {
      const peer = await connectCodex('shared', 'ws://' + address, () => {}, () => {}, 3000)
      peer.close()
      return true
    } catch {
      return false
    }
  }
  if (!await canBind(port)) {
    if (await ready()) {
      console.log('已连接现有共享服务。')
      return { port }
    }
    if (!allowFallback) throw new Error('共享服务启动失败，端口 ' + port + ' 已占用。请使用 --shared-port 指定其他端口。')
    port = await canBind(0)
    address = '127.0.0.1:' + port
    console.log('默认共享端口不可用，已改用 ' + port)
  }
  const server = launchServer(['--listen', 'ws://' + address])
  let failure
  let exitCode
  server.on('exit', code => { exitCode = code })
  server.on('message', message => { failure = message?.failure })
  server.on('error', error => { failure = error.code })
  const deadline = Date.now() + 15000
  while (server.connected && !failure && Date.now() < deadline) {
    await pause(140)
    if (!server.connected || failure) break
    if (await ready()) return { server, port }
  }
  const timedOut = server.connected && !failure
  if (server.connected) server.disconnect()
  if (!timedOut && server.exitCode == null && !failure) await pause(60)
  if (failure === 'ENOENT') throw new Error('共享服务启动失败，未找到 Codex。请安装 Codex CLI 或 Codex Desktop 后重试。')
  if (failure === 'EACCES' || failure === 'EPERM') throw new Error('共享服务启动失败，系统拒绝运行 Codex。请检查程序权限。')
  throw new Error('共享服务启动失败，Codex app-server ' + (timedOut ? '启动超时' : '已退出，退出码 ' + (exitCode ?? server.exitCode ?? failure ?? '未知')) +
    '。请运行 codex --version 并确认支持 app-server。端口 ' + port + '。')
}

export function attachShared(port) {
  let closed = false
  let socket
  let retry
  function attach() {
    socket = connect(endpoint('shared', port), () => socket.write('host\n'))
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      if (!closed) retry = setTimeout(attach, 1500).unref()
    })
  }
  attach()
  return () => {
    closed = true
    clearTimeout(retry)
    socket.destroy()
  }
}

export function commands(role, port, onExit, onLine) {
  const hosts = new Set()
  const input = createInterface({ input: process.stdin })
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(2000, () => socket.destroy())
    socket.once('data', bytes => {
      if (bytes.toString() === 'exit\n') {
        socket.end('ok')
        stop()
      } else if (role === 'host' && bytes.toString() === 'show\n') {
        onLine?.('show')
        socket.end('ok')
      } else if (role === 'shared' && bytes.toString() === 'host\n') {
        socket.setTimeout(0)
        hosts.add(socket)
        socket.on('close', () => {
          hosts.delete(socket)
          if (!hosts.size) stop()
        })
      } else socket.destroy()
    })
  })
  let closing = false
  function stop() {
    if (closing) return
    closing = true
    input.close()
    server.close()
    for (const host of hosts) host.destroy()
    onExit()
  }
  server.on('error', async error => {
    if (role === 'host' && error.code === 'EADDRINUSE' && await activateHost(port) === 'node') return stop()
    console.error('Modex 控制通道启动失败', error.code, '请退出已运行的实例或使用其他 --port。')
    process.exitCode = 1
    stop()
  })
  server.listen(endpoint(role, port))
  input.on('line', line => {
    const command = line.trim().toLowerCase()
    if (['exit', 'quit', 'q'].includes(command)) stop()
    else onLine?.(command)
  })
  input.on('SIGINT', stop)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop)
  return stop
}

export async function activateHost(port) {
  const reply = await signal('host', port, 'show')
  if (reply === 'ok') return 'node'
  if (reply === 'rust') return 'rust'
}

export async function quit(role, port) {
  return await signal(role, port, 'exit') === 'ok'
}

function signal(role, port, command) {
  return new Promise(resolve => {
    const socket = connect(endpoint(role, port), () => socket.write(command + '\n'))
    socket.setTimeout(3000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    let reply = ''
    socket.on('data', data => {
      reply += data
      if (reply.length < 4 && reply !== 'ok') return
      resolve(reply)
      socket.destroy()
    })
    socket.on('close', () => resolve(false))
  })
}
