import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect } from './rpc.mjs'

export async function openDesktop(port = 4522) {
  const address = 'ws://127.0.0.1:' + Number(port)
  try {
    const service = await connect('shared', address, () => {}, () => {})
    service.close()
  } catch {
    throw new Error('请先运行 Modex 或 npm run shared。')
  }

  const install = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'], { encoding: 'utf8', windowsHide: true }).trim()
  if (!install) throw new Error('未找到 Windows 版 Codex Desktop。')
  const profile = join(process.env.LOCALAPPDATA, 'Modex', 'Desktop')
  const app = spawn(join(install, 'app', 'ChatGPT.exe'), ['--user-data-dir=' + profile], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, CODEX_ELECTRON_USER_DATA_PATH: profile, CODEX_APP_SERVER_WS_URL: address }
  })
  await once(app, 'spawn')
  app.unref()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await openDesktop()
