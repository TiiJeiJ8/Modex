import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileAssets, writeAssets } from '../build/assets.mjs'

const output = fileURLToPath(new URL('../build/target/test-runtime/', import.meta.url))
let prepared

function remove(directory) {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
  } catch {
    // A locked output must not hide the original compilation or process error.
  }
}

function prepareRuntime() {
  if (prepared) return prepared
  const assets = compileAssets()
  mkdirSync(output, { recursive: true })
  const directory = mkdtempSync(join(output, 'node-'))
  try {
    const files = Object.fromEntries(Object.entries(assets.files).filter(([, [file]]) =>
      file.startsWith('web/') && file.endsWith('.js')))
    // Vendor assets stay in memory for the Host. Node imports only need our modules.
    writeAssets(directory, { files, bytes: assets.bytes })
    writeFileSync(join(directory, 'package.json'), '{"type":"module"}\n')
    process.once('exit', () => remove(directory))
    // Publish only a complete tree. A failed attempt leaves the next call free to retry.
    prepared = { assets, directory }
    return prepared
  } catch (error) {
    remove(directory)
    throw error
  }
}

export function runtimeAssets() {
  return prepareRuntime().assets
}

export function runtimeModule(name) {
  const { assets, directory } = prepareRuntime()
  const file = assets.files['/' + name]?.[0]
  if (!file?.startsWith('web/') || !file.endsWith('.js')) {
    throw new Error('Unknown runtime module ' + name)
  }
  return pathToFileURL(join(directory, file))
}
