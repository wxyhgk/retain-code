// Reports of finished work to a Bot's main session: gathered, debounced, sent as turns, and the
// turns kept in order.

import type { AgentId } from '@shared/agents'
import { type Bot, BOT_TERMINAL_STATUSES, type BotRequest } from '@shared/bots'
import type { FromSession, StopReason } from '@shared/thread'
import { t } from '../../i18n'
import type { BotHandoffRecord } from '../storage'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import { WatchedMap, WatchedSet } from '../manager-state'
import type { BotManagerDeps } from '../manager-deps'
import { REPORT_DEBOUNCE_MS } from '../manager-timings'
import { workReportText, isArchivedOrMissingChatError } from '../work-notices'

export class BotReports {
  /** Consecutive unattended report wakeups since the last user message. */
  readonly unattendedRounds = new WatchedMap<string, number>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )

  /** Monotonic per-Bot reset generation so failed async sends never roll back across a user reset. */
  readonly unattendedRoundsResetGen = new Map<string, number>()
  /** Bots that already posted the visible pause notice for the current unattended streak. */
  readonly unattendedLimitNoticed = new WatchedSet<string>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )
  /** Coalesced completion reports and debounce timers per Bot. */
  readonly pendingReports = new WatchedMap<string, BotRequest[]>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )
  readonly reportTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 正在执行异步汇报投递的 Bot 计数表，用于在防抖取出到送达主会话之间保持主会话活跃不被误释放。 */
  readonly flushingReports = new Map<string, number>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'agents' | 'log' | 'reportDebounceMs' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'channelInbound'
      | 'chats'
      | 'deliveries'
      | 'deliveryActions'
      | 'handoffState'
      | 'handoffs'
      | 'levels'
      | 'mainTurns'
      | 'queries'
      | 'runtime'
      | 'stops'
    >,
  ) {}

  dropPendingReport(botId: string, requestId: string): boolean {
    const list = this.pendingReports.get(botId)
    if (!list || list.length === 0) return false
    const next = list.filter((item) => item.id !== requestId)
    if (next.length === list.length) return false
    if (next.length > 0) {
      this.pendingReports.set(botId, next)
    } else {
      this.pendingReports.delete(botId)
      const timer = this.reportTimers.get(botId)
      if (timer) {
        clearTimeout(timer)
        this.reportTimers.delete(botId)
      }
    }
    return true
  }

  dropQueuedMainReports(
    botId: string,
    mainSessionId: string,
    stoppedSessionIds: readonly string[],
    hostId: string | null,
  ): number {
    if (stoppedSessionIds.length === 0 || !this.deps.sessions.dropPendingReports) return 0
    const dropped = this.deps.sessions.dropPendingReports(mainSessionId, stoppedSessionIds, hostId)
    if (dropped <= 0) return 0
    const rounds = this.unattendedRounds.get(botId) ?? 0
    if (rounds > 0) {
      const nextRounds = Math.max(0, rounds - dropped)
      if (nextRounds === 0) this.unattendedRounds.delete(botId)
      else this.unattendedRounds.set(botId, nextRounds)
    }
    this.parts.mainTurns.dropOthers(mainSessionId, dropped)
    return dropped
  }

  /** Coalesces near-simultaneous completions into one wakeup message to the Bot main thread. */
  scheduleMainReport(bot: Bot, finished: BotRequest): boolean {
    // A job another session handed over reports to that session through its hand-off.
    if (finished.source.kind === 'handoff') return false
    if (!this.parts.deliveries.shouldScheduleRoutineReport(finished)) return false
    if (!this.parts.chats.chatSessionOfRequest(bot, finished) || bot.paused) return false
    const list = this.pendingReports.get(bot.id) ?? []
    const existingIdx = list.findIndex((item) => item.id === finished.id)
    if (existingIdx >= 0) list[existingIdx] = finished
    else list.push(finished)
    this.pendingReports.set(bot.id, list)
    this.armReportTimer(bot.id)
    return true
  }

  private armReportTimer(botId: string): void {
    if (this.core.disposed || this.reportTimers.has(botId)) return
    const delay = this.deps.reportDebounceMs ?? REPORT_DEBOUNCE_MS
    const timer = setTimeout(() => {
      this.reportTimers.delete(botId)
      if (this.core.disposed) return
      void this.flushMainReports(botId)
    }, delay)
    this.reportTimers.set(botId, timer)
  }

  private async flushMainReports(botId: string): Promise<void> {
    if (this.core.disposed) return
    const touched = new Set<string>()
    this.flushingReports.set(botId, (this.flushingReports.get(botId) ?? 0) + 1)
    try {
      await this.flushMainReportsInner(botId, touched)
    } finally {
      const left = (this.flushingReports.get(botId) ?? 1) - 1
      if (left <= 0) this.flushingReports.delete(botId)
      else this.flushingReports.set(botId, left)
      for (const sessionId of touched) {
        this.deps.sessions.refreshRelease?.(sessionId)
      }
      if (!this.core.disposed) this.parts.channelInbound.waiting.wakeAll()
    }
  }

  private async flushMainReportsInner(botId: string, touched: Set<string>): Promise<void> {
    if (this.core.disposed) return
    const rawItems = this.pendingReports.get(botId)
    this.pendingReports.delete(botId)
    if (!rawItems || rawItems.length === 0) return

    const deferred: BotRequest[] = []
    const items: BotRequest[] = []
    for (const item of rawItems) {
      if (
        !BOT_TERMINAL_STATUSES.has(item.status) ||
        item.status === 'cancelled' ||
        item.archivedAt !== null ||
        !this.parts.deliveries.shouldScheduleRoutineReport(item)
      ) {
        continue
      }
      if (item.sessionId && this.parts.stops.isStoppingSession(item.targetHostId, item.sessionId)) {
        deferred.push(item)
        continue
      }
      items.push(item)
    }
    if (deferred.length > 0) {
      const current = this.pendingReports.get(botId) ?? []
      this.pendingReports.set(botId, [...deferred, ...current])
    }

    const reportedCandidates = [...items]
    for (const item of reportedCandidates) {
      this.parts.deliveries.reportingRequests.set(
        item.id,
        (this.parts.deliveries.reportingRequests.get(item.id) ?? 0) + 1,
      )
    }
    try {
      await this.dispatchFlushedMainReports(botId, rawItems, items, deferred, touched)
    } finally {
      for (const item of reportedCandidates) {
        const left = (this.parts.deliveries.reportingRequests.get(item.id) ?? 1) - 1
        if (left <= 0) this.parts.deliveries.reportingRequests.delete(item.id)
        else this.parts.deliveries.reportingRequests.set(item.id, left)
      }
    }
    if (this.core.disposed) return
    for (const item of reportedCandidates) {
      // Archiving one saves the requests, which may let the next of them go from memory.
      await this.core.requests.recall([item.id])
      if (this.core.disposed) return
      const latest = this.core.requests.get(item.id)
      if (latest && this.parts.deliveryActions.canAutoArchiveFinishedWork(latest)) {
        await this.parts.deliveryActions.maybeAutoArchiveFinishedWork(latest)
      }
    }
  }

  private async dispatchFlushedMainReports(
    botId: string,
    rawItems: readonly BotRequest[],
    items: BotRequest[],
    deferred: readonly BotRequest[],
    touched: Set<string>,
  ): Promise<void> {
    const deferredIds = new Set(deferred.map((r) => r.id))
    const settledIds = new Set(rawItems.filter((r) => !deferredIds.has(r.id)).map((r) => r.id))
    const readyHandoffs = [...this.parts.handoffState.handoffs.values()]
      .filter(
        (h) =>
          h.botId === botId &&
          !this.parts.handoffs.startingHandoffs.has(h.id) &&
          h.phase === 'waiting_requests' &&
          h.requestIds.some((id) => settledIds.has(id)) &&
          !this.parts.handoffState.hasActiveHandoffRequests(h) &&
          !this.hasPendingMainReportForHandoff(botId, h) &&
          !this.parts.handoffState.hasActiveChildHandoffs(h),
      )
      .sort((a, b) => a.createdAt - b.createdAt)

    const bot = this.core.bots.get(botId)
    if (bot) {
      for (const raw of rawItems) {
        const chatSessionId = this.parts.chats.chatSessionOfRequest(bot, raw)
        if (chatSessionId) touched.add(chatSessionId)
      }
    }
    if (bot && !bot.paused) {
      // Work a chat other than the main one handed out reports back to that chat.
      const byChat = new Map<string, { chatSessionId: string; chatItems: BotRequest[] }>()
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]!
        const chatSessionId = this.parts.chats.chatSessionOfRequest(bot, item)
        if (!chatSessionId || chatSessionId === bot.mainSessionId) continue
        items.splice(i, 1)
        // What one person asked for in a group is told apart from what another did.
        const { access = '', role = '', askedIn } = this.parts.queries.askerOf(item)
        const where = [askedIn?.chatId ?? '', askedIn?.topicId ?? '']
        const key = [chatSessionId, access, role, ...where].join('\n')
        const chatItems = [item, ...(byChat.get(key)?.chatItems ?? [])]
        byChat.set(key, { chatSessionId, chatItems })
      }
      for (const { chatSessionId, chatItems } of byChat.values()) {
        if (this.core.disposed) return
        touched.add(chatSessionId)
        await this.reportToChat(bot, chatSessionId, chatItems, touched)
      }
    }
    const currentBot = this.core.bots.get(botId)
    if (items.length === 0) {
      if (currentBot?.mainSessionId) touched.add(currentBot.mainSessionId)
      for (const handoff of readyHandoffs) {
        await this.parts.handoffState.settleHandoffFromRequests(handoff)
      }
      return
    }

    if (
      !currentBot ||
      !currentBot.mainSessionId ||
      currentBot.paused ||
      !this.parts.chats.isChatSessionActive(currentBot, currentBot.mainSessionId)
    ) {
      if (currentBot?.mainSessionId) touched.add(currentBot.mainSessionId)
      for (const handoff of readyHandoffs) {
        await this.parts.handoffState.settleHandoffFromRequests(handoff)
      }
      return
    }
    const mainSessionId = currentBot.mainSessionId
    touched.add(mainSessionId)

    const rounds = this.unattendedRounds.get(botId) ?? 0
    if (
      currentBot.limits.maxUnattendedRounds !== null &&
      rounds >= currentBot.limits.maxUnattendedRounds
    ) {
      this.deps.log(
        'warn',
        `Bot ${currentBot.id} reached unattended report limit (${currentBot.limits.maxUnattendedRounds}); waiting for user input.`,
      )
      if (!this.unattendedLimitNoticed.has(currentBot.id)) {
        this.unattendedLimitNoticed.add(currentBot.id)
        try {
          await this.deps.sessions.addNotice?.(mainSessionId, {
            severity: 'info',
            title: t('notice.botReportsPaused.title'),
            description: t('notice.botReportsPaused.description', {
              count: currentBot.limits.maxUnattendedRounds,
            }),
            cause: 'reports_paused',
          })
        } catch (error: unknown) {
          this.deps.log(
            'warn',
            `Failed to post unattended limit notice for bot ${currentBot.id}: ${String(error)}`,
          )
        }
      }
      for (const handoff of readyHandoffs) {
        await this.parts.handoffState.settleHandoffFromRequests(handoff)
      }
      return
    }
    const resetGen = this.unattendedRoundsResetGen.get(botId) ?? 0
    this.unattendedRounds.set(botId, rounds + 1)

    const reportText = workReportText(
      items,
      this.parts.chats.redirectedReportOptions(currentBot, mainSessionId, items),
    )

    const reportFrom = this.mainReportFrom(currentBot, items)

    const exclusiveHandoff =
      readyHandoffs.length === 1 && items.every((r) => readyHandoffs[0]!.requestIds.includes(r.id))
        ? readyHandoffs[0]!
        : null

    if (exclusiveHandoff) {
      exclusiveHandoff.phase = 'awaiting_summary'
      exclusiveHandoff.updatedAt = this.core.now()
      await this.parts.handoffState.persistHandoffs()
      if (this.core.disposed) return
      this.parts.mainTurns.enqueue(mainSessionId, {
        kind: 'handoff_summary',
        handoffId: exclusiveHandoff.id,
      })
      this.parts.mainTurns.arm(mainSessionId)
      try {
        await this.deps.sessions.sendMessage(mainSessionId, [{ type: 'text', text: reportText }], {
          kettu: true,
          from: reportFrom,
        })
      } catch (error: unknown) {
        this.parts.chats.rollbackUnattendedRound(currentBot.id, resetGen)
        if (this.core.disposed) return
        this.deps.log('warn', `Failed to deliver report to bot ${currentBot.id}: ${String(error)}`)
        this.parts.mainTurns.removeHandoff(exclusiveHandoff.id)
        this.parts.mainTurns.disarmIdle(mainSessionId)
        await this.parts.handoffState.settleHandoffFromRequests(exclusiveHandoff)
      }
      return
    }

    // Multiple handoffs (or unrelated work items) finished in the same batch: settle each ready
    // handoff from its own linked work requests so summaries never leak across source sessions.
    for (const handoff of readyHandoffs) {
      if (this.core.disposed) return
      await this.parts.handoffState.settleHandoffFromRequests(handoff)
    }

    if (this.core.disposed) return
    const pushedOther = this.parts.mainTurns.enqueue(mainSessionId, { kind: 'other' })
    this.parts.mainTurns.arm(mainSessionId)
    await this.deps.sessions
      .sendMessage(mainSessionId, [{ type: 'text', text: reportText }], {
        kettu: true,
        from: reportFrom,
      })
      .catch((error: unknown) => {
        this.parts.chats.rollbackUnattendedRound(currentBot.id, resetGen)
        this.deps.log('warn', `Failed to deliver report to bot ${currentBot.id}: ${String(error)}`)
        this.parts.mainTurns.takeBackOther(mainSessionId, pushedOther)
      })
  }

  /**
   * Wakes a chat other than the main one with the outcome of work it handed out.
   * If that sibling chat was archived or removed before delivery, falls back to the Bot's active
   * default main chat with a clear redirection note; rolls back `unattendedRounds` on failure.
   */
  private async reportToChat(
    bot: Bot,
    chatSessionId: string,
    items: readonly BotRequest[],
    touched: Set<string>,
  ): Promise<void> {
    const currentBot = this.core.bots.get(bot.id)
    if (!currentBot || currentBot.paused) {
      this.deps.sessions.refreshRelease?.(chatSessionId)
      return
    }
    if (!this.parts.chats.isChatSessionActive(currentBot, chatSessionId)) {
      const reason = this.parts.chats.unavailableChatReason(currentBot, chatSessionId)
      await this.deliverRedirectedReportToMain(currentBot, chatSessionId, items, reason, touched, {
        roundClaimed: false,
      })
      this.deps.sessions.refreshRelease?.(chatSessionId)
      return
    }

    const rounds = this.unattendedRounds.get(currentBot.id) ?? 0
    if (
      currentBot.limits.maxUnattendedRounds !== null &&
      rounds >= currentBot.limits.maxUnattendedRounds
    ) {
      this.deps.sessions.refreshRelease?.(chatSessionId)
      return
    }
    const resetGen = this.unattendedRoundsResetGen.get(currentBot.id) ?? 0
    this.unattendedRounds.set(currentBot.id, rounds + 1)
    try {
      await this.deps.sessions.sendMessage(
        chatSessionId,
        [{ type: 'text', text: workReportText(items) }],
        {
          kettu: true,
          from: {
            ...this.mainReportFrom(currentBot, items),
            ...(this.parts.levels.outsideChatOf(currentBot, chatSessionId)
              ? this.parts.queries.askerOf(items[0]!)
              : {}),
          },
        },
      )
    } catch (error: unknown) {
      if (this.core.disposed) {
        this.parts.chats.rollbackUnattendedRound(currentBot.id, resetGen)
        return
      }
      const latestBot = this.core.bots.get(currentBot.id)
      const chatUnavailable =
        !latestBot ||
        !this.parts.chats.isChatSessionActive(latestBot, chatSessionId) ||
        isArchivedOrMissingChatError(error)
      if (latestBot && !latestBot.paused && chatUnavailable) {
        const reason = this.parts.chats.unavailableChatReason(latestBot, chatSessionId, error)
        await this.deliverRedirectedReportToMain(latestBot, chatSessionId, items, reason, touched, {
          roundClaimed: true,
          resetGen,
          originalError: error,
        })
      } else {
        this.parts.chats.rollbackUnattendedRound(currentBot.id, resetGen)
        this.deps.log(
          'warn',
          `Failed to deliver report to a chat of bot ${currentBot.id}: ${String(error)}`,
        )
      }
    }
    this.deps.sessions.refreshRelease?.(chatSessionId)
  }

  /**
   * Falls back a sibling chat's completion report to the Bot's active default main chat when the
   * originating sibling chat was archived or removed before delivery completed.
   */
  private async deliverRedirectedReportToMain(
    bot: Bot,
    sourceChatSessionId: string,
    items: readonly BotRequest[],
    reason: 'archived' | 'removed',
    touched: Set<string>,
    options: { roundClaimed: boolean; resetGen?: number; originalError?: unknown },
  ): Promise<boolean> {
    const rollbackIfClaimed = (): void => {
      if (options.roundClaimed) {
        this.parts.chats.rollbackUnattendedRound(bot.id, options.resetGen)
      }
    }
    const fallbackSessionId = bot.mainSessionId
    if (
      !fallbackSessionId ||
      fallbackSessionId === sourceChatSessionId ||
      !this.parts.chats.isChatSessionActive(bot, fallbackSessionId)
    ) {
      rollbackIfClaimed()
      const detail = options.originalError !== undefined ? `: ${String(options.originalError)}` : ''
      this.deps.log(
        'warn',
        `Failed to deliver report to ${reason} chat ${sourceChatSessionId} of bot ${bot.id} and no active default chat is available${detail}`,
      )
      return false
    }

    touched.add(fallbackSessionId)
    let resetGen = options.resetGen ?? this.unattendedRoundsResetGen.get(bot.id) ?? 0
    if (!options.roundClaimed) {
      const rounds = this.unattendedRounds.get(bot.id) ?? 0
      if (bot.limits.maxUnattendedRounds !== null && rounds >= bot.limits.maxUnattendedRounds) {
        this.deps.log(
          'warn',
          `Bot ${bot.id} reached unattended report limit (${bot.limits.maxUnattendedRounds}); waiting for user input.`,
        )
        if (!this.unattendedLimitNoticed.has(bot.id)) {
          this.unattendedLimitNoticed.add(bot.id)
          try {
            await this.deps.sessions.addNotice?.(fallbackSessionId, {
              severity: 'info',
              title: t('notice.botReportsPaused.title'),
              description: t('notice.botReportsPaused.description', {
                count: bot.limits.maxUnattendedRounds,
              }),
              cause: 'reports_paused',
            })
          } catch (error: unknown) {
            this.deps.log(
              'warn',
              `Failed to post unattended limit notice for bot ${bot.id}: ${String(error)}`,
            )
          }
        }
        return false
      }
      resetGen = this.unattendedRoundsResetGen.get(bot.id) ?? 0
      this.unattendedRounds.set(bot.id, rounds + 1)
    }

    const reportText = workReportText(items, {
      redirected: this.parts.chats.redirectedChatMeta(bot, sourceChatSessionId, reason),
    })
    const reportFrom = this.mainReportFrom(bot, items)
    const pushedOther = this.parts.mainTurns.enqueue(fallbackSessionId, { kind: 'other' })
    this.parts.mainTurns.arm(fallbackSessionId)
    try {
      await this.deps.sessions.sendMessage(
        fallbackSessionId,
        [{ type: 'text', text: reportText }],
        {
          kettu: true,
          from: reportFrom,
        },
      )
      this.deps.log(
        'info',
        `Redirected completion report for bot ${bot.id} from ${reason} chat ${sourceChatSessionId} to default chat ${fallbackSessionId}`,
      )
      return true
    } catch (error: unknown) {
      this.parts.chats.rollbackUnattendedRound(bot.id, resetGen)
      this.parts.mainTurns.takeBackOther(fallbackSessionId, pushedOther)
      this.deps.log(
        'warn',
        `Failed to deliver redirected report to default chat ${fallbackSessionId} of bot ${bot.id}: ${String(error)}`,
      )
      return false
    }
  }

  /**
   * Builds structured `FromSession` report metadata for work items waking the Bot's main chat so
   * both the composer queue and thread draw a report row rather than raw internal prompt text.
   */
  private mainReportFrom(bot: Bot, items: readonly BotRequest[]): FromSession {
    const agentLabel = (agentId: AgentId): string =>
      this.deps.agents().find((a) => a.id === agentId)?.name ?? bot.name
    const stopReasonOf = (status: BotRequest['status']): StopReason | null =>
      status === 'delivered' ? 'end_turn' : status === 'cancelled' ? 'cancelled' : null

    if (items.length === 1) {
      const item = items[0]!
      return {
        sessionId: item.sessionId ?? item.id,
        title: item.title,
        ...(item.targetHostId ? { hostId: item.targetHostId, hostName: item.targetHostName } : {}),
        ended: {
          agent: agentLabel(item.agentId),
          stopReason: stopReasonOf(item.status),
          completedAt: item.endedAt ?? this.core.now(),
        },
        ...this.parts.levels.outsideMark(item),
      }
    }

    const first = items[0]!
    const sameAgent = items.every((item) => item.agentId === first.agentId)
    const sameRemoteHost =
      first.targetHostId !== null && items.every((item) => item.targetHostId === first.targetHostId)
    const stopReason: StopReason | null = items.every((item) => item.status === 'delivered')
      ? 'end_turn'
      : items.every((item) => item.status === 'cancelled')
        ? 'cancelled'
        : null
    const completedAt = Math.max(...items.map((item) => item.endedAt ?? 0)) || this.core.now()
    return {
      sessionId: '',
      title: items.map((item) => item.title).join(', '),
      ...(sameRemoteHost ? { hostId: first.targetHostId, hostName: first.targetHostName } : {}),
      ended: {
        agent: sameAgent ? agentLabel(first.agentId) : bot.name,
        stopReason,
        completedAt,
      },
      ...this.parts.levels.outsideMark(...items),
    }
  }

  hasPendingMainReportForHandoff(botId: string, handoff: BotHandoffRecord): boolean {
    const pending = this.pendingReports.get(botId)
    if (!pending || pending.length === 0) return false
    return pending.some((req) => handoff.requestIds.includes(req.id))
  }

  /** Arms the report timer of each Bot with reports waiting, as after a restart. */
  armReportTimers(): void {
    for (const botId of this.pendingReports.keys()) this.armReportTimer(botId)
  }

  /** Lets the reports go at shutdown, after the runtime file was written. */
  dispose(): void {
    for (const timer of this.reportTimers.values()) clearTimeout(timer)
    this.reportTimers.clear()
    this.flushingReports.clear()
    this.pendingReports.clear()
    this.unattendedRounds.clear()
    this.unattendedLimitNoticed.clear()
    this.unattendedRoundsResetGen.clear()
  }

  /** Drops stale or non-reportable entries from `pendingReports` and restores missing timers/releases. */
  purgeStalePendingReports(botIdFilter?: string): void {
    for (const [botId, rawItems] of [...this.pendingReports.entries()]) {
      if (botIdFilter && botId !== botIdFilter) continue
      const bot = this.core.bots.get(botId)
      const kept: BotRequest[] = []
      const droppedChats = new Set<string>()
      for (const item of rawItems) {
        const valid =
          bot !== undefined &&
          !bot.paused &&
          this.core.requests.get(item.id) === item &&
          item.archivedAt === null &&
          !item.supersededBy &&
          BOT_TERMINAL_STATUSES.has(item.status) &&
          item.status !== 'cancelled' &&
          this.parts.deliveries.shouldScheduleRoutineReport(item)
        if (valid) {
          kept.push(item)
        } else if (bot) {
          const chatSessionId = this.parts.chats.chatSessionOfRequest(bot, item)
          if (chatSessionId) droppedChats.add(chatSessionId)
        }
      }
      if (kept.length !== rawItems.length) {
        if (kept.length > 0) {
          this.pendingReports.set(botId, kept)
        } else {
          this.pendingReports.delete(botId)
          const timer = this.reportTimers.get(botId)
          if (timer) {
            clearTimeout(timer)
            this.reportTimers.delete(botId)
          }
          if (bot?.mainSessionId) droppedChats.add(bot.mainSessionId)
        }
        for (const sessionId of droppedChats) {
          this.deps.sessions.refreshRelease?.(sessionId)
        }
      }
      if (
        kept.length > 0 &&
        !this.reportTimers.has(botId) &&
        (this.flushingReports.get(botId) ?? 0) === 0 &&
        kept.some(
          (item) =>
            !item.sessionId ||
            !this.parts.stops.isStoppingSession(item.targetHostId, item.sessionId),
        )
      ) {
        this.armReportTimer(botId)
      }
    }
  }

  /** Forgets everything kept for a Bot that is removed. */
  forgetBot(botId: string): void {
    const timer = this.reportTimers.get(botId)
    if (timer) {
      clearTimeout(timer)
      this.reportTimers.delete(botId)
    }
    this.pendingReports.delete(botId)
    this.unattendedRounds.delete(botId)
    this.unattendedLimitNoticed.delete(botId)
  }

  /** The reports waiting to go to a Bot's main session. */
  pendingReportsOf(botId: string): readonly BotRequest[] {
    return this.pendingReports.get(botId) ?? []
  }

  /** Whether reports of a Bot are on their way to its main session right now. */
  isFlushing(botId: string): boolean {
    return (this.flushingReports.get(botId) ?? 0) > 0
  }

  hasReportTimer(botId: string): boolean {
    return this.reportTimers.has(botId)
  }

  /** Arms the report timer again of each Bot with reports waiting and none armed. */
  rearmReportTimers(): void {
    for (const [botId, items] of this.pendingReports) {
      if (items.length > 0 && !this.reportTimers.has(botId)) {
        this.armReportTimer(botId)
      }
    }
  }
}
