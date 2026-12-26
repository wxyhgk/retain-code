// The turns of what a connection may do only so many times at once, such as reading files or
// sending them. What is past the limit waits here instead of being refused.

/** What may wait; a device that asks for more is refused. */
const MAX_WAITING = 1_000

export class Turns {
  private taken = 0
  private over = false
  private readonly waiting: { count: number; wake: (granted: boolean) => void }[] = []

  constructor(private readonly max: number) {}

  /**
   * Waits for `count` turns, which `leave` gives back; one that needs more than there are goes
   * alone. False when too many wait or the connection ended.
   */
  take(count = 1): Promise<boolean> {
    if (this.over || this.waiting.length >= MAX_WAITING) return Promise.resolve(false)
    if (this.waiting.length === 0 && this.fits(count)) {
      this.taken += count
      return Promise.resolve(true)
    }
    return new Promise((wake) => this.waiting.push({ count, wake }))
  }

  leave(count = 1): void {
    this.taken -= count
    while (this.waiting.length > 0 && this.fits(this.waiting[0]!.count)) {
      const next = this.waiting.shift()!
      this.taken += next.count
      next.wake(true)
    }
  }

  /** The connection ended: nothing waits any longer. */
  close(): void {
    this.over = true
    for (const { wake } of this.waiting.splice(0)) wake(false)
  }

  private fits(count: number): boolean {
    return this.taken === 0 || this.taken + count <= this.max
  }
}
