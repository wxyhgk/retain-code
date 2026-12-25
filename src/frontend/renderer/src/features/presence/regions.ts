// The parts of the window a place is in, told by where the reader's hand goes.

export type Region = 'thread' | 'panel'

const THREAD = '[data-kettu-region="thread"]'
const PANEL = '[data-kettu-region="side-panel"]'

/** Where in the window an event happened; null outside both, as in the composer or a menu. */
export function regionOf(target: EventTarget | null): Region | null {
  if (!(target instanceof Element)) return null
  if (target.closest(PANEL)) return 'panel'
  return target.closest(THREAD) ? 'thread' : null
}
