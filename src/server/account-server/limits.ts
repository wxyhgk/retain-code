// How often something may be tried within a while, by who tries it. Kept in memory alone.

const MAX_KEYS = 10_000

export class AttemptLimit {
  private readonly tries = new Map<string, { count: number; until: number }>()

  constructor(
    private readonly most: number,
    private readonly windowMs: number,
    private readonly now: () => number,
  ) {}

  /** How long `key` has to wait before its next try; 0 when it may try now. */
  wait(key: string): number {
    const entry = this.tries.get(key)
    if (!entry) return 0
    const left = entry.until - this.now()
    if (left <= 0) {
      this.tries.delete(key)
      return 0
    }
    return entry.count >= this.most ? left : 0
  }

  add(key: string): void {
    const entry = this.tries.get(key)
    if (entry && entry.until > this.now()) {
      entry.count++
      return
    }
    if (this.tries.size >= MAX_KEYS) this.sweep()
    this.tries.set(key, { count: 1, until: this.now() + this.windowMs })
  }

  undo(key: string): void {
    const entry = this.tries.get(key)
    if (entry && --entry.count <= 0) this.tries.delete(key)
  }

  clear(key: string): void {
    this.tries.delete(key)
  }

  private sweep(): void {
    const now = this.now()
    for (const [key, entry] of this.tries) if (entry.until <= now) this.tries.delete(key)
    // Still full of live ones: the oldest go first, as the map keeps them in order.
    for (const key of this.tries.keys()) {
      if (this.tries.size < MAX_KEYS) break
      this.tries.delete(key)
    }
  }
}
