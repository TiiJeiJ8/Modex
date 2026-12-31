import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

function compare(left, right) {
  const parts = right.split('.')
  return left.split('.').map((part, index) => Number(part) - Number(parts[index])).find(Boolean) ?? 0
}

export function releaseNotes(body) {
  const parts = { 'zh-CN': [], en: [] }
  let language
  for (const line of String(body ?? '').split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) {
      const heading = line.replace(/^#+\s*/, '').trim()
      language = heading === '简体中文' ? 'zh-CN' : heading === 'English' ? 'en' : undefined
    } else if (language) parts[language].push(line)
  }
  return Object.fromEntries(Object.entries(parts).map(([key, lines]) => [key, lines.join('\n').trim().slice(0, 16000)]))
}

export function selectDraft(files, releases) {
  const [version] = files.filter(file => file.startsWith('v') && file.endsWith('.md'))
    .map(file => file.slice(1, -3)).filter(version => stable.test(version)).sort((left, right) => compare(right, left))
  if (!version) return
  for (const release of releases) {
    if (release.draft) continue
    const existing = release.tag_name.replace(/^v/, '')
    if (!stable.test(existing)) continue
    const order = compare(version, existing)
    if (order === 0 || (order < 0 && !release.prerelease)) return
  }
  const tag = 'v' + version
  const drafts = releases.filter(release => release.draft && release.tag_name.replace(/^v/, '') === version)
  if (!drafts.length) return { tag }
  const [draft] = drafts
  if (drafts.length !== 1 || draft.tag_name !== tag || !Number.isSafeInteger(draft.id) || draft.id <= 0) {
    throw Error(`Cannot identify a unique draft for ${tag}`)
  }
  return { tag, draftId: draft.id }
}

export function prepareRelease(directory, tag) {
  if (!tag?.startsWith('v') || !stable.test(tag.slice(1))) throw Error('Invalid stable release tag')
  const version = tag.slice(1)
  const read = file => readFileSync(join(directory, file), 'utf8')
  const notes = releaseNotes(read(`docs/releases/${tag}.md`))
  if (!notes.en || !notes['zh-CN']) throw Error('Both 简体中文 and English release sections are required')

  const pkg = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  const current = pkg.version
  if (!stable.test(current) || compare(version, current) < 0 || lock.version !== current || lock.packages[''].version !== current) {
    throw Error('Invalid or mismatched versions in the npm manifests')
  }
  const cargo = [
    ['build/Cargo.toml', /^(\[package\]\r?\nname = "modex"\r?\nversion = ")([^"\r\n]+)(")$/m],
    ['build/Cargo.lock', /^(\[\[package\]\]\r?\nname = "modex"\r?\nversion = ")([^"\r\n]+)(")$/m]
  ].map(([file, pattern]) => {
    const body = read(file)
    if (pattern.exec(body)?.[2] !== current) throw Error(`Version mismatch in ${file}`)
    return [file, body.replace(pattern, (_match, prefix, _old, suffix) => prefix + version + suffix)]
  })
  if (version === current) return
  pkg.version = lock.version = lock.packages[''].version = version
  for (const [file, body] of [
    ['package.json', JSON.stringify(pkg, null, 2) + '\n'],
    ['package-lock.json', JSON.stringify(lock, null, 2) + '\n'],
    ...cargo
  ]) writeFileSync(join(directory, file), body)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command, tag] = process.argv
  if (command === 'select') {
    const files = readdirSync('docs/releases', { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name)
    const selected = selectDraft(files, JSON.parse(readFileSync(0, 'utf8')).flat())
    if (selected) process.stdout.write(JSON.stringify(selected) + '\n')
  } else if (command === 'prepare') prepareRelease(process.cwd(), tag)
  else throw Error('Expected select or prepare')
}
