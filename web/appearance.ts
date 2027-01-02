import type { AppearanceController, AppearanceState, ColorMode } from './types/appearance.js'
type NumericKey = 'fontSize' | 'weight' | 'scale'
interface ColorControl { key: string, label: string, variable: string, name: HTMLElement, picker: HTMLInputElement, swatch: HTMLElement, hex: HTMLInputElement, reset: HTMLButtonElement }

import { t } from './i18n.js'
import { local } from './storage.js'
import { setupFonts } from './fonts.js'
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const storageKey = 'modex.appearance.v1'
const fonts: Record<string, string> = {
  codex: '',
  system: 'system-ui, sans-serif',
  wenkai: '"Modex WenKai", system-ui, sans-serif',
  yahei: '"Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
  serif: 'SimSun, "Songti SC", serif',
  mono: 'Consolas, ui-monospace, monospace'
}
const codeFonts: Record<string, string> = {
  codex: '',
  'wenkai-mono': '"Modex WenKai Mono", monospace',
  consolas: 'Consolas, monospace',
  'cascadia-mono': '"Cascadia Mono", monospace',
  'cascadia-code': '"Cascadia Code", monospace',
  system: 'monospace'
}
const palette = getComputedStyle(document.documentElement)
const colors = ['gray', 'blue', 'purple', 'pink', 'orange', 'green', 'cyan']
  .map(name => palette.getPropertyValue('--' + name).trim().toLowerCase())
const colorGroups: { id: string, options: [string, string, string][] }[] = [
  { id: 'code', options: [
    ['inlineCodeText', '行内代码文字', '--inline-code-ink'],
    ['inlineCodeBackground', '行内代码背景', '--inline-code-background'],
    ['codeBlockBackground', '代码块背景', '--code-block-background'],
    ['syntaxKeyword', '关键字', '--syntax-keyword'],
    ['syntaxString', '字符串', '--syntax-string'],
    ['syntaxNumber', '数字', '--syntax-number'],
    ['syntaxFunction', '函数与类型', '--syntax-function'],
    ['syntaxVariable', '变量', '--syntax-variable'],
    ['syntaxComment', '注释', '--syntax-comment']
  ] },
  { id: 'interaction', options: [
    ['textSelection', '文本选区', '--text-selection'],
    ['selectionHighlight', '选中项高亮', '--selection-highlight']
  ] },
  { id: 'surfaces', options: [
    ['page', '页面背景', '--page'],
    ['shell', '外层背景', '--shell'],
    ['sidebar', '侧栏背景', '--sidebar-background'],
    ['panel', '面板背景', '--raised'],
    ['input', '输入框背景', '--field'],
    ['border', '边框', '--line'],
    ['link', '链接', '--link']
  ] },
  { id: 'status', options: [
    ['positive', '成功', '--positive'],
    ['warning', '警告', '--warning'],
    ['negative', '错误', '--negative'],
    ['info', '信息', '--info']
  ] }
]
const colorOptions = colorGroups.flatMap(group => group.options)
const hexColor = /^#[0-9a-f]{6}$/i
const noOverrides = Object.freeze({})
const defaults: AppearanceState = {
  theme: 'dark', font: 'codex', codeFont: 'codex', fontSize: 15, weight: 400,
  scale: 100, accent: colors[0]!, darkColors: noOverrides, lightColors: noOverrides
}
const lightMode = matchMedia('(prefers-color-scheme: light)')
const limits: Record<NumericKey, [number, number]> = { fontSize: [12, 24], weight: [100, 900], scale: [80, 150] }

function validate(value: unknown, current: Readonly<AppearanceState>) {
  const patch = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const next = { ...current }
  if (patch.theme === 'system' || patch.theme === 'light' || patch.theme === 'dark') next.theme = patch.theme
  if (typeof patch?.font === 'string' && Object.hasOwn(fonts, patch.font)) next.font = patch.font
  if (typeof patch?.codeFont === 'string' && Object.hasOwn(codeFonts, patch.codeFont)) next.codeFont = patch.codeFont
  if (typeof patch?.accent === 'string' && hexColor.test(patch.accent)) next.accent = patch.accent.toLowerCase()
  for (const group of ['lightColors', 'darkColors'] as const) {
    const values = patch?.[group]
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue
    const custom: Record<string, string> = {}
    for (const [key] of colorOptions) {
      const value = (values as Record<string, unknown>)[key]
      if (typeof value === 'string' && hexColor.test(value)) custom[key] = value.toLowerCase()
    }
    next[group] = Object.freeze(custom)
  }
  for (const key of Object.keys(limits) as NumericKey[]) {
    const [min, max] = limits[key]
    const value = patch[key]
    if (typeof value === 'number' && Number.isInteger(value)) next[key] = Math.max(min, Math.min(max, value))
  }
  return Object.freeze(next)
}

export function setupAppearance() {
  let saved: Record<string, unknown> | undefined
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (value && typeof value === 'object' && !Array.isArray(value)) saved = value as Record<string, unknown>
  } catch {}
  // Older versions persisted the entire palette, including unchanged defaults.
  if (saved && !saved.defaultsVersion) {
    if (typeof saved.accent === 'string' && ['#5c83ed', '#3b82f6'].includes(saved.accent)) delete saved.accent
    if (saved.weight === 550 && saved.font === 'codex') delete saved.weight
  }
  // IndexedDB opens asynchronously. Preserve a saved local selection until the catalog loads.
  for (const [key, choices] of [['font', fonts], ['codeFont', codeFonts]] as const) {
    if (typeof saved?.[key] === 'string' && /^local-[a-f0-9-]{36,64}$/.test(saved[key])) choices[saved[key]] = ''
  }
  let state = validate(saved || { theme: local.get('theme') }, defaults)
  const root = document.documentElement
  const appearance = byId<HTMLSelectElement>('appearance')
  const accentPicker = byId('accents')
  const weight = byId<HTMLInputElement>('font-weight')
  const weightValue = byId<HTMLInputElement>('font-weight-value')
  const steps: [string, 'fontSize' | 'scale', number, string][] = [['font-size', 'fontSize', 1, ' px'], ['ui-scale', 'scale', 5, '%']]
  const controls: ColorControl[] = []

  function resolvedHex(swatch: HTMLElement) {
    const value = getComputedStyle(swatch).color
    const rgb = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i)
    const srgb = value.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i)
    const channels = rgb ? rgb.slice(1, 4).map(Number) : srgb ? srgb.slice(1, 4).map(part => Number(part) * 255) : null
    if (!channels) return '#000000'
    return '#' + channels.map(channel => Math.max(0, Math.min(255, Math.round(channel)))
      .toString(16).padStart(2, '0')).join('')
  }

  function setColor(key: string, value: string | undefined) {
    const group = (root.dataset.theme + 'Colors') as ColorMode
    update({ [group]: { ...state[group], [key]: value } })
  }

  for (const group of colorGroups) {
    const target = byId('color-group-' + group.id)
    for (const [key, label, variable] of group.options) {
      const row = byId<HTMLTemplateElement>('color-option').content.firstElementChild!.cloneNode(true) as HTMLElement
      const name = row.querySelector<HTMLElement>('.color-name')!
      const swatch = row.querySelector<HTMLElement>('.color-swatch')!
      const picker = row.querySelector<HTMLInputElement>('[type=color]')!
      const hex = row.querySelector<HTMLInputElement>('[type=text]')!
      const reset = row.querySelector('button')!
      name.id = 'color-name-' + key
      picker.id = 'color-' + key
      picker.setAttribute('aria-labelledby', name.id)
      swatch.style.color = 'var(' + variable + ')'
      if (picker.type !== 'color') {
        picker.hidden = true
        hex.id = picker.id + '-hex'
        swatch.onclick = () => hex.focus()
      }
      picker.oninput = () => setColor(key, picker.value)
      hex.onfocus = () => hex.select()
      hex.onchange = () => {
        const value = '#' + hex.value.trim().replace(/^#/, '')
        if (hexColor.test(value)) setColor(key, value)
        else hex.value = picker.value
      }
      hex.onkeydown = event => {
        if (!['Enter', 'Escape'].includes(event.key)) return
        event.preventDefault()
        if (event.key === 'Escape') hex.value = picker.value
        hex.blur()
      }
      reset.onclick = () => setColor(key, undefined)
      controls.push({ key, label, variable, name, picker, swatch, hex, reset })
      target.append(row)
    }
  }

  function labelColors() {
    for (const { label, name, hex, reset } of controls) {
      name.textContent = t(label)
      hex.setAttribute('aria-label', t(label) + ' (HEX)')
      reset.title = t('恢复默认') + ' · ' + t(label)
      reset.setAttribute('aria-label', reset.title)
    }
  }

  function apply() {
    const light = state.theme === 'system' ? lightMode.matches : state.theme === 'light'
    const theme = light ? 'light' : 'dark'
    if (root.dataset.theme !== theme) window.ipc?.postMessage(theme)
    root.dataset.theme = theme
    root.style.setProperty('--font-family', fonts[state.font] ?? '')
    root.style.setProperty('--code-font', codeFonts[state.codeFont] ?? '')
    root.style.setProperty('--font-size', state.fontSize + 'px')
    root.style.setProperty('--weight', String(state.weight))
    root.style.setProperty('--accent', state.accent)
    const overrides = state[(theme + 'Colors') as ColorMode]
    for (const { key, variable } of controls) {
      if (overrides[key]) root.style.setProperty(variable, overrides[key])
      else root.style.removeProperty(variable)
    }
    root.style.zoom = String(state.scale / 100)
    root.style.setProperty('--ui-zoom', String(state.scale / 100))
    appearance.value = state.theme
    byId<HTMLSelectElement>('font-family').value = state.font === defaults.font ? '' : state.font
    byId<HTMLSelectElement>('code-font-family').value = state.codeFont === defaults.codeFont ? '' : state.codeFont
    weight.value = weightValue.value = String(state.weight)
    byId<HTMLInputElement>('custom-color').value = state.accent
    for (const button of accentPicker.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.value === state.accent))
    }
    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]')) {
      button.setAttribute('aria-pressed', String(button.dataset.themeChoice === state.theme))
    }
    for (const [id, key, , suffix] of steps) {
      const group = byId(id)
      group.querySelector('output')!.value = state[key] + suffix
      group.querySelector<HTMLButtonElement>('button:first-child')!.disabled = state[key] <= limits[key][0]
      group.querySelector<HTMLButtonElement>('button:last-child')!.disabled = state[key] >= limits[key][1]
    }
    document.querySelector<HTMLMetaElement>('meta[name=theme-color]')!.content = palette.getPropertyValue('--page').trim()
    const swatches = controls.map(({ key, swatch }) => overrides[key] ?? resolvedHex(swatch))
    controls.forEach(({ key, picker, hex, reset }, index) => {
      if (picker.value !== swatches[index]!) picker.value = swatches[index]!
      hex.value = picker.value
      reset.disabled = !overrides[key]
    })
    window.dispatchEvent(new CustomEvent('modex-appearance', { detail: state }))
  }

  function update(patch: unknown) {
    state = validate(patch, state)
    apply()
    try { localStorage.setItem(storageKey, JSON.stringify({ ...state, defaultsVersion: 2 })) } catch {}
    return state
  }

  window.addEventListener('keydown', event => {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return
    if (!['+', '=', '-', '0'].includes(event.key)) return
    event.preventDefault()
    const delta = event.key === '-' ? -5 : 5
    update({ scale: event.key === '0' ? defaults.scale : state.scale + delta })
  })

  const reset = () => update(defaults)
  const subscribe = (listener: (state: Readonly<AppearanceState>) => void) => {
    const handler = (event: CustomEvent<Readonly<AppearanceState>>) => listener(event.detail)
    window.addEventListener('modex-appearance', handler)
    return () => window.removeEventListener('modex-appearance', handler)
  }
  const controller: AppearanceController = Object.freeze({ version: 1, get: () => state, update, reset, subscribe })
  window.modexAppearance = controller
  setupFonts(controller, { font: fonts, codeFont: codeFonts })
  appearance.onchange = () => update({ theme: appearance.value })
  lightMode.addEventListener('change', () => { if (state.theme === 'system') apply() })
  byId('theme').onclick = event => {
    if (event.target instanceof Element) event.target.closest('details')!.open = false
    update({ theme: root.dataset.theme === 'light' ? 'dark' : 'light' })
  }
  byId<HTMLSelectElement>('font-family').onchange = event => update({ font: (event.currentTarget as HTMLInputElement).value || defaults.font })
  byId<HTMLSelectElement>('code-font-family').onchange = event => update({ codeFont: (event.currentTarget as HTMLInputElement).value || defaults.codeFont })
  weight.oninput = () => update({ weight: weight.valueAsNumber })
  weightValue.oninput = () => {
    if (weightValue.validity.valid && weightValue.value) update({ weight: weightValue.valueAsNumber })
  }
  weightValue.onchange = () => update({ weight: Math.round(weightValue.valueAsNumber) })
  byId('visual-reset').onclick = reset
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]')) {
    button.onclick = () => update({ theme: button.dataset.themeChoice })
  }
  for (const [id, key, amount] of steps) {
    byId(id).querySelector<HTMLButtonElement>('button:first-child')!.onclick = () => update({ [key]: state[key] - amount })
    byId(id).querySelector<HTMLButtonElement>('button:last-child')!.onclick = () => update({ [key]: state[key] + amount })
  }
  const names = ['灰色', '蓝色', '紫色', '粉色', '橙色', '绿色', '青色']
  colors.forEach((accent, index) => {
    const button = document.createElement('button')
    button.value = accent
    button.style.backgroundColor = accent
    const label = () => button.setAttribute('aria-label', t(names[index]!))
    window.addEventListener('modex-language', label)
    label()
    button.onclick = () => update({ accent })
    accentPicker.insertBefore(button, accentPicker.lastElementChild)
  })
  byId<HTMLInputElement>('custom-color').oninput = event => update({ accent: (event.currentTarget as HTMLInputElement).value })
  labelColors()
  window.addEventListener('modex-language', labelColors)
  apply()
}
