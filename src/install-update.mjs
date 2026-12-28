import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

function running(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

async function launch(path, args, signal, timeout = 60000) {
  const env = { ...process.env }
  if (signal) env.MODEX_UPDATE_READY = signal
  const child = spawn(path, args, { env, detached: true, windowsHide: true, stdio: 'ignore' })
  await once(child, 'spawn')
  if (!signal) return child.unref()
  const deadline = Date.now() + timeout
  try {
    while (true) {
      const exited = child.exitCode != null || child.signalCode != null
      // Check the receipt even after exit (handoff or immediate manual close).
      const status = await readFile(signal, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (status === 'ready') return child.unref()
      if (exited || Date.now() >= deadline) throw Error('startup failed')
      await pause(100)
    }
  } catch (error) {
    if (child.exitCode == null && child.signalCode == null) {
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }
    throw error
  } finally {
    await rm(signal, { force: true }).catch(() => {})
  }
}

async function replace(source, launcher) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(source, launcher)
    } catch (error) {
      if (attempt === 20 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error
      await pause(250)
    }
  }
}

// The launcher must release the Windows image before the atomic replacement.
async function install(job) {
  const { launcher, staged, pid, digest, restart, args, failure } = job
  const backup = staged + '.previous'
  let replaced = false
  let backedUp = false
  try {
    const deadline = Date.now() + 60000
    while (running(pid)) {
      if (Date.now() > deadline) throw Error('timeout')
      await pause(200)
    }
    const original = await stat(launcher)
    if (original.size !== job.originalSize || original.mtimeMs !== job.originalTime) throw Error('changed')
    if (createHash('sha256').update(await readFile(staged)).digest('hex') !== digest) throw Error('integrity')
    await copyFile(launcher, backup, constants.COPYFILE_EXCL)
    backedUp = true
    await replace(staged, launcher)
    replaced = true
    if (restart) await launch(launcher, args, staged + '.' + randomUUID() + '.ready', job.startupTimeout)
  } catch {
    await mkdir(dirname(failure), { recursive: true }).catch(() => {})
    await writeFile(failure, 'failed').catch(() => {})
    if (replaced) {
      // Preserve the original beside the launcher if Windows also blocks rollback.
      await replace(backup, launcher)
    }
    if (restart && !running(pid)) await launch(launcher, args).catch(() => {})
  } finally {
    await rm(staged, { force: true }).catch(() => {})
  }
  if (backedUp) await rm(backup, { force: true }).catch(() => {})
}

await install(JSON.parse(process.argv[2]))
