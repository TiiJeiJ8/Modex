const transitions = new WeakMap()
const collapsed = { height: '0px', marginTop: '0px', marginBottom: '0px', opacity: 0, overflow: 'clip' }

function measure(node) {
  if (node.hidden) return collapsed
  const { height, marginTop, marginBottom, opacity } = getComputedStyle(node)
  return { height, marginTop, marginBottom, opacity, overflow: 'clip' }
}

// Read all rows together so a long execution history needs only one layout per state.
export function disclose(nodes, show, animate = true) {
  if (!nodes.length) return
  const motion = animate && !matchMedia('(prefers-reduced-motion: reduce)').matches
  const start = motion && nodes.map(measure)
  for (const node of nodes) {
    transitions.get(node)?.cancel()
    transitions.delete(node)
    node.hidden = !show && !motion
    node.inert = !show && motion
    node.toggleAttribute('data-disclosing', motion)
  }
  if (!motion) return
  const end = show && nodes.map(measure)
  for (const [index, node] of nodes.entries()) {
    const animation = node.animate([start[index], show ? end[index] : collapsed], {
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
