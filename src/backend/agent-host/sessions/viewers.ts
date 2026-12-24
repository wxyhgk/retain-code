// Which windows and devices watch a session, and which show it in front. A renderer keeps a few
// recent sessions watched, so switching back is instant; only the ones it shows in front count as
// seen, get their context read as it changes, and are followed for what a program outside Kettu
// writes to them.

import {
  checkAutoArchivePolicy,
  type AutoArchiveBlockReason,
  type AutoArchiveSettings,
} from '@shared/session-auto-archive'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { Patch } from '@shared/thread'
import { t } from '../i18n'
import { planModeOn } from '../turns/next-message'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { TurnSender, Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { harnessOf } from '@shared/agents'
import { FOLLOW_MS, FOLLOW_UNFOCUSED_MS } from './constants'

export class SessionViewers {
  /** Session id to the ports that get its patches; one no port watches has no entry. */
  readonly watchers = new Map<string, Set<string>>()
  // Port id to the sessions it shows in front, every pane of a split view in view.
  private readonly shown = new Map<string, Set<string>>()
  /** Looks at the shown sessions for a program outside Kettu that holds or wrote to one. */
  private readonly unfocusedPorts = new Set<string>()

  readonly outsideSyncing = new Map<string, Promise<Live | null>>()

  readonly notingTail = new Map<string, Promise<void>>()
  /** Looks at the shown Claude Code sessions for a program outside Kettu that holds one. */
  private followTimer: ReturnType<typeof setInterval> | null = null
  private followIntervalMs: number | null = null
  private following = false
  private followPending = false
  private followPendingEntered: Set<string> | null = null

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'diagnostics'
      | 'events'
      | 'hasLocalPort'
      | 'portDevice'
      | 'settings'
      | 'showingPorts'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'asks'
      | 'attach'
      | 'context'
      | 'prepared'
      | 'release'
      | 'removal'
      | 'subagents'
      | 'suggestions'
      | 'summaries'
      | 'workViews'
    >,
  ) {}

  inFront(sessionId: string): boolean {
    for (const shown of this.shown.values()) if (shown.has(sessionId)) return true
    return (this.deps.showingPorts?.(sessionId).length ?? 0) > 0
  }

  /**
   * Whether `sessionId` is actively viewed in front for unread suppression across multi-device
   * sessions. A stale remote/mobile `shown` entry must not silently suppress desktop unread when
   * the local desktop window (or the sending device) is away.
   */
  inFrontForUnread(sessionId: string, sender?: TurnSender | null): boolean {
    const ports = this.showing(sessionId)
    if (ports.length === 0) return false
    const portDevice = this.deps.portDevice
    if (!portDevice) return true
    const hasLocalShowing = ports.some((portId) => portDevice(portId) === null)
    if (sender !== undefined && sender !== null) {
      if (sender.device === null) return hasLocalShowing
      if (hasLocalShowing) return true
      const senderDeviceId = sender.device.id
      return ports.some(
        (portId) => portId === sender.portId || portDevice(portId)?.id === senderDeviceId,
      )
    }
    if (this.deps.hasLocalPort?.()) return hasLocalShowing
    return true
  }

  watch(sessionId: string, portId: string): void {
    const { id } = this.core.recordOf(sessionId) // rejects an unknown session
    let ports = this.watchers.get(sessionId)
    if (!ports) {
      ports = new Set()
      this.watchers.set(sessionId, ports)
    }
    ports.add(portId)
    this.tellViewers(id, [portId])
    const live = this.core.live.get(id)
    if (live) this.parts.context.refreshContext(live)
  }

  /** The ports that get the session's patches now. */
  watching(sessionId: string): string[] {
    return [...(this.watchers.get(sessionId) ?? [])]
  }

  isWatched(sessionId: string): boolean {
    return this.watchers.has(sessionId)
  }

  watchedSessions(): string[] {
    return [...this.watchers.keys()]
  }

  /** Sends a change to a session that is not live to the ports that watch it, as its next batch. */
  patchDetached(sessionId: string, patches: Patch[]): void {
    const ports = this.watching(sessionId)
    if (ports.length === 0) return
    const seq = this.parts.attach.nextSeq(sessionId)
    this.deps.events.patches({ sessionId, seq, patches }, ports)
  }

  /** The session is gone, so no port watches it any longer. */
  forget(sessionId: string): void {
    this.watchers.delete(sessionId)
  }

  /** The sessions some port shows in front now. */
  shownSessions(): string[] {
    return [...this.shown.values()].flatMap((shown) => [...shown])
  }

  /** Whether the ports show other sessions in front but not this one; false while none shows any. */
  isBehind(sessionId: string): boolean {
    return this.shown.size > 0 && !this.inFront(sessionId)
  }

  /** The ports that show the session in front now. */
  showing(sessionId: string): string[] {
    const ports = new Set<string>()
    for (const [portId, shown] of this.shown) if (shown.has(sessionId)) ports.add(portId)
    const extra = this.deps.showingPorts?.(sessionId)
    if (extra) for (const portId of extra) ports.add(portId)
    return [...ports]
  }

  /** The sessions each port shows in front now. */
  shownByPort(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.shown
  }

  /** User settings controlling agent/Bot auto-archiving (Settings › Conversation). */
  private autoArchiveSettings(): AutoArchiveSettings {
    const settings = this.deps.settings()
    return {
      finishedSessions:
        settings.autoArchiveFinishedSessions ??
        DEFAULT_SETTINGS.general.autoArchiveFinishedSessions,
      finishedBotWork: settings.autoArchiveFinishedBotWork === true,
    }
  }

  /** Evaluates host-side auto-archive preferences. */
  checkAgentArchiveAllowed(
    sessionId: string,
  ): { allowed: true } | { allowed: false; reason: AutoArchiveBlockReason; title: string } {
    const record = this.core.recordOf(sessionId)
    const decision = checkAutoArchivePolicy({
      origin: record.origin,
      parentId: record.parentId ?? null,
      startedBy: record.startedBy ?? record.remoteStartedBy?.sessionId ?? null,
      settings: this.autoArchiveSettings(),
    })
    if (decision.allowed) return decision
    return {
      allowed: false,
      reason: decision.reason,
      title: record.title ?? t('session.untitled'),
    }
  }

  /** The ports that watch or show the session now, each listed once. */
  audience(sessionId: string): string[] {
    return [...new Set([...(this.watchers.get(sessionId) ?? []), ...this.showing(sessionId)])]
  }

  /** Tells the ports that watch a session, or `to`, who has it in front. */
  private tellViewers(sessionId: string, to?: readonly string[]): void {
    const showing = this.showing(sessionId)
    const ports = to ?? [...new Set([...(this.watchers.get(sessionId) ?? []), ...showing])]
    if (ports.length > 0) this.deps.events.viewers(sessionId, showing, ports)
  }

  unwatch(sessionId: string, portId: string): void {
    const ports = this.watchers.get(sessionId)
    if (!ports?.delete(portId)) return
    if (ports.size === 0) {
      this.watchers.delete(sessionId)
      const live = this.core.live.get(sessionId)
      if (live) this.parts.subagents.scheduleSubagentUnload(live)
    }
  }

  /**
   * The sessions a port shows in front, one per pane in view: each one entering or leaving was
   * seen until now. An id the host does not know is skipped, since a session can go between the
   * renderer's call and this answer. `opened` are those the user opened just now, which a window
   * that only came back leaves out; an older client names none, so each one entering counts.
   */
  show(
    sessionIds: readonly string[],
    portId: string,
    focused?: boolean,
    opened?: readonly string[],
  ): void {
    const previous = this.shown.get(portId)
    const next = new Set<string>()
    for (const id of sessionIds) {
      if (this.core.records.has(id)) next.add(this.core.recordOf(id).id)
    }
    for (const id of opened ?? [...next].filter((shown) => !previous?.has(shown))) {
      this.noteOpened(id)
    }
    const wasPortFocused = !this.unfocusedPorts.has(portId)
    const nextPortFocused = focused !== false
    if (next.size > 0 && !nextPortFocused) this.unfocusedPorts.add(portId)
    else this.unfocusedPorts.delete(portId)
    const refocused = !wasPortFocused && nextPortFocused && next.size > 0

    const sameShown =
      (previous === undefined && next.size === 0) ||
      (previous !== undefined &&
        previous.size === next.size &&
        [...next].every((id) => previous.has(id)))
    if (sameShown) {
      for (const id of next) {
        const record = this.core.recordOf(id)
        if (this.parts.summaries.persistedUnread(record) || this.core.live.get(id)?.unread) {
          this.syncShown(id, { markRead: true })
        }
      }
      if (refocused) this.followShown([...next])
      else this.syncFollowTimer()
      return
    }
    const hadShown = this.shown.size > 0
    if (next.size === 0) this.shown.delete(portId)
    else this.shown.set(portId, next)
    const hasShown = this.shown.size > 0
    const changed = new Set([...(previous ?? []), ...next])
    for (const id of changed) {
      if (previous?.has(id) && next.has(id)) {
        const record = this.core.recordOf(id)
        if (this.parts.summaries.persistedUnread(record) || this.core.live.get(id)?.unread) {
          this.syncShown(id, { markRead: true })
        }
        continue
      }
      this.syncShown(id, { markRead: next.has(id) })
    }
    if (hadShown !== hasShown) {
      for (const live of this.core.live.values()) {
        if (!changed.has(live.id)) this.parts.suggestions.syncPromptSuggestionsPaused(live)
      }
    }
    const entered = refocused ? [...next] : [...next].filter((id) => !previous?.has(id))
    this.followShown(entered)
  }

  /** Updates viewers, read timestamp, and idle timers when who shows `sessionId` changes. */
  syncShown(sessionId: string, options?: { markRead?: boolean }): void {
    if (!this.core.has(sessionId)) return
    const record = this.core.recordOf(sessionId)
    this.tellViewers(sessionId)
    // Mark viewed only when a client enters/stays in front (never when a stale port leaves/closes).
    const shouldMarkViewed = options?.markRead ?? this.inFront(sessionId)
    if (shouldMarkViewed) {
      this.markViewed(sessionId, record)
    }
    const live = this.core.live.get(sessionId)
    if (!live) return
    live.hiddenSince = this.inFront(live.id) ? null : this.core.now()
    if (this.inFront(live.id)) {
      if (live.unloadTimer) {
        clearTimeout(live.unloadTimer)
        live.unloadTimer = null
      }
      this.parts.context.refreshContext(live)
      if (
        live.unreadSuggestTurnId !== null &&
        !live.turn &&
        !live.closing &&
        this.parts.suggestions.wantsPromptSuggestions(live.record) &&
        !planModeOn(live.thread.session.config)
      ) {
        const pendingTurnId = live.unreadSuggestTurnId
        live.unreadSuggestTurnId = null
        if (
          this.parts.suggestions.suggestionRouteOf(
            live.record,
            this.deps.agents.runtime(live.record.agentId),
          ) === 'codex' &&
          !this.parts.suggestions.nearPlanLimit(live)
        ) {
          void this.parts.suggestions.suggestBySample(live, pendingTurnId || null)
        }
      }
    } else {
      this.parts.subagents.scheduleSubagentUnload(live)
    }
    this.parts.suggestions.syncPromptSuggestionsPaused(live)
    this.parts.release.refreshRelease(live)
  }

  /** Shown sessions that a program outside Kettu may share. */
  private sharedShown(): string[] {
    const ids = new Set<string>()
    for (const shown of this.shown.values()) {
      for (const id of shown) {
        const record = this.core.records.get(id)
        if (record && this.parts.release.sharedOutside(record)) ids.add(id)
      }
    }
    return [...ids]
  }

  /** Shown sessions whose harness supports live external-holder polling (Claude Code). */
  private heldPollableShown(): string[] {
    return this.sharedShown().filter((id) => {
      const record = this.core.records.get(id)
      return record !== undefined && harnessOf(record.agentId) === 'claude-code'
    })
  }

  /** Whether any focused port currently shows a session that needs periodic holder polling. */
  private hasFocusedHeldPollableShown(): boolean {
    for (const [portId, shown] of this.shown) {
      if (this.unfocusedPorts.has(portId)) continue
      for (const id of shown) {
        const record = this.core.records.get(id)
        if (
          record &&
          this.parts.release.sharedOutside(record) &&
          harnessOf(record.agentId) === 'claude-code'
        ) {
          return true
        }
      }
    }
    return false
  }

  private syncFollowTimer(): void {
    if (this.core.stopped || this.heldPollableShown().length === 0) {
      if (this.followTimer) clearInterval(this.followTimer)
      this.followTimer = null
      this.followIntervalMs = null
      return
    }
    const intervalMs = this.hasFocusedHeldPollableShown() ? FOLLOW_MS : FOLLOW_UNFOCUSED_MS
    if (this.followTimer && this.followIntervalMs === intervalMs) return
    if (this.followTimer) clearInterval(this.followTimer)
    this.followIntervalMs = intervalMs
    this.followTimer = setInterval(() => void this.followPass(), intervalMs)
  }

  /**
   * Keeps an eye on the shared sessions in front while any is: a pass looks for a program
   * outside Kettu that holds one, and the sessions just shown or refocused also for what such a
   * program wrote.
   */
  private followShown(entered: readonly string[]): void {
    this.syncFollowTimer()
    if (this.sharedShown().length === 0) return
    void this.followPass(new Set(entered))
  }

  private async followPass(entered: ReadonlySet<string> = new Set()): Promise<void> {
    if (this.core.stopped) return
    if (this.following) {
      if (entered.size > 0) {
        this.followPending = true
        this.followPendingEntered ??= new Set()
        for (const id of entered) this.followPendingEntered.add(id)
      }
      return
    }
    this.following = true
    try {
      for (const id of this.sharedShown()) {
        await this.followOutside(id, entered.has(id)).catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not follow session ${id} outside Kettu: ${(error as Error).message}`,
          )
        })
      }
    } finally {
      this.following = false
      if (this.followPending && !this.core.stopped) {
        const nextEntered = this.followPendingEntered ?? new Set<string>()
        this.followPending = false
        this.followPendingEntered = null
        if (this.sharedShown().length > 0) void this.followPass(nextEntered)
      }
    }
  }

  /**
   * A shown session's side of sharing with a program outside Kettu. While one holds it, the
   * session says so and lets its own agent go; once it lets go, or when the session is first
   * shown or refocused, what it wrote comes into the thread.
   */
  private async followOutside(sessionId: string, entered: boolean): Promise<void> {
    const record = this.core.records.get(sessionId)
    if (!record) return
    const live = this.core.live.get(sessionId)
    const held = live?.thread.session.heldOutside === true
    const holding = await this.parts.release.heldBy(record)
    if (holding && !held) {
      if (live?.connection && this.parts.release.holdReason(live) === null) {
        // Its Claude Code holds a copy of the conversation the other program is about to change.
        await this.parts.removal.closeAll(
          [...this.core.descendants(live.id, 'subagent'), live.record],
          true,
          {
            preserveOutsideTail: true,
          },
        )
        await this.parts.release.revive(sessionId)
      } else if (live) {
        this.core.update(live, { heldOutside: true })
      } else {
        await this.parts.release.revive(sessionId)
      }
      return
    }
    if (holding) return
    if (live && held) this.core.update(live, { heldOutside: false })
    if (!entered && !held) return
    if (live && (live.turn || live.agentTurn)) return
    if (!(await this.parts.release.writtenOutside(record))) return
    await this.parts.release.syncLiveOutside(sessionId)
  }

  shutdown(): void {
    if (this.followTimer) clearInterval(this.followTimer)
    this.followTimer = null
    this.followIntervalMs = null
    this.followPending = false
    this.followPendingEntered = null
  }

  portClosed(portId: string): void {
    this.parts.prepared.dropSlot(portId)
    const botSlot = this.parts.prepared.botPreparedSlots.get(portId)
    for (const live of [botSlot?.current, botSlot?.next])
      if (live) void this.parts.prepared.dropPrepared(live)
    this.parts.prepared.botPreparedSlots.delete(portId)
    const shown = this.shown.get(portId)
    const hadShown = this.shown.size > 0
    this.shown.delete(portId)
    this.unfocusedPorts.delete(portId)
    const hasShown = this.shown.size > 0
    this.syncFollowTimer()
    for (const [sessionId, ports] of this.watchers) {
      if (ports.delete(portId) && ports.size === 0) this.watchers.delete(sessionId)
    }
    const closedShown = new Set<string>()
    for (const sessionId of shown ?? []) {
      if (!this.core.has(sessionId)) continue
      closedShown.add(sessionId)
      this.syncShown(sessionId, { markRead: false })
    }
    if (hadShown !== hasShown) {
      for (const live of this.core.live.values()) {
        if (!closedShown.has(live.id)) this.parts.suggestions.syncPromptSuggestionsPaused(live)
      }
    }
    this.parts.prepared.freeReturned(portId)
    for (const live of this.core.live.values()) {
      for (const [itemId, queuedBy] of live.queuedBy) {
        if (queuedBy === portId) live.queuedBy.delete(itemId)
      }
    }
    this.parts.asks.portClosed(portId)
  }

  /**
   * The user opened the session, which takes back their unread mark. While a wait or an unseen
   * failure hides the mark it stays, to show once that is dealt with. Call before `markViewed`,
   * which counts the failure as seen.
   */
  noteOpened(sessionId: string): void {
    if (!this.core.has(sessionId)) return
    if (this.parts.summaries.summary(sessionId).attention === 'unread')
      this.dropUnreadMark(sessionId)
  }

  /** Takes back the user's own unread mark, as opening the session or writing in it does. */
  dropUnreadMark(sessionId: string): void {
    if (!this.core.has(sessionId)) return
    const record = this.core.recordOf(sessionId)
    if (!record.manualUnread) return
    delete record.manualUnread
    const live = this.core.live.get(sessionId)
    if (live) live.unread = false
    record.lastViewedAt = Math.max(this.core.now(), record.updatedAt)
    this.core.saveRecord(sessionId)
  }

  /** The session is in view, which leaves the user's own unread mark alone. */
  noteSeen(sessionId: string): void {
    if (this.core.has(sessionId)) this.markViewed(sessionId, this.core.recordOf(sessionId))
  }

  markViewed(sessionId: string, record: SessionRecord): void {
    this.deps.events.seen(sessionId)
    this.deps.events.viewed?.(sessionId)
    if (this.parts.workViews.note(record)) this.core.touch(sessionId)
    const live = this.core.live.get(sessionId)
    const wasPersistedUnread = this.parts.summaries.persistedUnread(record)
    const hadLiveUnread = live?.unread === true
    const hadUnseenError = live !== undefined && !live.errorSeen
    if (live) {
      live.unread = false
      live.errorSeen = true
    }
    // 已读会话切换时不再改写 lastViewedAt，避免每次点击会话重写整份 sessions.json。
    if (wasPersistedUnread || hadLiveUnread) {
      record.lastViewedAt = Math.max(this.core.now(), record.updatedAt)
      // 未读转已读采用 8 秒慢防抖，高频连点多个未读会话合并为单次落盘。
      if (this.core.records.has(sessionId)) this.core.saveIndex(sessionId, { delayMs: 8_000 })
      this.core.touch(sessionId)
      return
    }
    if (hadUnseenError) this.core.touch(sessionId)
  }
}
