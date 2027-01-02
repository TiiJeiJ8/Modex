import { element } from './transcript.js'

export function tabs(container: HTMLElement, options: [string, string, number][], selected: string, choose: (key: string) => void) {
  const scroll = container.scrollLeft
  container.replaceChildren(...options.map(([key, title, count]) => {
    const button = element('button', title)
    button.append(element('small', count))
    button.setAttribute('aria-pressed', String(selected === key))
    button.onclick = () => choose(key)
    return button
  }))
  container.scrollLeft = scroll
}
