import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { test } from 'node:test'
import { compileAssets } from '../build/assets.mjs'

test('the shell includes the complete web graph and only public files', async () => {
  const { files, version, worker } = compileAssets()
  const sources = Object.values(files).map(([file]) => file)
  assert.equal(sources.length, new Set(sources).size)
  const web = await readdir('web', { recursive: true })
  for (const file of web.filter(name => /\.(?:js|html|css|png|svg|webmanifest)$/.test(name))) {
    assert.ok(sources.includes('web/' + file.replaceAll('\\', '/')), file)
  }
  for (const route of ['/vendor/qr-scanner-worker.min.js', '/vendor/mermaid.js',
    '/vendor/highlight.js', '/vendor/powershell.js', '/vendor/qr.js', '/diagram.html']) {
    assert.ok(files[route], route)
  }
  assert.ok(!Object.keys(files).some(route => route.startsWith('/font/')))
  assert.equal(files['/lxgw-ofl.txt'][1], 'text/plain; charset=utf-8')
  for (const path of ['/text-sample.woff2', '/code-sample.woff2']) assert.equal(files[path][1], 'font/woff2')
  assert.ok(!sources.some(file => file.endsWith('.ttf')))
  const shell = JSON.parse(worker.match(/^const shell = (.+)$/m)[1])
  assert.deepEqual(shell, Object.keys(files).filter(path => path !== '/sw.js').sort())
  assert.ok(worker.includes('modex-shell-' + version))
  for (const path of ['/auth', '/api', '/pair', '/health', '/ca.crt', '/upload', '/resource/', '/assets.json', '/index.html']) {
    assert.ok(!shell.includes(path), path)
  }
})
