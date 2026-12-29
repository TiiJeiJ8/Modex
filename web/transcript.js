import { t, locale, formats } from './i18n.js'
import { enhanceSnippet } from './snippets.js'
import { inlineParts } from './markup.js'
import { referenceRanges } from './prompt.js'
import { progressText, activityHeading, groupKind } from './progress.js'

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
  const pre = element('pre')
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

export function showMedia(asset) {
  const media = element(asset.kind === 'image' ? 'img' : asset.kind)
  if (asset.kind === 'image') media.alt = asset.name
  else {
    media.controls = true
    media.playsInline = true
    media.preload = 'metadata'
  }
  media.onerror = () => media.replaceWith(element('p', t('无法预览此文件，请检查原文件或下载后查看。')))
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
    image.onerror = () => link.replaceWith(element('span', label + t('（图片不可用）'), 'unavailable'))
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

function inlineText(node, text, links, skills) {
  for (const part of inlineParts(text)) {
    if (part.type === 'code') node.append(element('code', part.text))
    else if (part.type === 'strong') {
      const bold = element('strong')
      inlineText(bold, part.text, links, skills)
      node.append(bold)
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
      node.append(label)
    }
  }
}

function cells(line) {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'))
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
  return line.replace(/^(\s*)\\([-+*])(?=\s)/, '$1$2')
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
        inline(item, bullet[2])
        block.append(item)
      } else {
        if (block.hasChildNodes()) block.append('\n')
        inline(block, line)
      }
    }
  }
}

function isRunning(item, progress) {
  return progress?.running && item.status === 'inProgress'
}

function failed(item) {
  return item.status === 'failed' || item.status === 'declined' || Boolean(item.exitCode)
}

const verbForms = {
  Run: ['Running', 'Ran'], Edit: ['Editing', 'Edited'], Search: ['Searching', 'Searched'],
  Call: ['Calling', 'Called'], View: ['Viewing', 'Viewed'], Generate: ['Generating', 'Generated']
}

function progressLabel(item, progress, action) {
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
  const edits = items.filter(item => item.role === 'changes')
  const files = new Set(edits.flatMap(item => item.files.map(file => file.path)))
  const labels = []
  const others = items.length - commands.length - edits.length
  const running = items.some(item => item.status === 'inProgress')
  if (locale === 'en') {
    const describe = (verb, count, noun) => {
      if (count) labels.push(verbForms[verb][running ? 0 : 1] + ' ' + count + ' ' + noun + (count === 1 ? '' : 's'))
    }
    describe('Run', commands.length, 'command')
    describe('Edit', files.size, 'file')
    const image = { imageView: 'View', imageGeneration: 'Generate' }[items[0].kind]
    describe(image || 'Call', others, image ? 'image' : 'tool')
    return (running && !progress ? 'Stopped · ' : '') + (labels.join(', ') || t('处理文件'))
  }
  if (commands.length) labels.push(t('运行 ') + commands.length + t(' 条命令'))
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
        row.open = previous.open
      }
      return row
    })
  }
  for (const item of items) {
    if (item.image) continue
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
      return eventRow(icon, title + ' ' + label, () => element('pre', label + (exit ? '\n' + exit : '')),
        failed(item), isRunning(item, progress))
    })
  }
  while (list.childElementCount > position) list.lastElementChild.remove()
}

function activity(items, progress, previous) {
  // Keep the summary connected so changing the action doesn't restart its CSS animation.
  let group = previous
  if (!group?.classList.contains('activity') || group.dataset.first !== String(items[0].id)) {
    group = element('details', null, 'activity')
    group.dataset.first = items[0].id
    group.open = items[0].kind === 'imageGeneration'
    const summary = element('summary')
    summary.append(element('i'), element('span'), element('span', null, 'failures'), element('i', null, 'chevron'))
    group.append(summary)
  }
  const summary = group.firstElementChild
  const [symbol, label, failures] = summary.children
  const totals = activityLabel(items, progress)
  const fallback = ['imageView', 'imageGeneration'].includes(items[0].kind) ? 'images' : 'activity-list'
  const [icon, title] = progress ? activityHeading(items, progress) : [fallback, totals]
  if (symbol.className !== icon) symbol.className = icon
  progressText(label, title, Boolean(progress?.running))
  label.classList.toggle('thinking', Boolean(progress?.running))
  if (progress) summary.title = totals
  else summary.removeAttribute('title')
  const errors = items.filter(failed).length
  failures.hidden = !errors
  failures.textContent = errors ? '· ' + errors + t(' 项失败') : ''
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
    send.disabled = !input.value.trim() || input.value === original || input.value.length > input.maxLength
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

export function messageBlock(item, { answer, copyButton, previous, skills } = {}) {
  const message = element('div', null, 'message ' + item.role)
  message.dataset.item = item.id
  if (item.role === 'user') {
    if (item.images?.length) message.append(gallery(item.images))
    for (const note of item.annotations ?? []) message.append(annotationCard(note))
    if (item.text) {
      const bubble = element('div', null, 'user-bubble')
      skills ??= (item.mentions ?? []).filter(ref => ref.type === 'skill').map(ref => ref.marker)
      formatReply(bubble, item, copyButton, previous?.querySelectorAll('.wrap-code'), { snippet: 0, user: true, skills })
      message.append(bubble)
    }
    return message
  }
  const wrapButtons = previous?.dataset.item === item.id ? previous?.querySelectorAll('.wrap-code') : undefined
  formatReply(message, item, answer ? copyButton : undefined, wrapButtons)
  if (item.text.includes(':codex-annotation{')) annotationReferences(message)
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


// Output belongs to the terminal. Streaming it should not rebuild the activity list.
function activityItem(item) {
  if (item.kind !== 'command') return item
  const { output, ...summary } = item
  return summary
}

export function renderTurn(section, turn, { copyButton, edit, fork, progress, skillMarkers }) {
  const firstUser = turn.items.find(item => item.role === 'user')
  section.dataset.turn = turn.id
  const last = turn.items.findLast(item => item.role === 'agent' && item.text?.trim())
  const legacy = last?.phase == null && last === turn.items.at(-1)
  const completed = turn.status === 'completed' && (last?.phase === 'final_answer' || legacy)
  let position = 0
  for (let index = 0; index < turn.items.length; index++) {
    const item = turn.items[index]
    const kind = groupKind(item)
    if (kind) {
      const items = [activityItem(item)]
      while (index + 1 < turn.items.length && groupKind(turn.items[index + 1]) === kind) {
        items.push(activityItem(turn.items[++index]))
      }
      const current = progress?.inline && index === turn.items.length - 1 ? progress : undefined
      placeChild(section, position++, [items, current], previous => activity(items, current, previous))
    } else if (item.text || item.images?.length || item.annotations?.length) {
      const answer = completed && item === last ? {
        assets: fork ? indexAssets([item, ...turn.items]) : undefined,
        timestamp: item.completedAtMs || turn.completedAt * 1000,
        fork: fork ? () => fork(turn.id) : undefined
      } : undefined
      const skills = item.role === 'user' ? skillMarkers?.(item) : undefined
      placeChild(section, position++, [item, answer, turn.status, turn.startedAt, skills], previous => {
        const node = messageBlock(item, { answer, copyButton, previous, skills })
        if (item.role === 'user') {
          const actions = element('div', null, 'user-actions')
          appendTime(actions, item.createdAtMs || turn.startedAt * 1000)
          if (item.text) actions.append(copyButton(item.text, t('复制消息')))
          if (edit && item === firstUser && turn.status !== 'inProgress') {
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
  }
  while (section.childElementCount > position) section.lastElementChild.remove()
}
