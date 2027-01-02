import type { HostRequest, UpdateState, UpdatePreferences } from './host.js'
type UpdateCall = [name: 'saveUpdates', options: UpdatePreferences] | [name: 'checkUpdates' | 'restartUpdate' | 'downloadUpdate']

import { locale, t } from './i18n.js'
import { disclose } from './disclosure.js'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const failures: Record<string, string> = {
  check: '检查更新失败，请检查网络后重试。',
  asset: '此版本缺少可验证的安装包。',
  download: '下载失败，请检查网络和程序目录的写入权限。',
  integrity: '文件校验失败，请重新下载。',
  install: '更新安装失败，请检查程序目录权限后重试。'
}

function renderNotes(body: string) {
  const content = document.createDocumentFragment()
  let block: HTMLElement | undefined
  function append<K extends keyof HTMLElementTagNameMap>(tag: K, text: string) {
    const element = document.createElement(tag)
    element.textContent = text
    content.append(element)
    return element
  }
  for (const line of body.split(/\r?\n/)) {
    const heading = /^###\s+(.+)$/.exec(line)
    const item = /^[-*+]\s+(.+)$/.exec(line)
    if (heading) {
      append('h4', heading[1]!)
      block = undefined
    } else if (item) {
      if (block?.tagName !== 'UL') block = append('ul', '')
      const entry = document.createElement('li')
      entry.textContent = item[1]!
      block.append(entry)
    } else if (!line.trim()) block = undefined
    else if (block?.tagName === 'P') block.append('\n' + line)
    else block = append('p', line)
  }
  byId('update-notes').replaceChildren(content)
}

export function updateControls(request: HostRequest, toast: (text: string) => void) {
  const tab = byId<HTMLButtonElement>('update-tab')
  const updates = byId('updates')
  const toggle = byId('update-toggle')
  const details = byId('update-details')
  const check = byId<HTMLButtonElement>('update-check')
  const automatic = byId<HTMLInputElement>('update-auto-check')
  const hours = byId<HTMLSelectElement>('update-hours')
  const install = byId<HTMLInputElement>('update-auto-install')
  const action = byId<HTMLButtonElement>('update-install')
  const notice = byId('update-notice')
  let state: UpdateState | undefined
  let dismissed: string | null | undefined

  function render(next: UpdateState) {
    state = next
    const { current, checked, available, error, status, notes, preferences } = state
    const busy = status === 'checking' || status === 'downloading'
    const ready = status === 'ready'
    const labels: Record<string, string> = {
      unpublished: '暂未找到公开的正式版本。',
      checking: '正在检查更新…', current: '已是最新版本', available: '有新版本可用',
      downloading: '正在下载并验证更新…',
      ready: preferences.autoInstall ? '将在退出时安装，也可以立即重启。' : '下载完成，重启将断开已连接的设备。'
    }
    updates.hidden = false
    tab.classList.toggle('available', Boolean(available))
    automatic.checked = preferences.autoCheck
    hours.value = String(preferences.hours)
    hours.disabled = !automatic.checked
    install.checked = preferences.autoInstall
    check.disabled = busy || ready
    byId('about-version').textContent = 'v' + current
    const label = failures[error ?? ''] || labels[status]
    const last = checked && t('上次检查') + ' ' + new Date(checked).toLocaleString(locale)
    byId('update-status').textContent = label ? t(label) : t('检查更新')
    byId('update-status').toggleAttribute('data-error', Boolean(error))
    byId('last-checked').textContent = last || ''
    byId('update-title').textContent = 'Modex ' + (available || current)
    byId('update-release').hidden = action.hidden = !available
    const viewing = byId<HTMLDialogElement>('preferences').open && !byId('about').hidden && expanded()
    if (viewing && available) dismissed = available
    notice.hidden = !available || available === dismissed
    if (!available) return
    byId('view-update').textContent = 'Modex ' + available + ' · ' + t('查看更新')
    renderNotes(notes?.[locale as keyof NonNullable<UpdateState['notes']>] || t('暂未提供此语言的更新说明。'))
    action.disabled = busy
    action.textContent = ready ? t('重启并更新') : t('下载更新')
  }

  function send(...call: UpdateCall) {
    return request(...call).catch(error => {
      if (state) render(state)
      toast(t(error instanceof Error ? error.message : String(error)))
    })
  }
  function dismiss() {
    dismissed = state?.available
    notice.hidden = true
  }
  const expanded = () => toggle.getAttribute('aria-expanded') === 'true'
  function expand(open: boolean, animate = true) {
    toggle.setAttribute('aria-expanded', String(open))
    disclose([details], open, animate)
    if (open) dismiss()
  }
  toggle.onclick = () => expand(!expanded())
  byId('dismiss-update').onclick = dismiss
  byId('view-update').onclick = () => {
    byId('settings').click()
    tab.click()
    expand(true)
    toggle.scrollIntoView({ block: 'nearest' })
  }
  tab.addEventListener('click', () => { if (expanded()) dismiss() })
  check.onclick = () => send('checkUpdates')
  action.onclick = () => send(state?.status === 'ready' ? 'restartUpdate' : 'downloadUpdate')
  for (const control of [automatic, hours, install]) {
    control.onchange = () => {
      hours.disabled = !automatic.checked
      const interval = Number(hours.value)
      if (interval !== 1 && interval !== 6 && interval !== 24) return
      send('saveUpdates', { autoCheck: automatic.checked, autoInstall: install.checked, hours: interval })
    }
  }
  window.addEventListener('modex-language', () => { if (state) render(state) })
  return {
    render,
    reset() {
      state = undefined
      updates.hidden = notice.hidden = true
      tab.classList.remove('available')
      expand(false, false)
      dismissed = undefined
    }
  }
}
