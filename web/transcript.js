import { t, locale, formats } from './i18n.js'
import { enhanceSnippet } from './snippets.js'
import { inlineParts } from './markup.js'
import { referenceRanges } from './prompt.js'
import { progressText, activityHeading, duration } from './progress.js'
import { exceptionOf, exceptionCounts, timelineItems } from './timeline.js'
import { animateDetails, disclose } from './disclosure.js'

const byId = id => document.getElementById(id)
const preview = byId('preview')
const resources = byId('resources')
const rendered = new WeakMap()

export function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text != null) node.textContent = text
  if (className) node.className = className
  return node
}

export function diffBlock(file) {
  const pre = element('pre', null, 'file-diff')
  const code = element('code')
  for (const line of file.diff.split('\n')) {
    let style = ''
    if (line.startsWith('+') && !line.startsWith('+++ ')) style = 'add'
    if (line.startsWith('-') && !line.startsWith('--- ')) style = 'remove'
    if (line.startsWith('@@')) style = 'range'
    code.append(element('span', line, style))
  }
  pre.append(code)
  return pre
}

function imageFailure(label, retry) {
  const row = element('span', label + t('（图片不可用）'), 'unavailable')
  const button = element('button', null, 'icon')
  button.type = 'button'
  button.title = t('重试')
  button.setAttribute('aria-label', button.title)
  button.append(element('i', null, 'refresh'))
  button.onclick = () => retry(row)
  row.append(button)
  return row
}

export function showMedia(asset) {
  const media = element(asset.kind === 'image' ? 'img' : asset.kind)
  if (asset.kind === 'image') media.alt = asset.name
  else {
    media.controls = true
    media.playsInline = true
    media.preload = 'metadata'
  }
  media.onerror = () => media.replaceWith(asset.kind === 'image'
    ? imageFailure(asset.name, () => showMedia(asset))
    : element('p', t('无法预览此文件，请检查原文件或下载后查看。')))
  media.src = asset.url
  byId('media').replaceChildren(media)
  byId('media-title').textContent = asset.name
  byId('download').href = asset.url
  byId('download').download = asset.name
  preview.showModal()
}

export function assetLink(asset, label = asset.name, thumbnail = false) {
  const link = element(asset.kind === 'file' ? 'a' : 'button', null, 'asset')
  link.title = asset.name
  link.draggable = true
  link.ondragstart = event => {
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData('application/x-modex-asset', JSON.stringify({ name: asset.name, url: asset.url }))
  }
  if (asset.kind === 'file') {
    link.href = asset.url
    link.download = asset.name
  } else {
    link.type = 'button'
    link.onclick = () => showMedia(asset)
  }
  if (thumbnail && asset.kind === 'image') {
    const image = element('img')
    image.alt = label
    image.loading = 'lazy'
    image.onerror = () => {
      link.replaceWith(imageFailure(label, row => row.replaceWith(assetLink(asset, label, true))))
    }
    image.src = asset.url
    link.classList.add('thumbnail')
    link.append(image)
  } else link.append(element('i', null, 'file'), element('span', label))
  return link
}

function gallery(images) {
  const strip = element('div', null, 'gallery')
  for (const image of images) strip.append(assetLink(image, image.name, true))
  return strip
}

export function indexAssets(items) {
  const assets = new Map()
  for (const item of items) {
    for (const asset of item.resources ?? item.images ?? []) assets.set(asset.url, asset)
    if (item.image) assets.set(item.image.url, item.image)
  }
  return [...assets.values()]
}

function resourceButton(assets) {
  const button = element('button')
  button.append(element('i', null, 'images'), t('本轮资源（') + assets.length + (locale === 'en' ? ')' : '）'))
  button.setAttribute('aria-haspopup', 'dialog')
  button.onclick = () => {
    button.closest('details').open = false
    byId('resource-title').textContent = t('本轮资源')
    byId('resource-tabs').hidden = true
    const list = byId('resource-list')
    list.replaceChildren()
    for (const asset of assets) {
      const row = assetLink(asset, asset.name, true)
      if (asset.kind === 'image') row.append(element('span', asset.name))
      list.append(row)
    }
    resources.showModal()
  }
  return button
}

byId('close-media').onclick = () => preview.close()
byId('close-resources').onclick = () => resources.close()
preview.onclose = () => {
  byId('media').replaceChildren()
  byId('download').removeAttribute('href')
}
resources.onclose = () => {
  byId('resource-list').replaceChildren()
  byId('resource-tabs').replaceChildren()
}

export function closeResources() {
  preview.close()
  resources.close()
}

function skillLabel(marker) {
  const name = marker.replace(/^\$/, '').replace(/^"(.*)"$/, '$1')
  const label = element('span', null, 'skill-mention')
  label.title = marker
  label.append(element('i', null, 'wrench'), name.replace(/[-_]+/g, ' ').replace(/\b[a-z]/g, letter => letter.toUpperCase()))
  return label
}

function threadTarget(target) {
  const match = /^codex:\/\/threads?\/([\w-]+)\/?$/i.exec(target)
  if (match) return match[1]
  if (target.startsWith(location.origin + '/#thread=') || target.startsWith('#thread=')) {
    return new URLSearchParams(target.split('#')[1]).get('thread')
  }
}

export function threadLink(id, title, preview) {
  const link = element('a', null, 'thread-link')
  link.href = '/#thread=' + encodeURIComponent(id)
  link.dataset.thread = id
  link.ondragstart = event => {
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData('application/x-modex-thread', id)
  }
  link.append(element('i', null, 'chat-icon'), element('span', title))
  if (preview != null) {
    link.classList.add('thread-card')
    link.append(element('small', preview))
  }
  return link
}

function inlineText(node, text, links, skills) {
  for (const part of inlineParts(text)) {
    if (part.type === 'code') node.append(element('code', part.text))
    else if (part.type === 'strong') {
      const bold = element('strong')
      inlineText(bold, part.text, links, skills)
      node.append(bold)
    } else if (part.type === 'link' && threadTarget(part.target)) {
      node.append(threadLink(threadTarget(part.target), part.text))
    } else if (skills && part.type === 'link' && part.text.startsWith('$') && /(?:^|[\\/])SKILL\.md$/i.test(part.target)) {
      node.append(skillLabel(part.text))
    } else if (!part.target && skills?.length && part.text.includes('$')) {
      let offset = 0
      for (const { marker, start, end } of referenceRanges(part.text, skills)) {
        node.append(part.text.slice(offset, start), skillLabel(marker))
        offset = end
      }
      node.append(part.text.slice(offset))
    } else if (!part.target) node.append(part.text)
    else if (links.has(part.target)) node.append(assetLink(links.get(part.target), part.text, part.type === 'image'))
    else if (/^https?:\/\//i.test(part.target)) {
      const link = element('a', part.text)
      link.href = part.target
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      node.append(link)
    } else {
      const label = element('span', part.text, 'unavailable')
      label.title = t('请在 Codex 中查看此资源')
      // Local references can include line numbers or files the host cannot serve.
      if (part.type === 'link' && /^(?:(?:[a-z]:|file:|sandbox:|\.{1,2})?[\\/]|[^:\s]+\.[\w-]+(?::\d+)?$)/i.test(part.target)) {
        label.className = 'file-reference'
        label.prepend(element('i', null, 'file'))
        label.title += '\n' + part.target
      }
      node.append(label)
    }
  }
}

function cells(line) {
  const row = line.trim().replace(/^\||\|$/g, '')
  const values = []
  let start = 0
  for (let i = 0; i <= row.length; i++) {
    if (i === row.length || row[i] === '|' && row[i - 1] !== '\\') {
      values.push(row.slice(start, i).trim().replaceAll('\\|', '|'))
      start = i + 1
    }
  }
  return values
}

function isDivider(line) {
  return line?.includes('|') && cells(line).every(cell => /^:?-+:?$/.test(cell))
}

function wrapButton(previous) {
  const button = element('button', null, 'icon wrap-code')
  button.type = 'button'
  button.append(element('i', null, 'wrap'))
  function setWrapped(enabled) {
    button.setAttribute('aria-pressed', String(enabled))
    button.setAttribute('aria-label', enabled ? t('关闭自动换行') : t('启用自动换行'))
  }
  setWrapped(previous ? previous.getAttribute('aria-pressed') === 'true' : true)
  button.onclick = () => setWrapped(button.getAttribute('aria-pressed') !== 'true')
  return button
}

// Codex Desktop may store Markdown hard breaks and escaped list markers.
// Decode them only for display, outside code and Windows path components.
function userLine(line, continued) {
  if (continued && /(?:^|[^\\])(?:\\\\)*\\[ \t]*$/.test(line) &&
      !/(?:[A-Za-z]:\\|\\\\[^\\]+\\)(?:.*\\)?[ \t]*$/.test(line)) {
    line = line.replace(/\\[ \t]*$/, '')
  }
  return line.replace(/^(?:&#(?:x20|32);)+/i, spaces => spaces.replace(/&#(?:x20|32);/gi, ' '))
    .replace(/^(\s*)\\([-+*])(?=\s)/, '$1$2')
    .replace(/^(\s*\d+)\\\.(?=\s)/, '$1.')
}

function formatReply(message, { text, resources }, copyButton, wrapButtons, state = { snippet: 0 }, depth = 0) {
  const links = new Map(resources?.map(asset => [asset.target, asset]))
  const inline = (node, content) => inlineText(node, content, links, state.skills)
  const lines = text.split(/\r\n?|\n/)
  const lineAt = index => state.user && index < lines.length
    ? userLine(lines[index], index < lines.length - 1)
    : lines[index]
  let block
  for (let index = 0; index < lines.length; index++) {
    const line = lineAt(index)
    const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
    if (fence && (fence[1][0] !== '`' || !fence[2].includes('`'))) {
      const marker = fence[1]
      const language = fence[2].trim().split(/\s+/)[0]
      const closing = new RegExp('^\\s*' + marker[0] + '{' + marker.length + ',}\\s*$')
      const start = ++index
      while (index < lines.length && !closing.test(lineAt(index))) index++
      const code = lines.slice(start, index).join('\n')
      const snippet = element('div', null, 'snippet')
      const header = element('header')
      header.append(element('i', null, 'code-xml'), element('span', language),
        wrapButton(wrapButtons?.[state.snippet]))
      state.snippet++
      if (copyButton) header.append(copyButton(code, t('复制代码')))
      const pre = element('pre')
      pre.append(element('code', code))
      snippet.append(header, pre)
      message.append(snippet)
      if (index < lines.length || copyButton) enhanceSnippet(snippet, code, language)
      block = undefined
    } else if (depth < 16 && /^ {0,3}>/.test(line)) {
      const quote = element('blockquote')
      const quoted = []
      do {
        quoted.push(lines[index].replace(/^ {0,3}>[ \t]?/, ''))
        index++
      } while (index < lines.length && /^ {0,3}>/.test(lines[index]))
      index--
      formatReply(quote, { text: quoted.join('\n'), resources }, copyButton, wrapButtons, state, depth + 1)
      message.append(quote)
      block = undefined
    } else if (/^ {0,3}(?:-(?:[ \t]*-){2,}|\*(?:[ \t]*\*){2,}|_(?:[ \t]*_){2,})[ \t]*$/.test(line)) {
      message.append(element('hr'))
      block = undefined
    } else if (!line.trim()) {
      block = undefined
    } else if (line.includes('|') && isDivider(lineAt(index + 1))) {
      const table = element('table')
      const head = cells(line)
      const heading = table.createTHead().insertRow()
      for (const label of head) {
        const column = element('th')
        inline(column, label)
        heading.append(column)
      }
      const body = table.createTBody()
      index++
      while (lines[index + 1]?.includes('|')) {
        const values = cells(lineAt(++index))
        const row = body.insertRow()
        for (let column = 0; column < head.length; column++) inline(row.insertCell(), values[column] ?? '')
      }
      const wrapper = element('div', null, 'table-wrap')
      wrapper.append(table)
      message.append(wrapper)
      block = undefined
    } else if (/^#{1,6}\s/.test(line)) {
      const heading = element('h3')
      inline(heading, line.replace(/^#+\s+/, ''))
      message.append(heading)
      block = undefined
    } else {
      const bullet = line.match(/^\s*([-+*]|\d+\.)\s+(.+)$/)
      const tag = bullet ? (bullet[1].endsWith('.') ? 'ol' : 'ul') : 'p'
      if (block?.localName !== tag) {
        block = element(tag)
        if (tag === 'ol') block.start = parseInt(bullet[1], 10)
        message.append(block)
      }
      if (bullet) {
        const item = element('li')
        const value = state.user && /^(?:\\~)+$/.test(bullet[2]) ? bullet[2].replaceAll('\\~', '~') : bullet[2]
        inline(item, value)
        block.append(item)
      } else {
        if (block.hasChildNodes()) block.append('\n')
        inline(block, state.user ? line.replace(/^(\s*)\\>(?=\s)/, '$1>') : line)
      }
    }
  }
}

function isRunning(item, progress) {
  return progress?.running && item.status === 'inProgress'
}

function failed(item) {
  return Boolean(exceptionOf(item))
}

const verbForms = {
  Run: ['Running', 'Ran'], Read: ['Reading', 'Read'], Edit: ['Editing', 'Edited'], Search: ['Searching', 'Searched'],
  Call: ['Calling', 'Called'], View: ['Viewing', 'Viewed'], Generate: ['Generating', 'Generated']
}

function progressLabel(item, progress, action) {
  const issue = exceptionOf(item)
  if (issue) return t(issue.label) + ' ·'
  if (item.status === 'inProgress' && progress && !progress.running) return progress.label
  if (locale === 'en') {
    const [ongoing, done] = verbForms[action]
    if (isRunning(item, progress)) return ongoing
    if (item.status === 'declined') return 'Denied · ' + action
    if (failed(item)) return 'Failed · ' + action
    if (item.status === 'inProgress' || item.status === 'interrupted') return 'Stopped · ' + action
    return done
  }
  if (isRunning(item, progress)) return t('正在') + action
  if (item.status === 'declined') return t('已拒绝') + action
  if (failed(item)) return action + t('失败')
  if (item.status === 'inProgress' || item.status === 'interrupted') return t('已停止') + action
  return t('已') + action
}

function activityLabel(items, progress) {
  const commands = items.filter(item => item.kind === 'command')
  const reads = commands.filter(item => item.action?.type === 'read').length
  const runs = commands.length - reads
  const edits = items.filter(item => item.role === 'changes')
  const files = new Set(edits.flatMap(item => item.files.map(file => file.path)))
  const labels = []
  const others = items.length - commands.length - edits.length
  const running = items.some(item => item.status === 'inProgress')
  if (locale === 'en') {
    const describe = (verb, count, noun) => {
      if (count) labels.push(verbForms[verb][running ? 0 : 1] + ' ' + count + ' ' + noun + (count === 1 ? '' : 's'))
    }
    describe('Read', reads, 'file')
    describe('Run', runs, 'command')
    describe('Edit', files.size, 'file')
    const image = { imageView: 'View', imageGeneration: 'Generate' }[items[0].kind]
    describe(image || 'Call', others, image ? 'image' : 'tool')
    return (running && !progress ? 'Stopped · ' : '') + (labels.join(', ') || t('处理文件'))
  }
  if (reads) labels.push(t('读取 ') + reads + t(' 个文件'))
  if (runs) labels.push(t('运行 ') + runs + t(' 条命令'))
  if (files.size) labels.push(t('编辑 ') + files.size + t(' 个文件'))
  if (others) {
    const action = { imageView: t('查看'), imageGeneration: t('生成') }[items[0].kind]
    labels.push(action ? action + ' ' + others + t(' 张图像') : t('调用 ') + others + t(' 次工具'))
  }
  const prefix = running ? (progress ? t('正在') : t('已停止')) : t('已')
  return prefix + (labels.join('，') || t('处理文件'))
}

function eventRow(icon, text, detail, error, active = false) {
  const row = element('details', null, error ? 'event error' : 'event')
  const summary = element('summary')
  const label = element('span', text)
  if (active) label.classList.add('thinking')
  summary.append(element('i', null, icon), label)
  row.append(summary)
  animateDetails(row)
  row.ontoggle = () => {
    if (row.open && row.childElementCount === 1) row.append(detail())
  }
  return row
}

function placeChild(parent, position, data, build) {
  const previous = parent.children[position]
  const key = locale + JSON.stringify(data)
  if (previous && rendered.get(previous) === key) return
  const node = build(previous)
  rendered.set(node, key)
  if (!previous) parent.append(node)
  else if (previous !== node) previous.replaceWith(node)
}

function updateEvents(list, items, progress) {
  let position = 0
  const images = items.map(item => item.image).filter(Boolean)
  if (images.length) placeChild(list, position++, images, () => gallery(images))
  const state = progress?.running ? 'active' : progress?.label
  function addEvent(item, file, build) {
    const data = file ? [item.id, item.status, file, state] : [item, state]
    placeChild(list, position++, data, previous => {
      const row = build()
      row.dataset.item = item.id
      if (file) row.dataset.path = file.path
      if (previous?.dataset.item === row.dataset.item && previous.dataset.path === row.dataset.path) {
        row.open = previous.open && !previous.hasAttribute('data-closing')
      }
      return row
    })
  }
  for (const item of items) {
    if (item.image) continue
    if (['imageView', 'imageGeneration'].includes(item.kind) && item.status !== 'inProgress' && !failed(item)) {
      addEvent(item, null, () => imageFailure(item.label || t('查看图片'), () => {
        document.dispatchEvent(new Event('modex-retry-image'))
      }))
      continue
    }
    if (item.role === 'changes') {
      for (const file of item.files) {
        addEvent(item, file, () => {
          const title = progressLabel(item, progress, t('编辑')) + ' ' + file.path.split(/[\/]/).pop()
          const row = eventRow('pencil', title, () => {
            const detail = element('div')
            detail.append(element('p', file.path + (file.clipped ? t('（已截断）') : '')), diffBlock(file))
            return detail
          }, failed(item), isRunning(item, progress))
          row.firstChild.append(element('span', '+' + file.added, 'positive'), element('span', '-' + file.removed, 'negative'))
          return row
        })
      }
      continue
    }
    addEvent(item, null, () => {
      const [icon, action] = {
        command: ['terminal', t('运行')], search: ['search', t('搜索')],
        imageView: ['images', t('查看')], imageGeneration: ['images', t('生成')]
      }[item.kind] ?? ['wrench', t('调用')]
      let title = progressLabel(item, progress, action)
      if (item.durationMs >= 1000 && title === t('已运行')) title = t('已在 ') + Math.round(item.durationMs / 1000) + t('s 内运行')
      const label = item.label || t('工具')
      const exit = item.exitCode != null ? t('退出码 ') + item.exitCode : ''
      return eventRow(icon, title + ' ' + label, () => element('pre',
        [label, exit, item.output].filter(Boolean).join('\n')),
        failed(item), isRunning(item, progress))
    })
  }
  while (list.childElementCount > position) list.lastElementChild.remove()
}

function activity(items, progress, previous) {
  let group = previous
  if (!group?.classList.contains('activity') || group.dataset.first !== String(items[0].id)) {
    group = element('details', null, 'activity')
    group.dataset.first = items[0].id
    group.open = items[0].kind === 'imageGeneration'
    const summary = element('summary')
    summary.append(element('i'), element('span'), element('span', null, 'failures'), element('i', null, 'chevron'))
    group.append(summary)
    animateDetails(group)
  }
  const summary = group.firstElementChild
  const [symbol, label, failures] = summary.children
  const totals = activityLabel(items, progress)
  const fallback = ['imageView', 'imageGeneration'].includes(items[0].kind) ? 'images' : 'activity-list'
  const [icon, title] = progress ? activityHeading(items, progress) : [fallback, totals]
  if (symbol.className !== icon) symbol.className = icon
  progressText(label, progress && items.length > 1 ? totals : title)
  label.classList.toggle('thinking', Boolean(progress?.running))
  if (progress) summary.title = items.length > 1 ? title : totals
  else summary.removeAttribute('title')
  const issues = exceptionCounts(items)
  failures.hidden = !issues.length
  failures.className = 'exceptions'
  failures.textContent = issues.map(issue => t(issue.label) + ' ×' + issue.count).join(' · ')
  const events = summary.nextElementSibling
  if (events) updateEvents(events, items, progress)
  else {
    const populate = () => {
      if (!group.open) return
      const list = element('div', null, 'events')
      updateEvents(list, items, progress)
      group.append(list)
      group.ontoggle = null
    }
    group.ontoggle = populate
    populate()
  }
  return group
}

function appendTime(actions, timestamp) {
  if (!timestamp) return
  const time = element('time', formats.time.format(timestamp))
  time.dateTime = new Date(timestamp).toISOString()
  time.title = new Date(timestamp).toLocaleString(locale)
  actions.append(time)
}

function answerMenu(assets, fork) {
  const menu = element('details', null, 'popup')
  const summary = element('summary', null, 'icon')
  summary.title = t('更多操作')
  summary.setAttribute('aria-label', summary.title)
  summary.append(element('i', null, 'ellipsis'))
  const options = element('div', null, 'menu')
  const branch = element('button')
  branch.append(element('i', null, 'fork'), t('分支到新聊天'))
  branch.onclick = () => {
    menu.open = false
    fork()
  }
  options.append(branch)
  if (assets.length) options.append(resourceButton(assets))
  menu.append(summary, options)
  menu.ontoggle = () => {
    if (!menu.open) return
    const room = summary.getBoundingClientRect().top - byId('timeline').getBoundingClientRect().top
    menu.classList.toggle('below', room < options.offsetHeight + 8)
  }
  return menu
}

export function inlineEdit(node, original, branch, submit) {
  const previous = document.querySelector('.inline-edit')
  if (previous) return previous.querySelector('textarea').focus()
  const editor = element('form', null, 'inline-edit')
  const input = element('textarea')
  input.rows = 1
  input.maxLength = 16000
  input.value = original
  const note = element('p')
  const description = branch ? '此会话使用旧版历史记录，修改将在新聊天中发送，原会话会保留。' :
    '发送修改会替换本轮回复，并移除后续消息。'
  const actions = element('div', null, 'actions')
  const cancel = element('button')
  cancel.type = 'button'
  const send = element('button', null, 'primary')
  editor.translateLabels = () => {
    input.setAttribute('aria-label', t('修改消息'))
    cancel.textContent = t('取消')
    send.textContent = t('发送')
    note.textContent = t(description)
  }
  editor.translateLabels()
  actions.append(cancel, send)
  editor.append(input, note, actions)
  node.append(editor)
  const resize = () => {
    input.style.height = 'auto'
    input.style.height = input.scrollHeight + 'px'
    send.disabled = !input.value.trim() || input.value.length > input.maxLength
  }
  input.oninput = resize
  cancel.onclick = () => {
    const toggle = editor.parentElement.querySelector('.edit-message')
    editor.remove()
    toggle.focus({ preventScroll: true })
  }
  input.onkeydown = event => {
    if (event.isComposing) return
    if (event.key === 'Escape') cancel.click()
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) send.click()
  }
  editor.onsubmit = async event => {
    event.preventDefault()
    if (send.disabled) return
    input.readOnly = cancel.disabled = send.disabled = true
    try {
      if (await submit(input.value)) editor.remove()
    } finally {
      input.readOnly = cancel.disabled = false
      resize()
    }
  }
  resize()
  input.focus({ preventScroll: true })
  input.setSelectionRange(input.value.length, input.value.length)
  editor.scrollIntoView({ block: 'nearest' })
}

function annotationCard(note) {
  const card = element('details', null, 'annotation-card')
  card.annotation = note
  if (note.id) card.dataset.annotation = note.id
  const summary = element('summary')
  const label = element('div')
  label.append(element('strong', note.annotation || t('标注')), element('span', '“' + note.text + '”'))
  summary.append(element('i', null, 'comment'), label)
  card.append(summary)
  return card
}

function annotationReferences(message) {
  const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT)
  const nodes = []
  while (walker.nextNode()) {
    const node = walker.currentNode
    if (node.data.includes(':codex-annotation{') && !node.parentElement.closest('pre, code, button, a')) nodes.push(node)
  }
  for (const node of nodes) {
    const content = document.createDocumentFragment()
    let offset = 0
    for (const match of node.data.matchAll(/:codex-annotation\{index="([1-9]\d*)"(?: id="([^"]+)")?\}/g)) {
      const [, index, id] = match
      const ref = element('button', t('标注') + ' ' + index, 'annotation-ref')
      ref.type = 'button'
      ref.onclick = () => {
        const cards = [...ref.closest('[data-turn]').querySelectorAll('.annotation-card')]
        const card = id ? cards.find(entry => entry.dataset.annotation === id) : cards[Number(index) - 1]
        if (!card) return
        card.open = true
        card.scrollIntoView({ block: 'center' })
      }
      content.append(node.data.slice(offset, match.index), ref)
      offset = match.index + match[0].length
    }
    if (offset) {
      content.append(node.data.slice(offset))
      node.replaceWith(content)
    }
  }
}

function planCard(message, item, copyButton, previous, streaming) {
  const bar = element('header')
  bar.append(element('i', null, 'lightbulb'), element('span', t('方案')))
  const clip = element('div', null, 'plan-clip')
  const body = element('div', null, 'plan-body')
  const same = previous?.dataset.item === item.id
  formatReply(body, item, copyButton, same ? previous.querySelectorAll('.wrap-code') : undefined)
  clip.append(body)
  message.append(bar, clip)
  if (streaming) return

  const download = element('button', null, 'icon')
  download.title = t('下载方案')
  download.setAttribute('aria-label', download.title)
  download.append(element('i', null, 'download'))
  download.onclick = () => {
    const link = element('a')
    link.href = URL.createObjectURL(new Blob([item.text], { type: 'text/markdown;charset=utf-8' }))
    link.download = 'plan.md'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  const toggle = element('button', null, 'icon plan-toggle')
  const icon = element('i')
  toggle.append(icon)
  bar.append(download, copyButton(item.text, t('复制方案')), toggle)

  function expand(open) {
    clip.classList.toggle('limited', !open)
    toggle.setAttribute('aria-expanded', String(open))
    toggle.title = t(open ? '收起方案' : '展开方案')
    toggle.setAttribute('aria-label', toggle.title)
    icon.className = open ? 'minimize' : 'expand'
  }
  toggle.onclick = () => expand(clip.classList.contains('limited'))
  clip.onfocusin = () => { if (!toggle.hidden) expand(true) }
  expand(same && previous.querySelector('.plan-toggle')?.getAttribute('aria-expanded') === 'true')
  const measure = () => {
    const clipped = clip.scrollHeight > clip.clientHeight + 1
    toggle.hidden = clip.classList.contains('limited') && !clipped
    clip.classList.toggle('fade', clipped)
  }
  const observer = new ResizeObserver(measure)
  observer.observe(body)
  observer.observe(clip)
}

export function userContent(item, skills, copyButton, previous) {
  const content = element('div', null, 'user-content')
  formatReply(content, item, copyButton, previous?.querySelectorAll('.wrap-code'), { snippet: 0, user: true, skills })
  return content
}

function userBubble(item, skills, copyButton, previous) {
  const bubble = element('div', null, 'user-bubble')
  const content = userContent(item, skills, copyButton, previous)
  bubble.append(content)
  const toggle = element('button', null, 'user-toggle')
  toggle.type = 'button'
  let expanded = previous?.dataset.item === item.id && previous?.querySelector('.user-toggle')?.getAttribute('aria-expanded') === 'true'
  function display(open) {
    expanded = open
    bubble.classList.toggle('expanded', open)
    toggle.setAttribute('aria-expanded', String(open))
    toggle.replaceChildren(t(open ? '收起' : '显示更多'), element('i', null, 'chevron'))
  }
  toggle.onclick = () => {
    display(!expanded)
    if (!expanded) toggle.scrollIntoView({ block: 'nearest' })
  }
  content.onfocusin = () => { if (!expanded && toggle.isConnected) display(true) }
  const measure = new ResizeObserver(() => {
    const style = getComputedStyle(content)
    const limit = parseFloat(style.lineHeight) * Number(style.getPropertyValue('--user-lines'))
    const long = content.scrollHeight > limit + 1
    if (long && !toggle.parentNode) {
      display(Boolean(expanded))
      bubble.append(toggle)
    } else if (!long && toggle.parentNode) toggle.remove()
  })
  if (expanded) bubble.classList.add('expanded')
  measure.observe(content)
  return bubble
}

export function messageBlock(item, { answer, copyButton, previous, skills, streaming } = {}) {
  if (item.role === 'decision') return decisionCard(item, copyButton, previous)
  const message = element('div', null, 'message ' + item.role)
  message.dataset.item = item.id
  if (item.role === 'user') {
    if (item.images?.length) message.append(gallery(item.images))
    for (const note of item.annotations ?? []) message.append(annotationCard(note))
    if (item.text) {
      skills ??= (item.mentions ?? []).filter(ref => ref.type === 'skill').map(ref => ref.marker)
      message.append(userBubble(item, skills, copyButton, previous))
    }
    return message
  }
  if (item.role === 'plan') {
    planCard(message, item, copyButton, previous, streaming)
    if (item.text.includes(':codex-annotation{')) annotationReferences(message)
    return message
  }
  const wrapButtons = previous?.dataset.item === item.id ? previous?.querySelectorAll('.wrap-code') : undefined
  formatReply(message, { ...item, text: item.text || item.label || '' }, answer ? copyButton : undefined, wrapButtons)
  if (item.text?.includes(':codex-annotation{')) annotationReferences(message)
  if (item.role === 'agent') message.dataset.annotatable = 'true'
  if (answer) {
    const actions = element('div', null, 'answer-actions')
    actions.append(copyButton(item.text, t('复制消息')))
    if (answer.fork) actions.append(answerMenu(answer.assets, answer.fork))
    appendTime(actions, answer.timestamp)
    message.append(actions)
  }
  return message
}

function decisionCard(item, copyButton, previous) {
  const card = element('details', null, 'message decision')
  card.dataset.item = item.id
  card.open = previous?.dataset.item === item.id && previous.open
  const status = item.status === 'skipped' ? t('已跳过提问') : item.status === 'uncertain' ? t('提交结果待确认') : t('已确认')
  const summary = element('summary')
  summary.append(element('i', null, 'ask-mode'),
    element('span', item.status === 'skipped' ? status : status + ' · ' + item.text), element('i', null, 'chevron'))
  const body = element('div', null, 'decision-body')
  const text = []
  for (const field of item.fields ?? []) {
    const answer = item.answers?.[field.id]?.answers?.join('、')
    body.append(element('p', field.question || field.header), element('p', answer || t('已跳过提问'), 'decision-answer'))
    text.push((field.question || field.header) + '\n' + (answer || t('已跳过提问')))
  }
  if (copyButton) body.append(copyButton(text.join('\n\n'), t('复制问答')))
  card.append(summary, body)
  return card
}


function workLog(rows, elapsed, section) {
  const log = element('button', null, 'work-log')
  log.type = 'button'
  const label = Number.isFinite(elapsed) ? t('用时 ') + duration(elapsed) : t('执行过程')
  const heading = element('span', label)
  const tools = rows.filter(item => item.role === 'tool' && item.kind !== 'contextCompaction' || item.role === 'changes')
  if (tools.length) heading.append(element('span', ' · ' + activityLabel(tools), 'work-totals'))
  log.append(heading, element('i', null, 'chevron'))
  const issues = exceptionCounts(rows)
  if (issues.length) log.append(element('span', issues.map(issue =>
    t(issue.label) + ' ×' + issue.count).join(' · '), 'exceptions'))
  log.onclick = () => {
    const top = log.getBoundingClientRect().top
    expandExecution(section, section.dataset.expanded !== 'true', true)
    const zoom = Number(document.documentElement.style.zoom) || 1
    byId('timeline').scrollTop += (log.getBoundingClientRect().top - top) / zoom
  }
  return log
}

function expandExecution(section, expanded, animate = false) {
  section.dataset.expanded = String(expanded)
  const log = section.querySelector('.work-log')
  const details = [...section.querySelectorAll(':scope > .execution-detail')]
  if (log) {
    log.setAttribute('aria-expanded', String(expanded))
    const description = [...log.children].map(node => node.textContent).filter(Boolean).join(' · ')
    log.setAttribute('aria-label', t(expanded ? '收起执行过程' : '展开执行过程') + ' · ' + description)
    log.setAttribute('aria-controls', details.map(node => node.id).join(' '))
  }
  disclose(details, expanded, animate)
}

export function revealItem(node) {
  const section = node?.closest('[data-turn]')
  if (section && node.closest('.execution-detail')) expandExecution(section, true)
  for (let parent = node?.parentElement; parent && parent !== section; parent = parent.parentElement) {
    if (parent.tagName === 'DETAILS') parent.open = true
  }
  return node
}

export function renderTurn(section, turn, { copyButton, edit, fork, progress, skillMarkers }) {
  const firstUser = turn.items.find(item => item.role === 'user')
  section.dataset.turn = turn.id
  const last = turn.items.findLast(item => item.role === 'agent' && item.text?.trim())
  const legacy = last?.phase == null && last === turn.items.at(-1)
  const completed = turn.status === 'completed' && (last?.phase === 'final_answer' || legacy)
  const rows = timelineItems(turn)
  const elapsed = turn.durationMs ?? (turn.completedAt - turn.startedAt) * 1000
  let position = 0
  for (const item of rows) {
    const slot = position
    if (item.group === 'work') {
      const time = elapsed >= 0 ? elapsed : undefined
      placeChild(section, position++, [item, time], () => workLog(item.items, time, section))
    } else if (item.group) {
      const current = progress && (item.items.some(entry => entry.status === 'inProgress') ||
        progress.inline && item.items.includes(turn.items.at(-1))) ? progress : undefined
      placeChild(section, position++, [item.items, current], previous => activity(item.items, current, previous))
    } else if (item.kind === 'contextCompaction') {
      if (item.status === 'completed') {
        placeChild(section, position++, [item], () => {
          const node = element('p', t('上下文已压缩'), 'compaction')
          node.dataset.item = item.id
          return node
        })
      }
    } else {
      const answer = item.role === 'agent' && item.phase !== 'commentary' && item.text?.trim() ? {
        assets: fork ? indexAssets([item, ...turn.items]) : undefined,
        timestamp: item.completedAtMs || turn.completedAt * 1000,
        fork: fork && completed && item.id === last?.id ? () => fork(turn.id) : undefined
      } : undefined
      const skills = item.role === 'user' ? skillMarkers?.(item) : undefined
      placeChild(section, position++, [item, answer, turn.status, turn.startedAt, skills], previous => {
        const node = messageBlock(item, { answer, copyButton, previous, skills,
          streaming: turn.status === 'inProgress' && item.status === 'inProgress' })
        if (item.aliases) node.dataset.aliases = item.aliases.join(' ')
        if (item.role === 'user') {
          const actions = element('div', null, 'user-actions')
          appendTime(actions, item.createdAtMs || turn.startedAt * 1000)
          if (item.text) actions.append(copyButton(item.text, t('复制消息')))
          if (edit && item.id === firstUser?.id && turn.status !== 'inProgress') {
            const button = element('button', null, 'icon edit-message')
            button.title = t('编辑消息')
            button.setAttribute('aria-label', button.title)
            button.append(element('i', null, 'pencil'))
            button.onclick = () => edit(turn.id, item, node)
            actions.append(button)
          }
          node.append(actions)
          const editor = previous?.querySelector('.inline-edit')
          if (editor && previous.dataset.item === item.id) {
            editor.translateLabels()
            node.append(editor)
          }
        }
        return node
      })
    }
    if (position > slot) {
      const node = section.children[slot]
      node.classList.toggle('execution-detail', Boolean(item.folded))
      if (item.folded) node.id = 'execution-' + turn.id + '-' + slot
      else node.removeAttribute('id')
      if (!item.folded && (node.hidden || node.hasAttribute('data-disclosing'))) disclose([node], true, false)
    }
  }
  while (section.childElementCount > position) section.lastElementChild.remove()
  expandExecution(section, section.dataset.expanded === 'true')
}
