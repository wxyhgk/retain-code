// The runtime state kept across restarts: what the parts hold in memory, written soon after a
// change and read back at startup.

import type { BotRuntimeState } from '../storage'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { RUNTIME_SAVE_MS } from '../manager-timings'
import type { BotWebhookDelivery, BotRequest } from '@shared/bots'

export class BotRuntime {
  private runtimeWrite: Promise<void> = Promise.resolve()
  private runtimeTimer: ReturnType<typeof setTimeout> | null = null

  /** The runtime state when the app began to end, before what is only in memory was cleared. */
  private lastRuntime: BotRuntimeState | null = null

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sshAccessChanged'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelInbound'
      | 'channelReplies'
      | 'chats'
      | 'deliveries'
      | 'deliveryActions'
      | 'editing'
      | 'grants'
      | 'handoffState'
      | 'mainTurns'
      | 'memories'
      | 'reports'
      | 'siblings'
      | 'webhookCalls'
      | 'webhookSessions'
    >,
  ) {}

  /** Puts back what the coordinator held between turns when the host stopped. */
  restoreRuntime(
    runtime: BotRuntimeState,
    webhookCalls: readonly { botId: string; call: BotWebhookDelivery }[],
  ): void {
    this.parts.reports.pendingReports.clear()
    for (const [botId, ids] of Object.entries(runtime.pendingReports)) {
      if (!this.core.bots.has(botId)) continue
      const items = ids
        .map((id) => this.core.requests.get(id))
        .filter(
          (r): r is BotRequest =>
            r !== undefined && this.parts.deliveries.shouldScheduleRoutineReport(r),
        )
      if (items.length > 0) this.parts.reports.pendingReports.set(botId, items)
    }
    this.parts.reports.unattendedRounds.clear()
    this.parts.reports.unattendedRoundsResetGen.clear()
    for (const [botId, rounds] of Object.entries(runtime.unattendedRounds)) {
      if (this.core.bots.has(botId)) this.parts.reports.unattendedRounds.set(botId, rounds)
    }
    this.parts.reports.unattendedLimitNoticed.clear()
    for (const botId of runtime.unattendedLimitNoticed) {
      if (this.core.bots.has(botId)) this.parts.reports.unattendedLimitNoticed.add(botId)
    }
    this.parts.channelReplies.channelReplies.restore(runtime)
    this.parts.grants.temporaryGrants.clear()
    for (const [key, grants] of Object.entries(runtime.temporaryGrants)) {
      if (grants.length > 0) this.parts.grants.temporaryGrants.set(key, grants)
    }
    this.parts.mainTurns.restore(
      runtime,
      (botId, sessionId) => {
        const bot = this.core.bots.get(botId)
        return (
          (sessionId
            ? bot && this.parts.chats.openChatOf(bot, sessionId)?.sessionId
            : bot?.mainSessionId) ?? null
        )
      },
      (slot) => slot.kind === 'other' || this.parts.handoffState.handoffs.has(slot.handoffId),
    )
    this.parts.memories.memoryProposals.clear()
    for (const [botId, proposals] of Object.entries(runtime.memoryProposals)) {
      if (this.core.bots.has(botId) && proposals.length > 0)
        this.parts.memories.memoryProposals.set(botId, proposals)
    }
    this.parts.webhookCalls.restore(
      webhookCalls,
      Object.entries(runtime.webhookDeliveries).flatMap(([botId, calls]) =>
        calls.map((call) => ({ botId, call })),
      ),
      (botId, webhookId) =>
        this.core.bots.get(botId)?.webhooks?.some((hook) => hook.id === webhookId) === true,
    )
    this.parts.webhookSessions.restore(runtime.webhookSessions)
    this.parts.channelInbound.waiting.restore(runtime.channelWaiting, (botId) =>
      this.core.bots.has(botId),
    )
    this.parts.editing.pausedCalls.clear()
    for (const [botId, calls] of Object.entries(runtime.pausedCalls)) {
      if (this.core.bots.has(botId) && calls.length > 0)
        this.parts.editing.pausedCalls.set(botId, calls)
    }
    this.parts.grants.temporarySshGrants.clear()
    for (const [key, grants] of Object.entries(runtime.temporarySshGrants)) {
      if (grants.length > 0) this.parts.grants.temporarySshGrants.set(key, grants)
    }
    this.parts.siblings.siblingBriefs.clear()
    for (const [sessionId, brief] of Object.entries(runtime.siblingBriefs)) {
      this.parts.siblings.siblingBriefs.set(sessionId, brief)
    }
    this.parts.siblings.siblingOpeningTurns.clear()
    for (const sessionId of runtime.siblingOpeningTurns) {
      this.parts.siblings.siblingOpeningTurns.add(sessionId)
    }
    this.parts.deliveryActions.heldCleanups.restore(runtime.heldCleanups)
  }

  private runtimeSnapshot(): BotRuntimeState {
    const byBot = <T, U>(map: Map<string, T>, pick: (value: T) => U): Record<string, U> =>
      Object.fromEntries([...map.entries()].map(([key, value]) => [key, pick(value)]))
    return {
      pendingReports: byBot(this.parts.reports.pendingReports, (items) => items.map((r) => r.id)),
      unattendedRounds: byBot(this.parts.reports.unattendedRounds, (n) => n),
      unattendedLimitNoticed: [...this.parts.reports.unattendedLimitNoticed],
      ...this.parts.channelReplies.channelReplies.snapshot(),
      temporaryGrants: byBot(this.parts.grants.temporaryGrants, (items) => [...items]),
      ...this.parts.mainTurns.snapshot((sessionId) => this.parts.chats.botIdOfChat(sessionId)),
      memoryProposals: byBot(this.parts.memories.memoryProposals, (items) => [...items]),
      webhookDeliveries: this.parts.webhookCalls.waiting(),
      webhookSessions: this.parts.webhookSessions.snapshot(),
      channelWaiting: this.parts.channelInbound.waiting.snapshot(),
      pausedCalls: byBot(this.parts.editing.pausedCalls, (items) => [...items]),
      temporarySshGrants: byBot(this.parts.grants.temporarySshGrants, (items) => [...items]),
      siblingBriefs: byBot(this.parts.siblings.siblingBriefs, (value) => ({ ...value })),
      siblingOpeningTurns: [...this.parts.siblings.siblingOpeningTurns],
      heldCleanups: this.parts.deliveryActions.heldCleanups.snapshot(),
    }
  }

  sshAccessChanged(): void {
    if (this.core.loaded && !this.core.disposed) this.deps.sshAccessChanged?.()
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

  /** Saves the messages in line; while the app ends, into the state as it was when that began. */
  saveWaitingMessages(): Promise<void> {
    if (!this.core.disposed) return this.saveRuntimeNow()
    const { lastRuntime } = this
    if (!lastRuntime) return this.runtimeWrite
    return this.writeRuntime({
      ...lastRuntime,
      webhookSessions: this.parts.webhookSessions.snapshot(),
      channelWaiting: this.parts.channelInbound.waiting.snapshot(),
    })
  }

  saveRuntimeNow(options?: {
    force?: boolean
    webhookDeliveries?: BotRuntimeState['webhookDeliveries']
  }): Promise<void> {
    if (this.core.disposed && !options?.force) return this.runtimeWrite
    const snapshot = this.runtimeSnapshot()
    if (options?.webhookDeliveries) snapshot.webhookDeliveries = options.webhookDeliveries
    return this.writeRuntime(snapshot)
  }

  private writeRuntime(snapshot: BotRuntimeState): Promise<void> {
    const run = () => this.core.storage.saveRuntime(snapshot)
    this.runtimeWrite = this.runtimeWrite.then(run, run).catch((error: unknown) => {
      this.deps.log('warn', `Could not save bot runtime state: ${String(error)}`)
    })
    return this.runtimeWrite
  }

  /** The write of the runtime file in flight, for shutdown to wait for. */
  writes(): Promise<void>[] {
    return [this.runtimeWrite]
  }

  /** Keeps the state as the app began to end, with the calls an older version still reads. */
  keepLast(webhookDeliveries: BotRuntimeState['webhookDeliveries']): void {
    if (this.core.loaded) this.lastRuntime = { ...this.runtimeSnapshot(), webhookDeliveries }
  }

  /** Stops a save that was due; true when one was, so shutdown writes the state once more. */
  cancelSave(): boolean {
    const due = this.runtimeTimer !== null
    if (this.runtimeTimer) clearTimeout(this.runtimeTimer)
    this.runtimeTimer = null
    return due
  }
}
