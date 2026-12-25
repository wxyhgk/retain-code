// Two fingers move and zoom the picture of a structure. fast-mol itself knows only one pointer and
// the wheel, and without this a second finger keeps turning the structure.

/** How far fast-mol's camera zooms. */
const ZOOM = { min: 0.4, max: 6 }

/**
 * Listens on `surface`, which holds the canvas, so it sees a touch before the viewer does and works
 * whatever the viewer's gestures are at the time. `viewerOf` gives the viewer drawn on the canvas.
 */
export function moveWithTwoFingers(surface, canvas, viewerOf) {
  /** Where each finger on the canvas is, by its pointer. */
  const fingers = new Map()
  /** The middle of two fingers from the canvas's center and how far apart they are; null for one. */
  let pair = null
  let lettingGo = false

  function pairNow() {
    if (fingers.size < 2) return null
    const [a, b] = fingers.values()
    const box = canvas.getBoundingClientRect()
    return {
      x: (a.x + b.x) / 2 - box.left - box.width / 2,
      y: (a.y + b.y) / 2 - box.top - box.height / 2,
      apart: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    }
  }

  /** Ends what one finger began, as a touch the system took away, so that it picks no atom. */
  function letGo(pointerId) {
    const { context } = viewerOf().interaction
    const { measurer } = context
    context.measurer = undefined
    lettingGo = true
    canvas.dispatchEvent(
      new PointerEvent('pointercancel', { pointerId, pointerType: 'touch', bubbles: true }),
    )
    lettingGo = false
    context.measurer = measurer
    // The viewer may have given up the finger, which is still followed when it leaves the canvas.
    try {
      canvas.setPointerCapture(pointerId)
    } catch {
      // It has just been lifted.
    }
  }

  function down(event) {
    if (event.pointerType !== 'touch' || event.target !== canvas) return
    // The first of new touches: any finger still counted was lifted unseen.
    if (event.isPrimary) fingers.clear()
    const [first] = fingers.keys()
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (fingers.size < 2) return
    event.stopPropagation()
    if (fingers.size === 2) letGo(first)
    pair = pairNow()
  }

  function move(event) {
    if (!fingers.has(event.pointerId)) return
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const next = pairNow()
    if (!pair || !next) return
    event.stopPropagation()
    const { camera } = viewerOf()
    const { pan } = camera
    const zoom = Math.min(ZOOM.max, Math.max(ZOOM.min, (camera.zoom * next.apart) / pair.apart))
    const by = zoom / camera.zoom
    // What was between the fingers stays between them.
    camera.set({
      zoom,
      pan: { x: next.x - (pair.x - pan.x) * by, y: next.y - (pair.y - pan.y) * by },
    })
    pair = next
  }

  function up(event) {
    if (lettingGo || !fingers.delete(event.pointerId)) return
    pair = pairNow()
  }

  surface.addEventListener('pointerdown', down, true)
  surface.addEventListener('pointermove', move, true)
  surface.addEventListener('pointerup', up, true)
  surface.addEventListener('pointercancel', up, true)
}
