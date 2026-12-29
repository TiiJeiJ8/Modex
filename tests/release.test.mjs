import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { prepareRelease, selectDraft } from '../build/release.mjs'
import { releaseNotes } from '../src/release-notes.mjs'
import { downloadRelease, newRelease } from '../src/updates.mjs'

const binary = Buffer.from('MZtest')
const digest = createHash('sha256').update(binary).digest('hex')
const asset = {
  name: 'Modex.exe', digest: 'sha256:' + digest, size: binary.length,
  browser_download_url: 'https://github.com/TiiJeiJ8/Modex/releases/download/v1.10.0/Modex.exe'
}
const release = { tag_name: 'v1.10.0', assets: [asset] }

test('select the latest stable note to create or refresh a draft, never a published release', () => {
  const files = ['v1.9.9.md', 'v1.10.0.md', 'v2.0.0-rc.1.md', 'v9.01.0.md', 'README.md']
  const stable = { tag_name: 'v1.9.9', draft: false, prerelease: false }
  const olderDraft = { tag_name: 'v1.9.8', draft: true, prerelease: false }
  const currentDraft = { ...olderDraft, tag_name: 'v1.10.0', id: 123 }
  const preview = { tag_name: 'v2.0.0', draft: false, prerelease: true }
  assert.deepEqual(selectDraft(files, []), { tag: 'v1.10.0' })
  assert.deepEqual(selectDraft(files, [olderDraft, preview, stable]), { tag: 'v1.10.0' })
  assert.deepEqual(selectDraft(files, [stable, currentDraft]), { tag: 'v1.10.0', draftId: 123 })
  assert.equal(selectDraft(files, [stable, currentDraft, { ...preview, tag_name: 'v1.10.0' }]), undefined)
  assert.equal(selectDraft(files, [currentDraft, { ...stable, tag_name: 'v1.10.0' }]), undefined)
  assert.equal(selectDraft(files, [{ ...stable, tag_name: 'v1.11.0' }, stable]), undefined)
  assert.equal(selectDraft(['README.md'], []), undefined)
  assert.throws(() => selectDraft(files, [currentDraft, { ...currentDraft, id: 456 }]), /unique draft/)
  assert.throws(() => selectDraft(files, [{ ...currentDraft, tag_name: '1.10.0' }]), /unique draft/)
})

test('select and prepare the release from a checkout without installed dependencies', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'modex-release-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const notes = 'docs/releases/v1.10.0.md'
  const files = ['package.json', 'package-lock.json', 'build/Cargo.toml', 'build/Cargo.lock']
  await mkdir(join(directory, 'docs/releases'), { recursive: true })
  await mkdir(join(directory, 'build'))
  for (const file of files) await copyFile(file, join(directory, file))
  await copyFile('build/release.mjs', join(directory, 'build/release.mjs'))
  await cp('src', join(directory, 'src'), { recursive: true })
  const read = file => readFile(join(directory, file), 'utf8')
  const before = await Promise.all(files.map(read))
  const version = JSON.parse(before[0]).version
  await writeFile(join(directory, notes), '## English\n- English only')
  assert.throws(() => prepareRelease(directory, 'v1.10.0'), /Both/)
  assert.deepEqual(await Promise.all(files.map(read)), before)
  await writeFile(join(directory, notes), '## 简体中文\n- 中文\n## English\n- English')
  const select = spawnSync(process.execPath, ['build/release.mjs', 'select'], {
    cwd: directory, encoding: 'utf8', input: '[[{"tag_name":"v1.9.9","draft":false,"prerelease":false}]]'
  })
  assert.equal(select.status, 0, select.stderr)
  assert.deepEqual(JSON.parse(select.stdout), { tag: 'v1.10.0' })
  const prepare = spawnSync(process.execPath, ['build/release.mjs', 'prepare', 'v1.10.0'], { cwd: directory, encoding: 'utf8' })
  assert.equal(prepare.status, 0, prepare.stderr)
  const [pkg, lock, manifest, cargoLock] = await Promise.all(files.map(read))
  const originalLock = JSON.parse(before[1])
  originalLock.version = originalLock.packages[''].version = '1.10.0'
  assert.equal(JSON.parse(pkg).version, '1.10.0')
  assert.deepEqual(JSON.parse(lock), originalLock)
  assert.equal(manifest, before[2].replace(`version = "${version}"`, 'version = "1.10.0"'))
  assert.equal(cargoLock, before[3].replace(/(name = "modex"\r?\nversion = ")[^"]+/, (_match, prefix) => prefix + '1.10.0'))
})

test('offer a newer stable build with verified release metadata', () => {
  assert.equal(newRelease(release, '1.9.9').version, '1.10.0')
  for (const current of ['1.10.0', '2.0.0']) assert.equal(newRelease(release, current), undefined)
  for (const flag of ['draft', 'prerelease']) assert.equal(newRelease({ ...release, [flag]: true }, '1.0.0'), undefined)
  assert.throws(() => newRelease({ ...release, tag_name: 'v1.10.0-rc.1' }, '1.9.9'))
  for (const overrides of [{ digest: null }, { size: -1 }, { browser_download_url: 'https://example.org/Modex.exe' }]) {
    assert.throws(() => newRelease({ ...release, assets: [{ ...asset, ...overrides }] }, '1.9.9'))
  }
})

test('release sections are independent and an absent translation stays empty', () => {
  assert.deepEqual(releaseNotes('intro\r\n## 简体中文\r\n- 中文\r\n## English\r\n- text\n## Other\nignored'),
    { 'zh-CN': '- 中文', en: '- text' })
  assert.equal(releaseNotes('## English\nEnglish only')['zh-CN'], '')
  assert.equal(releaseNotes('## 简体中文\n中文').en, '')
})

test('verify bytes before staging and again when replacing the closed app', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'modex-update-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const staged = join(directory, 'stage')
  const launcher = join(directory, 'app.exe')
  const failure = join(directory, 'failure')
  const update = newRelease(release, '1.0.0')
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, url: update.url, body: [binary]
  }))
  await assert.rejects(downloadRelease({ ...update, digest: '0'.repeat(64) }, staged), /integrity/)
  await assert.rejects(stat(staged), { code: 'ENOENT' })
  await downloadRelease(update, staged)
  fetch.mock.restore()
  await writeFile(launcher, 'old')
  const original = await stat(launcher)
  const completed = spawnSync(process.execPath, ['-e', ''])
  const job = { launcher, staged, pid: completed.pid, digest, failure, restart: false,
    originalSize: original.size, originalTime: original.mtimeMs }
  function runInstaller() {
    const result = spawnSync(process.execPath, ['src/install-update.mjs', JSON.stringify(job)], { timeout: 5000 })
    assert.equal(result.status, 0, String(result.stderr))
  }
  await writeFile(staged, 'tampered')
  runInstaller()
  assert.equal(await readFile(launcher, 'utf8'), 'old')
  assert.equal(await readFile(failure, 'utf8'), 'failed')
  await writeFile(staged, binary)
  runInstaller()
  assert.deepEqual(await readFile(launcher), binary)
})

for (const outcome of ['spawn error', 'early exit', 'timeout', 'ready', 'handoff']) {
  test('installer handles ' + outcome, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'modex-launch-'))
    t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10 }))
    const launcher = join(directory, 'app.exe')
    const staged = launcher + '.staged'
    const failure = join(directory, 'failure')
    const attempts = join(directory, 'attempts')
    await writeFile(launcher, 'original')
    const original = await stat(launcher)
    if (outcome === 'spawn error') await writeFile(staged, 'invalid executable')
    else await copyFile(process.execPath, staged)
    const script = [
      "const fs = require('node:fs')",
      "fs.appendFileSync(process.argv[1], 'start')",
      "if (process.argv[2] === 'early exit') process.exit(17)",
      "if (process.argv[2] === 'timeout') setInterval(() => {}, 1000)",
      "else fs.writeFileSync(process.env.MODEX_UPDATE_READY, 'ready')",
      "if (process.argv[2] === 'ready') setTimeout(() => {}, 200)"
    ].join('\n')
    const job = {
      launcher, staged, pid: spawnSync(process.execPath, ['-e', '']).pid,
      originalSize: original.size, originalTime: original.mtimeMs,
      digest: createHash('sha256').update(await readFile(staged)).digest('hex'),
      args: ['-e', script, attempts, outcome], failure, restart: true, startupTimeout: 1500
    }
    const result = spawnSync(process.execPath, ['src/install-update.mjs', JSON.stringify(job)], { timeout: 12000 })
    assert.equal(result.status, 0, String(result.stderr))
    if (outcome !== 'spawn error') assert.equal(await readFile(attempts, 'utf8'), 'start')
    if (['ready', 'handoff'].includes(outcome)) {
      assert.equal((await stat(launcher)).size, (await stat(process.execPath)).size)
      await assert.rejects(stat(failure), { code: 'ENOENT' })
    } else {
      assert.equal(await readFile(launcher, 'utf8'), 'original')
      assert.equal(await readFile(failure, 'utf8'), 'failed')
    }
    await assert.rejects(stat(staged + '.previous'), { code: 'ENOENT' })
  })
}
