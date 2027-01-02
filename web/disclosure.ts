const transitions = new WeakMap<HTMLElement, Animation>()

// Keep the native summary keyboard behavior and measure lazy content before the first frame.
export function animateDetails(details: HTMLDetailsElement) {
  const summary = details.firstElementChild
  if (!summary) return
  let animation: Animation | undefined
  summary.addEventListener('click', event => {
    if (event.defaultPrevented || !details.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    event.preventDefault()
    const opening = !details.open || details.hasAttribute('data-closing')
    const start = getComputedStyle(details).height
    animation?.cancel()
    details.toggleAttribute('data-closing', !opening)
    if (!details.open) {
      details.open = true
      details.ontoggle?.call(details, Object.assign(new Event('toggle'), { oldState: 'closed', newState: 'open' }))
    }
    const end = getComputedStyle(opening ? details : summary).height
    animation = details.animate([{ height: start, overflow: 'clip' }, { height: end, overflow: 'clip' }], {
      duration: 180, easing: 'cubic-bezier(.2,.7,.3,1)'
    })
    animation.onfinish = event => {
      if (event.target !== animation) return
      details.open = opening
      details.removeAttribute('data-closing')
      animation = undefined
    }
  })
}
const collapsed = { height: '0px', marginTop: '0px', marginBottom: '0px', opacity: 0, overflow: 'clip' }

function measure(node: HTMLElement): Keyframe {
  if (node.hidden) return collapsed
  const { height, marginTop, marginBottom, opacity } = getComputedStyle(node)
  return { height, marginTop, marginBottom, opacity, overflow: 'clip' }
}

// Read all rows together so a long execution history needs only one layout per state.
export function disclose(nodes: readonly HTMLElement[], show: boolean, animate = true) {
  if (!nodes.length) return
  const motion = animate && !matchMedia('(prefers-reduced-motion: reduce)').matches
  const start = motion ? nodes.map(measure) : []
  for (const node of nodes) {
    transitions.get(node)?.cancel()
    transitions.delete(node)
    node.hidden = !show && !motion
    node.inert = !show && motion
    node.toggleAttribute('data-disclosing', motion)
  }
  if (!motion) return
  const end = show ? nodes.map(measure) : []
  for (const [index, node] of nodes.entries()) {
    const animation = node.animate([start[index]!, show ? end[index]! : collapsed], {
      duration: 180, easing: 'ease-out', fill: 'both'
    })
    transitions.set(node, animation)
    animation.onfinish = () => {
      if (transitions.get(node) !== animation) return
      node.hidden = !show
      node.inert = false
      node.removeAttribute('data-disclosing')
      transitions.delete(node)
      animation.cancel()
    }
  }
}
