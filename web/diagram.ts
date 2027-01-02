interface DiagramPalette {
  background: string
  surface: string
  border: string
  text: string
  line: string
}

interface DiagramRequest {
  source: string
  dark: boolean
  palette: DiagramPalette
}

declare const mermaid: {
  initialize(config: {
    startOnLoad: boolean, securityLevel: string, htmlLabels: boolean,
    theme: string, suppressErrorRendering: boolean,
    themeVariables: { darkMode: boolean, background: string, primaryColor: string,
      primaryBorderColor: string, primaryTextColor: string, lineColor: string, edgeLabelBackground: string },
    fontFamily: string, maxTextSize: number, secure: string[]
  }): void
  render(id: string, source: string): Promise<{ svg: string }>
}

function renderRequest(value: unknown): value is DiagramRequest {
  if (typeof value !== 'object' || value === null || !('source' in value) || typeof value.source !== 'string' ||
      !('dark' in value) || typeof value.dark !== 'boolean' || !('palette' in value)) return false
  const palette = value.palette
  return typeof palette === 'object' && palette !== null &&
    ['background', 'surface', 'border', 'text', 'line'].every(key =>
      key in palette && typeof Reflect.get(palette, key) === 'string')
}

// Only the embedding window can establish the private render channel.
window.addEventListener('message', async (event: MessageEvent<unknown>) => {
  const [port] = event.ports
  if (event.source !== parent || !port) return
  const container = document.getElementById('diagram')!
  try {
    if (!renderRequest(event.data)) throw new Error('Invalid diagram request')
    const { dark, palette, source } = event.data
    const { background, surface, border, text, line } = palette
    const root = document.documentElement
    root.style.colorScheme = dark ? 'dark' : 'light'
    root.style.backgroundColor = background
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', htmlLabels: false,
      theme: 'base', suppressErrorRendering: true,
      themeVariables: {
        darkMode: dark, background, primaryColor: surface, primaryBorderColor: border,
        primaryTextColor: text, lineColor: line, edgeLabelBackground: background
      },
      fontFamily: 'system-ui, sans-serif', maxTextSize: 50000,
      secure: ['securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'htmlLabels', 'themeCSS']
    })
    const { svg } = await mermaid.render('chart', source)
    container.innerHTML = svg
    const chart = container.querySelector('svg')!
    chart.setAttribute('preserveAspectRatio', 'xMidYMid meet')
    const { width, height } = chart.viewBox.baseVal
    port.postMessage({ width, height })
  } catch {
    port.postMessage({ failed: true })
  }
}, { once: true })
