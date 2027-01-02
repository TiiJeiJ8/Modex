import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transformSync } from 'esbuild'

const project = fileURLToPath(new URL('../', import.meta.url))
const classic = new Set(['/startup.js', '/collections.js', '/diagram.js', '/sw.js'])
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
  if (!/^\/(?:vendor|icons|fonts?|resource|api|upload|node_modules)\//.test(route) &&
      /^\/(?:[\w-]+\/)*[\w-]+\.(?:html|js|css|svg|webmanifest)$/.test(route)) return 'web' + route
  throw new Error('Unknown static URL ' + route)
}

// Resolve emitted names independently of reachability. A stale JS sibling must
// fail the build even if the current set of entry points happens to miss it.
function typescriptSources(root) {
  const sources = new Map()
  for (const name of readdirSync(join(root, 'web'), { recursive: true })) {
    if (!name.endsWith('.ts') || name.endsWith('.d.ts')) continue
    const source = 'web/' + name.replaceAll('\\', '/')
    const file = source.slice(0, -3) + '.js'
    if (existsSync(join(root, file))) throw new Error('Conflicting static sources ' + file + ' and ' + source)
    sources.set(file, source)
  }
  return sources
}

function compileScript(root, source, route, tsconfigRaw) {
  const { code } = transformSync(readFileSync(join(root, source)), {
    sourcefile: source,
    loader: 'ts',
    tsconfigRaw,
    target: ['chrome90', 'safari15'],
    charset: 'utf8',
    format: classic.has(route) ? 'iife' : 'esm'
  })
  return Buffer.from(code)
}

// Follow only literal frontend dependencies. Links to device APIs and user files
// are deliberately outside this graph and the worker's cache.
function* references(kind, text) {
  if (kind === '.html') {
    for (const tag of text.matchAll(/<(?:script|link|img|iframe)\b[^>]*>/gi)) {
      const url = tag[0].match(/\b(?:src|href)\s*=\s*["']([^"']+)["']/i)
      if (url) yield url[1]
    }
  } else if (kind === '.css') {
    for (const match of text.matchAll(/(?:url\(\s*|@import\s+)["']?([^"')\s]+)/g)) yield match[1]
  } else if (kind === '.webmanifest') {
    const manifest = JSON.parse(text)
    yield manifest.start_url
    for (const icon of manifest.icons) yield icon.src
  } else if (kind === '.js') {
    const imports = /\b(?:from\s*|import\s*(?:\(\s*)?)['"\x60]((?:\.{0,2}\/)[^'"\x60$\s]+\.[jt]s)['"\x60]/g
    const resources = /(?:new\s+(?:Worker|URL)\s*\(\s*|serviceWorker\.register\s*\(\s*|\.src\s*=\s*)['"\x60]((?:\.{0,2}\/)[^'"\x60$\s]*\.(?:js|html|svg|png|woff2))['"\x60]/g
    for (const pattern of [imports, resources]) {
      for (const match of text.matchAll(pattern)) yield match[1]
    }
  }
}

export function compileAssets(root = project) {
  const scripts = typescriptSources(root)
  const tsconfigRaw = readFileSync(join(root, 'tsconfig.web.json'), 'utf8')
  const routes = new Set(['/', '/lxgw-ofl.txt'])
  const files = Object.create(null)
  const bytes = {}
  const sources = new Set()
  const digest = createHash('sha256')
  for (const route of routes) {
    const file = filename(route)
    if (sources.has(file)) throw new Error('Duplicate static file ' + file)
    sources.add(file)
    const kind = extname(route === '/' ? file : route)
    const source = scripts.get(file)
    const content = source ? compileScript(root, source, route, tsconfigRaw) : readFileSync(join(root, file))
    files[route] = [file, types[kind]]
    bytes[route] = content
    digest.update(route).update('\0').update(content).update('\0')
    if (kind === '.woff2' || kind === '.png') continue
    for (const ref of references(kind, content.toString('utf8'))) {
      if (ref.startsWith('#') || ref.startsWith('data:')) continue
      const url = new URL(ref, 'https://modex.invalid' + route)
      if (url.origin !== 'https://modex.invalid' || url.search || url.hash) throw new Error('Invalid static URL ' + ref)
      routes.add(url.pathname)
    }
  }
  if (!routes.delete('/sw.js')) throw new Error('Missing service worker registration')
  const shell = [...routes].sort()
  const version = digest.update(JSON.stringify(shell)).digest('hex')
  // Delimit the shell array from a worker template that may start with an IIFE.
  const worker = "const cacheName = 'modex-shell-" + version + "'\nconst shell = " + JSON.stringify(shell) + '\n;\n' +
    bytes['/sw.js'].toString('utf8')
  bytes['/sw.js'] = Buffer.from(worker)
  return { version, files, worker, bytes }
}

export function writeAssets(out, { files, bytes }) {
  for (const [route, [file]] of Object.entries(files)) {
    const path = join(out, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes[route])
  }
}

// Cargo reads the manifest only after the complete runtime tree is in place.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const out = process.argv[2]
  const assets = compileAssets()
  writeAssets(out, assets)
  const { version, files } = assets
  writeFileSync(join(out, 'assets.json'), JSON.stringify({ version, files }))
}
