import type { HostRequest, HostEvents } from './host.js'
import type { QRFactory } from './types/qr.js'
type Toast = (text: string, style?: string) => void

import { t, locale } from './i18n.js'
import { copyText } from './compat.js'
import { session } from './storage.js'
import { element } from './transcript.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

if (window.ipc) {
  const root = document.documentElement
  root.classList.add('native')
  const controls = byId('window-controls')
  controls.hidden = false
  for (const action of ['minimize', 'maximize']) byId(action).onclick = () => window.ipc?.postMessage(action)
  const mode = byId<HTMLSelectElement>('close-mode')
  const dialog = byId<HTMLDialogElement>('close-choice')
  const remember = byId<HTMLInputElement>('remember-close')
  byId('close-setting').hidden = false
  // The WebView initialization script holds the value from process startup.
  const preference = session.get('modex.closeMode') ?? window.modexCloseMode
  if (preference && ['tray', 'exit'].includes(preference)) mode.value = preference
  const updateMode = () => {
    window.ipc?.postMessage('mode:' + mode.value)
    session.set('modex.closeMode', mode.value)
  }
  mode.onchange = updateMode
  window.modexClose = () => {
    if (mode.value !== 'ask') return window.ipc?.postMessage(mode.value)
    if (dialog.open) return
    remember.checked = false
    dialog.showModal()
    dialog.querySelector<HTMLButtonElement>('[value=tray]')!.focus()
  }
  byId('close').onclick = window.modexClose
  for (const button of dialog.querySelectorAll('button')) {
    button.onclick = () => {
      dialog.close()
      if (button.value === 'cancel') return
      if (remember.checked) {
        mode.value = button.value
        updateMode()
      }
      window.ipc?.postMessage(button.value)
    }
  }
  function updateMaximize() {
    const maximized = root.classList.contains('maximized')
    const maximize = byId('maximize')
    maximize.title = maximized ? t('还原') : t('最大化')
    maximize.setAttribute('aria-label', maximize.title)
  }
  window.addEventListener('modex-language', updateMaximize)
  window.addEventListener('modex-maximized', event => {
    root.classList.toggle('maximized', event.detail)
    updateMaximize()
  })
  // A modal dialog makes window controls outside its top layer inert.
  const settings = byId<HTMLDialogElement>('preferences')
  new MutationObserver(() => {
    const container = settings.open ? settings : document.body
    container.append(controls)
  }).observe(settings, { attributes: true, attributeFilter: ['open'] })
}

function drawCode(qr: QRFactory, canvas: HTMLCanvasElement, url: string) {
  const code = qr(0, 'M')
  code.addData(url)
  code.make()
  const size = code.getModuleCount()
  const pixel = 6
  canvas.width = canvas.height = (size + 8) * pixel
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#121520'
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      if (code.isDark(row, column)) ctx.fillRect((column + 4) * pixel, (row + 4) * pixel, pixel, pixel)
    }
  }
}

export function sharing(request: HostRequest, toast: Toast, close: (animate?: boolean) => void) {
  const panel = byId('sharing')
  const adapter = byId<HTMLSelectElement>('host-adapter')
  const canvas = byId<HTMLCanvasElement>('share-qr')
  const dialog = byId<HTMLDialogElement>('host-dialog')
  const confirm = byId<HTMLButtonElement>('confirm-revoke')
  const code = byId('host-code')
  const copyCode = byId<HTMLButtonElement>('copy-code')
  const refreshQr = byId<HTMLButtonElement>('refresh-qr')
  const computer = byId('this-computer')
  const guests = byId('paired-devices')
  let revokeId: string | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let host: HostEvents['host'] | undefined
  let drawing = 0
  let adapters: string | undefined

  function tick() {
    if (!host) return
    const seconds = Math.ceil(((host.until ?? 0) - Date.now()) / 1000)
    copyCode.disabled = seconds <= 0 || !host.code
    if (seconds > 0) {
      byId('code-expiry').textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + t(' 后失效 · 限用一次')
    } else {
      clearInterval(timer)
      code.textContent = '•••• ••••'
      drawing++
      canvas.hidden = true
      refreshQr.hidden = false
      byId('code-expiry').textContent = t('请刷新配对码以连接新设备')
    }
  }

  async function drawQr() {
    const version = ++drawing
    const url = adapter.value
    const display = byId('host-url')
    const address = url ? new URL(url) : undefined
    const suffix = address?.port ? ':' + address.port : ''
    display.textContent = address && address.hostname === host?.discoveryHostname
      ? address.hostname.slice(0, 14) + '….local' + suffix
      : url
    display.title = url
    display.setAttribute('aria-label', url)
    byId('pair-qr').hidden = !url
    panel.querySelector<HTMLElement>('.host-url')!.hidden = !url
    byId('no-lan').hidden = Boolean(url)
    canvas.hidden = true
    refreshQr.hidden = false
    if (!url || !host?.ticket || (host.until ?? 0) <= Date.now()) return
    try {
      const { default: qr } = await import('/vendor/qr.js')
      if (version !== drawing || (host?.until ?? 0) <= Date.now()) return
      drawCode(qr, canvas, url + '/#pair=' + host.ticket)
      canvas.hidden = false
      refreshQr.hidden = true
    } catch {
      if (version === drawing) toast(t('二维码生成失败，请重试。'))
    }
  }

  adapter.onchange = drawQr

  function showDevices(data: HostEvents['host']) {
    byId('computer-devices').hidden = false
    byId('guest-device').hidden = true
    computer.querySelector('strong')!.textContent = data.computer ?? ''
    computer.querySelector('p')!.textContent = data.localUrl ?? ''
    byId('device-count').textContent = String((data.guests ?? []).length)
    guests.replaceChildren()
    if (!(data.guests ?? []).length) {
      guests.append(element('p', t('暂无已配对的设备'), 'empty'))
      return
    }
    for (const guest of (data.guests ?? [])) {
      const row = element('div', null, 'pref-item device-row')
      const label = element('div')
      label.append(element('strong', guest.name), element('p', t('授权至 ') + new Date(guest.expires).toLocaleString(locale)))
      const remove = element('button', t('断开配对'), 'pref-action')
      remove.onclick = () => explain(t('断开配对'), t('断开 ') + guest.name + t(' 后，再次连接需要重新配对。'), true, guest.id)
      row.append(element('i', null, 'smartphone'), label, remove)
      guests.append(row)
    }
  }

  function update(data: HostEvents['host']) {
    const changed = host?.ticket !== data.ticket || host?.until !== data.until
    host = data
    showDevices(data)
    panel.hidden = byId('board-enter').hidden = false
    const urls = data.urls.filter(url => !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))
    const previous = adapter.value
    const choices = JSON.stringify([urls, data.adapters])
    if (choices !== adapters) {
      adapters = choices
      adapter.replaceChildren(...urls.map(url => {
        const name = new URL(url).hostname
        if (name === data.discoveryHostname) return new Option(t('自动发现') + ' · ' + name.slice(6, 14), url)
        const card = data.adapters?.[name]
        return new Option(card ? card + ' · ' + name : name, url)
      }))
      if (urls.includes(previous)) adapter.value = previous
    }
    adapter.hidden = urls.length < 2
    if (changed || adapter.value !== previous || !previous) drawQr()
    byId('host-status').textContent = urls.length ? t('共享中') : t('仅本机')
    byId('host-status').classList.toggle('online', Boolean(urls.length))
    byId('host-devices').textContent = t('已配对 ') + data.devices + t(' 台设备')
    byId<HTMLButtonElement>('host-revoke').disabled = !data.devices
    byId('host-cert').hidden = !data.fingerprint
    code.textContent = data.code.slice(0, 4) + ' ' + data.code.slice(4)
    clearInterval(timer)
    timer = setInterval(tick, 1000)
    tick()
    if (data.message) toast(t(data.message))
  }

  function reset() {
    clearInterval(timer)
    host = undefined
    drawing++
    adapters = undefined
    adapter.replaceChildren()
    byId('pair-qr').hidden = true
    byId('host-url').textContent = ''
    byId('computer-devices').hidden = canvas.hidden = true
    guests.replaceChildren()
    computer.querySelector('strong')!.textContent = ''
    computer.querySelector('p')!.textContent = ''
    canvas.width = 0
    panel.hidden = byId('board-enter').hidden = true
    byId('guest-device').hidden = false
    copyCode.disabled = true
    code.textContent = ''
    dialog.close()
  }

  function explain(title: string, description: string, revoke = false, deviceId?: string) {
    revokeId = deviceId
    byId('host-dialog-title').textContent = title
    dialog.querySelector('p')!.textContent = description
    confirm.hidden = !revoke
    byId('host-certificate-downloads').hidden = true
    dialog.showModal()
  }
  byId('host-cert').onclick = () => {
    if (!host) return
    const help = [
      t('本机浏览器可直接打开 ') + host.localUrl + t(' 并输入配对码。'),
      t('手机和电脑请连接同一局域网。优先选择「自动发现」，换网后可沿用原地址。若无法打开，请选择 Wi-Fi 或以太网的 IP 地址。'),
      host.caFingerprint
        ? t('首次连接 iPhone 前，可下载描述文件并传到手机安装。然后在「通用 → 关于本机 → 证书信任设置」开启 Modex Local CA 的完全信任，再扫码配对。已配对设备也可在「设置 → 网络」下载安装。\n\n根 CA 指纹（SHA-256）\n') + host.caFingerprint
        : t('当前使用外部指定的 HTTPS 证书。请使用证书覆盖的地址，并确认手机信任签发机构。'),
      t('当前服务器证书指纹（SHA-256）\n') + host.fingerprint
    ]
    explain(t('连接与证书'), help.join('\n\n'))
    byId('host-certificate-downloads').hidden = !host.caFingerprint
  }
  byId<HTMLButtonElement>('host-revoke').onclick = () => explain(t('撤销设备授权'), t('所有已配对的设备将断开连接，再次连接需要重新配对。'), true)
  confirm.onclick = async () => {
    try {
      if (revokeId) await request('revokeDevice', { deviceId: revokeId })
      else await request('revokeGuests')
      dialog.close()
    } catch (error) { toast(error instanceof Error ? error.message : String(error)) }
  }
  copyCode.onclick = async () => {
    if (!host?.code || Date.now() >= (host.until ?? 0)) return tick()
    try {
      await copyText(host.code)
      toast(t('已复制配对码'), 'success')
    } catch { toast(t('复制失败，请检查剪贴板权限。')) }
  }
  byId('copy-url').onclick = async () => {
    try {
      await copyText(adapter.value)
      toast(t('已复制连接地址'), 'success')
    } catch { toast(t('请手动复制连接地址。')) }
  }
  const renew = byId<HTMLButtonElement>('renew-code')
  refreshQr.onclick = renew.onclick = async () => {
    refreshQr.disabled = renew.disabled = true
    try { await request('renewCode') } catch (error) { toast(error instanceof Error ? error.message : String(error)) }
    finally { refreshQr.disabled = renew.disabled = false }
  }
  const sharingToggle = byId('board-sharing')
  function toggle(open: boolean) {
    byId('tasks').classList.toggle('show-sharing', open)
    sharingToggle.setAttribute('aria-expanded', String(open))
    if (open) byId('host-close').focus()
    else sharingToggle.focus()
  }
  sharingToggle.onclick = () => toggle(true)
  byId('host-close').onclick = () => toggle(false)
  byId('host-settings').onclick = () => byId('settings').click()
  byId('board-enter').onclick = () => close(true)
  byId('browse-project').hidden = !window.ipc
  byId('browse-project').onclick = () => window.ipc?.postMessage('folder')
  window.addEventListener('modex-folder', event => {
    if (!byId<HTMLDialogElement>('project-dialog').open || !event.detail) return
    byId<HTMLInputElement>('project-path').value = event.detail
    byId<HTMLInputElement>('project-existing').checked = true
  })
  window.addEventListener('modex-language', () => {
    if (host) update({ ...host, message: '' })
  })
  return { update, reset }
}
