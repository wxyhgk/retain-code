// Cards that ask whether a Bot may reach a target or an SSH host, and who waits for the answer. A
// target card whose wait is gone, after a restart say, is settled wherever it turns up. All that
// waits for the user in a session is counted here too, since such a card does not count.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import type {
  BotGrantAsk,
  BotGrantLevel,
  BotHostProjectMode,
  BotSshGrantLevel,
  BotTargetAccessDecision,
  BotTargetAccessOutcome,
} from '@shared/bots'
import type {
  BotSshAccessDecision,
  BotSshAccessEntry,
  BotSshAccessOutcome,
  FromDevice,
  ThreadEntry,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { BotTargetAccessAnswer, BotTargetAccessAsk } from '../bots/tools'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import type { BotSshAnswer, BotSshAskDraft } from '../ssh/tools'
import { settled } from '../threads/model'
import type { SessionManagerDeps } from './deps'
import type { Live, BotTargetWait } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { SessionEntryMap } from './entry-map'

export class SessionBotAccess {
  /** 待决的 Bot 目标授权卡片等待者，按 `${sessionId}\n${entryId}` 索引避免跨会话冲突。 */
  readonly botTargetWaits = new Map<string, BotTargetWait>()
  /** 已排期异步收敛僵尸 `bot_target_access` 卡片的会话集合，避免在 summary 热路径中同步重入。 */
  private readonly staleBotTargetReconciles = new Set<string>()
  /** A Bot's SSH server asks that wait for the user, scoped by `(sessionId, entryId)`. */
  readonly botSshWaits = new SessionEntryMap<(answer: BotSshAnswer) => void>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'events'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'activity' | 'botTargets' | 'computer' | 'permissions' | 'ssh'
    >,
  ) {}

  /** 生成按会话隔离的 Bot 目标授权卡片等待键，防止多会话同 entryId 冲突。 */
  botTargetWaitKey(sessionId: string, entryId: string): string {
    return `${sessionId}\n${entryId}`
  }

  /** 判断某条 `bot_target_access` 卡片是否仍有活跃等待者且尚未超过超时时间。 */
  isActiveBotTargetWait(live: Live, entryId: string, now = this.core.now()): boolean {
    const wait = this.botTargetWaits.get(this.botTargetWaitKey(live.id, entryId))
    if (!wait) return false
    const entry = live.thread.byId[entryId]
    // A replay puts the card back at its end.
    if (!entry && live.replaying) return now < wait.expiresAt
    if (entry?.kind !== 'bot_target_access' || entry.outcome !== null) return false
    return now < entry.expiresAt
  }

  /** 快速检测 `live.origins` 中是否存在已无活跃 waiter 或已过期的 `bot-target:*` 残留（O(origins.size)）。 */
  hasStaleBotTargetOrigin(live: Live, now = this.core.now()): boolean {
    for (const [requestId, entryId] of live.origins) {
      if (requestId.startsWith('bot-target:') && !this.isActiveBotTargetWait(live, entryId, now)) {
        return true
      }
    }
    return false
  }

  /** 将热路径发现的僵尸 `bot_target_access` 卡片排期到微任务中收敛，避免在 `summary()` 内同步重入。 */
  scheduleStaleBotTargetReconcile(sessionId: string): void {
    if (this.core.stopped || this.staleBotTargetReconciles.has(sessionId)) return
    this.staleBotTargetReconciles.add(sessionId)
    queueMicrotask(() => {
      this.staleBotTargetReconciles.delete(sessionId)
      if (this.core.stopped) return
      const live = this.core.live.get(sessionId)
      if (live) this.parts.botTargets.reconcileBotTargetAccess(live)
    })
  }

  /** 返回当前仍然有效等待中的 origin 条目 ID（自动排除无 waiter 或已过期的 `bot-target:*`）。 */
  activeOriginEntryIds(live: Live, now = this.core.now()): string[] {
    const ids: string[] = []
    for (const [requestId, entryId] of live.origins) {
      if (requestId.startsWith('bot-target:') && !this.isActiveBotTargetWait(live, entryId, now)) {
        continue
      }
      ids.push(entryId)
    }
    return ids
  }

  /** 当前真正在等待用户操作的请求总数（权限、上报请求、有效卡片等）。 */
  waitingCountOf(live: Live, now = this.core.now()): number {
    let activeOrigins = 0
    for (const [requestId, entryId] of live.origins) {
      if (requestId.startsWith('bot-target:') && !this.isActiveBotTargetWait(live, entryId, now)) {
        continue
      }
      activeOrigins++
    }
    return (
      live.permissions.size +
      live.workRequests.size +
      activeOrigins +
      live.apps.size +
      live.setups.size +
      live.fileAccessRequests.size +
      (live.ask ? 1 : 0)
    )
  }

  /** 当前等待用户直接就地处理的非工具请求数（扣除由 Bot 接管/上报的 `live.permissions` 与镜像到主对话的 Computer Use 卡片）。 */
  directWaitingCountOf(live: Live, now = this.core.now()): number {
    let mirrored = 0
    for (const requestId of live.apps.keys()) {
      if (this.parts.computer.isAppMirrored(live.id, requestId)) mirrored++
    }
    for (const requestId of live.setups.keys()) {
      if (this.parts.computer.isSetupMirrored(live.id, requestId)) mirrored++
    }
    return Math.max(0, this.waitingCountOf(live, now) - live.permissions.size - mirrored)
  }

  /** 返回当前等待中请求的标识列表：权限用 requestId，其余用条目 ID。 */
  waitingIdsOf(live: Live, now = this.core.now()): string[] {
    return [
      ...live.permissions.keys(),
      ...live.workRequests.keys(),
      ...this.activeOriginEntryIds(live, now),
      ...live.apps.values(),
      ...live.setups.values(),
      ...live.fileAccessRequests.values(),
      ...(live.ask ? [live.ask.entryId] : []),
    ]
  }

  /** 返回不经 Bot 接管/上报的非工具等待项标识列表，供 `bot_work` 的角标与推送同步使用。 */
  directWaitingIdsOf(live: Live, now = this.core.now()): string[] {
    const directApps: string[] = []
    for (const [requestId, entryId] of live.apps) {
      if (this.parts.computer.isAppMirrored(live.id, requestId)) continue
      directApps.push(entryId)
    }
    const directSetups: string[] = []
    for (const [requestId, entryId] of live.setups) {
      if (this.parts.computer.isSetupMirrored(live.id, requestId)) continue
      directSetups.push(entryId)
    }
    return [
      ...live.workRequests.keys(),
      ...this.activeOriginEntryIds(live, now),
      ...directApps,
      ...directSetups,
      ...live.fileAccessRequests.values(),
      ...(live.ask ? [live.ask.entryId] : []),
    ]
  }

  /** 线程回放恢复宿主条目时，若 `bot_target_access` 已无活跃等待者或已超时，立即收敛为终态。 */
  normalizeReplayedEntry(live: Live, entry: ThreadEntry): ThreadEntry {
    if (entry.kind !== 'bot_target_access' || entry.outcome !== null) return entry
    const now = this.core.now()
    const waitKey = this.botTargetWaitKey(live.id, entry.id)
    const wait = this.botTargetWaits.get(waitKey)
    if (wait && now < entry.expiresAt) return entry
    if (wait) {
      clearTimeout(wait.timer)
      this.botTargetWaits.delete(waitKey)
      const decision: 'ended' | 'expired' = now >= entry.expiresAt ? 'expired' : 'ended'
      queueMicrotask(() => wait.resolve({ decision }))
    }
    live.origins.delete(`bot-target:${entry.id}`)
    live.lateCards.delete(entry.id)
    return settled(entry, now)
  }

  /** Records an immediately-applied Bot target authorization receipt line (no confirmation wait). */
  botTargetAccessApplied(
    sessionId: string,
    ask: BotTargetAccessAsk,
    outcome: BotTargetAccessOutcome,
  ): string | null {
    return this.parts.botTargets.botTargetAccessApplied(sessionId, ask, outcome)
  }

  /** Prompts a Just-In-Time target authorization card for a Bot accessing an unassigned host/project. */
  botTargetAccessAsked(
    sessionId: string,
    ask: BotTargetAccessAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotTargetAccessAnswer> } | null {
    return this.parts.botTargets.botTargetAccessAsked(sessionId, ask, waitMs)
  }

  /** Handles a user's allow_once / allow_permanent / decline decision on a Bot target card. */
  answerBotTargetAccess(
    sessionId: string,
    entryId: string,
    decision: BotTargetAccessDecision,
    projectMode?: BotHostProjectMode,
    projectPaths?: string[],
    device?: FromDevice,
    level?: BotGrantLevel,
    registerProject?: boolean,
    unregisterProject?: boolean,
  ): void {
    this.parts.botTargets.answerBotTargetAccess(
      sessionId,
      entryId,
      decision,
      projectMode,
      projectPaths,
      device,
      level,
      registerProject,
      unregisterProject,
    )
  }

  /** Records an explicit settled outcome on a Bot target authorization card entry. */
  botTargetAccessSettled(
    sessionId: string,
    entryId: string,
    outcome: BotTargetAccessOutcome,
  ): void {
    this.parts.botTargets.botTargetAccessSettled(sessionId, entryId, outcome)
  }

  /** The grant cards still waiting in a Bot's live sessions. */
  pendingBotTargetAsks(botId: string): BotGrantAsk[] {
    return this.parts.botTargets.pendingBotTargetAsks(botId)
  }

  /** Whether a live local session is currently waiting on any user permission or confirmation card. */
  isSessionWaiting(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (!live) return false
    this.parts.botTargets.reconcileBotTargetAccess(live)
    return this.waitingCountOf(live) > 0
  }

  /** Whether a live local Bot chat has its own waiting cards, excluding escalated `bot_work_request` and mirrored computer cards. */
  isChatDirectlyWaiting(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (!live) return false
    this.parts.botTargets.reconcileBotTargetAccess(live)
    let mirroredComputer = 0
    for (const requestId of live.apps.keys()) {
      const req = this.parts.computer.appRequests.get(requestId)
      if (req && req.mirrored?.sessionId === live.id) mirroredComputer++
    }
    for (const requestId of live.setups.keys()) {
      const req = this.parts.computer.setupRequests.get(requestId)
      if (req && req.mirrored?.sessionId === live.id) mirroredComputer++
    }
    return this.waitingCountOf(live) - live.workRequests.size - mirroredComputer > 0
  }

  /**
   * A Bot's ask for an SSH server it has no grant for, or to run commands where it may only read.
   * It waits `waitMs`, past the turn that asked.
   */
  botSshAccessAsked(
    sessionId: string,
    draft: BotSshAskDraft,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotSshAnswer> } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: BotSshAccessEntry = {
      kind: 'bot_ssh_access',
      id: this.core.nextId(live),
      ...draft,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`bot-ssh:${entry.id}`, entry.id)
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(live, { status: 'awaiting_permission' })
    }
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    const body = t('attention.botSshAccess', { bot: draft.botName, server: draft.alias })
    this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
      id: entry.id,
    })
    const answer = new Promise<BotSshAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleBotSshAccess(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.botSshWaits.set(sessionId, entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /**
   * The user's Deny, Just this once or Add to grants on a Bot's SSH ask. A granted server is a full
   * grant, so the level older clients still send is ignored.
   */
  answerBotSshAccess(
    sessionId: string,
    entryId: string,
    decision: BotSshAccessDecision,
    _level?: BotSshGrantLevel,
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'bot_ssh_access') {
      throw notFound(t('session.waiting.botTarget.gone'))
    }
    if (entry.outcome !== null || !this.botSshWaits.has(sessionId, entryId)) {
      throw new HostError('not_found', t('session.waiting.botTarget.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'decline') {
      this.settleBotSshAccess(sessionId, entryId, { decision: 'decline' }, device)
      return
    }
    this.settleBotSshAccess(sessionId, entryId, { decision, level: 'exec' }, device)
  }

  settleBotSshAccess(
    sessionId: string,
    entryId: string,
    outcome: BotSshAccessOutcome,
    device?: FromDevice,
  ): void {
    const resolve = this.botSshWaits.take(sessionId, entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`bot-ssh:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'bot_ssh_access' && entry.outcome === null) {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: entryId,
            changes: { outcome, ...(device ? { device } : {}) },
          },
        ])
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.({ ...outcome, ...(device ? { device } : {}) })
  }

  /** Ends the SSH cards still waiting for the user, in every session, or `only` one of them. */
  endSshAsks(only?: { sessionId: string; entryId: string }): void {
    for (const live of [...this.core.live.values()]) {
      if (only && only.sessionId !== live.id) continue
      for (const [origin, entryId] of [...live.origins]) {
        if (only && only.entryId !== entryId) continue
        if (origin.startsWith('ssh-access:')) {
          this.parts.ssh.settleSshAccessWait(live.id, entryId, { decision: 'ended' })
        } else if (origin.startsWith('ssh-exec:')) {
          this.parts.ssh.settleSshExecWait(live.id, entryId, { decision: 'ended' })
        } else if (origin.startsWith('ssh-rollout:')) {
          this.parts.ssh.settleSshRolloutWait(live.id, entryId, { decision: 'ended' })
        } else if (origin.startsWith('bot-ssh:')) {
          this.settleBotSshAccess(live.id, entryId, { decision: 'ended' })
        }
      }
    }
  }

  /**
   * Ends this part's card behind `requestId` with its turn or its session; false for a card of
   * another part. `keepNonBlocking` says only the turn ended, which its cards may outlive.
   */
  endCard(live: Live, requestId: string, entryId: string, keepNonBlocking: boolean): boolean {
    // A Bot target authorization card waits its own time past the turn; closing or stopping the
    // session settles it as ended without granting access.
    if (requestId.startsWith('bot-target:')) {
      if (keepNonBlocking && this.isActiveBotTargetWait(live, entryId)) {
        live.lateCards.add(entryId)
      } else {
        const entry = live.thread.byId[entryId]
        const decision: 'ended' | 'expired' =
          entry?.kind === 'bot_target_access' && this.core.now() >= entry.expiresAt
            ? 'expired'
            : 'ended'
        this.parts.botTargets.settleBotTargetAccess(live.id, entryId, { decision })
      }
      return true
    }
    if (requestId.startsWith('bot-ssh:')) {
      if (keepNonBlocking) live.lateCards.add(entryId)
      else this.settleBotSshAccess(live.id, entryId, { decision: 'ended' })
      return true
    }
    return false
  }

  /** Forgets the cleanup planned for a session that is let go. */
  forget(sessionId: string): void {
    this.staleBotTargetReconciles.delete(sessionId)
  }

  /** Ends every wait as the host stops; the cards themselves are settled session by session. */
  shutdown(): void {
    for (const wait of this.botTargetWaits.values()) {
      clearTimeout(wait.timer)
      wait.resolve({ decision: this.core.now() >= wait.expiresAt ? 'expired' : 'ended' })
    }
    this.botTargetWaits.clear()
    this.staleBotTargetReconciles.clear()
    for (const resolve of this.botSshWaits.takeAll()) resolve({ decision: 'ended' })
  }
}
