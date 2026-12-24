/**
 * Coalesces concurrent/in-flight atomic ledger writes so N rapid mutations share at most one
 * in-flight write and one trailing write instead of queueing N full-ledger serializations.
 */
export class CoalescedWriter {
  private running = false
  private scheduled = false
  private current: Promise<void> = Promise.resolve()
  private pending: {
    promise: Promise<void>
    resolve: () => void
    reject: (error: unknown) => void
  } | null = null

  constructor(private readonly write: () => Promise<void>) {}

  /** Latest promise that settles once currently queued writes have completed. */
  get settled(): Promise<void> {
    return this.pending ? this.pending.promise : this.current
  }

  /** Whether any write is scheduled, queued, or currently running. */
  get hasPending(): boolean {
    return this.pending !== null || this.running || this.scheduled
  }

  /**
   * Queues a coalesced write: calls arriving in the same microtask or while a write is in flight
   * share a single trailing write and resolve only once a write containing their state completes.
   */
  request(): Promise<void> {
    if (!this.pending) {
      let resolve!: () => void
      let reject!: (error: unknown) => void
      const promise = new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
      promise.catch(() => {})
      this.pending = { promise, resolve, reject }
    }
    const promise = this.pending.promise
    if (!this.running && !this.scheduled) {
      this.scheduled = true
      queueMicrotask(() => {
        this.scheduled = false
        void this.pump()
      })
    }
    return promise
  }

  /** Waits until every queued and in-flight write has finished. */
  async drain(): Promise<void> {
    while (this.pending || this.running || this.scheduled) {
      const wait = this.pending?.promise ?? this.current
      await wait.catch(() => {})
      if (this.scheduled) await Promise.resolve()
    }
  }

  private async pump(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.pending) {
        const batch = this.pending
        this.pending = null
        const run = (async () => {
          try {
            await this.write()
            batch.resolve()
          } catch (error) {
            batch.reject(error)
          }
        })()
        this.current = run
        await run
      }
    } finally {
      this.running = false
    }
  }
}
