// Only the embedding window can establish the private render channel.
window.addEventListener('message', async event => {
  const [port] = event.ports
  if (event.source !== parent || !port) return
  const container = document.getElementById('diagram')
  try {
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
    const chart = container.querySelector('svg')
    chart.setAttribute('preserveAspectRatio', 'xMidYMid meet')
    const { width, height } = chart.viewBox.baseVal
    port.postMessage({ width, height })
  } catch {
    port.postMessage({ failed: true })
  }
}, { once: true })
