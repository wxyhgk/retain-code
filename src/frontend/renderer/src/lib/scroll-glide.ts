// Glides a scroller to a place that may move again before it arrives, as the one another person
// scrolls does, or as content above it takes its real height.

/** How long the glide takes for most of the way, whatever its length. */
const SETTLE_MS = 110
/** Further away than this many views, it goes there at once. */
const FAR_VIEWS = 3
const THERE_PX = 0.75

export interface ScrollGlide {
  /** Goes to where `distance` is 0, asked before each frame; null while nothing is there yet. */
  to(distance: () => number | null, instant: boolean): void
  stop(): void
}

export function scrollGlide(scroller: () => HTMLElement | null): ScrollGlide {
  let frame = 0
  let way: (() => number | null) | null = null
  let last = 0

  const stop = (): void => {
    cancelAnimationFrame(frame)
    frame = 0
    way = null
  }
  const step = (now: number): void => {
    frame = 0
    const box = scroller()
    const left = way?.() ?? null
    if (!box || left === null || Math.abs(left) < THERE_PX) return stop()
    const share = 1 - Math.exp(-Math.min(64, now - last) / SETTLE_MS)
    last = now
    const from = box.scrollTop
    const by = left * share
    // A scroller keeps whole pixels on some displays: less than one would never arrive.
    box.scrollTop = from + (Math.abs(by) < 1 ? Math.sign(left) * Math.min(1, Math.abs(left)) : by)
    if (box.scrollTop === from) return stop()
    frame = requestAnimationFrame(step)
  }
  return {
    to(distance, instant) {
      const box = scroller()
      const left = distance()
      if (!box || left === null) return
      if (instant || Math.abs(left) > box.clientHeight * FAR_VIEWS) {
        stop()
        box.scrollTop += left
        return
      }
      way = distance
      if (frame) return
      last = performance.now()
      frame = requestAnimationFrame(step)
    },
    stop,
  }
}
