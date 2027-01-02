import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ts from 'typescript'
import { transformSync } from 'esbuild'
import { compileAssets } from '../build/assets.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const configs = ['web', 'classic', 'worker', 'sw']
const normalize = path => resolve(path).toLowerCase()
const owned = readdirSync(resolve(root, 'web'), { recursive: true }).filter(file => /\.[cm]?[jt]s$/.test(file))

test('every owned frontend source is TypeScript covered by a strict production program', () => {
  assert.deepEqual(owned.filter(file => /\.[cm]?js$/.test(file)), [])
  const covered = new Set()
  for (const environment of configs) {
    const file = resolve(root, 'tsconfig.' + environment + '.json')
    const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => assert.fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')) })
    assert.ok(parsed, environment)
    assert.deepEqual(parsed.errors, [], environment)
    for (const option of ['strict', 'noEmit', 'isolatedModules', 'verbatimModuleSyntax',
      'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes',
      'noImplicitReturns', 'noFallthroughCasesInSwitch', 'noUnusedLocals']) {
      assert.equal(parsed.options[option], true, environment + ': ' + option)
    }
    assert.equal(parsed.options.allowJs, false, environment)
    for (const source of ts.createProgram(parsed.fileNames, parsed.options).getSourceFiles()) covered.add(normalize(source.fileName))
  }
  for (const file of owned) {
    const path = resolve(root, 'web', file)
    assert.ok(covered.has(normalize(path)), 'unchecked source: ' + file)
    const text = readFileSync(path, 'utf8')
    assert.doesNotMatch(text, /@ts-(?:ignore|nocheck)\b|as\s+unknown\s+as\b/, file)
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    function visit(node) {
      assert.notEqual(node.kind, ts.SyntaxKind.AnyKeyword, file + ': unbounded any')
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
})

test('the emitted asset graph reaches every owned runtime module and excludes type sources', () => {
  const assets = compileAssets()
  const options = readFileSync(resolve(root, 'tsconfig.web.json'), 'utf8')
  for (const file of owned.filter(file => !file.endsWith('.d.ts'))) {
    const code = transformSync(readFileSync(resolve(root, 'web', file), 'utf8'), { loader: 'ts', format: 'esm', tsconfigRaw: options }).code.trim()
    if (!code) continue
    const route = '/' + file.replaceAll('\\', '/').replace(/\.ts$/, '.js')
    assert.ok(assets.files[route], 'unreachable runtime source: ' + file)
  }
  for (const [route, [path]] of Object.entries(assets.files)) {
    assert.doesNotMatch(route, /\.(?:ts|map)$/)
    assert.doesNotMatch(relative(root, resolve(root, path)), /(?:^|[/\\])types[/\\]|\.(?:ts|map)$/)
  }
})
