// Updating the daemon by itself: looks for a release now and then, downloads it and installs it once
// nothing runs, as a daemon has no quit to wait for.

import type { UpdateStatus } from '@shared/updates'
import type { DaemonUpdater } from './remote-updater'

const FIRST_CHECK_MS = 2 * 60_000
const CHECK_INTERVAL_MS = 60 * 60_000
/** A download that broke off goes on where it stopped. */
const RETRY_MS = 10 * 60_000

export interface AutomaticUpdatesDeps {
  updater: Pick<
    DaemonUpdater,
    'supported' | 'getStatus' | 'check' | 'updateWhenIdle' | 'waitsByItself' | 'cancel'
  >
  /** The owner's setting. */
  enabled(): boolean
  /** Whether a release was put back here before, as it did not start. */
  failed(version: string): Promise<boolean>
  firstMs?: number
}

function offered({ state }: UpdateStatus): string | null {
  return state.kind === 'available' || state.kind === 'ready' ? state.version : null
}

export class AutomaticUpdates {
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  /** The release whose update the owner stopped. */
  private held: string | null = null

  constructor(private readonly deps: AutomaticUpdatesDeps) {}

  start(): void {
    if (this.deps.updater.supported) this.schedule(this.deps.firstMs ?? FIRST_CHECK_MS)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
  }

  settingsChanged(): void {
    if (!this.deps.enabled() && this.deps.updater.waitsByItself) this.deps.updater.cancel('local')
  }

  private schedule(ms: number): void {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      void this.run()
        .catch(() => RETRY_MS)
        .then((next) => this.schedule(next))
    }, ms)
    this.timer.unref?.()
  }

  /** One look for a release; resolves with how long to wait for the next. */
  async run(): Promise<number> {
    const { updater } = this.deps
    if (!this.deps.enabled()) return CHECK_INTERVAL_MS
    const before = updater.getStatus()
    if (before.phase === 'cancelled') this.held = offered(before)
    // Someone else's update, or one of ours still going.
    const status = await updater.check()
    if (status.phase === 'failed') return RETRY_MS
    const version = offered(status)
    if (
      version &&
      version !== this.held &&
      version !== status.dismissed &&
      (status.phase === 'available' || status.phase === 'ready') &&
      this.deps.enabled() &&
      !(await this.deps.failed(version))
    ) {
      updater.updateWhenIdle()
      return RETRY_MS
    }
    return CHECK_INTERVAL_MS
  }
}
