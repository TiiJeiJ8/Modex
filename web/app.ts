import type { Approval, Catalog, HostEvents, HostParams, HostResults, Permission, Thread, View } from './host.js'
import type { DraftAnnotation, DraftEntry, ReadingAnchor, ReadingPosition } from './types/draft.js'
import type { Message, Resource, Turn } from './types/message.js'
import type QrScanner from '/vendor/qr-scanner.js'

interface ModelSettings { key: string, model?: string | null | undefined, effort?: string | null | undefined, models?: HostResults['models']['models'], permission?: Permission | null, changed?: boolean, stale?: boolean }
interface Outgoing extends Message {
  text: string
  steering: boolean | undefined
  turnId: string | undefined
  count: number
}
interface RenderedSection extends HTMLElement { _renderedTurn?: Turn }
interface EffortDrag { id: number, button: boolean, start: number, left: number, width: number, moved?: boolean }
type ControlOperation = HostParams['control']['operation'] | 'retry' | 'stop'
type AppElements = Record<'minimize' | 'maximize' | 'close' | 'scan-code' | 'close-qr-scanner' | 'retry-scan' | 'panel' | 'previous' | 'next' | 'theme' | 'clear-search' | 'refresh' | 'toggle-search' | 'close-sidebar' | 'new' | 'new-project' | 'board' | 'more-shortcuts' | 'loaded' | 'past' | 'archived' | 'clear-filters' | 'settings' | 'back' | 'thread-release' | 'pin-thread' | 'archive-thread' | 'library' | 'manage' | 'offline-library' | 'mark-all-read' | 'quick-new' | 'diff' | 'welcome-mark' | 'choose-project' | 'welcome-new' | 'no-project' | 'older-turns' | 'newer-turns' | 'annotate-selection' | 'delete-annotation' | 'cancel-annotation' | 'jump' | 'control-action' | 'control-transfer' | 'resume' | 'remove-annotations' | 'insert-code' | 'insert-path' | 'draft-task' | 'draft-ask' | 'pick-model' | 'persistent' | 'back-efforts' | 'stop' | 'send' | 'inspector-wrap' | 'expand-inspector' | 'files-toggle' | 'ask' | 'task-toast' | 'settings-menu' | 'update-tab' | 'visual-reset' | 'recover-scan' | 'save-address' | 'cache-refresh' | 'clear-cache' | 'logout' | 'ask-source' | 'ask-refresh' | 'ask-reset' | 'hook-check' | 'hook-change' | 'hook-repair' | 'update-toggle' | 'update-check' | 'update-install' | 'font-license' | 'font-confirm' | 'browse-project' | 'submit-project' | 'hook-apply' | 'confirm-delete' | 'host-close' | 'host-settings' | 'refresh-qr' | 'copy-url' | 'renew-code' | 'copy-code' | 'host-revoke' | 'host-cert' | 'board-back' | 'board-sharing' | 'board-refresh' | 'board-enter' | 'empty-chat' | 'confirm-revoke' | 'favorites' | 'close-resources' | 'close-media' | 'view-update' | 'dismiss-update', HTMLButtonElement>
  & Record<'release-dialog' | 'mcp-status' | 'close-choice' | 'permission-warning' | 'qr-scanner-dialog' | 'preferences' | 'local-font' | 'confirm-font' | 'font-notice' | 'edit-project' | 'project-dialog' | 'confirm-hook' | 'confirm-clear' | 'host-dialog' | 'manager' | 'resources' | 'preview', HTMLDialogElement>
  & Record<'remember-close' | 'code' | 'search' | 'find-project' | 'photos' | 'camera' | 'files' | 'strength' | 'model-search' | 'command' | 'custom-color' | 'font-weight' | 'font-weight-value' | 'banners' | 'push' | 'cache-limit' | 'ask-enabled' | 'update-auto-check' | 'update-auto-install' | 'font-auto' | 'project-alias' | 'project-path' | 'project-existing' | 'board-search' | 'find', HTMLInputElement>
  & Record<'pair-form' | 'annotation-editor' | 'composer' | 'shell' | 'edit-project-form' | 'project-form', HTMLFormElement>
  & Record<'pair-discovery' | 'open-discovery' | 'download-profile' | 'download-ca' | 'download', HTMLAnchorElement>
  & Record<'qr-video', HTMLVideoElement>
  & Record<'info' | 'inbox' | 'annotation-options' | 'insert' | 'permissions' | 'tuning' | 'cache-retained' | 'update-release', HTMLDetailsElement>
  & Record<'project' | 'inspect-mode' | 'revision' | 'language' | 'appearance' | 'close-mode' | 'source' | 'enter-mode' | 'font-family' | 'code-font-family' | 'address' | 'notification-type' | 'update-hours' | 'host-adapter' | 'board-project', HTMLSelectElement>
  & Record<'draft', HTMLTextAreaElement>
type AppElement<K extends string> = K extends keyof AppElements ? AppElements[K] : HTMLElement

import { t, countLabel, locale, setupLanguage, errorMessage, chatTitle } from './i18n.js'
import { local, session, copyPrefix, savePosition as saveReadingPosition } from './storage.js'
import { copyText, randomId, timeoutSignal } from './compat.js'
import { popover } from './popover.js'
import './welcome.js'
import { sharing } from './panel.js'
import { updateControls } from './updater.js'
import { closeResources, element, inlineEdit, messageBlock, renderTurn, revealItem, threadLink } from './transcript.js'
import { isTurnResult } from './timeline.js'
import { turnProgress, progressText } from './progress.js'
import { applyProjectNames, messageManager, projectTree, openLibrary, taskBoard } from './workspace.js'
import { setupComposer } from './composer.js'
import { inspector } from './inspector.js'
import { changeSummary, patches } from './review.js'
import { createDrafts } from './drafts.js'
import { createAnnotations } from './annotations.js'
import { annotationHeader, excessCharacters, referenceMarker, referenceRanges } from './prompt.js'
import { preferences, enterSends } from './preferences.js'
import { SYNC_INTERVAL_CHANGE, readSyncInterval } from './sync-interval.js'
import { createTransport } from './transport.js'
import {
  appendSessionDelta, applySessionAccess, assignSessionUpdate, changeSessionAccess,
  createSessionHistory, mergeSessionTurns, recoverySession, retainSessionHistory, sessionProtected
} from './session-state.js'
const byId = <K extends string>(id: K) => document.getElementById(id) as AppElement<K>

document.addEventListener('pointerdown', () => document.documentElement.classList.add('pointer-focus'), true)
document.addEventListener('keydown', event => {
  if (event.key === 'Tab' || event.key.startsWith('Arrow')) document.documentElement.classList.remove('pointer-focus')
}, true)

const workspace = byId('workspace')
const draft = byId('draft')
const timeline = byId('timeline')

if (window.isSecureContext && navigator.serviceWorker) {
  const syncLanguage = () => navigator.serviceWorker.controller?.postMessage({ type: 'language', locale })
  navigator.serviceWorker.addEventListener('controllerchange', syncLanguage)
  window.addEventListener('modex-language', syncLanguage)
  syncLanguage()
  // Let the first pairing and socket handshake finish before precaching the shell.
  window.addEventListener('modex-connected', () => {
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {})
  }, { once: true })
}
const labels: Record<string, string> = { active: '正在运行', idle: '空闲', approval: '待审批', waiting: '待回答', conflict: '归属冲突', unknown: '状态未知', history: '历史预览', archived: '已归档' }
const services: Record<string, string> = { shared: '共享服务', cli: 'CLI' }
const transport = createTransport({
  getSocket: () => socket,
  setSocket: value => { socket = value },
  view: () => current
})
const { request, connected } = transport
const drafts = createDrafts(updateSend, toast, request, () => {
  shortcuts.reset()
  resizeDraft()
  renderControls()
  checkReceipt()
}, () => ({ threads: catalog.threads, cwd: current?.cwd ?? byId('project').value,
  fields: current ? { threadId: current.id } : { source: byId('source').value, cwd: byId('project').value } }))
const annotations = createAnnotations(drafts, () => current, toast, revealTurn)
const alerts = preferences(request, jumpToTask, () => drawer(false), toast, copyButton)
const updates = updateControls(request, toast)
let destinationThread = new URLSearchParams(location.hash.slice(1)).get('thread') ?? undefined
const pairingHash = /^#pair=([A-Za-z0-9_-]{32})$/
let pairingTicket = pairingHash.exec(location.hash)?.[1]
let pairing = false
let awaitingCookie = false
if (destinationThread || pairingTicket) history.replaceState(null, '', location.pathname)
let restoringId: string | undefined
let sending = false
let starting: { stop: boolean } | undefined
let scrollTimer: ReturnType<typeof setTimeout> | undefined
let checkingReceipt = false
let catalog: Catalog = { sources: [], threads: [], projects: [] }
let catalogSocket: WebSocket | undefined
let socket: WebSocket | undefined
let current: View | undefined
let pinDraft = false
let busy = false
let listing: Promise<void> | undefined
let hookRefresh: ReturnType<typeof setTimeout> | undefined
let ready = false
let retry: ReturnType<typeof setTimeout> | undefined
let unreachableAttempts = 0
let disconnectNotice = false

function notifyDisconnect(message: string) {
  if (disconnectNotice) return
  disconnectNotice = true
  toast(message)
}
let toastTimer: ReturnType<typeof setTimeout> | undefined
const mobile = matchMedia('(max-width: 760px), (max-width: 1000px) and (pointer: coarse)')
const visits: ({ id: string, archived?: boolean | undefined } | null)[] = [null]
let position = 0
let outgoing: Outgoing | undefined
let frame: number | undefined
const tree = projectTree({
  request, open: openThread, create: (path, pinned) => startNew(undefined, path, pinned),
  redraw: renderList, labels, toast, archive, archiveProject, refresh, rename, remove: deleteThread, forkThread
})
const board = taskBoard({ request, isReady: catalogReady, jump: jumpToTask, refresh, toast })
const hostPanel = sharing(request, toast, board.close)
const toolsPane = inspector({ loadHistory, request, compose, copyButton, toast, mobile, context: () => ({
  view: current, project: catalog.threads.find(thread => thread.id === current?.id)?.project,
  effort: effortName(current?.effort) ?? '', local: catalog.local, online: ready
}) })
const shortcuts = setupComposer({
  drafts, request, toast, run: runCommand, previousPage, updateSend,
  onRecall: () => { resizeDraft(); updateSend() },
  onSkills: () => {
    resizeDraft()
    if (outgoing) renderOutgoing()
    if (current) renderMessages(false, true, true)
  },
  context: () => ({
    view: current,
    fields: current ? { threadId: current.id } : { source: byId('source').value, cwd: byId('project').value }
  })
})
const manager = messageManager({ locate, compose, edit: editMessage, fork, toast })
let followTail = true
let settings: ModelSettings | undefined
let qrScanner: QrScanner | undefined
let scanAttempt = 0
let checkingHost = false
const expectedHost = /^modex-([a-f0-9]{24})\.local$/.exec(location.hostname)?.[1]
const ipEntry = location.protocol === 'https:' && /^\d+(?:\.\d+){3}$/.test(location.hostname)
const discoveryKey = 'modex.discovery'
function showDiscovery(id: string | null | false | undefined) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) return
  byId('discovery').hidden = false
  byId('discovery-id').textContent = t('设备码') + ' · ' + id.slice(0, 8)
  if (!ipEntry) return
  const url = new URL('/', location.origin)
  url.hostname = 'modex-' + id + '.local'
  byId('migrate-address').hidden = false
  for (const link of ['open-discovery', 'pair-discovery'] as const) {
    byId(link).href = url.href
    byId(link).hidden = false
  }
}
showDiscovery(expectedHost || (ipEntry && local.get(discoveryKey)))

const effortNames: Record<string, string> = { none: '无', minimal: '最小', low: '低', medium: '中', high: '高', xhigh: '超高', max: 'Max', ultra: 'Ultra', persistent: 'Persistent' }
function effortName(value: string | null | undefined) {
  if (value === 'off') return locale === 'en' ? 'Off' : '关闭'
  const label = value == null ? undefined : effortNames[value]
  return label === undefined ? value : t(label)
}

setupLanguage(() => {
  showDiscovery(expectedHost || (ipEntry && local.get(discoveryKey)))
  choices('source', catalog.sources.map(name => [name, t(services[name] ?? name)]))
  renderList()
  renderTuning()
  if (drafts.current) drafts.render()
  renderControls()
  renderMessages(false, true)
  resizeDraft()
})

function dismissToast() {
  clearTimeout(toastTimer)
  byId('toast').hidden = true
}

byId('toast').querySelector('button')!.onclick = dismissToast
document.addEventListener('close', event => {
  if (event.target === byId('toast').parentNode) dismissToast()
}, true)

function toast(message: string, icon = 'warning') {
  const box = byId('toast')
  const parent = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1) ?? document.body
  const label = box.querySelector('span')!
  if (!box.hidden && box.parentNode === parent && label.textContent === message) return
  if (box.parentNode !== parent) parent.append(box)
  box.firstElementChild!.className = icon
  label.textContent = message
  box.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(dismissToast, 5000)
}

function closeMenus(except?: Element | null) {
  for (const popup of document.querySelectorAll<HTMLDetailsElement>('.popup[open]')) {
    if (popup !== except) popup.open = false
  }
}

function drawer(open: boolean) {
  closeMenus()
  workspace.classList.toggle('drawer', open)
  byId('scrim').hidden = !open
  byId('chat').inert = open
  byId('back').setAttribute('aria-expanded', String(open))
  if (open) byId('close-sidebar').focus()
}

function fitViewport() {
  const viewport = window.visualViewport
  const root = document.documentElement
  const editing = document.activeElement?.matches('textarea, input:not([type]), input:is([type=text], [type=search], [type=number])')
  const fit = mobile.matches && viewport && Math.abs(viewport.scale - 1) < .01
  const height = fit ? viewport.height : window.innerHeight
  const top = fit ? Math.max(0, viewport.offsetTop) : 0
  const scale = Number(root.style.zoom) || 1
  const occluded = window.innerHeight - height > 70
  root.classList.toggle('compact', height / scale < 510)
  root.classList.toggle('keyboard-open', mobile.matches && (occluded || editing && height < 620))
  root.classList.toggle('short-viewport', mobile.matches && height / scale < 270)
  root.style.setProperty('--input-size', 16 / scale + 'px')
  root.style.setProperty('--view-height', height / scale + 'px')
  root.style.setProperty('--view-top', top / scale + 'px')
  root.style.setProperty('--keyboard-edge', (height + top) / scale + 'px')
  if (projectsPopover.open()) positionProjects()
}

function pairingProgress(message: string) {
  if (!workspace.hidden) return
  byId('pairing').hidden = false
  byId('pair-form').hidden = true
  byId('pair-status').hidden = false
  byId('pair-status').textContent = message
  window.dispatchEvent(new Event('modex-ready'))
}

function showPairing(message = '') {
  awaitingCookie = false
  byId('pair-form').hidden = false
  disconnectNotice = false
  byId('pair-status').hidden = true
  local.set('modex.paired')
  byId('offline-library').hidden = true
  stopQrScanner()
  hostPanel.reset()
  updates.reset()
  clearTimeout(retry)
  socket?.close()
  socket = undefined
  ready = false
  current = undefined
  manager.rail(undefined)
  pendingPermission = undefined
  pinDraft = false
  catalog = { sources: [], threads: [], projects: [] }
  settings = undefined
  byId('tuning').hidden = true
  drafts.clear()
  annotations.sync(false)
  shortcuts.reset()
  alerts.reset()
  board.reset()
  toolsPane.close()
  restoringId = undefined
  sending = false
  starting = undefined
  session.set('thread')
  visits.splice(0, visits.length, null)
  position = 0
  outgoing = undefined
  renderProgress()
  drawer(false)
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close()
  initialTurnSize.disconnect()
  closeResources()
  projectsPopover.hide()
  workspace.hidden = true
  byId('pairing').hidden = false
  byId('code').value = ''
  tree.reset()
  byId('search').value = ''
  byId('searchbox').hidden = true
  byId('searchbox').parentElement!.classList.remove('searching')
  byId('toggle-search').setAttribute('aria-expanded', 'false')
  draft.value = ''
  byId('project').removeAttribute('title')
  projectButton.textContent = t('选择项目')
  projectButton.removeAttribute('title')
  byId('project-results').replaceChildren()
  dismissToast()
  if (message) toast(message)
  for (const id of ['title', 'full-title', 'full-path', 'state', 'messages', 'threads', 'requests', 'patches',
    'project', 'connection', 'source', 'notice', 'count', 'hint', 'list-title',
    'preview-title', 'preview-model', 'configuration', 'model', 'effort', 'models', 'stops', 'intensity', 'chosen-model']) {
    byId(id).replaceChildren()
  }
  window.dispatchEvent(new Event('modex-ready'))
}

byId('pair-form').onsubmit = async event => {
  event.preventDefault()
  ;(event.submitter as HTMLButtonElement).disabled = true
  try {
    await pair(byId('code').value)
  } finally {
    (event.submitter as HTMLButtonElement).disabled = false
  }
}

const scannerDialog = byId('qr-scanner-dialog')
const scannerStatus = byId('qr-scanner-status')

function stopQrScanner() {
  scanAttempt++
  qrScanner?.destroy()
  qrScanner = undefined
  if (scannerDialog.open) scannerDialog.close()
}

function scanResult({ data }: { data: string }) {
  let url
  try { url = new URL(data) } catch { /* Invalid QR payload. */ }
  if (!url || url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.username ||
      url.password || !/^#pair=[A-Za-z0-9_-]{32}$/.test(url.hash)) {
    scannerStatus.textContent = t('这不是有效的 Modex 配对二维码')
    return
  }
  stopQrScanner()
  if (url.origin === location.origin) return acceptScan(url.hash.slice(6))
  location.assign(url.href)
}

async function scanCode() {
  const retry = byId('retry-scan')
  if (scannerDialog.open && retry.hidden) return
  const attempt = ++scanAttempt
  retry.hidden = true
  scannerStatus.textContent = t('正在启动相机…')
  scannerDialog.dataset.state = 'starting'
  if (!scannerDialog.open) scannerDialog.showModal()
  const active = () => attempt === scanAttempt && scannerDialog.open
  try {
    const { default: QrScanner } = await import('/vendor/qr-scanner.js')
    if (!active()) return
    const video = byId('qr-video')
    const frame = scannerDialog.querySelector<HTMLElement>('.qr-frame')!
    qrScanner = new QrScanner(video, result => { if (active()) scanResult(result) }, {
      preferredCamera: 'environment', returnDetailedScanResult: true,
      calculateScanRegion(video) {
        const scale = Math.min(video.videoWidth / video.clientWidth, video.videoHeight / video.clientHeight)
        const size = Math.round(frame.clientWidth * scale)
        return { x: Math.round((video.videoWidth - size) / 2), y: Math.round((video.videoHeight - size) / 2),
          width: size, height: size, downScaledWidth: 512, downScaledHeight: 512 }
      }
    })
    await qrScanner.start()
    if (!active()) return
    scannerDialog.dataset.state = 'scanning'
    scannerStatus.textContent = t('将 Modex 二维码放入取景框')
  } catch {
    if (!active()) return
    qrScanner?.destroy()
    qrScanner = undefined
    scannerDialog.dataset.state = 'error'
    scannerStatus.textContent = t('无法启动相机，请检查浏览器相机权限。')
    retry.hidden = false
  }
}

byId('retry-scan').onclick = scanCode
byId('scan-code').onclick = byId('recover-scan').onclick = scanCode
byId('close-qr-scanner').onclick = stopQrScanner
scannerDialog.addEventListener('close', () => { if (!scannerDialog.open) stopQrScanner() })
window.addEventListener('pagehide', stopQrScanner)

async function checkHost() {
  if (!expectedHost) return
  const response = await fetch('/health', { cache: 'no-store', signal: timeoutSignal(4500) })
  const host = await response.json()
  if (!response.ok || host.status !== 'online' || host.id !== expectedHost) throw new Error()
}

function acceptScan(ticket: string) {
  if (socket) return
  pairingTicket = ticket
  connect()
}

window.addEventListener('hashchange', () => {
  const ticket = pairingHash.exec(location.hash)?.[1]
  if (!ticket) return
  history.replaceState(null, '', location.pathname)
  acceptScan(ticket)
})

async function pair(credential: string, scanned = false): Promise<void> {
  if (pairing || checkingHost || socket) return
  clearTimeout(retry)
  pairing = true
  pairingProgress(t('正在配对…'))
  let response
  try {
    if (!scanned) await checkHost()
    response = await fetch('/pair', { method: 'POST', body: credential, signal: timeoutSignal(8000) })
  } catch {
    if (scanned) pairingTicket ??= credential
    pairingProgress(t('无法连接电脑，正在重试…'))
    retry = setTimeout(connect, 2500)
    return
  } finally {
    pairing = false
  }
  if (response.ok) {
    awaitingCookie = true
    pairingTicket = undefined
    byId('code').value = ''
    pairingProgress(t('已配对，正在连接工作台…'))
    return connect()
  } else if (pairingTicket) {
    return connect()
  } else if (response.status >= 500) {
    showPairing(t('电脑未能保存设备授权，请检查 Modex 配置目录。'))
  } else if (scanned) {
    showPairing(t('二维码已失效，请重新扫码或输入电脑上的配对码。'))
  } else {
    showPairing(response.status === 410 ? t('配对码已失效，请在电脑上的 Modex 刷新配对码。') : t('配对码有误，请核对后重试。'))
  }
}

byId('logout').onclick = async () => {
  const button = byId('logout')
  button.disabled = true
  try {
    const response = await fetch('/logout', { method: 'POST' })
    if (!response.ok) throw new Error()
    showPairing()
  } catch {
    toast(t('断开失败，请重试或在电脑上撤销配对。'))
  } finally {
    button.disabled = false
  }
}

// Each Host connection needs its own thread list before it can serve catalog-dependent requests.
function catalogReady() {
  return connected() && socket === catalogSocket
}

async function connect() {
  if (socket || checkingHost || pairing) return
  clearTimeout(retry)
  if (pairingTicket) pairingProgress(t('正在配对…'))
  checkingHost = true
  let response: Response
  try {
    await checkHost()
    response = await fetch('/auth', { cache: 'no-store', signal: timeoutSignal(5000) })
    if (response.status !== 401 && !response.ok) throw new Error()
  } catch {
    unreachableAttempts++
    const label = expectedHost
      ? t('正在查找已配对的电脑，请确认两端在同一局域网。')
      : t('无法连接电脑，正在重试…')
    // A previous connection only enables the empty shell. Wait for /auth and
    // the live socket before opening drafts, session data or attachments.
    if (workspace.hidden && !pairingTicket && !awaitingCookie && local.get('modex.paired') === '1') {
      byId('pairing').hidden = true
      workspace.hidden = false
      byId('offline-library').hidden = false
      renderControls()
      if (location.hash === '#tasks') board.open(catalog)
    }
    if (pairingTicket || awaitingCookie) pairingProgress(label)
    else if (workspace.hidden) {
      byId('pairing').hidden = false
      byId('pair-form').hidden = false
      byId('pair-status').hidden = false
      byId('pair-status').textContent = label
    } else if (unreachableAttempts === 2) notifyDisconnect(label)
    retry = setTimeout(connect, 2500)
    window.dispatchEvent(new Event('modex-ready'))
    return
  } finally {
    checkingHost = false
  }
  const id = response.headers.get('X-Modex-Host')
  if (ipEntry && /^[a-f0-9]{24}$/.test(id ?? '')) {
    local.set(discoveryKey, id!)
    showDiscovery(id)
  }
  unreachableAttempts = 0
  byId('pair-status').hidden = true
  const ticket = pairingTicket
  pairingTicket = undefined
  if (response.status === 401) {
    if (ticket) return pair(ticket, true)
    showPairing(awaitingCookie ? t('浏览器未保存配对授权，请允许本站使用 Cookie 后重新扫码。') : '')
    return
  }
  awaitingCookie = false
  pairingProgress(t('已配对，正在连接工作台…'))
  const version = response.headers.get('X-Modex-Version')
  byId('about-version').textContent = version ? 'v' + version : ''
  drafts.use(response.headers.get('X-Modex-Device'))
  function retrySocket() {
    const message = t('连接中断，正在重新连接…')
    if (workspace.hidden) pairingProgress(message)
    else notifyDisconnect(message)
    retry = setTimeout(connect, 1500)
  }
  transport.open({
    event(packet, channel) {
      if (packet.event === 'host') return hostPanel.update(packet)
      if (packet.event === 'updates') return updates.render(packet.state)
      if (packet.event === 'inbox' || packet.event === 'alert') return alerts.receive(packet)
      if (packet.event === 'uploads') return drafts.reconcile(packet.ids)
      if (packet.event === 'disconnected') {
        if (!current || restoringId || (packet.threadId && packet.threadId !== current.id)) return
        restoringId = current.id
        if (settings) settings.stale = true
        renderControls()
        // Reattach the subscription without discarding unrelated Host requests.
        setTimeout(() => {
          if (socket === channel && restoringId && !busy && !listing) refresh()
        }, 350)
        return
      }
      if (packet.event === 'error') return toast(t(packet.message) || t('Modex 后台报告了无法恢复的事件。'))
      if (packet.event === 'threadChanged' && packet.threadId === current?.id) {
        if (!busy && !listing) refresh()
        return
      }
      if (packet.event === 'hookActivity') {
        if (!hookRefresh) hookRefresh = setTimeout(() => {
          hookRefresh = undefined
          if (socket === channel && !busy) refresh()
        }, 350)
        return
      }
      if (packet.event === 'archiveChanged') {
        forgetThread(packet.threadId)
        return refresh()
      }
      if (packet.event === 'control') {
        if (current && packet.threadId === current.id) {
          if (!applySessionAccess(current, packet.access)) return
          renderControls()
        }
        if (packet.access.mode === 'reserved') {
          const thread = catalog.threads.find(row => row.id === packet.threadId)
          toast((thread ? chatTitle(thread) + ' · ' : '') + t('已可接管，优先操作 30 秒'), 'success')
        }
        return
      }
      if (packet.event === 'update') return applyUpdate(packet.view)
      if (packet.event === 'delta') return appendDelta(packet)
    },
    close(event) {
      if (event.code === 4401) return showPairing(t('电脑已撤销此设备，或配对已过期。'))
      ready = false
      if (settings) settings.stale = true
      toolsPane.update()
      renderControls()
      retrySocket()
    },
    async open() {
      if (disconnectNotice) dismissToast()
      disconnectNotice = false
      stopQrScanner()
      local.set('modex.paired', '1')
      byId('offline-library').hidden = true
      byId('pairing').hidden = true
      workspace.hidden = false
      ready = true
      if (location.hash === '#tasks') board.open(catalog)
      const resume = drafts.current?.threadId ?? session.get('thread') ?? local.get('modex.draft.last')
      restoringId = location.hash === '#tasks' ? undefined : destinationThread || resume || undefined
      if (!restoringId) select(undefined)
      else renderControls()
      window.dispatchEvent(new Event('modex-ready'))
      window.dispatchEvent(new Event('modex-connected'))
      await refresh()
    },
    retry: retrySocket
  })
}

function status(node: HTMLElement, key: string, text: string) {
  node.dataset.status = key
  node.textContent = text
}

function choices(id: 'source' | 'project', options: [string, string][]) {
  const picker = byId(id)
  const previous = picker.value || (id === 'project' ? catalog.standalone : local.get('modex.draft.' + id))
  if (options.length === picker.length && options.every(([value, label], index) =>
    picker.options[index]!.value === value && picker.options[index]!.text === label)) return
  picker.replaceChildren(...options.map(([value, label]) => new Option(label, value)))
  if (options.some(([value]) => value === previous)) picker.value = previous!
}

function describeModel(model: string | null | undefined, effort: string | null | undefined) {
  return [model, effortName(effort)].filter(Boolean).join(' · ')
}

function showModels(show: boolean) {
  const page = byId(show ? 'model-page' : 'reasoning')
  const changed = page.hidden
  byId('reasoning').hidden = show
  byId('model-page').hidden = !show
  if (changed && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    page.animate([{ opacity: 0, transform: 'translateY(' + (show ? -14 : 14) + 'px)' },
      { opacity: 1, transform: 'none' }], { duration: 180, easing: 'ease-out' })
  }
  if (show) {
    byId('model-search').value = ''
    renderModels()
    byId('models').querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
    if (!mobile.matches) byId('model-search').focus()
  }
}

function renderModels() {
  const search = byId('model-search').value.trim().toLowerCase()
  const matches = settings!.models!.filter(entry => (entry.name + ' ' + entry.id).toLowerCase().includes(search))
  const list = byId('models')
  list.replaceChildren(...matches.map(entry => {
    const button = element('button', entry.name)
    button.type = 'button'
    button.title = entry.id
    button.setAttribute('aria-pressed', String(entry.id === settings!.model))
    if (entry.id === settings!.model) button.append(element('i', null, 'check'))
    button.onclick = () => {
      if (entry.id !== settings!.model) {
        chooseEffort(entry.efforts.includes(entry.defaultEffort ?? '') ? entry.defaultEffort : entry.efforts[0], entry.id)
      }
      showModels(false)
      renderTuning()
      byId('pick-model').focus()
    }
    return button
  }))
  if (!matches.length) list.append(element('p', t('没有匹配的模型')))
}

let pendingPermission: Permission | undefined
const permissions = byId('permissions')
const warning = byId('permission-warning')

function modelOptions() {
  if (!settings?.changed) return {}
  return {
    ...(typeof settings.model === 'string' ? { model: settings.model } : {}),
    ...(typeof settings.effort === 'string' ? { effort: settings.effort } : {})
  }
}

function permissionMode() {
  return pendingPermission ?? (current ? current.permission : settings?.permission)
}

function permissionOptions() {
  if (!pendingPermission) return {}
  if (pendingPermission === 'full') return { permission: 'full' as const, confirmFullAccess: true as const }
  return { permission: pendingPermission }
}

function renderPermission() {
  const mode = permissionMode() ?? 'ask'
  permissions.inert = busy || !ready || Boolean(generating())
  permissions.classList.toggle('full', mode === 'full')
  for (const button of permissions.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
    const checked = mode === button.dataset.mode
    button.setAttribute('aria-pressed', String(checked))
    if (checked) permissions.querySelector('summary span')!.textContent = button.querySelector('span')!.firstChild!.textContent
  }
}

function warnAccess(ultra: boolean, apply: (choice: string) => void) {
  const thread = current?.id
  const selection = settings
  byId('risk-title').textContent = t(ultra ? '在完全访问权限下使用 Ultra？' : '允许完全访问权限？')
  byId('risk-description').textContent = t(ultra
    ? 'Ultra 可能持续运行并自主执行多项操作。建议改为请求批准，以便在高风险操作前进行确认。'
    : 'Codex 将能够读取和修改电脑上的文件、运行命令并访问互联网，无需逐项批准。这可能导致数据丢失或泄露。')
  warning.querySelector<HTMLButtonElement>('[value=ask]')!.hidden = !ultra
  warning.querySelector('[value=confirm]')!.textContent = t(ultra ? '仍然继续' : '允许完全访问')
  warning.returnValue = 'cancel'
  warning.onclose = () => {
    if (thread !== current?.id || settings !== selection) return
    if (warning.returnValue === 'ask') pendingPermission = 'ask'
    if (['ask', 'confirm'].includes(warning.returnValue)) apply(warning.returnValue)
    renderPermission()
    renderTuning()
  }
  warning.showModal()
}

for (const button of permissions.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
  button.onclick = () => {
    permissions.open = false
    const mode = button.dataset.mode as Permission
    if (mode === 'full') {
      warnAccess(false, () => {
        if (settings?.effort === 'ultra') warnAccess(true, choice => { if (choice === 'confirm') pendingPermission = mode })
        else pendingPermission = mode
      })
    } else {
      pendingPermission = mode
      renderPermission()
    }
  }
}

function chooseEffort(value: string | null | undefined, model = settings?.model) {
  const apply = () => {
    settings!.model = model
    settings!.effort = value
    settings!.changed = true
    renderTuning()
  }
  if (value === 'ultra' && permissionMode() === 'full') {
    renderTuning()
    warnAccess(true, apply)
  } else apply()
}

function levels() {
  return selectedModel()?.efforts.filter(value => value !== 'persistent') ?? []
}

function selectedModel() {
  return settings?.models?.find(entry => entry.id === settings!.model)
}

function showEffort(effort: string | null | undefined) {
  byId('reasoning').dataset.effort = effort ?? ''
  byId('effort').dataset.effort = effort ?? ''
  byId('intensity').textContent = effortName(effort) || t('选择模型')
  byId('effort-cost').hidden = !['ultra', 'persistent'].includes(effort ?? '')
}

function renderTuning() {
  const picker = byId('tuning')
  picker.hidden = !settings?.models?.length
  if (picker.hidden) {
    picker.open = false
    return
  }
  const { model, effort } = settings!
  const chosen = selectedModel()
  const efforts = levels()
  const name = chosen?.name ?? model ?? t('默认模型')
  const label = effortName(effort) ?? ''
  byId('model').textContent = name.replace(/^GPT-(?=[0-9])/i, '')
  byId('effort').textContent = label
  showEffort(effort)
  byId('chosen-model').textContent = name
  picker.querySelector('summary')!.title = describeModel(model ?? name, effort)
  const infinity = byId('persistent')
  infinity.hidden = !chosen?.efforts.includes('persistent')
  infinity.setAttribute('aria-pressed', String(effort === 'persistent'))
  byId('efforts').hidden = efforts.length < 2 && infinity.hidden && effort !== 'ultra'
  const slider = byId('strength')
  slider.disabled = !efforts.length || efforts.length === 1 && infinity.hidden
  infinity.disabled = !efforts.length
  const position = effort === 'persistent' ? efforts.at(-1) : effort
  const index = Math.max(0, efforts.indexOf(position ?? ''))
  slider.max = String(Math.max(1, efforts.length - 1))
  slider.value = String(index)
  slider.setAttribute('aria-valuetext', label || t('未指定'))
  const progress = effort === 'persistent' || effort === 'ultra' ? 1 : index / Number(slider.max)
  slider.parentElement!.style.setProperty('--progress', String(progress))
  byId('stops').replaceChildren(...efforts.map((level, stop) => element('span', null, stop <= index ? 'filled' : '')))
}

async function loadModels() {
  if (!catalogReady()) return
  const source = byId('source').value
  const cwd = byId('project').value
  if (current ? !current.following : !source || !cwd) {
    settings = undefined
    return renderTuning()
  }
  const target = current ? { threadId: current.id } : { source, cwd }
  const key = JSON.stringify(target)
  if (!current && settings && settings.key !== key) pendingPermission = undefined
  const previous = settings?.key === key ? settings : undefined
  if (previous && !previous.stale) return
  const loading = { key }
  settings = loading
  renderTuning()
  try {
    const result = await request('models', target)
    if (loading !== settings) return
    const model = result.models?.find(entry => entry.id === result.model)
    settings = { key, ...result, effort: model?.efforts.length === 1 ? model.efforts[0] : result.effort ?? model?.defaultEffort }
    renderPermission()
    if (previous?.changed) {
      const selected = result.models?.find(entry => entry.id === previous.model)
      if (selected && (previous.effort === undefined || selected.efforts.includes(previous.effort ?? ''))) {
        settings = { ...settings, model: previous.model, effort: previous.effort, changed: true }
      } else {
        toast(t('所选模型或推理强度已不可用，请重新选择。'))
      }
    }
    renderTuning()
  } catch {
    if (loading !== settings) return
    settings = undefined
    if (ready) toast(t('无法读取模型列表，将沿用 Codex 设置。'))
  }
}

function projectName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || path
}

function projectChoices(): [string, string][] {
  const counts = new Map()
  const projects = catalog.projects.map<[string, string]>(path => {
    const group = catalog.workspaces?.find(group => group.roots?.includes(path))
    const name = group?.roots?.length === 1 ? group.name : projectName(path)
    counts.set(name, (counts.get(name) ?? 0) + 1)
    return [path, name]
  })
  return projects.map(([path, name]) => [path, counts.get(name) === 1 ? name : path])
}

const projectMenu = byId('project-menu')
const projectButton = byId('choose-project')
const projectSearch = byId('find-project')
const projectSelect = byId('project')

function syncProject() {
  const standalone = projectSelect.value === catalog.standalone
  projectSelect.title = standalone ? t('不在项目中工作') : projectSelect.value
  const name = projectSelect.selectedOptions[0]?.text
  projectButton.textContent = standalone ? t('项目外') : name || t('选择项目')
  projectButton.title = projectSelect.title
  const context = byId('welcome-context')
  ;(context.firstChild as Text).data = locale === 'en' ? (standalone ? ' ' : ' in ') : '在 '
  ;(context.lastChild as Text).data = standalone ? '' : t(' 中')
}

function chooseProject(path: string | undefined) {
  projectsPopover.hide()
  projectSelect.value = path ?? ''
  projectSelect.dispatchEvent(new Event('change'))
  if (!mobile.matches) draft.focus()
}

function filterProjects() {
  const list = byId('project-results')
  const search = projectSearch.value.trim().toLowerCase()
  list.replaceChildren()
  for (const [path, name] of projectChoices()) {
    if (!(name + ' ' + path).toLowerCase().includes(search)) continue
    const button = element('button')
    button.title = path
    button.append(element('i', null, 'folder'), element('span', name))
    button.setAttribute('aria-pressed', String(path === projectSelect.value))
    if (path === projectSelect.value) button.append(element('i', null, 'check'))
    button.onclick = () => chooseProject(path)
    list.append(button)
  }
  if (!list.childElementCount) list.append(element('p', t('没有匹配的项目')))
}

function positionProjects() {
  const rect = projectButton.getBoundingClientRect()
  const zoom = Number(document.documentElement.style.zoom) || 1
  const width = innerWidth / zoom
  const left = (rect.left + rect.width / 2) / zoom - projectMenu.offsetWidth / 2
  const viewport = window.visualViewport
  const top = (viewport?.offsetTop || 0) / zoom
  const height = (viewport?.height || innerHeight) / zoom
  const below = rect.bottom / zoom + 8
  const limit = top + height - projectMenu.offsetHeight - 10
  projectMenu.style.left = Math.max(10, Math.min(left, width - projectMenu.offsetWidth - 10)) + 'px'
  projectMenu.style.top = Math.max(top + 10, Math.min(below, limit)) + 'px'
}

const projectsPopover = popover(projectMenu, projectButton, () => {
  projectSearch.value = ''
  byId('welcome-new').hidden = !catalog.local
  byId('no-project').hidden = !catalog.standalone
  byId('no-project').setAttribute('aria-pressed', String(projectSelect.value === catalog.standalone))
  filterProjects()
}, open => {
  if (!open) return
  positionProjects()
  if (!mobile.matches) projectSearch.focus({ preventScroll: true })
})
projectSearch.oninput = () => {
  filterProjects()
  positionProjects()
}
projectSearch.onkeydown = event => {
  if (event.key === 'Enter') byId('project-results').querySelector('button')?.click()
}
byId('welcome-new').onclick = () => {
  projectsPopover.hide()
  byId('new-project').click()
}
byId('no-project').onclick = () => chooseProject(catalog.standalone)
function renderProjects() {
  const options = projectChoices()
  if (catalog.standalone) options.push([catalog.standalone, t('不在项目中工作')])
  choices('project', options)
  syncProject()
}

async function refresh() {
  while (listing) await listing
  if (!ready) return
  listing = loadCatalog()
  try {
    await listing
  } finally {
    listing = undefined
  }
}

async function loadCatalog() {
  byId('refresh').disabled = true
  try {
    catalog = await request('list', { includeArchived: tree.archived })
    catalogSocket = socket
    alerts.hookSettings(catalog.hookSettings === true)
    applyProjectNames(catalog)
    if (location.hash === '#tasks' && byId('tasks').hidden) board.open(catalog)
    else board.update(catalog)
    const info = current && catalog.threads.find(thread => thread.id === current!.id)
    if (info && current) {
      if (info.title && (!info.automaticTitle || current.automaticTitle)) {
        current.title = info.title
        current.automaticTitle = info.automaticTitle
      } else if (current.title) {
        info.title = current.title
        info.automaticTitle = current.automaticTitle
      }
      current.updated = Math.max(current.updated || 0, info.updated || 0)
      renderRelations(byId('messages'), earlier.hidden)
      toolsPane.update()
    }
    renderProjects()
    choices('source', catalog.sources.map(name => [name, t(services[name] ?? name)]))
    if (restoringId && !busy && catalog.sources.length) {
      await openThread(restoringId, current?.id === restoringId && current.archived ? 'previewArchive' : 'open', true)
    } else if (!current && !restoringId) loadModels()
    tree.render(catalog, current, true)
  } catch (error) {
    toast((error instanceof Error ? error.message : String(error)))
  } finally {
    byId('refresh').disabled = false
    if (ready) renderControls()
  }
}

function renderList() {
  applyProjectNames(catalog)
  toolsPane.update()
  board.update(catalog)
  renderProjects()
  tree.render(catalog, current)
}

async function perform(task: () => unknown) {
  if (busy || !ready) return
  busy = true
  renderControls()
  try {
    await task()
  } catch (error) {
    toast((error instanceof Error ? error.message : String(error)))
  } finally {
    busy = false
    renderControls()
    if (destinationThread && !restoringId && ready) jumpToTask(destinationThread)
  }
}

function select(view: View | undefined, destination?: number, initialSettings?: ModelSettings, jump = false) {
  const id = view?.id ?? null
  if (destination !== undefined) position = destination
  else if ((visits[position]?.id ?? null) !== id) {
    visits.splice(position + 1, visits.length, view ? { id: view.id, archived: view.archived } : null)
    position++
  }
  const same = current?.id === view?.id && Boolean(current)
  const anchor = same && !followTail && !view!.retainBefore ? readingAnchor() : undefined
  if (!same) {
    stopJump()
    if (!sending) outgoing = undefined
    dismissToast()
    toolsPane.close()
    byId('manager').close()
    closeResources()
    savePosition()
  }
  restoringId = undefined
  delete byId('messages').dataset.threadId
  const entry = drafts.select(id, sending && !current && Boolean(view))
  retainHistory(view)
  if (!same || followTail || !view!.retainBefore) windowEnd = undefined
  if (!same && !(sending && !current && view)) pendingPermission = undefined
  if (view?.automaticTitle) {
    const known = catalog.threads.find(thread => thread.id === view.id && !thread.automaticTitle && thread.title)
    const existing = same && !current?.automaticTitle && current?.title
    const title = existing || known?.title || (!view.historyCursor && view.turns[0]?.items.find(item => item.role === 'user')?.text)
    if (title) Object.assign(view, { title: chatTitle({ title }).slice(0, 120), automaticTitle: false })
  }
  current = view
  shortcuts.reset()
  pinDraft = false
  projectSelect.previousElementSibling!.className = 'folder'
  if (current) current.turn = current.turns.at(-1)
  if (initialSettings?.changed && view) {
    settings = { ...initialSettings, key: JSON.stringify({ threadId: view.id }) }
    renderTuning()
  } else {
    if (current && !settings?.changed) settings = undefined
    loadModels()
  }
  drawer(false)
  if (!same) followTail = entry.top == null
  byId('mobile-brand').hidden = Boolean(current)
  byId('info').hidden = !current
  byId('diff').hidden = !current
  byId('context').hidden = Boolean(current)
  if (!same && view && !sending && !['failed', 'interrupted'].includes(view.turn?.status ?? '') &&
      catalog.threads.some(thread => thread.id === id && thread.status === view.status && !thread.lastIssue)) {
    tree.selectThread(current)
    toolsPane.update()
  } else renderList()
  renderControls()
  resizeDraft()
  renderMessages(!same, true)
  byId('messages').dataset.threadId = id ?? ''
  updateSend()
  const active = current?.archived ? undefined : current
  session.set('thread', active?.id ?? '')
  local.set('modex.draft.last', active?.id ?? '')
  local.set('modex.draft.owner', active?.owner ?? '')
  if (!same && matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    timeline.animate([{ opacity: .5 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' })
  }
  const positionToRestore = same ? anchor : entry.top
  if (view && positionToRestore != null && !jump && destinationThread !== id) restoreReading(view, positionToRestore)
  if (same) updatePanels()
  if (entry.operation) checkReceipt()
  drafts.checkEdits(view)
}

document.addEventListener('click', event => {
  const link = (event.target as Element).closest<HTMLElement>('a.thread-link')
  if (!link || event.ctrlKey || event.metaKey || event.shiftKey) return
  event.preventDefault()
  jumpToTask(link.dataset.thread!)
})

function jumpToTask(threadId: string) {
  board.close()
  destinationThread = threadId
  if (!ready || busy || !catalog.sources.length) {
    if (!busy) restoringId = threadId
    return
  }
  destinationThread = undefined
  openThread(threadId, 'open', false, undefined, true)
}

function openThread(threadId: string, action: 'open' | 'previewArchive' | 'resume' = 'open', restoring = false, destination?: number, jump = false, refreshResources = false) {
  const loader = byId('chat-loading')
  if (!loader.hidden && busy) {
    destinationThread = threadId
    return
  }
  return perform(async () => {
    if (threadId !== current?.id) {
      drawer(false)
      loader.hidden = false
      timeline.inert = true
      timeline.setAttribute('aria-busy', 'true')
      updateSend()
    }
    let view
    try {
      view = await request(action, { threadId, refreshResources: refreshResources || undefined })
    } catch (error) {
      if (restoring && ready && catalog.sources.length) {
        if (destinationThread === threadId) destinationThread = undefined
        const owner = current?.owner ?? local.get('modex.draft.owner')
        if (owner && !catalog.sources.includes(owner)) {
          throw new Error(t('正在等待原会话服务重新连接…'))
        }
        if (!current) select(undefined)
        else if (!restoringId) restoringId = threadId
      }
      throw error
    } finally {
      loader.hidden = true
      timeline.inert = false
      timeline.removeAttribute('aria-busy')
    }
    tree.markRead(threadId)
    select(view, destination, undefined, jump)
    if (destinationThread === threadId || jump) {
      if (destinationThread === threadId) destinationThread = undefined
      if (windowEnd != null) {
        windowEnd = undefined
        renderMessages(false, true)
      }
      timeline.scrollTop = timeline.scrollHeight
      updateJump()
    }
    if (action === 'resume') await refresh()
  })
}

function forgetThread(id: string) {
  if (restoringId === id) restoringId = undefined
  for (let index = visits.length - 1; index >= 0; index--) {
    if (visits[index]?.id !== id) continue
    visits.splice(index, 1)
    if (index <= position) position--
  }
  if (current?.id === id) select(undefined)
}

function archive(threadId: string, restore?: boolean) {
  closeMenus()
  return perform(async () => {
    const selected = current?.id === threadId
    await request(restore ? 'unarchive' : 'archive', { threadId })
    forgetThread(threadId)
    if (selected && restore) byId('clear-filters').click()
    await refresh()
    if (selected && restore) select(await request('open', { threadId }))
    toast(restore ? t('已取消归档') : t('会话已归档'), 'success')
  })
}

function rename(thread: Thread) {
  const text = prompt(t('重命名会话'), chatTitle(thread))?.trim()
  if (!text || text === chatTitle(thread)) return
  return perform(async () => {
    await request('rename', { threadId: thread.id, text })
    Object.assign(thread, { title: text, automaticTitle: false })
    if (current?.id === thread.id) Object.assign(current, { title: text, automaticTitle: false })
    await refresh()
  })
}

function deleteThread(thread: Thread) {
  if (!confirm(t('永久删除「') + chatTitle(thread) + t('」及其关联聊天？此操作无法撤销。'))) return
  return perform(async () => {
    await request('delete', { threadId: thread.id })
    forgetThread(thread.id)
    await refresh()
    toast(t('会话已删除'), 'success')
  })
}

function forkThread(threadId: string, pickTurn = false) {
  return perform(async () => {
    if (pickTurn) {
      if (current?.id !== threadId) select(await request('open', { threadId }))
      tree.markRead(threadId)
      return manage()
    }
    select(await request('forkThread', { threadId }))
    await refresh()
  })
}

function archiveProject(name: string, threads: Thread[]) {
  const prompt = t('归档本机分组「') + name + t('」中的 ') + countLabel(threads.length, ' 个空闲会话？归档会同步至 Codex。')
  if (!confirm(prompt)) return
  closeMenus()
  return perform(async () => {
    let completed = 0
    let failure
    for (const thread of threads) {
      try {
        await request('archive', { threadId: thread.id })
        forgetThread(thread.id)
        completed++
      } catch (error) {
        failure = (error instanceof Error ? error.message : String(error))
        if (!ready) break
      }
    }
    await refresh()
    if (failure) toast(t('已归档 ') + completed + '/' + countLabel(threads.length, ' 个会话。') + failure)
    else toast(t('已归档 ') + countLabel(completed, ' 个会话'), 'success')
  })
}

const projectDialog = byId('project-dialog')
byId('new-project').onclick = () => {
  byId('project-form').reset()
  projectDialog.showModal()
}
byId('project-form').onsubmit = event => {
  event.preventDefault()
  perform(async () => {
    const result = await request('createProject', {
      path: byId('project-path').value.trim(), createFolder: !byId('project-existing').checked
    })
    await refresh()
    const project = catalog.projects.find(path => path.toLowerCase() === result.path.toLowerCase())
    if (!project) throw new Error(t('项目已添加，请刷新项目列表。'))
    projectDialog.close()
    board.close()
    byId('clear-filters').click()
    await newDraft(undefined, project)
  })
}

function startNew(destination?: number, project?: string, pinned?: boolean) {
  return perform(() => newDraft(destination, project, pinned))
}

async function newDraft(destination?: number, project = catalog.standalone, pinned = false) {
  if (current) await request('leave')
  if (project) {
    byId('project').value = project
    local.set('modex.draft.project', project)
  }
  syncProject()
  select(undefined, destination)
  pinDraft = pinned
  if (pinDraft) projectSelect.previousElementSibling!.className = 'pin'
  draft.focus()
}

function navigate(destination: number) {
  const visit = visits[destination]
  if (visit === null) startNew(destination)
  else if (visit) openThread(visit.id, visit.archived ? 'previewArchive' : 'open', false, destination)
}

function appendDelta(packet: HostEvents['delta']) {
  const changed = appendSessionDelta(current, packet, renderProgress)
  if (!changed) return
  const { turn, item } = changed
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = undefined
    if (windowEnd != null || current?.turn !== turn || turn.status !== 'inProgress') return
    const section = byId('messages').lastElementChild
    const message = section?.lastElementChild as HTMLElement | null | undefined
    if (message?.dataset.item !== item.id || item !== turn.items.at(-1)) return renderMessages(false)
    message.replaceWith(messageBlock(item, { previous: message, streaming: true }))
    annotations.layout()
    if (followTail && !jumpFrame) timeline.scrollTop = timeline.scrollHeight
    updateJump()
  })
}

function updatePanels() {
  toolsPane.update()
  if (current) manager.update(current)
}

function applyUpdate(view: HostEvents['update']['view']) {
  if (!current || view.id !== current.id) return
  const active = current
  const oldStatus = current.status
  const previousTurn = current.turn
  const newlyLive = !current.following && view.following
  const anchor = view.turns && !view.retainBefore && !followTail ? readingAnchor() : undefined
  if (view.turns) {
    retainHistory(view)
    if (!view.retainBefore) windowEnd = undefined
  }
  assignSessionUpdate(current, view)
  if (settings?.models && !settings.changed && current.model &&
      (current.model !== settings.model || current.effort && current.effort !== settings.effort)) {
    const selected = settings.models.find(entry => entry.id === current!.model)
    settings.model = current.model
    settings.effort = current.effort ?? selected?.defaultEffort
    renderTuning()
  }
  if (newlyLive) {
    local.set('modex.draft.owner', current.owner)
    loadModels()
  }
  mergeSessionTurns(active, view, () => {
    if (!followTail && windowEnd == null && active.turns.length >= windowSize) {
      windowEnd = active.turns.length
      later.hidden = false
    }
  })
  renderControls()
  const switched = previousTurn?.status === 'inProgress' && previousTurn.id !== current.turn?.id
  renderMessages(false, Boolean(view.turns || switched))
  if (anchor) restoreReading(current, anchor)
  if (oldStatus !== view.status || previousTurn?.status !== current.turn?.status) {
    renderList()
    if (view.status === 'idle') refresh()
  }
  updatePanels()
}

function copyButton(text: string, label: string) {
  const button = element('button', null, 'icon')
  button.title = label
  button.setAttribute('aria-label', label)
  const icon = element('i', null, 'copy')
  button.append(icon)
  button.onclick = async () => {
    try {
      await copyText(text)
      icon.className = 'check'
      setTimeout(() => { icon.className = 'copy' }, 1600)
    } catch {
      toast(t('无法访问剪贴板，请选中文字复制。'))
    }
  }
  return button
}

// Keep the transcript bounded even when an explicit search needs every page.
const windowSize = 80
let windowEnd: number | undefined
let movingWindow = false
const earlier = byId('older-turns')
const later = byId('newer-turns')

const sessionHistory = createSessionHistory({
  request,
  current: () => current,
  prepended: count => { if (windowEnd != null) windowEnd += count },
  error: toast
})
function retainHistory(view: HostEvents['update']['view'] | undefined) {
  retainSessionHistory(current, view)
}
function previousPage(view: View) {
  return sessionHistory.previousPage(view)
}
function loadHistory(view: View | undefined, turnId?: string) {
  return sessionHistory.loadHistory(view, turnId)
}

async function revealTurn(turnId: string | undefined) {
  if (!turnId || [...byId('messages').querySelectorAll<HTMLElement>(':scope > section')].some(row => row.dataset.turn === turnId)) return
  if (await loadHistory(current, turnId)) showTurn(turnId)
}

function showTurn(turnId: string) {
  if (!current) return
  const index = current.turns.findIndex(turn => turn.id === turnId)
  if (index < 0) return
  const end = Math.max(windowSize, index + windowSize / 2)
  windowEnd = end >= current.turns.length ? undefined : end
  followTail = false
  renderMessages(false, true)
}

function readingAnchor(): ReadingAnchor | undefined {
  const top = timeline.getBoundingClientRect().top
  const row = [...byId('messages').querySelectorAll<HTMLElement>(':scope > section')].find(section => section.getBoundingClientRect().bottom > top)
  if (row) {
    const item = [...row.querySelectorAll<HTMLElement>('[data-item]')].find(node =>
      node.getClientRects().length && node.getBoundingClientRect().bottom > top)
    return { turnId: row.dataset.turn!, itemId: item?.dataset.item,
      offset: (item ?? row).getBoundingClientRect().top - top,
      turnOffset: row.getBoundingClientRect().top - top }
  }
  return undefined
}

function alignAnchor(anchor: ReadingAnchor | undefined) {
  if (!anchor) return
  const row = [...byId('messages').querySelectorAll<HTMLElement>(':scope > section')].find(section => section.dataset.turn === anchor?.turnId)
  if (!row) return
  const item = anchor.itemId ? [...row.querySelectorAll<HTMLElement>('[data-item]')].find(node =>
    node.dataset.item === anchor.itemId && node.getClientRects().length) : undefined
  const offset = item ? anchor.offset : anchor.turnOffset ?? anchor.offset
  const delta = (item ?? row).getBoundingClientRect().top - timeline.getBoundingClientRect().top - offset
  timeline.scrollTop += delta / (Number(document.documentElement.style.zoom) || 1)
  updateJump()
}

async function restoreReading(view: View, position: ReadingPosition) {
  if (typeof position === 'number') {
    timeline.scrollTop = position
    updateJump()
  } else if (await loadHistory(view, position.turnId)) {
    showTurn(position.turnId)
    alignAnchor(position)
  }
}

async function moveWindow(back: boolean) {
  const view = current
  if (!view || movingWindow || (back ? earlier : later).hidden) return
  movingWindow = true
  try {
    const container = byId('messages')
    const first = (container.firstElementChild as HTMLElement | null)?.dataset.turn
    if (back && first === view.turns[0]?.id && view.historyCursor) await previousPage(view)
    if (current !== view) return
    const anchor = readingAnchor()
    const start = view.turns.findIndex(turn => turn.id === first)
    const nextStart = Math.max(0, start + (back ? -1 : 1) * windowSize / 2)
    const end = nextStart + windowSize
    windowEnd = end >= view.turns.length ? undefined : end
    followTail = false
    renderMessages(false, true)
    alignAnchor(anchor)
  } catch (error) {
    if (view === current) toast((error instanceof Error ? error.message : String(error)))
  } finally {
    movingWindow = false
  }
}

earlier.onclick = () => moveWindow(true)
later.onclick = () => moveWindow(false)

function updateJump() {
  followTail = windowEnd == null && timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 32
  byId('jump').hidden = !current || followTail
}

// Give the browser a measured fallback before deferring layout of older turns.
const initialTurnSize = new ResizeObserver(entries => {
  for (const { target, contentRect } of entries) {
    if (!contentRect.height) continue
    initialTurnSize.unobserve(target)
    ;(target as HTMLElement).style.containIntrinsicBlockSize = 'auto ' + contentRect.height + 'px'
    target.classList.add('measured')
  }
})

function currentProgress() {
  if (!current || current.archived) return
  const { turn, status, following, externalTurnId } = current
  if (following) return turnProgress(turn, current.questions?.length ? 'waiting' : status ?? '')
  if (status !== 'active') return
  // A preview can still show the preceding turn, or report an externally owned turn as interrupted.
  if (turn && (!externalTurnId || turn.id === externalTurnId)) {
    const snapshot = externalTurnId && turn.status === 'interrupted' ? { ...turn, status: 'inProgress' } : turn
    const progress = turnProgress(snapshot, status)
    if (progress) return progress
  }
  return { inline: false, running: true, label: t('正在处理') }
}

function renderRelations(container: HTMLElement, atStart: boolean) {
  const origin = byId('chat-origin')
  origin.hidden = true
  origin.replaceChildren()
  if (!current) return
  const info = catalog.threads.find(thread => thread.id === current!.id)
  const parentId = current.createdFromId || info?.createdFromId
  if (parentId && atStart && !current.historyCursor) {
    const parent = catalog.threads.find(thread => thread.id === parentId)
    origin.append(t('由 ChatGPT 从 '), threadLink(parentId, parent ? chatTitle(parent) : parentId), t(' 创建'))
    origin.hidden = false
  }
  const children = catalog.threads.filter(thread => thread.createdFromId === current!.id)
  for (const child of children) {
    const turn = current.turns.findLast(turn => Number(turn.startedAt) <= Number(child.created))
    const section = turn && container.querySelector('section[data-turn="' + CSS.escape(turn.id) + '"]')
    if (!section) continue
    const actions = [...section.querySelectorAll('.answer-actions')].at(-1)
    const existing = section.querySelector('.thread-card[data-thread="' + CSS.escape(child.id) + '"]')
    const preview = child.preview || child.project || ''
    if (existing?.textContent === chatTitle(child) + preview) continue
    existing?.remove()
    const card = threadLink(child.id, chatTitle(child), preview)
    if (actions) actions.before(card)
    else section.append(card)
  }
}

function renderMessages(jump = false, rebuild = jump, skillsChanged = false) {
  const stick = jump || followTail
  const anchor = !stick ? readingAnchor() : undefined
  const previousTop = timeline.scrollTop
  const container = byId('messages')
  if (jump) {
    initialTurnSize.disconnect()
    container.replaceChildren()
  }
  if (!rebuild && windowEnd != null) return
  const all = current?.turns ?? []
  const end = windowEnd ?? all.length
  const start = Math.max(0, end - windowSize)
  earlier.hidden = !current?.historyCursor && !start
  later.hidden = end >= all.length
  const turns = rebuild ? all.slice(start, end) : [current?.turn]
  const latest = container.lastElementChild as RenderedSection | null
  const existing = new Map<string | undefined, RenderedSection>()
  if (!rebuild && latest && latest.dataset.turn === current?.turn?.id) {
    existing.set(latest.dataset.turn, latest)
  } else {
    for (const section of container.querySelectorAll<RenderedSection>(':scope > section')) existing.set(section.dataset.turn, section)
  }
  for (const [index, turn] of turns.entries()) {
    if (!turn) continue
    const section: RenderedSection = existing.get(turn.id) ?? element('section')
    existing.delete(turn.id)
    if (rebuild && !skillsChanged && section.parentElement === container && turn !== current?.turn && section._renderedTurn === turn) {
      if (container.children[index] !== section) container.insertBefore(section, container.children[index] ?? null)
      continue
    }
    section._renderedTurn = turn
    const progress = turn === current?.turn ? currentProgress() : undefined
    renderTurn(section, turn, { copyButton, edit: current?.archived ? undefined : editMessage, fork, progress,
      skillMarkers: shortcuts.skillMarkers })
    if (turn.status !== 'inProgress' && !section.classList.contains('measured')) initialTurnSize.observe(section)
    if (turn.status === 'failed') {
      section.append(outcomeCard(t('本轮执行失败'), turn.error, true))
    } else if (turn.status === 'interrupted' && !progress?.running) {
      const seconds = turn.durationMs != null ? Math.floor(turn.durationMs / 1000) : Number(turn.completedAt) - Number(turn.startedAt)
      const label = Number.isFinite(seconds) ? t('已停止，已用时 ') + Math.max(0, seconds) + t('秒') : t('已停止生成')
      section.append(outcomeCard(label, turn.error))
    } else if (turn.status === 'completed' && !turn.items.some(isTurnResult)) {
      section.append(outcomeCard(t('本轮已结束，尚未收到最终结果。')))
    }
    if (turn.status !== 'inProgress') {
      const summary = changeSummary(turn, current?.cwd ?? '', (id, path) => toolsPane.open('changes', id, path))
      if (summary) section.append(summary)
    }
    if (rebuild && container.children[index] !== section) container.insertBefore(section, container.children[index] ?? null)
    else if (!section.parentNode) container.append(section)
  }
  if (rebuild) {
    for (const unused of existing.values()) {
      initialTurnSize.unobserve(unused)
      unused.remove()
    }
  } else if (container.childElementCount > windowSize) {
    initialTurnSize.unobserve(container.firstElementChild!)
    container.firstElementChild!.remove()
    earlier.hidden = false
  }
  renderRelations(container, start === 0)
  annotations.refresh()
  manager.rail(current)
  if (stick && !jumpFrame) timeline.scrollTop = timeline.scrollHeight
  else if (anchor) alignAnchor(anchor)
  else if (rebuild) timeline.scrollTop = previousTop
  updateJump()
}

function renderProgress() {
  const bubble = byId('outgoing')
  const progress = byId('progress')
  if (outgoing && current?.turn) {
    const users = current.turn.items.filter(item => item.role === 'user')
    const start = outgoing.turnId === current.turn.id ? outgoing.count : 0
    const finished = !generating() && (outgoing.steering || current.turn.id !== outgoing.turnId)
    if (finished || users.slice(start).some(item => item.text?.trim() === outgoing!.text.trim())) outgoing = undefined
  }
  if (!outgoing) bubble.replaceChildren()
  bubble.hidden = !outgoing
  byId('welcome').hidden = Boolean(current || outgoing)
  if (byId('welcome').hidden) projectsPopover.hide()
  const activity = currentProgress()
  const submitting = outgoing && sending
  progress.hidden = !submitting && (!activity?.running || activity.inline)
  const label = submitting ? t('正在发送') : activity?.label ?? t('正在思考')
  progressText(progress.lastElementChild as HTMLElement, label)
}

function outcomeCard(title: string, error?: string | null, failed = false) {
  const card = element('p', null, failed ? 'outcome attention' : 'outcome')
  card.setAttribute('role', 'status')
  const body = element('span')
  body.append(element('strong', title))
  if (error) body.append(element('span', error))
  card.append(element('i', null, failed ? 'failure' : 'warning'), body)
  return card
}

function renderOutgoing() {
  if (!outgoing) return
  byId('outgoing').replaceChildren(messageBlock(outgoing, { skills: shortcuts.skillMarkers(outgoing) }))
}

function showOutgoing(entry: DraftEntry, text: string) {
  const images = entry.files.flatMap(file => !file.indexed && file.url ? [{
    url: file.url, name: file.name ?? '', kind: file.kind ?? 'file', ...(file.id ? { uploadId: file.id } : {})
  }] : [])
  outgoing = {
    id: 'outgoing', text, mentions: entry.mentions, annotations: entry.annotations, images, role: 'user', steering: generating(),
    turnId: current?.turn?.id, count: current?.turn?.items.filter(item => item.role === 'user').length ?? 0
  }
  renderOutgoing()
  draft.value = ''
  resizeDraft()
  followTail = true
  renderProgress()
  timeline.scrollTop = timeline.scrollHeight
}

function renderApproval(area: HTMLElement, approval: Approval) {
  if (!current) return
  const item = current.turn?.items.find(item => item.id === approval.itemId)
  const files = item?.files?.map(file => file.path!) ?? []
  const key = JSON.stringify([locale, current.id, approval.turnId, approval.method, approval.id, item?.label, files])
  if ((area.firstElementChild as HTMLElement | null)?.dataset.id === key) return
  const panel = element('article')
  panel.dataset.id = key
  const header = element('header')
  const body = element('div', null, 'request-body')
  const title = ({
    'item/commandExecution/requestApproval': '允许执行此命令？',
    'item/fileChange/requestApproval': '允许修改文件？',
    'item/permissions/requestApproval': '授予本轮额外权限？'
  } as Record<string, string>)[approval.method ?? '']
  header.append(element('i', null, 'shield'), element('strong', t(title ?? '')))
  panel.append(header)
  if (approval.reason) body.append(element('p', approval.reason))
  const details = [approval.command || item?.label, approval.cwd, approval.grantRoot, ...files,
    approval.networkApprovalContext, approval.permissions, approval.additionalPermissions, approval.kind].filter(Boolean)
  for (const detail of details) body.append(element('pre', typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)))
  panel.append(body)
  const footer = element('footer')
  const choices = approval.availableDecisions ?? ['decline', 'accept']
  const titles: Record<string, string> = { accept: '批准', decline: '拒绝', cancel: '拒绝并停止' }
  if (!choices.includes('cancel')) {
    const stop = element('button', t('停止生成'))
    stop.onclick = () => byId('stop').click()
    footer.append(stop)
  }
  for (const decision of ['cancel', 'decline', 'accept'] as const) {
    if (!choices.includes(decision)) continue
    const button = element('button', t(titles[decision] ?? decision), decision === 'accept' ? 'primary' : '')
    button.disabled = decision === 'accept' && !details.length && !approval.reason
    button.dataset.decision = decision
    button.onclick = () => {
      const requestTarget = turnTarget()
      if (requestTarget) void perform(() => request('approve', { ...requestTarget, requestId: approval.id, decision }))
    }
    footer.append(button)
  }
  panel.append(footer)
  area.replaceChildren(panel)
}

function renderQuestion() {
  const area = byId('requests')
  const active = current
  if (!active) return area.replaceChildren()
  const approval = active.approvals?.[0]
  area.inert = busy || !ready || protectedChat()
  if (approval) return renderApproval(area, approval)
  const question = active.questions?.[0]
  if (!question) return area.replaceChildren()
  const requestKey = JSON.stringify([locale, active.id, active.turn?.id, question.id])
  if ((area.firstElementChild as HTMLElement | null)?.dataset.id === requestKey) return
  const form = element('form')
  form.dataset.id = requestKey
  const header = element('header')
  const cancel = element('button', null, 'icon')
  cancel.type = 'button'
  cancel.title = t('停止生成')
  cancel.setAttribute('aria-label', cancel.title)
  cancel.append(element('i', null, 'close'))
  cancel.onclick = () => byId('stop').click()
  header.append(element('i', null, 'ask-mode'), element('span', t('提问')), cancel)
  form.append(header)
  const body = element('div', null, 'request-body')
  const fields: { group: HTMLDivElement, id: string }[] = []
  for (const field of question.fields) {
    if (field.header) body.append(element('small', field.header))
    const name = 'question-' + fields.length
    const title = element('strong', field.question)
    title.id = name
    body.append(title)
    const group = element('div')
    group.setAttribute('role', 'group')
    group.setAttribute('aria-labelledby', name)
    for (const [index, option] of (field.options ?? []).entries()) {
      const radio = element('input')
      radio.type = 'radio'
      radio.name = name
      radio.value = option.label
      radio.required = !field.isOther
      const label = element('label')
      const content = element('span', option.label)
      if (option.description) content.append(element('small', option.description))
      label.append(radio, element('b', String(index + 1)), content, element('i', null, 'right'))
      group.append(label)
    }
    if (!field.options?.length || field.isOther) {
      const input = element('input')
      input.type = 'text'
      input.required = !field.options?.length
      input.maxLength = 16000
      input.placeholder = t('输入回答')
      input.setAttribute('aria-labelledby', name)
      input.oninput = () => {
        const checked = group.querySelector<HTMLInputElement>(':checked')
        if (input.value.trim() && checked) checked.checked = false
      }
      group.onchange = event => { if ((event.target as HTMLInputElement).type === 'radio') input.value = '' }
      group.append(input)
    }
    fields.push({ group, id: field.id })
    body.append(group)
  }
  const skip = element('button', t('跳过'))
  skip.type = 'button'
  skip.onclick = () => {
    const requestTarget = turnTarget()
    if (requestTarget) void perform(() => request('answer', { ...requestTarget, requestId: question.id, skip: true }))
  }
  const footer = element('footer')
  footer.append(skip, element('button', t('提交回答'), 'primary'))
  form.append(body, footer)
  form.onsubmit = event => {
    event.preventDefault()
    const answers: Record<string, string> = Object.create(null)
    for (const { group, id } of fields) {
      const answer = group.querySelector<HTMLInputElement>('input[type=text]')?.value.trim() || group.querySelector<HTMLInputElement>(':checked')?.value
      if (!answer) return toast(t('请回答每个问题。'))
      answers[id] = answer
    }
    const requestTarget = turnTarget()
    if (requestTarget) perform(() => request('answer', { ...requestTarget, requestId: question.id, answers }))
  }
  area.replaceChildren(form)
}

function protectedChat() {
  return sessionProtected(current)
}

function renderAccess() {
  const access = current?.access
  const mode = access?.mode
  const release = byId('thread-release')
  const bar = byId('thread-control')
  const action = byId('control-action')
  const transfer = byId('control-transfer')
  release.hidden = !access || current?.archived || ['checking', 'waiting', 'external'].includes(mode ?? '')
  release.disabled = action.disabled = transfer.disabled = busy || !ready || Boolean(restoringId)
  release.querySelector('span')!.textContent = t(mode === 'readonly' ? '恢复操作' : access?.release ? '取消释放' : '释放控制权')
  const states: Partial<Record<import('./host.js').Access['mode'], string[]>> = {
    readonly: ['仅查看此会话', '恢复操作', 'restore'],
    remote: ['另一台设备正在执行', '完成后接管', 'wait'],
    external: ['Codex 正在执行，可编辑草稿'],
    waiting: ['等待当前任务完成后接管', '取消等待', 'cancel'],
    reserved: ['已可接管，优先操作 30 秒', '放弃优先权', 'cancel'],
    held: ['另一台设备已获得优先权'],
    checking: ['正在核对会话状态…', '重试', 'retry'],
    local: access?.release ? ['任务完成后将释放控制权', '取消释放', 'keep'] :
      access?.queued ? ['另一台设备正在等待接管'] : []
  }
  const [label, button, operation] = states[mode ?? 'idle'] ?? []
  bar.hidden = !label || Boolean(current?.archived)
  if (bar.hidden || !access || !label) return
  bar.dataset.mode = mode ?? ''
  bar.querySelector('span')!.textContent = t(label)
  action.hidden = !button || (operation === 'wait' && Boolean(access.queued))
  action.textContent = button ? t(button) : ''
  action.dataset.operation = operation ?? ''
  transfer.hidden = mode !== 'local' || !access.queued
  transfer.textContent = t('移交本轮')
}

function changeAccess(operation: ControlOperation) {
  if (operation === 'retry') return byId('refresh').click()
  const view = current
  const targetTurn = target()
  return perform(() => changeSessionAccess(request, view!, operation, targetTurn, () => current, generating))
}
byId('control-action').onclick = event => changeAccess((event.currentTarget as HTMLButtonElement).dataset.operation as ControlOperation)
byId('control-transfer').onclick = () => changeAccess('transfer')
byId('thread-release').onclick = () => {
  closeMenus()
  const view = current
  if (!view?.access) return
  if (view.access.mode === 'readonly') return changeAccess('restore')
  if (view.access.release) return changeAccess('keep')
  if (view.access.mode !== 'local') return changeAccess('release')
  const dialog = byId('release-dialog')
  const revision = view.access.revision
  dialog.returnValue = ''
  dialog.onclose = () => {
    const choice = dialog.returnValue
    if (choice !== 'after' && choice !== 'stop') return
    if (current !== view || revision !== view.access?.revision) return toast(t('会话状态已变化，请刷新后再操作。'))
    changeAccess(choice)
  }
  dialog.showModal()
}

function target() {
  if (!current) throw new Error('No active session')
  const turnId = current.turn?.status === 'inProgress' ? current.turn.id : null
  return { threadId: current.id, turnId }
}

function turnTarget() {
  const requestTarget = target()
  return requestTarget.turnId === null ? undefined : { threadId: requestTarget.threadId, turnId: requestTarget.turnId }
}

function generating() {
  return current?.following && current.turn?.status === 'inProgress'
}

function waitingForInput() {
  return Boolean(current?.approvals?.length || current?.questions?.length || ['waiting', 'approval'].includes(current?.status ?? ''))
}

function matchesView(entry: DraftEntry | undefined): entry is DraftEntry {
  return entry === drafts.current && entry?.threadId === (current?.id ?? '') &&
    byId('messages').dataset.threadId === entry.threadId
}

function lengthMessage(excess: number) {
  if (!excess) return ''
  return errorMessage('还需删减 ' + excess + ' 个字符。')
}

function updateSend() {
  const send = byId('send')
  const entry = drafts.current
  const files = entry?.files ?? []
  const annotated = Boolean(entry?.annotations.length)
  const excess = excessCharacters(draft.value, annotationHeader(entry?.annotations).length)
  const warning = byId('draft-limit')
  warning.hidden = !excess
  warning.textContent = lengthMessage(excess)
  const empty = !entry?.ask && !draft.value.trim() && !files.length && !entry?.annotations.some(note => note.annotation?.trim())
  const uploading = files.some(file => !file.id)
  const locked = sending || Boolean(entry?.operation)
  draft.readOnly = locked || Boolean(restoringId) || !byId('chat-loading').hidden || !matchesView(entry)
  byId('insert').inert = draft.readOnly
  byId('attachments').inert = locked
  byId('attachments').hidden = sending || !files.length
  annotations.sync(sending)
  const placeholder = byId('draft-placeholder')
  placeholder.textContent = sending ? t('正在发送…') : annotated ? t('补充说明（可选）') :
    generating() ? t('补充本轮指令…') : t('与 Codex 一起工作')
  send.setAttribute('aria-busy', String(locked || uploading))
  send.title = locked ? t('正在核对发送状态…') : uploading ? t('等待上传完成') : t('发送')
  const active = generating()
  const blocked = protectedChat() || current && (!current.following || (!active && current.status !== 'idle'))
  byId('composer').hidden = Boolean(current?.archived)
  send.hidden = Boolean((active || starting) && empty)
  send.disabled = busy || !ready || !entry || draft.readOnly || uploading || !catalog.sources.length || excess > 0 || empty || waitingForInput() || Boolean(blocked)
}

function renderControls() {
  const online = ready && catalog.sources.length > 0
  const preview = Boolean(current && !current.following)
  const active = generating()
  const sources = catalog.sources.map(name => t(services[name] ?? name)).join(' · ')
  const connection = byId('connection')
  connection.textContent = online ? t('已连接') : ready ? t('等待服务') : t('重连中…')
  connection.dataset.status = online ? 'online' : 'offline'
  connection.title = online ? sources + t(' 已连接') : ready ? t('等待 Codex 服务') : t('正在重新连接…')
  connection.setAttribute('aria-label', connection.title)
  byId('settings').setAttribute('aria-description', connection.title)
  byId('service-picker').hidden = catalog.sources.length < 2
  byId('new-project').hidden = !catalog.local
  byId('empty-chat').disabled = busy || !online
  byId('new-project').disabled = byId('submit-project').disabled = busy || !online
  byId('new').disabled = busy || !online
  byId('quick-new').disabled = busy || !online
  byId('source').disabled = busy || !online
  projectButton.disabled = byId('project').disabled = busy || !online
  byId('previous').disabled = busy || !online || position === 0
  byId('next').disabled = busy || !online || position === visits.length - 1
  const configuration = describeModel(current?.model, current?.effort)
  byId('configuration').textContent = configuration
  const archived = Boolean(current?.archived)
  byId('pin-thread').hidden = archived
  const archiveButton = byId('archive-thread')
  const runningElsewhere = preview && current!.status === 'active'
  archiveButton.disabled = protectedChat() || busy || !online || Boolean(active || runningElsewhere)
  archiveButton.querySelector('i')!.className = archived ? 'restore' : 'archive'
  archiveButton.querySelector('span')!.textContent = archived ? t('取消归档') : t('归档会话')
  byId('resume').querySelector('span')!.textContent = archived ? t('取消归档') : t('继续此会话')
  byId('preview-title').textContent = archived ? t('已归档') :
    (current?.desktop ? 'Codex Desktop · ' : '') + (runningElsewhere ? t('正在运行') : t('历史预览'))
  byId('preview-model').textContent = configuration
  byId('history').hidden = !preview
  renderPermission()
  const picker = byId('tuning')
  picker.inert = busy || !online
  byId('next-turn').hidden = !active
  if (picker.inert) picker.open = false
  // An unfinished snapshot may also come from a previously interrupted process.
  byId('resume').hidden = current?.access?.mode === 'external'
  byId('resume').disabled = protectedChat() || busy || !online || (runningElsewhere && !current?.inferredActivity)
  byId('stop').hidden = !active && !starting
  byId('stop').disabled = protectedChat() || !online || (starting ? starting.stop : busy)
  byId('title').textContent = current ? chatTitle(current) : ''
  byId('full-title').textContent = current ? chatTitle(current) : ''
  byId('full-path').textContent = current?.cwd ?? ''
  const state = archived ? 'archived' : current?.status
  status(byId('state'), state ?? '', t(labels[state ?? ''] ?? '') ?? '')
  const thread = current && catalog.threads.find(thread => thread.id === current!.id)
  const project = thread?.workspace ? thread.project : ''
  byId('hint').textContent = current && !['idle', 'active'].includes(current.status ?? '')
    ? t(labels[current.status ?? ''] ?? '') : current?.goal?.status === 'active' ? current.goal.objective : project ?? ''

  let notice = restoringId ? t('正在恢复会话…') : ''
  if (!notice && !sending && drafts.current?.operation) notice = t('正在核对发送状态…')
  if (!notice && waitingForInput() && !current?.questions?.length && !current?.approvals?.length) notice = t('等待请求详情…')
  byId('notice').hidden = !notice
  byId('notice').textContent = notice
  renderAccess()
  renderQuestion()
  updateSend()
  shortcuts.renderMode()
  renderProgress()
  const count = new Set(patches(current?.turn).map(file => file.path!)).size
  byId('count').textContent = count ? String(count) : ''
}

function locate(turnId: string, itemId: string): HTMLElement | undefined {
  stopJump()
  if (![...byId('messages').querySelectorAll<HTMLElement>(':scope > section')].some(node => node.dataset.turn === turnId)) showTurn(turnId)
  const section = [...byId('messages').querySelectorAll<HTMLElement>(':scope > section')].find(node => node.dataset.turn === turnId)
  const message = section && [...section.querySelectorAll<HTMLElement>('[data-item]')].find(node =>
    node.dataset.item === String(itemId) || node.dataset.aliases?.split(' ').includes(String(itemId)))
  if (!message) {
    toast(t('这条消息已更新，请重新查找。'))
    return undefined
  }
  followTail = false
  revealItem(message)
  if (message.matches('details.decision')) (message as HTMLDetailsElement).open = true
  message.querySelector<HTMLButtonElement>('.plan-toggle[aria-expanded="false"]')?.click()
  message.scrollIntoView({ block: 'center' })
  message.classList.add('located')
  setTimeout(() => message.classList.remove('located'), 2200)
  updateJump()
  return message
}

function editMessage(turnId: string, item: Message, node?: HTMLElement) {
  if (protectedChat()) return toast(t('当前设备仅可查看此会话，请先核对控制权。'))
  if (busy || !ready || generating() || waitingForInput()) return toast(t('请等待当前操作完成。'))
  node ??= locate(turnId, item.id)
  if (!node) return
  const initial = current
  if (!initial) return
  const threadId = initial.id
  const latest = initial.turn?.id
  const branch = initial.historyMode !== 'paginated'
  followTail = false
  inlineEdit(node, item.text ?? '', branch, async text => {
    if (threadId !== current?.id || current?.turn?.id !== latest || generating()) {
      toast(t('会话已更新，请核对最新消息后重新编辑。'))
      return false
    }
    const excess = excessCharacters(text, annotationHeader(item.annotations).length)
    if (excess) {
      toast(lengthMessage(excess))
      return false
    }
    let sent = false
    await perform(async () => {
      const beforeHistory = current
      if (!beforeHistory) return
      if (beforeHistory.turns[0]?.id === turnId && beforeHistory.historyCursor) await previousPage(beforeHistory)
      const active = current
      if (!active || active.id !== threadId || active.turn?.id !== latest) return toast(t('会话已更新，请核对最新消息后重新编辑。'))
      const index = active.turns.findIndex(turn => turn.id === turnId)
      if (index < 0 || !matchesView(drafts.current)) return
      const operation = randomId()
      const previous = active.turns[index - 1]?.id
      const key = drafts.keepEdit({ threadId, turnId, previous, latest, text, branch, operation }, item)
      if (!key) return
      try {
        const view = await request('edit', {
          threadId, turnId, latest, original: item.text ?? '', text, branch, ...modelOptions(), ...permissionOptions()
        }, operation)
        if (settings) settings.changed = false
        pendingPermission = undefined
        local.set(key)
        followTail = true
        select(view)
        sent = true
        if (branch) toast(t('已在新聊天中发送修改'), 'success')
        await refresh()
      } catch (error) {
        const view = recoverySession(error instanceof Error && 'recoveryView' in error ? error.recoveryView : undefined)
        if (view) {
          // A non-paginated edit can already have created its destination chat.
          if (view.id !== threadId) {
            const copy = local.get(key)
            if (copy && local.set(copyPrefix(view.id) + operation, copy)) local.set(key)
          }
          select(view)
        } else if (ready) drafts.checkEdits(current)
        throw error
      }
    })
    return sent
  })
}

function compose(text = '', attachments?: Resource[], annotations?: DraftAnnotation[]) {
  if (current?.archived) return toast(t('请先取消归档，再继续此会话。'))
  if (busy || draft.readOnly) return toast(t('请等待当前操作完成。'))
  if (text.length + (attachments ? 0 : draft.value.length) > draft.maxLength) return toast(t('超出消息长度上限，请选取更短的内容。'))
  if (attachments) {
    if (!drafts.edit(text, attachments, annotations)) return
    shortcuts.reset()
    draft.setSelectionRange(text.length, text.length)
    resizeDraft()
  } else {
    draft.setSelectionRange(0, 0)
    insertText(text)
  }
  if (current?.following) draft.focus()
  else toast(t('已放入草稿，点「继续此会话」即可编辑和发送。'), 'success')
}

function fork(turnId: string) {
  return perform(async () => {
    const active = current
    if (!active) return
    const view = await request('fork', { threadId: active.id, turnId })
    select(view)
    toast(t('已从所选轮次创建分支'), 'success')
    await refresh()
  })
}

async function manage(turnId?: string, itemId?: string) {
  closeMenus()
  if (await loadHistory(current) && current) manager.open(current, turnId, itemId)
}

async function checkReceipt() {
  const entry = drafts.current
  if (checkingReceipt || !ready || sending || !entry?.operation) return
  checkingReceipt = true
  try {
    const state = await request('receipt', { operation: entry.operation })
    if (state === 'pending') return
    drafts.finish(entry, state === 'accepted')
    if (entry !== drafts.current) return
    if (state !== 'accepted') outgoing = undefined
    if (state === 'unknown') toast(t('发送结果暂时无法确认，草稿已保留，请先核对会话。'))
    if (state === 'failed') toast(t('发送失败，草稿已保留。'))
    if (state === 'accepted') toast(t('消息已发送'), 'success')
    resizeDraft()
    renderControls()
  } catch {
    if (ready) toast(t('无法核对发送状态，正在重试…'))
  } finally {
    checkingReceipt = false
    if (ready && drafts.current?.operation) setTimeout(checkReceipt, 1500)
  }
}

function runCommand(name: string, servers: NonNullable<HostResults['commands']['servers']> = []) {
  if (name === 'new') return startNew()
  if (name === 'status') return toolsPane.open('information')
  if (name === 'diff') return toolsPane.open('changes')
  if (name === 'model') {
    byId('tuning').open = true
    return showModels(true)
  }
  if (name === 'mcp') {
    const dialog = byId('mcp-status')
    const rows = servers.map(server => element('p', server.name + ' · ' + countLabel(server.tools, ' 个工具')))
    dialog.querySelector('section')!.replaceChildren(...rows.length ? rows : [element('p', t('暂无 MCP 服务器'))])
    dialog.querySelector('button')!.onclick = () => dialog.close()
    return dialog.showModal()
  }
  if (!current) return
  if (name === 'pin') return byId('pin-thread').click()
  if (name === 'rename') return rename(current)
  if (name === 'delete') return deleteThread(current)
  if (name === 'archive') return archive(current.id, false)
  if (name === 'fork') return fork(current.turn!.id)
  if (name === 'compact') return perform(() => request('compact', { threadId: current!.id }))
}

function canSubmit(entry: DraftEntry | undefined): entry is DraftEntry {
  if (!matchesView(entry)) {
    if (ready && !busy && !restoringId) select(current)
    return false
  }
  return Boolean(entry) && !byId('send').disabled
}

function draftPayload(entry: DraftEntry) {
  const links = new Map(entry.mentions.filter(ref => ref.type === 'thread').map(ref => [ref.marker, ref.id]))
  let text = entry.text
  for (const { marker, start, end } of [...referenceRanges(text, links.keys())].reverse()) {
    text = text.slice(0, start) + '[' + marker.slice(1) + '](codex://threads/' + links.get(marker) + ')' + text.slice(end)
  }
  const mentions = entry.mentions.filter(ref => ref.type !== 'thread')
  for (const file of entry.files.filter(file => file.indexed)) {
    const marker = referenceMarker('@', file.path!)
    text += (text ? '\n' : '') + marker
    mentions.push({ type: 'file', name: file.path!, marker })
  }
  return { text: entry.ask && !text.trim() ? '/ask' : text, mentions }
}

byId('composer').onsubmit = async event => {
  event.preventDefault()
  const entry = drafts.current
  if (shortcuts.composing || !canSubmit(entry)) return
  try {
    if (await shortcuts.intercept()) return
  } catch (error) { return toast((error instanceof Error ? error.message : String(error))) }
  if (!canSubmit(entry)) return
  shortcuts.acceptRecall()
  shortcuts.close()
  if (entry.files.some(file => file.indexed && file.cwd !== (current?.cwd ?? byId('project').value))) {
    return toast(t('引用文件已移动、过大或不在可用项目范围内。'))
  }
  const { text, mentions } = draftPayload(entry)
  const excess = excessCharacters(text, annotationHeader(entry.annotations).length)
  if (excess) return toast(lengthMessage(excess))
  perform(async () => {
    const options = generating() ? {} : modelOptions()
    const pendingStart = !generating() && entry.mode !== 'goal' ? { stop: false } : undefined
    starting = pendingStart
    let accepted
    sending = true
    showOutgoing(entry, text)
    renderControls()
    try {
      if (!current) {
        const view = await request('create', { source: byId('source').value, cwd: byId('project').value, ...options })
        if (pinDraft) tree.pinNew(view.id)
        select(view, undefined, settings)
      }
      if (!matchesView(entry)) throw new Error(t('会话已更新，请核对最新消息后重新编辑。'))
      entry.operation = randomId()
      drafts.save(entry)
      const attachments = entry.files.filter(file => !file.indexed).map(file => file.id!)
      accepted = await request('send', {
        ...target(), text, ask: entry.ask, annotations: entry.annotations, attachments, mentions,
        mode: entry.mode ?? current!.mode, ...options, ...(!generating() ? permissionOptions() : {})
      }, entry.operation)
      if (entry.mode === 'goal') outgoing = undefined
      if (pendingStart || entry.mode === 'goal') pendingPermission = undefined
      drafts.finish(entry, true)
      if (options.model) {
        Object.assign(current!, options)
        if (settings) settings.changed = false
      }
      followTail = true
      if (windowEnd != null) {
        windowEnd = undefined
        renderMessages(false, true)
      }
      timeline.scrollTop = timeline.scrollHeight
    } catch (error) {
      outgoing = undefined
      if (error instanceof Error && 'rejected' in error && error.rejected) drafts.finish(entry, false)
      throw error
    } finally {
      starting = undefined
      sending = false
      if (entry === drafts.current) {
        draft.value = entry.text
        resizeDraft()
      }
      if (entry.operation && ready) checkReceipt()
    }
    if (pendingStart?.stop && generating() && current?.turn?.id === accepted?.turnId) {
      const requestTarget = turnTarget()
      if (requestTarget) await request('stop', requestTarget)
    }
    if (generating()) refresh()
    else await refresh()
  })
}

function resizeDraft() {
  const scroll = draft.scrollTop
  draft.style.height = 'auto'
  draft.style.height = draft.scrollHeight + 'px'
  draft.scrollTop = draft.selectionEnd === draft.value.length ? draft.scrollHeight : scroll
  shortcuts.renderSkills()
}

const updateDraft = () => {
  shortcuts.acceptRecall()
  if (drafts.current) {
    drafts.current.text = draft.value
    drafts.save()
  }
  resizeDraft()
  updateSend()
}
draft.oninput = updateDraft
draft.onkeydown = event => {
  if (!event.defaultPrevented && !shortcuts.composing && event.keyCode !== 229 && event.key === 'Enter' && !event.shiftKey && !event.isComposing && enterSends()) {
    event.preventDefault()
    byId('composer').requestSubmit()
  }
}
byId('stop').onclick = () => {
  if (!starting) {
    const requestTarget = turnTarget()
    if (requestTarget) void perform(() => request('stop', requestTarget))
    return
  }
  starting.stop = true
  renderControls()
}
byId('archive-thread').onclick = () => {
  if (current) archive(current.id, current.archived)
}
byId('resume').onclick = () => {
  if (!current) return
  if (current.archived) void archive(current.id, true)
  else void openThread(current.id, 'resume')
}
byId('diff').onclick = () => {
  closeMenus()
  toolsPane.toggle()
}
byId('board').onclick = () => {
  dismissToast()
  drawer(false)
  board.open(catalog)
}
byId('library').onclick = async () => {
  closeMenus()
  if (await loadHistory(current)) openLibrary(current, (turnId, path) => toolsPane.open('changes', turnId, path))
}
byId('offline-library').onclick = () => openLibrary(undefined, () => {})
byId('manage').onclick = () => manage()
byId('new').onclick = byId('quick-new').onclick = () => startNew()
byId('previous').onclick = () => navigate(position - 1)
byId('next').onclick = () => navigate(position + 1)
byId('panel').onclick = () => {
  const collapsed = workspace.classList.toggle('collapsed')
  byId('panel').setAttribute('aria-expanded', String(!collapsed))
}
const menuCommands = document.querySelectorAll<HTMLButtonElement>('[data-command]')
for (const command of menuCommands) {
  const target = byId(command.dataset.command!) as HTMLButtonElement
  command.onclick = () => {
    closeMenus()
    if (target.disabled || target.closest('[hidden]')) return
    if (target.id === 'diff') return toolsPane.open('changes')
    if (target.id === 'toggle-search') {
      if (workspace.classList.contains('collapsed')) byId('panel').click()
      if (!byId('searchbox').hidden) return byId('search').focus()
    }
    target.click()
  }
}
for (const menu of document.querySelectorAll<HTMLDetailsElement>('.window-bar .popup')) {
  const summary = menu.querySelector('summary')!
  summary.onpointerenter = event => {
    if (event.pointerType !== 'mouse' || menu.open || !document.querySelector('.window-bar .popup[open]')) return
    closeMenus(menu)
    menu.open = true
    summary.focus({ preventScroll: true })
  }
  menu.ontoggle = () => {
    if (!menu.open) return
    for (const command of menu.querySelectorAll<HTMLButtonElement>('[data-command]')) {
      const target = byId(command.dataset.command!) as HTMLButtonElement
      command.disabled = target.disabled || Boolean(target.closest('[hidden]'))
    }
  }
}
byId('back').onclick = () => drawer(true)
byId('scrim').onclick = byId('close-sidebar').onclick = () => drawer(false)
mobile.onchange = () => {
  drawer(false)
  fitViewport()
}
byId('refresh').onclick = async () => {
  const selected = current
  const restoring = restoringId
  await refresh()
  if (!restoring && selected && selected === current && catalog.sources.length && !workspace.classList.contains('drawer')) {
    openThread(current.id, current.archived ? 'previewArchive' : 'open', true)
  }
}
document.addEventListener('modex-retry-image', () => {
  if (generating() || busy || restoringId) return toast(t('请等待当前操作完成。'))
  if (current && ready) {
    openThread(current.id, current.archived ? 'previewArchive' : 'open', false, undefined, false, true)
  }
})
byId('source').onchange = byId('project').onchange = () => {
  for (const id of ['project', 'source'] as const) local.set('modex.draft.' + id, byId(id).value)
  syncProject()
  if (!current && drafts.current) {
    drafts.current.mode = undefined
    drafts.current.ask = undefined
    drafts.current.mentions = []
    drafts.save()
  }
  shortcuts.reset()
  loadModels()
}
byId('tuning').ontoggle = () => {
  if (byId('tuning').open) showModels(!selectedModel()?.efforts.length)
}
const strength = byId('strength')
const persistent = byId('persistent')
const effortsBar = byId('efforts')
strength.oninput = () => chooseEffort(levels()[strength.valueAsNumber] ?? levels()[0])
strength.onkeydown = event => {
  if (settings?.effort !== 'persistent' || !['Home', 'End', 'ArrowLeft', 'ArrowDown'].includes(event.key)) return
  event.preventDefault()
  chooseEffort(event.key === 'Home' ? levels()[0] : levels().at(-1))
}
persistent.onclick = () => {
  if (settings?.effort !== 'persistent') chooseEffort('persistent')
}
let effortDrag: EffortDrag | undefined
function dragStrength(event: PointerEvent) {
  if (event.pointerId !== effortDrag?.id) return
  if (!effortDrag.moved && Math.abs(event.clientX - effortDrag.start) < 4 && event.type !== 'pointerup') return
  if (effortDrag.button && Math.abs(event.clientX - effortDrag.start) < 4) return
  effortDrag.button = false
  effortDrag.moved = true
  if (event.type === 'pointermove') strength.parentElement!.classList.add('dragging')
  const ratio = Math.max(0, Math.min(1, (event.clientX - effortDrag.left) / effortDrag.width))
  const raw = ratio * (levels().length - 1)
  const index = Math.round(raw)
  const snapped = Math.abs(raw - index) <= .16 ? index / Number(strength.max) : ratio
  strength.parentElement!.style.setProperty('--progress', String(snapped))
  strength.value = String(index)
  // Keep the regular stops fixed while the knob moves to or from Persistent.
  const label = effortName(levels()[index]) ?? ''
  byId('intensity').textContent = label
  strength.setAttribute('aria-valuetext', label)
  for (const [i, dot] of [...byId('stops').children].entries()) dot.classList.toggle('filled', i <= index)
}
effortsBar.onpointerdown = event => {
  if (event.button !== 0 || effortDrag || strength.disabled) return
  const button = event.target === persistent
  if (button && settings?.effort !== 'persistent') return
  event.preventDefault()
  strength.focus({ preventScroll: true })
  effortsBar.setPointerCapture(event.pointerId)
  const rail = strength.parentElement!
  const rect = rail.getBoundingClientRect()
  const radius = rail.querySelector<HTMLElement>('.knob')!.offsetWidth * rect.width / rail.offsetWidth / 2
  effortDrag = { id: event.pointerId, button, start: event.clientX, left: rect.left + radius, width: Math.max(1, rect.width - 2 * radius) }
  dragStrength(event)
}
effortsBar.onpointermove = dragStrength
effortsBar.onpointerup = effortsBar.onlostpointercapture = effortsBar.onpointercancel = event => {
  if (event.pointerId !== effortDrag?.id) return
  if (event.type === 'pointerup') dragStrength(event)
  const { button } = effortDrag
  effortDrag = undefined
  strength.parentElement!.classList.remove('dragging')
  if (event.type !== 'pointerup') renderTuning()
  else if (button) persistent.click()
  else chooseEffort(levels()[strength.valueAsNumber])
}
byId('pick-model').onclick = () => showModels(true)
byId('back-efforts').onclick = () => {
  showModels(false)
  byId('pick-model').focus()
}
byId('model-search').oninput = renderModels
byId('model-search').onkeydown = event => {
  if (event.key !== 'Enter' || event.isComposing) return
  event.preventDefault()
  byId('models').querySelector('button')?.click()
}
const search = byId('search')
const searchbox = byId('searchbox')
const sidebarScroll = document.querySelector<HTMLElement>('.sidebar-scroll')!
let searchTop = 0
byId('toggle-search').onclick = () => {
  searchbox.hidden = !searchbox.hidden
  searchbox.parentElement!.classList.toggle('searching', !searchbox.hidden)
  byId('toggle-search').setAttribute('aria-expanded', String(!searchbox.hidden))
  if (searchbox.hidden) {
    search.value = ''
    renderList()
    sidebarScroll.scrollTop = searchTop
    byId('toggle-search').focus()
  } else {
    searchTop = sidebarScroll.scrollTop
    search.focus()
  }
}
const searchThreads = () => {
  renderList()
  sidebarScroll.scrollTop = search.value ? 0 : searchTop
}
search.oninput = searchThreads
byId('clear-search').onclick = () => {
  search.value = ''
  searchThreads()
  search.focus()
}
searchbox.onkeydown = event => {
  if (event.key !== 'Escape' || event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  byId(search.value ? 'clear-search' : 'toggle-search').click()
}
function insertText(before: string, after = '') {
  if (draft.readOnly) return
  const start = draft.selectionStart
  const end = draft.selectionEnd
  if (draft.value.length + before.length + after.length > draft.maxLength) return toast(t('消息已达到长度上限。'))
  closeMenus()
  draft.focus()
  draft.setRangeText(before + draft.value.slice(start, end) + after, start, end, 'end')
  draft.setSelectionRange(start + before.length, end + before.length)
  updateDraft()
}
byId('insert-code').onclick = () => {
  const prefix = draft.selectionStart && draft.value[draft.selectionStart - 1] !== '\n' ? '\n' : ''
  insertText(prefix + '```\n', '\n```\n')
}
byId('insert-path').onclick = () => insertText(current?.cwd || byId('project').value)
let jumpFrame: number | undefined
function stopJump() {
  cancelAnimationFrame(jumpFrame ?? 0)
  jumpFrame = undefined
}
byId('jump').onclick = () => {
  stopJump()
  if (windowEnd != null) {
    windowEnd = undefined
    renderMessages(false, true)
  }
  const start = timeline.scrollTop
  const started = performance.now()
  function step(now: number) {
    const progress = Math.min(1, Math.max(0, (now - started) / 240))
    const bottom = timeline.scrollHeight - timeline.clientHeight
    timeline.scrollTop = bottom - (bottom - start) * (1 - progress) ** 3
    if (progress < 1) jumpFrame = requestAnimationFrame(step)
    else {
      jumpFrame = undefined
      updateJump()
    }
  }
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) step(started + 240)
  else jumpFrame = requestAnimationFrame(step)
}
for (const event of ['pointerdown', 'wheel', 'keydown']) timeline.addEventListener(event, stopJump, { passive: true })
function savePosition() {
  clearTimeout(scrollTimer)
  if (!current || !drafts.current) return
  drafts.current.top = followTail ? undefined : readingAnchor() ?? timeline.scrollTop
  saveReadingPosition(current.id, drafts.current.top)
}
timeline.onscroll = () => {
  updateJump()
  if (!jumpFrame && timeline.scrollTop < 160 && !followTail) moveWindow(true)
  else if (timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 160) moveWindow(false)
  clearTimeout(scrollTimer)
  scrollTimer = setTimeout(savePosition, 250)
}
window.addEventListener('pagehide', savePosition)
function stickToTail() {
  if (followTail && !jumpFrame) timeline.scrollTop = timeline.scrollHeight
}
byId('messages').addEventListener('load', stickToTail, true)
byId('messages').addEventListener('click', event => {
  if ((event.target as Element).closest('.work-log')) followTail = false
})
new ResizeObserver(resizeDraft).observe(byId('chat'))
const timelineResize = new ResizeObserver(() => {
  // Keep the summary under the pointer while its execution history unfolds.
  if (!timeline.querySelector('.execution-detail[data-disclosing]')) stickToTail()
  updateJump()
})
timelineResize.observe(timeline)
timelineResize.observe(byId('messages'))
// Safari can finish panning the visual viewport after its last keyboard resize event.
let viewportTimer: ReturnType<typeof setTimeout> | undefined
function settleViewport() {
  if (!mobile.matches) return
  requestAnimationFrame(fitViewport)
  clearTimeout(viewportTimer)
  viewportTimer = setTimeout(fitViewport, 350)
}
document.addEventListener('focusin', settleViewport)
document.addEventListener('focusout', settleViewport)
window.visualViewport?.addEventListener('resize', fitViewport)
window.visualViewport?.addEventListener('scroll', fitViewport)
window.addEventListener('modex-appearance', () => {
  fitViewport()
  stickToTail()
})
window.addEventListener('resize', fitViewport)
fitViewport()
document.addEventListener('click', event => closeMenus((event.target as Element).closest('.popup')), true)
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return
  const popup = document.querySelector<HTMLDetailsElement>('.popup[open]')
  if (popup) {
    popup.open = false
    popup.querySelector('summary')!.focus()
  } else if (workspace.classList.contains('drawer')) {
    drawer(false)
    byId('back').focus()
  }
})

let syncTimer: ReturnType<typeof setTimeout> | undefined
function scheduleSync() {
  clearTimeout(syncTimer)
  syncTimer = setTimeout(() => {
    if (!document.hidden && !busy && !listing) void refresh()
    scheduleSync()
  }, readSyncInterval())
}
window.addEventListener(SYNC_INTERVAL_CHANGE, scheduleSync)
scheduleSync()
function restore() {
  if (document.hidden || workspace.hidden && !unreachableAttempts) return
  if (!socket) connect()
  else if (!busy && ready) byId('refresh').click()
}
document.addEventListener('visibilitychange', restore)
window.addEventListener('online', restore)
window.addEventListener('pageshow', event => { if (event.persisted) restore() })
connect()
