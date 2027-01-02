import { popover } from './popover.js'
import { t } from './i18n.js'
const pending = new WeakMap<Element, () => void>()
const nearView = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue
    nearView.unobserve(target)
    pending.get(target)?.()
    pending.delete(target)
  }
}, { rootMargin: '420px' })

async function highlight(code: HTMLElement, source: string, name: string) {
  try {
    const { default: hljs } = await import('/vendor/highlight.js')
    if (!code.isConnected) return
    const aliases: Record<string, string> = { sh: 'bash', jsx: 'javascript', tsx: 'typescript', vue: 'xml', html: 'xml', pwsh: 'powershell', ps1: 'powershell' }
    const language = aliases[name] || name
    if (language === 'powershell' && !hljs.getLanguage(language)) {
      const { default: powershell } = await import('/vendor/powershell.js')
      if (!code.isConnected) return
      if (!hljs.getLanguage(language)) hljs.registerLanguage(language, powershell)
    }
    if (hljs.getLanguage(language)) {
      code.innerHTML = hljs.highlight(source, { language, ignoreIllegals: true }).value
    } else if (source.length <= 10000) {
      code.innerHTML = hljs.highlightAuto(source, ['javascript', 'python', 'bash', 'json', 'xml', 'sql', 'css', 'cpp', 'rust']).value
    }
  } catch { /* The original text remains available offline during a reconnect. */ }
}

function diagram(snippet: HTMLElement, source: string, showSource = false) {
  const pre = snippet.querySelector('pre')!
  const header = snippet.querySelector('header')!
  // The bundled Mermaid parser requires lookbehind. Keep the source readable on older WebKit.
  try { new RegExp('(?<=a)b') } catch {
    pre.hidden = false
    header.querySelector('span')!.textContent = t('图表渲染失败，已显示源码')
    return
  }
  const template = document.getElementById('diagram-template') as HTMLTemplateElement
  const view = template.content.firstElementChild!.cloneNode(true) as HTMLElement
  const frame = view.querySelector('iframe')!
  const popup = view.querySelector<HTMLDetailsElement>('.popup')!
  const expand = view.querySelector<HTMLButtonElement>('.diagram-size')!
  const copy = header.querySelector<HTMLButtonElement>('[aria-label="' + t('复制代码') + '"]')
  const copySource = view.querySelector<HTMLButtonElement>('.diagram-copy')!
  copySource.hidden = !copy
  copySource.onclick = () => {
    popup.open = false
    copy?.click()
  }
  const diagramPopover = popover(view, expand, () => {
    snippet.style.setProperty('--diagram-height', snippet.offsetHeight + 'px')
  }, full => {
    expand.title = full ? t('缩小图表') : t('放大图表')
    expand.setAttribute('aria-label', expand.title)
    expand.firstElementChild!.className = full ? 'shrink' : 'expand'
  })
  const toggle = document.createElement('button')
  toggle.textContent = t('加载图表…')
  toggle.disabled = true
  header.querySelector('span')!.after(toggle)
  function displaySource(visible: boolean) {
    popup.open = false
    diagramPopover.hide()
    view.hidden = visible
    header.hidden = pre.hidden = !visible
  }
  toggle.onclick = () => displaySource(false)
  view.querySelector<HTMLElement>('.diagram-source')!.onclick = () => displaySource(true)

  const { port1, port2 } = new MessageChannel()
  function failed() {
    port1.close()
    view.remove()
    header.hidden = pre.hidden = false
    toggle.textContent = t('图表渲染失败，已显示源码')
    toggle.disabled = true
  }
  const timer = setTimeout(failed, 20000)
  port1.onmessage = ({ data }: MessageEvent<unknown>) => {
    clearTimeout(timer)
    port1.close()
    if (!frame.isConnected) return
    if (typeof data !== 'object' || data === null || !('width' in data) || !('height' in data) ||
        typeof data.width !== 'number' || typeof data.height !== 'number' ||
        !Number.isFinite(data.width) || !Number.isFinite(data.height) || !(data.width > 0 && data.height > 0)) return failed()
    frame.style.aspectRatio = data.width + ' / ' + data.height
    frame.style.maxWidth = Math.ceil(data.width) + 'px'
    toggle.disabled = false
    toggle.textContent = t('查看图表')
    displaySource(showSource)
  }
  frame.onload = () => {
    frame.onload = null
    const dark = document.documentElement.dataset.theme === 'dark'
    frame.dataset.theme = dark ? 'dark' : 'light'
    const styles = getComputedStyle(snippet)
    const color = (name: string) => styles.getPropertyValue('--' + name).trim()
    const palette = { background: color('page'), surface: color('raised'), border: color('blue'),
      text: color('ink'), line: color('secondary') }
    frame.contentWindow?.postMessage({ source, dark, palette }, '*', [port2])
  }
  view.hidden = true
  frame.src = '/diagram.html'
  snippet.append(view)
}

window.addEventListener('modex-appearance', () => {
  for (const frame of document.querySelectorAll<HTMLIFrameElement>('.snippet iframe[data-theme]')) {
    if (frame.dataset.theme === document.documentElement.dataset.theme) continue
    const snippet = frame.closest<HTMLElement>('.snippet')!
    const pre = snippet.querySelector('pre')!
    const showSource = !pre.hidden && !snippet.querySelector<HTMLButtonElement>('header span + button')!.disabled
    frame.closest('.diagram-view')!.remove()
    snippet.querySelector('header span + button')!.remove()
    snippet.querySelector('header')!.hidden = pre.hidden = false
    diagram(snippet, pre.textContent ?? '', showSource)
  }
})

export function enhanceSnippet(snippet: HTMLElement, source: string, label: string) {
  const name = label.trim().toLowerCase().split(/\s+/)[0] ?? ''
  if (!source || source.length > 150000 || ['plain', 'plaintext', 'text', 'txt'].includes(name)) return
  pending.set(snippet, () => {
    if (name === 'mermaid') diagram(snippet, source)
    else highlight(snippet.querySelector('code')!, source, name)
  })
  nearView.observe(snippet)
}
