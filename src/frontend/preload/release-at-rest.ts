import { webFrame } from 'electron'

const CHECK_MS = 60_000
/** How long nobody has touched the window before it gives memory back. */
const REST_MS = 3 * 60_000
/** What the heap grows by, in KB, before an untouched window does so again. */
const REGROWN_KB = 48 * 1024
const INPUTS = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'focus'] as const

/**
 * Gives back what the page no longer uses once nobody has touched the window for a while. V8 and
 * Blink collect by how much a page allocates, so a window left alone after a busy hour keeps that
 * hour's garbage and empty pages. Freeing them takes tens of milliseconds, too long under a hand.
 */
export function releaseMemoryAtRest(): void {
  let touchedAt = Date.now()
  /** The heap's size after the last release, or null once the window was used again. */
  let restedKb: number | null = null
  const touch = (): void => {
    touchedAt = Date.now()
    restedKb = null
  }
  // The preload is typed for Node.js, which knows an event target but not `window`.
  const page = globalThis as unknown as EventTarget
  for (const type of INPUTS) page.addEventListener(type, touch, { capture: true, passive: true })
  setInterval(() => {
    if (Date.now() - touchedAt < REST_MS) return
    const heapKb = (): number => process.getHeapStatistics().totalHeapSize
    if (restedKb !== null && heapKb() < restedKb + REGROWN_KB) return
    webFrame.clearCache()
    restedKb = heapKb()
  }, CHECK_MS)
}
