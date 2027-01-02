const native = (['showPopover', 'hidePopover', 'togglePopover'] as const).every(name => typeof HTMLElement.prototype[name] === 'function') &&
  'popoverTargetElement' in HTMLButtonElement.prototype && CSS.supports('selector(:popover-open)')

let active: { node: HTMLElement, button: HTMLButtonElement, hide: () => void } | undefined

export function popover(node: HTMLElement, button: HTMLButtonElement, beforeOpen: () => void, changed: (open: boolean) => void) {
  const open = () => native ? node.matches(':popover-open') : node.classList.contains('popover-open')
  function hide() {
    if (!open()) return
    if (native) node.hidePopover()
    else setOpen(false)
  }
  function setOpen(show: boolean) {
    if (show) {
      active?.hide()
      beforeOpen()
    }
    node.classList.toggle('popover-open', show)
    button.setAttribute('aria-expanded', String(show))
    active = show ? { node, button, hide } : undefined
    changed(show)
  }
  if (native) {
    node.addEventListener('beforetoggle', event => { if ((event as ToggleEvent).newState === 'open') beforeOpen() })
    node.addEventListener('toggle', () => changed(open()))
    if (!button.hasAttribute('popovertarget')) button.onclick = () => node.togglePopover()
  } else {
    node.removeAttribute('popover')
    button.removeAttribute('popovertarget')
    button.setAttribute('aria-expanded', 'false')
    if (node.id) button.setAttribute('aria-controls', node.id)
    button.onclick = () => setOpen(!open())
  }
  return { open, hide }
}

if (!native) {
  document.addEventListener('click', event => {
    if (event.target instanceof Node && active && !active.node.contains(event.target) && !active.button.contains(event.target)) active.hide()
  }, true)
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !active || active.node.querySelector('.popup[open]')) return
    const { button, hide } = active
    hide()
    button.focus({ preventScroll: true })
    event.preventDefault()
    event.stopPropagation()
  }, true)
}
