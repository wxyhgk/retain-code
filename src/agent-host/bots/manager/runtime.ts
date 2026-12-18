// The runtime state kept across restarts: what the parts hold in memory, written soon after a
// change and read back at startup.

import type { BotRequest } from '@shared/bots'
import type { BotRuntimeState } from '../storage'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

/** How long state changes gather before the runtime file is written once. */
const RUNTIME_SAVE_MS = 200

export class BotRuntime {
  runtimeWrite: Promise<void> = Promise.resolve()
  runtimeTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelReplies'
      | 'editing'
      | 'grants'
      | 'handoffState'
      | 'memories'
      | 'reports'
      | 'siblings'
      | 'webhooks'
    >,
  ) {}

  /** Puts back what the coordinator held between turns when the host stopped. */
  restoreRuntime(runtime: BotRuntimeState): void {
    this.parts.reports.pendingReports.clear()
    for (const [botId, ids] of Object.entries(runtime.pendingReports)) {
      if (!this.core.bots.has(botId)) continue
      const items = ids
        .map((id) => this.core.requests.get(id))
        .filter((r): r is BotRequest => r !== undefined)
      if (items.length > 0) this.parts.reports.pendingReports.set(botId, items)
    }
    this.parts.reports.unattendedRounds.clear()
    for (const [botId, rounds] of Object.entries(runtime.unattendedRounds)) {
      if (this.core.bots.has(botId)) this.parts.reports.unattendedRounds.set(botId, rounds)
    }
    this.parts.reports.unattendedLimitNoticed.clear()
    for (const botId of runtime.unattendedLimitNoticed) {
      if (this.core.bots.has(botId)) this.parts.reports.unattendedLimitNoticed.add(botId)
    }
    this.parts.channelReplies.channelReplies.clear()
    for (const [botId, replies] of Object.entries(runtime.channelReplies)) {
      if (this.core.bots.has(botId) && replies.length > 0)
        this.parts.channelReplies.channelReplies.set(botId, replies)
    }
    this.parts.channelReplies.chatTurnArmed.clear()
    for (const sessionId of runtime.chatTurnArmed)
      this.parts.channelReplies.chatTurnArmed.add(sessionId)
    this.parts.channelReplies.chatWaitNoticed.clear()
    for (const sessionId of runtime.chatWaitNoticed)
      this.parts.channelReplies.chatWaitNoticed.add(sessionId)
    this.parts.grants.temporaryGrants.clear()
    for (const [key, grants] of Object.entries(runtime.temporaryGrants)) {
      if (grants.length > 0) this.parts.grants.temporaryGrants.set(key, grants)
    }
    for (const [botId, slots] of Object.entries(runtime.mainTurnQueues)) {
      const kept = slots.filter(
        (slot) => slot.kind === 'other' || this.parts.handoffState.handoffs.has(slot.handoffId),
      )
      if (this.core.bots.has(botId) && kept.length > 0)
        this.parts.reports.mainTurnQueues.set(botId, kept)
    }
    for (const botId of runtime.mainTurnArmed) {
      if (this.core.bots.has(botId)) this.parts.reports.mainTurnArmed.add(botId)
    }
    this.parts.memories.memoryProposals.clear()
    for (const [botId, proposals] of Object.entries(runtime.memoryProposals)) {
      if (this.core.bots.has(botId) && proposals.length > 0)
        this.parts.memories.memoryProposals.set(botId, proposals)
    }
    this.parts.webhooks.webhookDeliveries.clear()
    for (const [botId, deliveries] of Object.entries(runtime.webhookDeliveries)) {
      const hooks = new Set((this.core.bots.get(botId)?.webhooks ?? []).map((hook) => hook.id))
      const kept = deliveries.filter((delivery) => hooks.has(delivery.webhookId))
      if (kept.length > 0) this.parts.webhooks.webhookDeliveries.set(botId, kept)
    }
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
  }

  private runtimeSnapshot(): BotRuntimeState {
    const byBot = <T, U>(map: Map<string, T>, pick: (value: T) => U): Record<string, U> =>
      Object.fromEntries([...map.entries()].map(([key, value]) => [key, pick(value)]))
    return {
      pendingReports: byBot(this.parts.reports.pendingReports, (items) => items.map((r) => r.id)),
      unattendedRounds: byBot(this.parts.reports.unattendedRounds, (n) => n),
      unattendedLimitNoticed: [...this.parts.reports.unattendedLimitNoticed],
      channelReplies: byBot(this.parts.channelReplies.channelReplies, (items) => [...items]),
      chatTurnArmed: [...this.parts.channelReplies.chatTurnArmed],
      chatWaitNoticed: [...this.parts.channelReplies.chatWaitNoticed],
      temporaryGrants: byBot(this.parts.grants.temporaryGrants, (items) => [...items]),
      mainTurnQueues: byBot(this.parts.reports.mainTurnQueues, (items) => [...items]),
      mainTurnArmed: [...this.parts.reports.mainTurnArmed],
      memoryProposals: byBot(this.parts.memories.memoryProposals, (items) => [...items]),
      webhookDeliveries: byBot(this.parts.webhooks.webhookDeliveries, (items) => [...items]),
      pausedCalls: byBot(this.parts.editing.pausedCalls, (items) => [...items]),
      temporarySshGrants: byBot(this.parts.grants.temporarySshGrants, (items) => [...items]),
      siblingBriefs: byBot(this.parts.siblings.siblingBriefs, (value) => ({ ...value })),
      siblingOpeningTurns: [...this.parts.siblings.siblingOpeningTurns],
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
}
