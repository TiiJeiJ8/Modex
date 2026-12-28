import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

// npm on Windows provides a .cmd shim. Run its JS entry point directly
// so that arguments and the proxy's streams never pass through a shell.
function codexCommand() {
  if (process.platform !== 'win32') return ['codex']
  const directories = (process.env.PATH ?? '').split(delimiter).map(path => path.replace(/^"|"$/g, ''))
  if (process.env.LOCALAPPDATA) directories.push(join(process.env.LOCALAPPDATA, 'Microsoft/WinGet/Links'))
  if (process.env.APPDATA) directories.push(join(process.env.APPDATA, 'npm'))
  for (const dir of directories.filter(isAbsolute)) {
    const binary = join(dir, 'codex.exe')
    if (existsSync(binary)) return [binary]
    const script = join(dir, 'node_modules/@openai/codex/bin/codex.js')
    if (existsSync(script)) return [process.execPath, script]
  }
  try {
    const base = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim()
    const binary = join(base, 'app/resources/codex.exe')
    if (isAbsolute(base) && existsSync(binary)) return [binary]
  } catch {}
  return ['codex.exe']
}

const [executable, ...prefix] = codexCommand()
const child = spawn(executable, [...prefix, 'app-server', ...process.argv.slice(2)], {
  windowsHide: true,
  stdio: 'inherit'
})
function stop() {
  if (child.exitCode === null && !child.killed) child.kill()
}
process.on('disconnect', stop)
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
child.on('error', error => {
  if (process.connected) process.send({ failure: error.code })
  console.error('无法启动 Codex', error.code)
  process.exitCode = 1
})
child.on('close', code => {
  process.exitCode = child.killed ? 0 : code ?? 1
  if (process.connected) process.disconnect()
})
if (!process.connected) stop()
