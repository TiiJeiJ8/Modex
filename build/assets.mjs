import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = new URL('../', import.meta.url)
const aliases = new Map([
  ['/', 'web/index.html'],
  ['/lxgw-ofl.txt', 'web/lxgw-ofl.txt'],
  ['/text-sample.woff2', 'web/text-sample.woff2'],
  ['/code-sample.woff2', 'web/code-sample.woff2'],
  ['/vendor/highlight.js', 'node_modules/@highlightjs/cdn-assets/es/highlight.min.js'],
  ['/vendor/powershell.js', 'node_modules/@highlightjs/cdn-assets/es/languages/powershell.min.js'],
  ['/vendor/mermaid.js', 'node_modules/mermaid/dist/mermaid.min.js'],
  ['/vendor/qr.js', 'node_modules/qrcode-generator/dist/qrcode.mjs'],
  ['/vendor/qr-scanner.js', 'node_modules/qr-scanner/qr-scanner.min.js'],
  ['/vendor/qr-scanner-worker.min.js', 'node_modules/qr-scanner/qr-scanner-worker.min.js'],
])
const types = {
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
}

function filename(route) {
  if (aliases.has(route)) return aliases.get(route)
  if (/^\/vendor\/brotli\/(decode|streams|bit_reader|dictionary|dictionary-data|huffman|context|prefix|transform)\.js$/.test(route)) {
    return 'node_modules/brotli/dec/' + route.split('/').pop()
  }
  if (/^\/icons\/[a-z0-9-]+\.svg$/.test(route)) return 'node_modules/lucide-static' + route
  if (/^\/icons\/modex-\d+(?:-maskable)?\.png$/.test(route)) return 'web' + route
  if (/^\/[a-z0-9-]+\.(?:html|js|css|svg|webmanifest)$/.test(route)) return 'web' + route
  throw new Error('Unknown static URL ' + route)
}

// Follow only literal frontend dependencies. Links to device APIs and user files
// are deliberately outside this graph and the worker's cache.
function* references(kind, text) {
  if (kind === '.html') {
    for (const tag of text.matchAll(/<(?:script|link|img|iframe)\b[^>]*>/gi)) {
      const url = tag[0].match(/\b(?:src|href)=["']([^"']+)["']/i)
      if (url) yield url[1]
    }
  } else if (kind === '.css') {
    for (const match of text.matchAll(/(?:url\(\s*|@import\s+)["']?([^"')\s]+)/g)) yield match[1]
  } else if (kind === '.webmanifest') {
    const manifest = JSON.parse(text)
    yield manifest.start_url
    for (const icon of manifest.icons) yield icon.src
  } else if (kind === '.js') {
    const imports = /\b(?:from\s+|import\s*(?:\(\s*)?)['"]((?:\.{0,2}\/)[^'"\s]+\.js)['"]/g
    const resources = /(?:new\s+(?:Worker|URL)\(\s*|serviceWorker\.register\(\s*|\.src\s*=\s*)['"]((?:\.{0,2}\/)[^'"\s]*\.(?:js|html|svg|png))['"]/g
    for (const pattern of [imports, resources]) {
      for (const match of text.matchAll(pattern)) yield match[1]
    }
  }
}

export function compileAssets() {
  const routes = new Set(['/', '/lxgw-ofl.txt'])
  const files = Object.create(null)
  const sources = new Set()
  const digest = createHash('sha256')
  for (const route of routes) {
    const file = filename(route)
    if (sources.has(file)) throw new Error('Duplicate static file ' + file)
    sources.add(file)
    const kind = extname(route === '/' ? file : route)
    const bytes = readFileSync(new URL(file, root))
    files[route] = [file, types[kind]]
    digest.update(route).update('\0').update(bytes).update('\0')
    if (kind === '.woff2' || kind === '.png') continue
    for (const ref of references(kind, bytes.toString('utf8'))) {
      if (ref.startsWith('#') || ref.startsWith('data:')) continue
      const url = new URL(ref, 'https://modex.invalid' + route)
      if (url.origin !== 'https://modex.invalid' || url.search || url.hash) throw new Error('Invalid static URL ' + ref)
      routes.add(url.pathname)
    }
  }
  if (!routes.delete('/sw.js')) throw new Error('Missing service worker registration')
  const shell = [...routes].sort()
  const version = digest.update(JSON.stringify(shell)).digest('hex')
  const worker = "const cacheName = 'modex-shell-" + version + "'\nconst shell = " + JSON.stringify(shell) + '\n' +
    readFileSync(new URL('web/sw.js', root), 'utf8')
  return { version, files, worker }
}

// Cargo embeds the generated worker and manifest in the executable.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { version, files, worker } = compileAssets()
  writeFileSync(join(process.argv[2], 'assets.json'), JSON.stringify({ version, files }))
  writeFileSync(join(process.argv[2], 'sw.js'), worker)
}
