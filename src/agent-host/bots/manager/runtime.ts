// The runtime state kept across restarts: what the parts hold in memory, written soon after a
// change and read back at startup.

import type { BotRuntimeState } from '../storage'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

/** How long state changes gather before the runtime file is written once. */
const RUNTIME_SAVE_MS = 200

export class BotRuntime {
  private runtimeWrite: Promise<void> = Promise.resolve()
  private runtimeTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'channelReplies' | 'editing' | 'grants' | 'memories' | 'reports' | 'siblings' | 'webhooks'
    >,
  ) {}

  /** Puts back what the coordinator held between turns when the host stopped. */
  restoreRuntime(runtime: BotRuntimeState): void {
    this.parts.reports.restoreRuntime(runtime)
    this.parts.channelReplies.restoreRuntime(runtime)
    this.parts.grants.restoreRuntime(runtime)
    this.parts.memories.restoreRuntime(runtime)
    this.parts.webhooks.restoreRuntime(runtime)
    this.parts.editing.restoreRuntime(runtime)
    this.parts.siblings.restoreRuntime(runtime)
  }

  private runtimeSnapshot(): BotRuntimeState {
    const reports = this.parts.reports.runtimeState()
    const replies = this.parts.channelReplies.runtimeState()
    const grants = this.parts.grants.runtimeState()
    const siblings = this.parts.siblings.runtimeState()
    return {
      pendingReports: reports.pendingReports,
      unattendedRounds: reports.unattendedRounds,
      unattendedLimitNoticed: reports.unattendedLimitNoticed,
      channelReplies: replies.channelReplies,
      chatTurnArmed: replies.chatTurnArmed,
      chatWaitNoticed: replies.chatWaitNoticed,
      temporaryGrants: grants.temporaryGrants,
      mainTurnQueues: reports.mainTurnQueues,
      mainTurnArmed: reports.mainTurnArmed,
      memoryProposals: this.parts.memories.runtimeState().memoryProposals,
      webhookDeliveries: this.parts.webhooks.runtimeState().webhookDeliveries,
      pausedCalls: this.parts.editing.runtimeState().pausedCalls,
      temporarySshGrants: grants.temporarySshGrants,
      siblingBriefs: siblings.siblingBriefs,
      siblingOpeningTurns: siblings.siblingOpeningTurns,
    }
  }

  /** Writes the runtime state soon, once for a burst of changes. */
  saveRuntimeSoon(): void {
    if (!this.core.loaded || this.core.disposed || this.runtimeTimer) return
    this.runtimeTimer = setTimeout(() => {
      this.runtimeTimer = null
      if (this.core.disposed) return
      void this.saveRuntimeNow()
    }, RUNTIME_SAVE_MS)
    this.runtimeTimer.unref?.()
  }

  saveRuntimeNow(options?: { force?: boolean }): Promise<void> {
    if (this.core.disposed && !options?.force) return this.runtimeWrite
    const snapshot = this.runtimeSnapshot()
    const run = () => this.core.storage.saveRuntime(snapshot)
    this.runtimeWrite = this.runtimeWrite.then(run, run).catch((error: unknown) => {
      this.deps.log('warn', `Could not save bot runtime state: ${String(error)}`)
    })
    return this.runtimeWrite
  }

  /** Stops a save that was due; true when one was, so shutdown writes the state once more. */
  cancelSave(): boolean {
    const flush = this.runtimeTimer !== null && this.core.loaded
    if (this.runtimeTimer) {
      clearTimeout(this.runtimeTimer)
      this.runtimeTimer = null
    }
    return flush
  }

  /** The write of the runtime file in flight, for shutdown to wait for. */
  writes(): Promise<void>[] {
    return [this.runtimeWrite]
  }
}
