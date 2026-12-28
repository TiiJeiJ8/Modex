import { parseArgs } from 'node:util'
import { commands, launchServer, quit } from './control.mjs'

const { values } = parseArgs({ options: {
  exit: { type: 'boolean' }, console: { type: 'boolean' },
  port: { type: 'string', default: '4521' },
  'shared-port': { type: 'string', default: '4522' }
} })
const port = Number(values.port)
const sharedPort = Number(values['shared-port'])
for (const value of [port, sharedPort]) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('端口应为 1 至 65535。')
}
if (values.exit) {
  const stopped = await quit('host', port) || await quit('shared', sharedPort)
  console.log(stopped ? '已请求退出 Modex。' : '指定端口上没有运行中的 Modex。')
} else {
  const server = launchServer(['--listen', 'ws://127.0.0.1:' + sharedPort])
  const stop = commands('shared', sharedPort, () => {
    if (server.connected) server.disconnect()
  })
  server.on('exit', code => {
    if (code) process.exitCode = code
    stop()
  })
  console.log('Modex 共享服务跟随已连接的 Host 退出。输入 q 并回车可单独关闭。')
}
