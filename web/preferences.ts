import type { HostRequest, HostResults, HostParams, HostEvents, Network, Notice } from './host.js'
import type { CopyButton } from './transcript.js'
import type { CacheReport } from './cache.js'
type Toast = (text: string, style?: string) => void
const errorMessage = (value: unknown) => value instanceof Error ? value.message : String(value)

import { t, countLabel, locale, chatTitle } from './i18n.js'
import { local } from './storage.js'
import { setupAppearance } from './appearance.js'
import { animateDetails, disclose } from './disclosure.js'
import { element } from './transcript.js'
import { formatSize } from './drafts.js'
import { loadCache, openCacheFolder, canClearCache } from './cache.js'
import {
  SYNC_INTERVAL_CHANGE, SYNC_INTERVAL_KEY, readSyncInterval, saveSyncInterval
} from './sync-interval.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const titles: Record<Notice['kind'], string> = { completed: '任务已完成', failed: '执行失败', waiting: '等待回答', approval: '等待审批' }
const icons: Record<Notice['kind'], string> = { completed: 'success', failed: 'failure', waiting: 'question', approval: 'question' }
const settings = byId<HTMLDialogElement>('preferences')
const inbox = byId<HTMLDetailsElement>('inbox')
const taskToast = byId('task-toast')
const push = byId<HTMLInputElement>('push')
const banners = byId<HTMLInputElement>('banners')
const clear = byId<HTMLButtonElement>('clear-cache')
const confirm = byId<HTMLDialogElement>('confirm-clear')
const pushEnabledKey = 'modex.push.enabled'
const pushFingerprintKey = 'modex.push.fingerprint'
type PushSupport = 'supported' | 'insecure' | 'ios-browser' | 'unsupported'

function pushEnvironment(): PushSupport {
  if (!window.isSecureContext) return 'insecure'
  const appleMobile = /iP(?:hone|ad|od)/i.test(navigator.userAgent) ||
    navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1
  const standalone = (navigator as Navigator & { readonly standalone?: boolean }).standalone === true ||
    matchMedia('(display-mode: standalone)').matches
  if (appleMobile && !standalone) return 'ios-browser'
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window) ||
      typeof ServiceWorkerRegistration === 'undefined' || !('showNotification' in ServiceWorkerRegistration.prototype)) {
    return 'unsupported'
  }
  return 'supported'
}

const pushSupport = pushEnvironment()
const supportsPush = pushSupport === 'supported'

function applicationKey(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const decoded = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4))
  const bytes = new Uint8Array(new ArrayBuffer(decoded.length))
  for (const [index, char] of [...decoded].entries()) bytes[index] = char.charCodeAt(0)
  return bytes
}

function sameApplicationKey(subscription: PushSubscription, key: Uint8Array) {
  const current = subscription.options.applicationServerKey
  if (!current || current.byteLength !== key.byteLength) return false
  const bytes = new Uint8Array(current)
  return bytes.every((value, index) => value === key[index])
}

async function subscriptionFingerprint(subscription: PushSubscription) {
  const bytes = new TextEncoder().encode(JSON.stringify(subscription.toJSON()))
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  }
  let hash = 2166136261
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619)
  return bytes.length.toString(36) + ':' + (hash >>> 0).toString(16)
}

function updateEnter() {
  byId('enter-hint').textContent = t(enterSends() ? '按 Enter 发送，Shift + Enter 换行。' : '按 Enter 换行，点击发送按钮发送消息。')
}

function setupGeneral() {
  const enter = byId<HTMLSelectElement>('enter-mode')
  enter.value = local.get('enter') || 'auto'
  const sync = byId<HTMLSelectElement>('sync-interval')
  sync.value = String(readSyncInterval())
  banners.checked = local.get('banners') !== 'off'
  updateEnter()
  matchMedia('(pointer: coarse)').addEventListener('change', updateEnter)
  enter.onchange = () => {
    local.set('enter', enter.value)
    updateEnter()
  }
  sync.onchange = () => {
    sync.value = String(saveSyncInterval(sync.value))
    window.dispatchEvent(new Event(SYNC_INTERVAL_CHANGE))
  }
  window.addEventListener('storage', event => {
    if (event.key !== SYNC_INTERVAL_KEY) return
    sync.value = String(readSyncInterval())
    window.dispatchEvent(new Event(SYNC_INTERVAL_CHANGE))
  })
  banners.onchange = () => local.set('banners', banners.checked ? 'on' : 'off')
}

export function enterSends() {
  const mode = byId<HTMLSelectElement>('enter-mode').value
  return mode === 'send' || (mode === 'auto' && !matchMedia('(pointer: coarse)').matches)
}

function setupAsk(request: HostRequest, copyButton: CopyButton) {
  const source = byId<HTMLSelectElement>('source')
  const service = byId<HTMLButtonElement>('ask-source')
  const refresh = byId<HTMLButtonElement>('ask-refresh')
  const toggle = byId<HTMLInputElement>('ask-enabled')
  const reset = byId<HTMLButtonElement>('ask-reset')
  const status = byId('ask-status')
  const disclosure = document.querySelector<HTMLButtonElement>('[aria-controls="ask-details"]')!
  const example = byId('ask-example').querySelector<HTMLElement>('.feature-meta')!
  let snapshot: (HostResults['askSettings'] & { source: string }) | undefined
  let busy = false
  let error = ''

  function render() {
    const ready = snapshot?.source === source.value
    service.querySelector('span')!.textContent = source.selectedOptions[0]?.text ?? t('等待服务')
    service.disabled = source.options.length < 2 || source.disabled
    refresh.disabled = busy
    refresh.setAttribute('aria-busy', String(busy))
    toggle.disabled = reset.disabled = busy || !ready || !snapshot?.version
    disclosure.disabled = !ready
    toggle.hidden = !ready
    const messages = []
    if (busy) messages.push(t('正在读取…'))
    if (error) messages.push(error)
    if (ready && snapshot) {
      const { configured, enabled, toolDisabled, version } = snapshot
      toggle.checked = configured ?? enabled
      byId('ask-state').textContent = configured === null
        ? t(enabled ? '跟随默认值（开）' : '跟随默认值（关）')
        : t(configured ? '用户配置（开）' : '用户配置（关）')
      byId('ask-value').textContent = configured === null ? 'features.default_mode_request_user_input'
        : '[features]\ndefault_mode_request_user_input = ' + configured
      reset.hidden = configured === null
      if (toolDisabled) messages.push(t('当前服务已关闭原生提问工具。'))
      else if (!version) messages.push(t('无法取得可写的用户配置版本，请重新读取。'))
      if (configured !== null && configured !== enabled) {
        messages.push(t(enabled ? '当前服务仍为开启状态。' : '当前服务仍为关闭状态。'))
      }
    } else {
      disclose([byId('ask-details')], false, false)
      disclosure.setAttribute('aria-expanded', 'false')
    }
    status.toggleAttribute('data-error', Boolean(error))
    status.toggleAttribute('data-warning', !busy && !error && messages.length > 0)
    status.textContent = messages.join(' ')
  }

  async function sync(value?: boolean | null): Promise<void> {
    if (busy) return
    const selected = source.value
    const write = value !== undefined
    if (write && (!snapshot?.version || snapshot.source !== selected)) return sync()
    busy = true
    error = ''
    if (snapshot?.source !== selected) snapshot = undefined
    render()
    if (write) {
      status.textContent = t('正在保存…')
      try {
        await request('saveAskSettings', { source: selected, version: snapshot!.version!, value: value! })
      } catch (failure) { error = errorMessage(failure) }
    }
    try {
      const result = await request('askSettings', { source: selected })
      snapshot = { source: selected, ...result }
    } catch (failure) {
      snapshot = undefined
      error = [error, errorMessage(failure)].filter(Boolean).join(' ')
    } finally {
      busy = false
      if (selected !== source.value && settings.open) sync()
      else render()
    }
  }

  function translate() {
    example.querySelector('button')?.remove()
    example.append(copyButton(byId('ask-prompt').textContent, t('复制测试提示词')))
    render()
  }
  translate()
  window.addEventListener('modex-language', translate)
  source.addEventListener('change', () => {
    snapshot = undefined
    if (!byId('advanced').hidden) sync()
  })
  new MutationObserver(() => {
    if (settings.open && !byId('advanced').hidden && source.value !== snapshot?.source) sync()
    else render()
  }).observe(source, { childList: true })
  service.onclick = () => {
    settings.querySelector<HTMLButtonElement>('[data-pane="general"]')!.click()
    source.focus()
  }
  refresh.onclick = () => sync()
  toggle.onchange = () => sync(toggle.checked)
  reset.onclick = () => sync(null)
  return sync
}

function setupHooks(request: HostRequest) {
  const panel = byId('hook-settings')
  const check = byId<HTMLButtonElement>('hook-check')
  const change = byId<HTMLButtonElement>('hook-change')
  const repair = byId<HTMLButtonElement>('hook-repair')
  const dialog = byId<HTMLDialogElement>('confirm-hook')
  const apply = byId<HTMLButtonElement>('hook-apply')
  let snapshot: HostResults['hookSettings'] | undefined
  let busy = false
  let error = ''

  function render() {
    check.disabled = busy
    change.disabled = busy || !snapshot
    change.textContent = t(snapshot?.installed ? '移除集成' : '启用同步')
    repair.hidden = !snapshot?.repair
    repair.disabled = busy
    let status = t('未启用')
    if (snapshot?.repair) status = t('配置不完整或程序位置已变化，请修复。')
    else if (snapshot?.installed) {
      if (snapshot.trust === 'pending') status = t('请在 Codex 中检查并信任 Modex Hooks，然后重新检测。')
      else if (snapshot.trust === 'trusted') status = t('Codex 已信任 Modex Hooks。')
      else status = t('已配置，暂时无法确认信任状态。请重启 Codex 后重新检测。')
    }
    byId('hook-status').textContent = busy ? t('正在处理…') : error || status
    byId('hook-last-row').hidden = !snapshot?.last
    if (snapshot?.last) byId('hook-last').textContent = new Date(snapshot.last).toLocaleString(locale)
  }

  async function sync(operation: HostParams['hookSettings']['operation'] = 'status') {
    if (panel.hidden || busy) return
    busy = true
    error = ''
    render()
    try {
      snapshot = await request('hookSettings', { operation })
    } catch (failure) {
      snapshot = undefined
      error = errorMessage(failure)
    } finally {
      busy = false
      render()
    }
  }

  function confirmChange(operation: 'enable' | 'remove' | 'repair') {
    const remove = operation === 'remove'
    byId('hook-title').textContent = t(remove ? '移除 Codex 集成？' : '配置 Codex 活动同步？')
    byId('hook-description').textContent = t(remove
      ? '从本机 hooks.json 中移除 Modex 的命令，保留其他 Hooks。'
      : 'Modex 将在本机 hooks.json 中注册当前程序。同步通知只保存会话和轮次标识、事件类型及时间。请在 Codex 中确认信任。')
    apply.textContent = operation === 'repair' ? t('修复') : change.textContent
    apply.onclick = () => {
      dialog.close()
      sync(operation)
    }
    dialog.showModal()
  }
  check.onclick = () => sync()
  change.onclick = () => { if (snapshot) confirmChange(snapshot.installed ? 'remove' : 'enable') }
  repair.onclick = () => confirmChange('repair')
  window.addEventListener('modex-language', render)
  return { sync, available(enabled: boolean) {
    if (panel.hidden === !enabled) return
    panel.hidden = !enabled
    if (!enabled) dialog.close()
    if (settings.open && !byId('advanced').hidden) sync()
  } }
}

export function preferences(request: HostRequest, jump: (id: string) => void, closeDrawer: () => void, toast: Toast, copyButton: CopyButton) {
  let publicKey: string | undefined
  let subscribed = false
  let items: Notice[] = []
  let toastTimer: ReturnType<typeof setTimeout> | undefined
  let report: CacheReport | undefined
  let checkingStorage = false
  let cacheRetry: ReturnType<typeof setTimeout> | undefined
  setupAppearance()
  setupGeneral()
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-dismiss]')) {
    button.onclick = () => button.closest('dialog')!.close()
  }
  byId('host-name').textContent = location.hostname
  byId('host-origin').textContent = location.origin
  const syncAsk = setupAsk(request, copyButton)
  const hooks = setupHooks(request)
  function syncAdvanced() {
    syncAsk()
    hooks.sync()
  }
  const menu = byId('settings-menu')
  const categories = settings.querySelectorAll<HTMLButtonElement>('[data-pane]')
  const closeMenu = () => menu.setAttribute('aria-expanded', 'false')
  menu.onclick = () => menu.setAttribute('aria-expanded', String(menu.getAttribute('aria-expanded') !== 'true'))
  settings.querySelector<HTMLElement>('.settings-content')!.addEventListener('pointerdown', closeMenu)
  for (const details of settings.querySelectorAll('details')) animateDetails(details)
  for (const button of settings.querySelectorAll<HTMLButtonElement>('.disclosure:not(#update-toggle)')) {
    button.onclick = () => {
      const panel = byId(button.getAttribute('aria-controls')!)
      const open = button.getAttribute('aria-expanded') !== 'true'
      button.setAttribute('aria-expanded', String(open))
      disclose([panel], open)
    }
  }
  for (const button of categories) {
    button.onclick = () => {
      for (const tab of categories) {
        tab.setAttribute('aria-current', String(tab === button))
        byId(tab.dataset.pane!).hidden = tab !== button
      }
      closeMenu()
      settings.querySelector<HTMLElement>('.settings-content')!.scrollTop = 0
      if (button.dataset.pane === 'advanced') syncAdvanced()
      if (menu.offsetWidth) menu.focus()
      else button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }
  byId('settings').onclick = () => {
    hideToast()
    closeDrawer()
    closeMenu()
    settings.showModal()
    if (!byId('advanced').hidden) syncAdvanced()
    describePush()
    reconcilePush()
    loadNetwork()
    storage(false)
  }

  const address = byId<HTMLSelectElement>('address')
  const saveAddress = byId<HTMLButtonElement>('save-address')
  const addressInfo = byId('address-info')
  let network: Network | undefined
  function showAddresses() {
    const current = network
    if (!current) return
    const rows = current.urls.map(url => {
      const { hostname } = new URL(url)
      const fixed = hostname.endsWith('.local')
      const local = hostname.startsWith('127.') || hostname === 'localhost' || hostname === '[::1]'
      const adapter = fixed ? t('固定地址') : local ? t('仅限本机') : current.adapters?.[hostname] || t('局域网')
      const label = element('span')
      const icon = local ? 'laptop' : /wi-?fi|wlan|无线/i.test(adapter) ? 'wifi' : 'network'
      label.title = adapter
      label.append(element('i', null, icon), element('b', adapter, 'adapter-name'))
      const row = element('div', null, 'address-row')
      row.append(label, element('code', url), copyButton(url, t('复制地址') + ' · ' + adapter))
      return row
    })
    byId('active-address').replaceChildren(...rows)
    const code = byId('ca-fingerprint')
    code.nextElementSibling?.remove()
    byId('network-ca').hidden = !current.caFingerprint
    code.replaceChildren()
    if (current.caFingerprint) {
      for (const group of current.caFingerprint.match(/(?:[0-9a-f]{2}:?){1,8}/gi) ?? [current.caFingerprint]) {
        code.append(element('bdi', group))
      }
      code.after(copyButton(current.caFingerprint, t('复制证书指纹')))
    }
  }
  function describeNetwork(saved = false) {
    if (!network) return
    address.title = address.selectedOptions[0]?.text ?? ''
    const info = []
    if (saved) info.push(t('已保存。'))
    if (network.requested !== network.address) info.push(t('系统无法绑定 ') + network.requested + t('，已使用 ') + network.address + t('。'))
    if (address.value.startsWith('127.')) info.push(t('回环地址仅供本机访问。手机连接请选择局域网地址。'))
    if (address.value === '0.0.0.0') info.push(t('监听所有 IPv4 网卡，手机请使用电脑的局域网地址。'))
    if (network.override) info.push(t('重启时移除 --lan 参数以使用保存的地址。'))
    addressInfo.textContent = info.join('')
    saveAddress.disabled = network.configured === address.value
  }
  async function loadNetwork(save = false) {
    saveAddress.disabled = address.disabled = true
    try {
      network = save ? await request('saveNetwork', { address: address.value }) : await request('network')
      const current = network
      address.replaceChildren(...current.addresses.map(ip => {
        const label = ip === '0.0.0.0' ? t('所有网卡') : ip.startsWith('127.') ? t('仅限本机') : current.adapters?.[ip]
        return new Option(label ? label + ' · ' + ip : ip, ip)
      }))
      address.value = network.configured ?? ''
      byId('host-name').textContent = network.computer || location.hostname
      showAddresses()
      address.disabled = false
      describeNetwork(save)
    } catch (error) {
      toast(errorMessage(error))
      address.disabled = saveAddress.disabled = !network
    }
  }
  address.onchange = () => describeNetwork()
  saveAddress.onclick = () => loadNetwork(true)

  function showNotice() {
    const type = byId<HTMLSelectElement>('notification-type')
    const banner = byId('banner-sample')
    const system = byId('push-sample')
    banner.querySelector('i')!.className = icons[type.value as Notice['kind']]
    banner.querySelector('strong')!.textContent = system.querySelector('p')!.textContent = type.selectedOptions[0]!.text
    banner.hidden = !banners.checked
    system.hidden = !push.checked
    byId('no-notices').hidden = !(banner.hidden && system.hidden)
  }
  byId<HTMLSelectElement>('notification-type').onchange = showNotice
  banners.addEventListener('change', showNotice)

  function describePush(error?: string) {
    const permission = supportsPush ? Notification.permission : 'denied'
    const active = subscribed && supportsPush && permission === 'granted'
    push.checked = active
    push.disabled = !active && (!supportsPush || !publicKey || permission === 'denied')
    showNotice()
    let description = ''
    if (pushSupport === 'ios-browser') {
      description = t('iPhone / iPad 只有从主屏幕图标打开 Modex 时才能使用系统推送。请在 Safari 中添加到主屏幕，然后从图标打开并重新开启。')
    } else if (!supportsPush) {
      description = t('系统推送需要受信任的 HTTPS 和支持推送的浏览器。iPhone 请先添加到主屏幕。')
    } else if (permission === 'denied') {
      description = t('请在设备或浏览器的通知设置中允许 Modex 通知。')
    }
    byId('push-info').textContent = description
    if (error) toast(error)
  }

  let pushQueue: Promise<void> = Promise.resolve()
  function queuePush(operation: () => Promise<void>) {
    const next = pushQueue.then(operation, operation)
    pushQueue = next.catch(() => {})
    return next
  }

  async function pushRegistration() {
    if (!('serviceWorker' in navigator)) throw new Error('serviceWorker unavailable')
    await navigator.serviceWorker.register('/sw.js')
    return navigator.serviceWorker.ready
  }

  async function ensureBrowserSubscription(manager: PushManager, key: Uint8Array<ArrayBuffer>) {
    let subscription = await manager.getSubscription()
    if (subscription && !sameApplicationKey(subscription, key)) {
      await subscription.unsubscribe()
      subscription = null
    }
    return subscription ?? manager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  }

  function reconcilePush() {
    if (!supportsPush || !publicKey) return
    void queuePush(async () => {
      if (!supportsPush || !publicKey) return
      const registration = await pushRegistration()
      const manager = registration.pushManager
      let subscription = await manager.getSubscription()
      const preference = local.get(pushEnabledKey)
      if (preference === 'off') {
        if (subscription) await subscription.unsubscribe()
        if (subscribed) subscribed = await request('subscribe', { subscription: null })
        local.set(pushFingerprintKey)
        describePush()
        return
      }
      if (!subscription && preference !== 'on' && !subscribed) return
      if (!subscription && Notification.permission !== 'granted') {
        if (subscribed) subscribed = await request('subscribe', { subscription: null })
        local.set(pushEnabledKey, 'off')
        local.set(pushFingerprintKey)
        describePush()
        return
      }
      subscription = await ensureBrowserSubscription(manager, applicationKey(publicKey))
      const fingerprint = await subscriptionFingerprint(subscription)
      if (!subscribed || local.get(pushFingerprintKey) !== fingerprint) {
        subscribed = await request('subscribe', { subscription: subscription.toJSON() })
      }
      local.set(pushEnabledKey, 'on')
      local.set(pushFingerprintKey, fingerprint)
      describePush()
    }).catch(() => {})
  }

  push.onchange = () => {
    const enabling = push.checked
    push.disabled = true
    void queuePush(async () => {
      let error: string | undefined
      try {
        if (!enabling) {
          local.set(pushEnabledKey, 'off')
          local.set(pushFingerprintKey)
          const registration = await navigator.serviceWorker?.getRegistration()
          const subscription = await registration?.pushManager.getSubscription()
          if (subscription) await subscription.unsubscribe()
          subscribed = await request('subscribe', { subscription: null })
        } else {
          const permission = await Notification.requestPermission()
          if (permission !== 'granted') {
            local.set(pushEnabledKey, 'off')
            local.set(pushFingerprintKey)
            error = t('通知权限未开启，仍可在铃铛中查看任务。')
            return
          }
          if (!publicKey) throw new Error('missing push key')
          const registration = await pushRegistration()
          const subscription = await ensureBrowserSubscription(registration.pushManager, applicationKey(publicKey))
          subscribed = await request('subscribe', { subscription: subscription.toJSON() })
          local.set(pushEnabledKey, 'on')
          local.set(pushFingerprintKey, await subscriptionFingerprint(subscription))
        }
      } catch {
        error = t('设置推送失败，请检查证书、通知权限和网络后重试。')
      } finally {
        describePush(error)
      }
    }).catch(() => {})
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) reconcilePush()
  })

  function describeCache(info: CacheReport) {
    const size = countLabel(info.count, ' 个文件 · ') + formatSize(info.bytes)
    if (info.verified === false) return size
    return size + (info.protected ? ' · ' + info.protected + t(' 个使用中') : '')
  }

  function displayUsage(label: string, size = '', free?: number, used?: number, unknown = 0) {
    const info = byId('cache-info')
    info.querySelector('strong')!.textContent = label
    info.querySelector('span')!.textContent = size
    const bar = byId('storage-bar')
    const busyBar = bar.lastElementChild as HTMLElement
    const freeBar = bar.firstElementChild as HTMLElement
    const total = free == null || used == null ? 0 : free + used + unknown
    busyBar.style.width = (total ? (used ?? 0) / total * 100 : 0) + '%'
    byId('cache-unknown').parentElement!.hidden = !unknown
    byId('cache-unknown').textContent = countLabel(unknown, ' 个文件')
    freeBar.style.width = (total ? (free ?? 0) / total * 100 : 0) + '%'
    byId('cache-free').textContent = free == null ? '—' : countLabel(free, ' 个文件')
    byId('cache-busy').textContent = used == null ? '—' : countLabel(used, ' 个文件')
  }

  const limit = byId<HTMLInputElement>('cache-limit')
  limit.onchange = async () => {
    const value = Math.min(1024, Math.max(1, Math.round(limit.valueAsNumber || report?.limitMB || 1024)))
    limit.value = String(value)
    await storage(false, value)
  }

  const retained = byId<HTMLDetailsElement>('cache-retained')
  const files = byId('cache-files')
  function renderRetained(entries: NonNullable<CacheReport['retained']> = []) {
    retained.hidden = !entries.length
    if (!entries.length) retained.open = false
    retained.querySelector('small')!.textContent = countLabel(entries.length, ' 个文件')
    const reasons = { protected: '使用中', unknown: '待核对', failed: '无法访问或清理' }
    const rows = entries.map(file => {
      const row = element('li')
      const info = element('div')
      const name = file.name || file.id
      const label = element('bdi', name)
      const status = [t(reasons[file.reason])]
      if (file.bytes != null) status.push(formatSize(file.bytes))
      info.append(label, element('small', status.join(' · ')))
      const open = element('button', t('在电脑上打开'), 'pref-action')
      open.setAttribute('aria-label', open.textContent + ' · ' + name)
      open.onclick = async () => {
        open.disabled = true
        try {
          await openCacheFolder(request, file.id)
          toast(t('已在电脑上打开缓存文件夹。'), 'success')
        } catch (error) {
          toast(t(errorMessage(error)))
        } finally {
          open.disabled = false
        }
      }
      row.append(info, open)
      return row
    })
    files.replaceChildren(...rows)
  }

  function renderCache(remove: boolean) {
    if (!report) return
    renderRetained(report.retained)
    const result = byId('cache-result')
    limit.value = String(report.limitMB ?? 1024)
    const { count, bytes, protected: used = 0 } = report
    const unknown = report.unknown ?? 0
    if (report.verified === false && report.unknown == null && count) {
      displayUsage(countLabel(count, ' 个文件'), formatSize(bytes))
      result.textContent = t('暂时无法核对附件占用，请在会话服务恢复后重试。')
      return
    }
    displayUsage(count ? countLabel(count, ' 个文件') : t('暂无附件'), formatSize(bytes), count - used - unknown, used, unknown)
    result.textContent = remove ? t('已清理 ') + countLabel(report.removed, ' 个文件。') + (used ? t('正在使用的附件已保留。') : '') : ''
    if (unknown) {
      const reasons = { source: '部分会话服务不可用。', read: '部分会话读取失败。',
        missing: '部分会话缺少运行记录。', changed: '会话状态正在更新。' }
      const reason = report.reason ? reasons[report.reason] : undefined
      result.textContent += t(reason || '附件核对超时或中断。') + countLabel(unknown, ' 个文件占用待确认，已保留。') + t('Modex 会自动核对，也可点击刷新重试。')
    }
    if (report.failed) result.textContent += t('有 ') + countLabel(report.failed, ' 个文件暂时无法访问。')
  }

  async function storage(remove: boolean, limitMB?: number, retry = true) {
    if (checkingStorage) return
    clearTimeout(cacheRetry)
    limit.disabled = true
    checkingStorage = true
    clear.disabled = true
    const result = byId('cache-result')
    byId<HTMLButtonElement>('cache-refresh').disabled = true
    displayUsage(remove ? t('正在清理…') : t('正在统计…'))
    result.textContent = ''
    try {
      report = await loadCache(request, remove, limitMB)
      renderCache(remove)
      if (retry && report.unknown) {
        cacheRetry = setTimeout(() => {
          if (settings.open && !byId('storage').hidden && !confirm.open) storage(false, undefined, false)
        }, 5000)
      }
      clear.disabled = !canClearCache(report)
    } catch (error) {
      displayUsage('—')
      renderRetained()
      toast(t(errorMessage(error)))
      report = undefined
    } finally {
      byId<HTMLButtonElement>('cache-refresh').disabled = false
      limit.disabled = false
      checkingStorage = false
    }
  }
  byId<HTMLButtonElement>('cache-refresh').onclick = () => storage(false)
  clear.onclick = () => {
    if (clear.disabled || !report) return
    byId('clear-description').textContent = describeCache(report) + t('。将清理连接到当前服务的设备上传的空闲附件，草稿和历史消息中的对应附件会失效。使用中的附件和手机原件会保留。')
    confirm.showModal()
  }
  byId('confirm-delete').onclick = () => {
    confirm.close()
    storage(true)
  }

  function hideToast() {
    clearTimeout(toastTimer)
    taskToast.hidden = true
    taskToast.replaceChildren()
    taskToast.removeAttribute('aria-label')
    taskToast.onclick = null
  }

  function dismiss() {
    for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close()
    inbox.open = false
    hideToast()
  }

  function open(threadId: string) {
    dismiss()
    jump(threadId)
  }

  const readKey = 'modex.readAlerts'
  function readAlerts() {
    try {
      const saved = JSON.parse(local.get(readKey) ?? 'null') as unknown
      if (Array.isArray(saved)) return new Set(saved.filter((id: unknown): id is string => typeof id === 'string'))
    } catch {}
    const last = local.get('modex.lastAlert')
    const index = items.findIndex(item => item.id === last)
    return new Set(index < 0 ? [] : items.slice(index).map(item => item.id))
  }
  let read = new Set<string>()
  function markRead(entries: readonly Notice[]) {
    for (const item of entries) read.add(item.id)
    const ids = items.filter(item => read.has(item.id)).map(item => item.id)
    if (local.set(readKey, JSON.stringify(ids))) local.set('modex.lastAlert')
    renderAlerts()
  }
  function openAlert(item: Notice) {
    markRead([item])
    open(item.threadId)
  }
  byId<HTMLButtonElement>('mark-all-read').onclick = () => markRead(items)
  window.addEventListener('storage', event => {
    if (event.key !== readKey) return
    read = readAlerts()
    renderAlerts()
  })

  function showToast(item: Notice) {
    const title = chatTitle(item)
    taskToast.replaceChildren(
      element('i', null, icons[item.kind]),
      element('strong', t(titles[item.kind])),
      element('span', title),
      element('i', null, 'right')
    )
    taskToast.setAttribute('aria-label', t(titles[item.kind]) + t('，打开会话 ') + title)
    taskToast.onclick = () => openAlert(item)
    taskToast.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(hideToast, 4200)
  }

  function row(item: Notice) {
    const button = element('button')
    const detail = element('span', t(titles[item.kind]))
    detail.append(element('small', chatTitle(item)))
    const time = new Date(item.time).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    button.append(element('i', null, icons[item.kind]), detail, element('time', time))
    button.classList.toggle('read', read.has(item.id))
    button.onclick = () => openAlert(item)
    return button
  }

  function renderAlerts() {
    const unread = items.some(item => !read.has(item.id))
    byId('bell').querySelector('span')!.hidden = !unread
    byId<HTMLButtonElement>('mark-all-read').disabled = !unread
    const list = byId('alert-list')
    list.replaceChildren(...items.map(row))
    if (!items.length) list.append(element('p', t('暂无任务通知')))
  }
  inbox.ontoggle = () => {
    if (!inbox.open) return
    hideToast()
    renderAlerts()
  }
  navigator.serviceWorker?.addEventListener('message', event => {
    if (event.data?.threadId) open(event.data.threadId)
  })
  function receive(packet: HostEvents['inbox'] | HostEvents['alert']) {
    if (packet.event === 'inbox') {
      publicKey = packet.publicKey
      subscribed = packet.subscribed
      items = packet.items
      read = readAlerts()
      describePush()
      reconcilePush()
    } else {
      items = [packet.item, ...items].slice(0, 30)
      if (banners.checked && !document.hidden && !inbox.open && !document.querySelector('dialog[open]')) {
        showToast(packet.item)
      }
    }
    if (settings.open && !confirm.open && (packet.event === 'inbox' || report?.protected || report?.verified === false)) storage(false)
    renderAlerts()
  }
  function reset() {
    hooks.available(false)
    report = undefined
    renderRetained()
    dismiss()
    items = []
    subscribed = false
    publicKey = undefined
    local.set(pushEnabledKey)
    local.set(pushFingerprintKey)
    if (supportsPush) {
      void queuePush(async () => {
        const registration = await navigator.serviceWorker?.getRegistration()
        const subscription = await registration?.pushManager.getSubscription()
        if (subscription) await subscription.unsubscribe()
      }).catch(() => {})
    }
    read.clear()
    local.set(readKey)
    local.set('modex.lastAlert')
    renderAlerts()
  }
  window.addEventListener('modex-language', () => {
    updateEnter()
    describePush()
    if (network) {
      const all = address.querySelector<HTMLOptionElement>('option[value="0.0.0.0"]')
      if (all) all.text = t('所有网卡') + ' · 0.0.0.0'
      for (const option of address.options) {
        if (option.value.startsWith('127.')) option.text = t('仅限本机') + ' · ' + option.value
      }
      showAddresses()
      describeNetwork()
    }
    if (report && !checkingStorage) renderCache(report.removed > 0)
    renderAlerts()
  })
  return { receive, reset, hookSettings: hooks.available }
}
