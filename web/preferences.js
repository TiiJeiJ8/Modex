import { t, countLabel, locale, chatTitle } from './i18n.js'
import { local } from './storage.js'
import { setupAppearance } from './appearance.js'
import { element } from './transcript.js'
import { formatSize } from './drafts.js'

const byId = id => document.getElementById(id)
const titles = { completed: '任务已完成', failed: '执行失败', waiting: '等待回答', approval: '等待审批' }
const icons = { completed: 'success', failed: 'failure', waiting: 'question', approval: 'question' }
const settings = byId('preferences')
const inbox = byId('inbox')
const taskToast = byId('task-toast')
const push = byId('push')
const banners = byId('banners')
const clear = byId('clear-cache')
const confirm = byId('confirm-clear')
const supportsPush = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
function setupGeneral() {
  const enter = byId('enter-mode')
  enter.value = local.get('enter') || 'auto'
  banners.checked = local.get('banners') !== 'off'
  enter.onchange = () => local.set('enter', enter.value)
  banners.onchange = () => local.set('banners', banners.checked ? 'on' : 'off')
}

export function enterSends() {
  const mode = byId('enter-mode').value
  return mode === 'send' || (mode === 'auto' && !matchMedia('(pointer: coarse)').matches)
}

export function preferences(request, jump, closeDrawer, toast) {
  let publicKey
  let subscribed = false
  let items = []
  let toastTimer
  let report
  let checkingStorage = false
  setupAppearance()
  setupGeneral()
  for (const button of document.querySelectorAll('[data-dismiss]')) {
    button.onclick = () => button.closest('dialog').close()
  }
  byId('host-name').textContent = location.host
  const categories = settings.querySelectorAll('[data-pane]')
  for (const button of categories) {
    button.onclick = () => {
      for (const tab of categories) {
        tab.setAttribute('aria-current', String(tab === button))
        byId(tab.dataset.pane).hidden = tab !== button
      }
      settings.querySelector('.settings-content').scrollTop = 0
      button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }
  byId('settings').onclick = () => {
    hideToast()
    closeDrawer()
    settings.showModal()
    describePush()
    loadNetwork()
    storage(false)
  }

  const address = byId('address')
  const saveAddress = byId('save-address')
  const addressInfo = byId('address-info')
  let network
  function describeNetwork(saved = false) {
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
      address.replaceChildren(...network.addresses.map(ip => {
        const label = ip === '0.0.0.0' ? t('所有网卡') : network.adapters?.[ip]
        return new Option(label ? label + ' · ' + ip : ip, ip)
      }))
      address.value = network.configured
      byId('active-address').textContent = network.urls.join('\n')
      byId('network-ca').hidden = !network.caFingerprint
      byId('ca-fingerprint').textContent = network.caFingerprint ? 'SHA-256  ' + network.caFingerprint : ''
      address.disabled = false
      describeNetwork(save)
    } catch (error) {
      toast(error.message)
      address.disabled = saveAddress.disabled = !network
    }
  }
  address.onchange = () => describeNetwork()
  saveAddress.onclick = () => loadNetwork(true)

  function describePush(error) {
    push.checked = subscribed
    push.disabled = !subscribed && (!supportsPush || !publicKey || Notification.permission === 'denied')
    let description = t('完成、失败或需要你处理时提醒。系统推送只显示任务状态。')
    if (!supportsPush) description = t('系统推送需要受信任的 HTTPS 和支持推送的浏览器。iPhone 请先添加到主屏幕。')
    else if (Notification.permission === 'denied') description = t('请在浏览器的站点设置中允许通知。')
    byId('push-info').textContent = description
    if (error) toast(error)
  }

  push.onchange = async () => {
    push.disabled = true
    try {
      if (!push.checked) {
        subscribed = await request('subscribe', { subscription: null })
        const registration = await navigator.serviceWorker?.getRegistration()
        const subscription = await registration?.pushManager.getSubscription()
        await subscription?.unsubscribe()
      } else {
        const permission = await Notification.requestPermission()
        if (permission !== 'granted') return describePush(t('通知权限未开启，仍可在铃铛中查看任务。'))
        await navigator.serviceWorker.register('/sw.js')
        const registration = await navigator.serviceWorker.ready
        const manager = registration.pushManager
        const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0))
        let subscription = await manager.getSubscription()
        const old = new Uint8Array(subscription?.options.applicationServerKey)
        if (subscription && (old.length !== key.length || !key.every((value, index) => old[index] === value))) {
          await subscription.unsubscribe()
          subscription = null
        }
        subscription ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
        subscribed = await request('subscribe', { subscription: subscription.toJSON() })
      }
      describePush()
    } catch {
      describePush(t('设置推送失败，请检查证书、通知权限和网络后重试。'))
    }
  }

  function describeCache(info) {
    const size = countLabel(info.count, ' 个文件 · ') + formatSize(info.bytes)
    if (info.verified === false) return size
    return size + (info.protected ? ' · ' + info.protected + t(' 个使用中') : '')
  }

  function renderCache(remove) {
    const result = byId('cache-result')
    byId('cache-info').textContent = describeCache(report)
    if (report.verified === false) {
      result.textContent = t('暂时无法核对附件占用，请在会话服务恢复后重试。')
      return
    }
    result.textContent = remove ? t('已清理 ') + countLabel(report.removed, ' 个文件。') + (report.protected ? t('正在使用的附件已保留。') : '') :
      t('附件保存在电脑上，清理后历史消息中的附件会失效。')
    if (report.failed) result.textContent += t('有 ') + countLabel(report.failed, ' 个文件暂时无法访问。')
  }

  async function storage(remove) {
    if (checkingStorage) return
    checkingStorage = true
    clear.disabled = true
    const result = byId('cache-result')
    const info = byId('cache-info')
    info.textContent = remove ? t('正在清理…') : t('正在统计…')
    result.textContent = t('附件保存在电脑上，清理后历史消息中的附件会失效。')
    try {
      report = await request(remove ? 'clearCache' : 'cacheInfo')
      renderCache(remove)
      clear.disabled = report.verified !== false && report.count <= report.protected
    } catch (error) {
      info.textContent = ''
      toast(error.message)
      clear.disabled = false
      report = undefined
      clear.textContent = t('重试')
      return
    } finally {
      checkingStorage = false
    }
    clear.textContent = report.verified === false ? t('重试') : t('清理')
  }
  clear.onclick = () => {
    if (!report || report.verified === false) return storage(false)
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
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close()
    inbox.open = false
    hideToast()
  }

  function open(threadId) {
    dismiss()
    jump(threadId)
  }

  function showToast(item) {
    const title = chatTitle(item)
    taskToast.replaceChildren(
      element('i', null, icons[item.kind]),
      element('strong', t(titles[item.kind])),
      element('span', title),
      element('i', null, 'right')
    )
    taskToast.setAttribute('aria-label', t(titles[item.kind]) + t('，打开会话 ') + title)
    taskToast.onclick = () => {
      local.set('modex.lastAlert', item.id)
      renderAlerts()
      open(item.threadId)
    }
    taskToast.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(hideToast, 4200)
  }

  function row(item) {
    const button = element('button')
    const detail = element('span', t(titles[item.kind]))
    detail.append(element('small', chatTitle(item)))
    const time = new Date(item.time).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    button.append(element('i', null, icons[item.kind]), detail, element('time', time))
    button.onclick = () => open(item.threadId)
    return button
  }

  function renderAlerts() {
    if (inbox.open && items.length) local.set('modex.lastAlert', items[0].id)
    const unread = items.length && items[0].id !== local.get('modex.lastAlert')
    byId('bell').querySelector('span').hidden = !unread
    const list = byId('alerts')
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
  function receive(packet) {
    if (packet.event === 'inbox') {
      publicKey = packet.publicKey
      subscribed = packet.subscribed
      items = packet.items
      describePush()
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
    dismiss()
    items = []
    subscribed = false
    publicKey = undefined
    local.set('modex.lastAlert')
    renderAlerts()
  }
  window.addEventListener('modex-language', () => {
    describePush()
    if (network) {
      const all = address.querySelector('option[value="0.0.0.0"]')
      if (all) all.text = t('所有网卡') + ' · 0.0.0.0'
      describeNetwork()
    }
    if (report && !checkingStorage) renderCache(report.removed != null)
    clear.textContent = checkingStorage || report && report.verified !== false ? t('清理') : t('重试')
    renderAlerts()
  })
  return { receive, reset }
}
