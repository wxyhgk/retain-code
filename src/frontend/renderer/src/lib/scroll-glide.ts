// Glides a scroller to a place that may move again before it arrives, as the one another person
// scrolls does, or as content above it takes its real height.

/** How long the glide takes for most of the way, whatever its length. */
const SETTLE_MS = 110
/** Further away than this many views, it goes there at once. */
const FAR_VIEWS = 3
const THERE_PX = 0.75
/** What comes into view is measured only then, which may move the place once more. */
const SETTLED_FRAMES = 8

export interface ScrollGlide {
  /** Goes to where `distance` is 0, asked before each frame; null while nothing is there yet. */
  to(distance: () => number | null, instant: boolean): void
  stop(): void
}

export function scrollGlide(scroller: () => HTMLElement | null): ScrollGlide {
  let frame = 0
  let way: (() => number | null) | null = null
  let atOnce = false
  let last = 0
  let still = 0

  const stop = (): void => {
    cancelAnimationFrame(frame)
    frame = 0
    way = null
  }
  const move = (box: HTMLElement, left: number, passed: number): void => {
    if (atOnce || Math.abs(left) > box.clientHeight * FAR_VIEWS) {
      box.scrollTop += left
      return
    }
    const by = left * (1 - Math.exp(-Math.min(64, passed) / SETTLE_MS))
    // A scroller keeps whole pixels on some displays: less than one would never arrive.
    box.scrollTop += Math.abs(by) < 1 ? Math.sign(left) * Math.min(1, Math.abs(left)) : by
  }
  const step = (now: number): void => {
    frame = 0
    const box = scroller()
    const left = way?.() ?? null
    if (!box || left === null) return stop()
    const from = box.scrollTop
    if (Math.abs(left) >= THERE_PX) move(box, left, now - last)
    last = now
    still = box.scrollTop === from ? still + 1 : 0
    if (still >= SETTLED_FRAMES) return stop()
    frame = requestAnimationFrame(step)
  }
  return {
    to(distance, instant) {
      way = distance
      atOnce = instant
      still = 0
      if (frame) return
      last = performance.now()
      frame = requestAnimationFrame(step)
    },
    stop,
  }
}
