// Work that waits for other work: the requests it waits on, cycles refused, and failures passed on.

import { type Bot, BOT_TERMINAL_STATUSES, type BotRequest, botTaskIdOf } from '@shared/bots'
import { HostError, invalidParams } from '../../errors'
import type { BotHandoffRecord } from '../storage'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import { assertReplaceable } from '../replaced-work'

export class BotDependencies {
  constructor(
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'deliveries'
      | 'handoffState'
      | 'queue'
      | 'records'
      | 'views'
      | 'waits'
      | 'webhooks'
      | 'workState'
    >,
  ) {}

  /** The earlier request of this Bot that a dispatch says it redoes. */
  retriedRequest(botId: string, requestId: string): BotRequest {
    const request = this.core.requests.get(requestId)
    if (!request || request.botId !== botId) {
      throw invalidParams(`retry_of names no work of this Bot: ${requestId}.`)
    }
    return request
  }

  /** Refuses to redo a task whose latest attempt runs or is starting. */
  assertRetryable(retried: BotRequest): void {
    const taskId = botTaskIdOf(retried)
    for (const request of this.core.requests.values()) {
      if (request.supersededBy || request.botId !== retried.botId) continue
      if (botTaskIdOf(request) !== taskId || BOT_TERMINAL_STATUSES.has(request.status)) continue
      const starting =
        this.parts.webhooks.launching.has(request.id) ||
        this.parts.waits.activeRequestStarts.has(request.id)
      assertReplaceable(request, starting)
    }
  }

  /** The latest attempt of the task a request belongs to: the work that counts as its result. */
  private latestAttempt(request: BotRequest): BotRequest {
    let current = request
    const seen = new Set<string>()
    while (current.supersededBy && !seen.has(current.id)) {
      seen.add(current.id)
      const next = this.core.requests.get(current.supersededBy)
      if (!next) break
      current = next
    }
    return current
  }

  /**
   * The work a dispatch says it comes after, while it is not done yet; null once it is. Work that
   * ended without being done refuses the dispatch, since what came after it has nothing to go on.
   */
  awaitedRequest(botId: string, requestId: string): BotRequest | null {
    const named = this.core.requests.get(requestId)
    if (!named || named.botId !== botId) {
      throw invalidParams(`after names no work of this Bot: ${requestId}.`)
    }
    const before = this.latestAttempt(named)
    if (before.status === 'delivered') return null
    if (BOT_TERMINAL_STATUSES.has(before.status)) {
      throw new HostError(
        'conflict',
        `The work to wait for ("${before.title}", ${before.id}) ended ${before.status}; it was not done.`,
      )
    }
    return before
  }

  /**
   * Walks non-writer `waitsFor` edges (resolving `latestAttempt()` at each hop) to detect whether
   * queuing behind `before` while optionally superseding `retried` would form or enter a cycle.
   * Side-effect-free so rejected dispatches never mutate existing requests or `supersededBy` links.
   */
  private findDependencyCycle(
    retried: BotRequest | null,
    before: BotRequest | null,
  ): BotRequest | null {
    if (!before) return null
    const retriedTaskId = retried ? botTaskIdOf(retried) : null
    const visitedIds = new Set<string>()
    const visitedTasks = new Set<string>()
    let current: BotRequest | undefined = this.latestAttempt(before)
    while (current) {
      const taskId = botTaskIdOf(current)
      if (retriedTaskId !== null && taskId === retriedTaskId) return current
      if (visitedIds.has(current.id) || visitedTasks.has(taskId)) return current
      visitedIds.add(current.id)
      visitedTasks.add(taskId)
      if (!current.waitsFor || current.waitsForWriter) return null
      const named = this.core.requests.get(current.waitsFor)
      if (!named) return null
      current = this.latestAttempt(named)
    }
    return null
  }

  assertNoDependencyCycle(retried: BotRequest | null, before: BotRequest | null): void {
    const cycle = this.findDependencyCycle(retried, before)
    if (!cycle) return
    if (retried && botTaskIdOf(cycle) === botTaskIdOf(retried)) {
      throw invalidParams(
        `Circular dependency: retry_of ${retried.id} cannot wait after ${before!.id} because "${cycle.title}" (${cycle.id}) depends on the same task.`,
      )
    }
    throw invalidParams(
      `Circular dependency: after ${before!.id} leads into a circular dependency at "${cycle.title}" (${cycle.id}).`,
    )
  }

  /** Where queued work stands with the work it waits for: still waiting, free to go, or stranded. */
  awaitedState(
    request: BotRequest,
  ):
    | { kind: 'wait' }
    | { kind: 'go' }
    | { kind: 'fail'; before: BotRequest }
    | { kind: 'cycle'; before: BotRequest } {
    if (!request.waitsFor) return { kind: 'go' }
    const named = this.core.requests.get(request.waitsFor)
    if (request.waitsForWriter) {
      return named && this.parts.queue.holdsFolder(named) ? { kind: 'wait' } : { kind: 'go' }
    }
    // Gone from the ledger only long after it ended: nothing is left to wait for.
    if (!named) return { kind: 'go' }
    const before = this.latestAttempt(named)
    if (before.status === 'delivered') return { kind: 'go' }
    if (BOT_TERMINAL_STATUSES.has(before.status)) return { kind: 'fail', before }
    if (this.findDependencyCycle(request, before)) return { kind: 'cycle', before }
    return { kind: 'wait' }
  }

  /**
   * Queues new work behind earlier work, taking no slot until that work is done; with `writer`,
   * until the work changing files in the same folder ends, done or not.
   */
  async queueBehind(
    bot: Bot,
    request: BotRequest,
    before: BotRequest,
    linkedHandoff: BotHandoffRecord | null,
    options?: { writer?: boolean },
  ): Promise<void> {
    this.parts.queue.waitBehind(request, before, options?.writer === true)
    this.parts.queue.markQueued(request)
    await this.parts.records.persistRequests()
    if (linkedHandoff) {
      await this.parts.handoffState.persistHandoffs()
      await this.parts.handoffState.syncHandoffEntry(linkedHandoff)
    }
    this.parts.deliveries.syncMainDispatchCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(bot)
  }

  /** The work queued work waited for ended without being done, so it fails too. */
  async failAwaited(bot: Bot, request: BotRequest, before: BotRequest): Promise<void> {
    const now = this.core.now()
    request.status = 'failed'
    request.error = `The work it waited for ("${before.title}") was not done.`
    request.endedAt = now
    request.updatedAt = now
    this.parts.queue.clearWait(request)
    await this.parts.workState.finishRequest(bot, request, 'queued')
  }

  /** Queued work belongs to a circular `after` dependency chain and can never start. */
  async failCyclicWait(bot: Bot, request: BotRequest, before: BotRequest): Promise<void> {
    const now = this.core.now()
    request.status = 'failed'
    request.error = `Circular dependency with "${before.title}" (${before.id}) prevents queued work from starting.`
    request.endedAt = now
    request.updatedAt = now
    this.parts.queue.clearWait(request)
    await this.parts.workState.finishRequest(bot, request, 'queued')
  }
}
