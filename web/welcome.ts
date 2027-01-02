export {}
type Point = { x: number, y: number }
type ManualAction = 'stretch' | 'steps' | 'shy' | 'sway'
type AnimationTiming = { start: number, duration: number, idle?: boolean, side?: number }
type AnimationAction = AnimationTiming & ({ name: 'shake', beats: number, side: number } | { name: 'glance', x: number, y: number } | { name: ManualAction })

const button = document.getElementById('welcome-mark') as HTMLButtonElement
const canvas = button.querySelector('canvas')!
const pen = canvas.getContext('2d')!
const motion = matchMedia('(prefers-reduced-motion: reduce)')
const center = { x: 64, y: 63 }
let pointer: Point | undefined
let lastMouse: Point | undefined
let pressing = false
let visible = false
let active = false
let frame: number | undefined
let lastTime = 0
let pull = 0
let velocity = 0
let squat = 0
let cursor = center
let action: AnimationAction | undefined
let lastAction: ManualAction | undefined
let shakeTimer: ReturnType<typeof setTimeout> | undefined
let glanceTimer: ReturnType<typeof setTimeout> | undefined

function schedule() {
  if (active && !frame) frame = requestAnimationFrame(draw)
}

function track(event: PointerEvent) {
  if (!event.isPrimary || !active) return
  const box = canvas.getBoundingClientRect()
  pointer = {
    x: Math.max(0, Math.min(128, (event.clientX - box.left) * 128 / box.width)),
    y: Math.max(0, Math.min(126, (event.clientY - box.top) * 128 / box.height - 1))
  }
  if (action?.idle) action = undefined
  schedule()
}

function release() {
  pressing = false
  pointer = undefined
  schedule()
}

function idle() {
  return active && !pressing && !pointer && !action
}

function scheduleShake() {
  shakeTimer = setTimeout(() => {
    if (!active) return
    if (idle()) {
      const double = Math.random() < .28
      action = { name: 'shake', side: Math.random() < .5 ? -1 : 1, start: performance.now(),
        beats: double ? 2 : 1, duration: double ? 630 : 390, idle: true }
      schedule()
    }
    scheduleShake()
  }, 6000 + Math.random() * 9000)
}

function scheduleGlance() {
  glanceTimer = setTimeout(() => {
    if (!active) return
    if (idle() && lastMouse) {
      const box = canvas.getBoundingClientRect()
      const dx = lastMouse.x - box.left - box.width / 2
      const dy = lastMouse.y - box.top - box.height / 2
      const length = Math.max(1, Math.hypot(dx, dy))
      action = { name: 'glance', x: dx / length, y: dy / length, start: performance.now(), duration: 900, idle: true }
      schedule()
    }
    scheduleGlance()
  }, 12000 + Math.random() * 13000)
}

function draw(now: number) {
  frame = undefined
  const dt = Math.min(2, Math.max(0, now - lastTime) / 16.67)
  lastTime = now
  const target = pointer ? 1 : 0
  velocity += (target - pull) * .11 * dt
  velocity *= .72 ** dt
  pull += velocity * dt
  const settled = Math.abs(pull - target) + Math.abs(velocity) <= .001
  if (settled) {
    pull = target
    velocity = 0
  }
  const follow = 1 - .72 ** dt
  if (pointer) {
    cursor = { x: cursor.x + (pointer.x - cursor.x) * follow, y: cursor.y + (pointer.y - cursor.y) * follow }
  }
  const down = pressing ? 1 : 0
  squat += (down - squat) * follow
  if (Math.abs(squat - down) < .001) squat = down
  if (action && now >= action.start + action.duration) action = undefined
  const phase = action ? Math.max(0, now - action.start) / action.duration * Math.PI : 0
  const ease = Math.sin(phase) ** 2
  // Lean from the feet and lift the shoulders slightly, even on a centred hover.
  let lean = Math.max(-1, Math.min(1, (cursor.x - center.x) / 56)) * pull * 7
  let lower = 7 * squat + ((cursor.y - center.y) / 21 - 3) * pull * (1 - squat)
  let tuck = 0
  let step = 0
  let shake = 0
  switch (action?.name) {
    case 'shake': {
      const beat = phase * action.beats
      shake = 9 * Math.sin(beat * 2) * Math.abs(Math.sin(beat))
      lower += 1.7 * Math.sin(beat * 2) ** 2
      break
    }
    case 'glance':
      lean += 7 * action.x * ease
      lower += 4.5 * action.y * ease
      break
    case 'stretch':
      lower -= 14 * ease
      break
    case 'steps':
      step = 12 * Math.sin(phase * 4) * Math.sin(phase)
      lean -= step * .42
      lower -= Math.abs(step) * .3
      break
    case 'shy':
      tuck = .18 * ease
      lower += 11 * ease
      break
    case 'sway':
      lean += 14 * Math.sin(phase * 4) * Math.sin(phase)
      lower -= 5 * Math.sin(phase * 4) ** 2
      break
  }

  // Each crossing shares the same deformation on both of its strokes.
  function point(x: number, y: number): [number, number] {
    const side = Math.sign(x - center.x)
    const leg = Math.max(0, Math.min(1, (y - 70) / 25))
    const shoulder = Math.max(0, Math.min(1, (99 - y) / 70))
    const kick = side === action?.side ? shake * leg : 0
    return [x + lean * shoulder - tuck * (x - center.x) + kick,
      y + lower * shoulder - (Math.max(0, side * step) + Math.abs(kick) * .4) * leg]
  }

  pen.setTransform(canvas.width / 128, 0, 0, canvas.height / 128, 0, canvas.height / 128)
  pen.clearRect(0, -1, 128, 128)
  pen.lineCap = pen.lineJoin = 'round'
  pen.lineWidth = 7.2
  pen.strokeStyle = getComputedStyle(button).color

  // Mirror the shoulders and the two rounded returns of modex.svg.
  pen.beginPath()
  for (const side of [-1, 1]) {
    const at = (offset: number, y: number) => point(center.x + side * offset, y)
    pen.moveTo(...at(45, 48))
    pen.bezierCurveTo(...at(45, 41), ...at(41.2, 34.7), ...at(35.5, 31.4))
    pen.lineTo(...at(27, 26.5))
    pen.bezierCurveTo(...at(22, 23.6), ...at(16, 23.6), ...at(11, 26.5))
    pen.lineTo(...at(-25, 47.3))
    pen.lineTo(...at(-25, 70.4))
    pen.lineTo(...at(-25, 92))
    pen.bezierCurveTo(...at(-25, 105.33), ...at(-45, 105.33), ...at(-45, 92))
    pen.quadraticCurveTo(...at(-45, 70.4), ...at(-45, 48))
  }
  for (const y of [47.3, 70.4]) {
    pen.moveTo(...point(39, y))
    pen.lineTo(...point(64, y + 14.43))
    pen.lineTo(...point(89, y))
  }
  pen.stroke()

  // Cut the underpass along the deformed diagonal and repaint the top stroke.
  const [x, y] = point(53, 26.5)
  const [endX, endY] = point(89, 47.3)
  pen.beginPath()
  pen.moveTo(x, y)
  pen.lineTo(x + (endX - x) * 23 / 36, y + (endY - y) * 23 / 36)
  pen.save()
  pen.globalCompositeOperation = 'destination-out'
  pen.lineCap = 'butt'
  pen.lineWidth = 15.7
  pen.stroke()
  pen.restore()
  pen.stroke()
  if (action || squat !== down || !settled ||
      pointer && Math.hypot(pointer.x - cursor.x, pointer.y - cursor.y) > .05) schedule()
}

const actions = { stretch: 560, steps: 480, shy: 440, sway: 620 }
button.onpointerenter = button.onpointermove = track
button.onpointerdown = event => {
  if (!event.isPrimary || event.button !== 0 || !active) return
  button.setPointerCapture(event.pointerId)
  pressing = true
  track(event)
}
button.onpointerup = event => {
  if (!event.isPrimary) return
  pressing = false
  if (event.pointerType === 'mouse' && button.matches(':hover')) track(event)
  else release()
}
button.onpointerleave = button.onpointercancel = release
button.onkeydown = event => {
  if (event.key === ' ' && !event.repeat && active) {
    pressing = true
    schedule()
  }
}
button.onkeyup = event => { if (event.key === ' ') release() }
button.onblur = release
button.onclick = () => {
  if (!active) return
  const choices = (Object.keys(actions) as ManualAction[]).filter(name => name !== lastAction)
  lastAction = choices[Math.floor(Math.random() * choices.length)]!
  action = { name: lastAction, start: performance.now(), duration: actions[lastAction] }
  schedule()
}
window.addEventListener('pointermove', event => {
  if (active && event.pointerType === 'mouse') lastMouse = { x: event.clientX, y: event.clientY }
}, { passive: true })

function syncAnimation() {
  const enabled = visible && !motion.matches && !document.hidden && !document.querySelector('dialog[open], #tasks:not([hidden])')
  if (active === enabled) return
  active = enabled
  if (active) {
    scheduleShake()
    scheduleGlance()
    action = { name: 'stretch', start: performance.now() + 140, duration: 560, idle: true }
    schedule()
  } else {
    clearTimeout(shakeTimer)
    clearTimeout(glanceTimer)
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    pointer = undefined
    action = undefined
    cursor = center
    pressing = false
    pull = velocity = squat = 0
  }
}
motion.addEventListener('change', syncAnimation)
document.addEventListener('visibilitychange', syncAnimation)
window.addEventListener('modex-appearance', schedule)
const overlays = new MutationObserver(syncAnimation)
for (const overlay of document.querySelectorAll('dialog, #tasks')) {
  overlays.observe(overlay, { attributeFilter: ['open', 'hidden'] })
}
new IntersectionObserver(([entry]) => {
  visible = entry?.isIntersecting ?? false
  syncAnimation()
}).observe(button)
