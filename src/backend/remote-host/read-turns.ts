// The turns of one device's file reads. A page of pictures asks for all of them at once, and an
// older app does not hold any back, so what is past the limit waits here instead of being refused.

/** Reads that may wait; a device that asks for more is refused. */
const MAX_WAITING = 1_000

export class ReadTurns {
  private taken = 0
  private over = false
  private readonly waiting: ((granted: boolean) => void)[] = []

  constructor(private readonly max: number) {}

  /** Waits for a turn, which `leave` gives back. False when too many wait or the device left. */
  take(): Promise<boolean> {
    if (this.over || this.waiting.length >= MAX_WAITING) return Promise.resolve(false)
    if (this.taken < this.max) {
      this.taken++
      return Promise.resolve(true)
    }
    return new Promise((resolve) => this.waiting.push(resolve))
  }

  leave(): void {
    const next = this.waiting.shift()
    if (next) next(true)
    else this.taken--
  }

  /** The device's session ended: nothing waits any longer. */
  close(): void {
    this.over = true
    for (const wake of this.waiting.splice(0)) wake(false)
  }
}
