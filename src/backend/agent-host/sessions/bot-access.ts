// Cards that ask whether a Bot may reach a target or an SSH host, and who waits for the answer. A
// target card whose wait is gone, after a restart say, is settled wherever it turns up. All that
// waits for the user in a session is counted here too, since such a card does not count.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import { minGrantLevel } from '@shared/bot-grants'
import {
  normalizeBotProjectPath,
  type BotGrantAsk,
  type BotGrantLevel,
  type BotHostProjectMode,
  type BotSshGrantLevel,
  type BotTargetAccessDecision,
  type BotTargetAccessOutcome,
} from '@shared/bots'
import type {
  BotSshAccessDecision,
  BotSshAccessEntry,
  BotSshAccessOutcome,
  BotTargetAccessEntry,
  FromDevice,
  ThreadEntry,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { BotTargetAccessAnswer, BotTargetAccessAsk } from '../bots/tools'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import type { BotSshAnswer, BotSshAskDraft } from '../ssh/tools'
import type { SessionRecord } from '../storage'
import { settled, type PositionedEntry } from '../threads/model'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

/** 单条 Bot 目标授权卡片的活跃等待者，按 `(sessionId, entryId)` 隔离以避免跨会话冲突并统一管理超时句柄。 */
interface BotTargetWait {
  readonly sessionId: string
  readonly entryId: string
  readonly botId: string
  readonly expiresAt: number
  readonly timer: ReturnType<typeof setTimeout>
  readonly resolve: (answer: BotTargetAccessAnswer) => void
}

export class SessionBotAccess {
  /** 待决的 Bot 目标授权卡片等待者，按 `${sessionId}\n${entryId}` 索引避免跨会话冲突。 */
  private readonly botTargetWaits = new Map<string, BotTargetWait>()
  /** 正在将 SQLite 中未结算的历史 `bot_target_access` 卡片写回终态的去重任务表。 */
  private readonly settlingStoredBotTargets = new Map<string, Promise<void>>()
  /** 已排期异步收敛僵尸 `bot_target_access` 卡片的会话集合，避免在 summary 热路径中同步重入。 */
  private readonly staleBotTargetReconciles = new Set<string>()
  /** A Bot's SSH server asks that wait for the user, by entry id. */
  private readonly botSshWaits = new Map<string, (answer: BotSshAnswer) => void>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'diagnostics' | 'events' | 'threads'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'activity' | 'checkpoints' | 'computer' | 'permissions'
    >,
  ) {}

  /** 生成按会话隔离的 Bot 目标授权卡片等待键，防止多会话同 entryId 冲突。 */
  private botTargetWaitKey(sessionId: string, entryId: string): string {
    return `${sessionId}\n${entryId}`
  }

  /** 判断某条 `bot_target_access` 卡片是否仍有活跃等待者且尚未超过超时时间。 */
  private isActiveBotTargetWait(live: Live, entryId: string, now = this.core.now()): boolean {
    const wait = this.botTargetWaits.get(this.botTargetWaitKey(live.id, entryId))
    if (!wait) return false
    const entry = live.thread.byId[entryId]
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
      if (live) this.reconcileBotTargetAccess(live)
    })
  }

  /** 返回当前仍然有效等待中的 origin 条目 ID（自动排除无 waiter 或已过期的 `bot-target:*`）。 */
  private activeOriginEntryIds(live: Live, now = this.core.now()): string[] {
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

  /** 按线程顺序返回当前真正在等待用户处理的条目列表，与 `waitingCountOf` 口径一致。 */
  waitingEntriesOf(live: Live, now = this.core.now()): ThreadEntry[] {
    const ids = new Set([
      ...[...live.permissions.values()].map(({ toolEntryId }) => toolEntryId),
      ...[...live.workRequests.values()].map(({ entryId }) => entryId),
      ...this.activeOriginEntryIds(live, now),
      ...live.apps.values(),
      ...live.setups.values(),
      ...live.fileAccessRequests.values(),
      ...(live.ask ? [live.ask.entryId] : []),
    ])
    const at = (id: string): number => live.positions.get(id) ?? Number.MAX_SAFE_INTEGER
    return [...ids]
      .sort((a, b) => at(a) - at(b))
      .flatMap((id) => {
        const entry = live.thread.byId[id]
        return entry ? [entry] : []
      })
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

  /**
   * 校验并收敛 live 会话中所有 `bot_target_access` 卡片：
   * - 正常存活（存在活跃 waiter 且未过 `expiresAt`）且未强制结束的卡片保持可交互，不破坏回合后答复；
   * - 无活跃 waiter、已超时过期、或会话关闭/卸载/退出强制结算的未决卡片统一结算为终态（`expired`/`ended`），
   *   同步清理 `live.origins` / `live.lateCards` / `botTargetWaits` 定时器，并持久化与刷新 `needsYou`。
   */
  reconcileBotTargetAccess(
    live: Live,
    options: {
      force?: 'ended' | 'expired'
      notify?: boolean
      persistNow?: boolean
    } = {},
  ): boolean {
    const now = this.core.now()
    const force = options.force
    const candidates = new Set<string>()
    for (const [requestId, entryId] of live.origins) {
      if (requestId.startsWith('bot-target:')) candidates.add(entryId)
    }
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind === 'bot_target_access' && entry.outcome === null) candidates.add(entry.id)
    }
    for (const wait of this.botTargetWaits.values()) {
      if (wait.sessionId === live.id) candidates.add(wait.entryId)
    }
    if (candidates.size === 0) return false

    let changed = false
    let updatedEntries = false
    const resolves: Array<{
      resolve: (answer: BotTargetAccessAnswer) => void
      decision: 'ended' | 'expired'
    }> = []

    for (const entryId of candidates) {
      const waitKey = this.botTargetWaitKey(live.id, entryId)
      const wait = this.botTargetWaits.get(waitKey)
      const entry = live.thread.byId[entryId]
      const openEntry = entry?.kind === 'bot_target_access' && entry.outcome === null ? entry : null
      const expiresAt = openEntry?.expiresAt ?? wait?.expiresAt
      const expired = expiresAt !== undefined && now >= expiresAt

      if (!force && wait && openEntry && !expired) continue

      const decision: 'ended' | 'expired' =
        force === 'expired' || expired ? 'expired' : (force ?? 'ended')

      if (wait) {
        clearTimeout(wait.timer)
        this.botTargetWaits.delete(waitKey)
        resolves.push({ resolve: wait.resolve, decision })
        changed = true
      }
      if (live.origins.delete(`bot-target:${entryId}`)) changed = true
      if (live.lateCards.delete(entryId)) changed = true
      if (openEntry) {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: entryId,
            changes: { outcome: { decision } },
          },
        ])
        changed = true
        updatedEntries = true
      }
    }

    if (!changed) return false
    this.parts.permissions.stopWaiting(live)
    if (options.notify !== false) {
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    if (updatedEntries && options.persistNow !== false && !this.core.stopped) {
      this.parts.checkpoints.checkpoint(live)
    }
    for (const item of resolves) item.resolve({ decision: item.decision })
    return true
  }

  /**
   * 非 live 会话从 SQLite 读到未结算的 `bot_target_access` 卡片（无活跃 waiter）时，
   * 将其按超时或会话结束结算为终态并写回 SQLite，避免重启后历史记录持续停留在 `outcome: null`。
   */
  async persistStaleBotTargetCards(
    record: SessionRecord,
    entries?: readonly ThreadEntry[],
  ): Promise<void> {
    if (this.core.stopped || !this.deps.threads || this.core.live.has(record.id)) return
    if (
      entries &&
      !entries.some((entry) => entry.kind === 'bot_target_access' && entry.outcome === null)
    ) {
      return
    }
    const existing = this.settlingStoredBotTargets.get(record.id)
    if (existing) {
      await existing
      return
    }
    const run = (async () => {
      const stored = await this.parts.checkpoints.readKind(record, 'bot_target_access')
      if (
        !stored ||
        this.core.stopped ||
        this.core.live.has(record.id) ||
        !this.core.has(record.id)
      )
        return
      const now = this.core.now()
      const updated: PositionedEntry[] = []
      for (const item of stored.entries) {
        if (item.entry.kind !== 'bot_target_access' || item.entry.outcome !== null) continue
        if (this.botTargetWaits.has(this.botTargetWaitKey(record.id, item.entry.id))) continue
        const next = settled(item.entry, now)
        if (next !== item.entry) updated.push({ pos: item.pos, entry: next })
      }
      if (updated.length === 0) return
      try {
        await this.deps.threads!.write(record.id, { head: stored.head, entries: updated })
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `Could not persist settled bot_target_access cards for session ${record.id}: ${(error as Error).message}`,
        )
      }
    })().finally(() => {
      if (this.settlingStoredBotTargets.get(record.id) === run) {
        this.settlingStoredBotTargets.delete(record.id)
      }
    })
    this.settlingStoredBotTargets.set(record.id, run)
    await run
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
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: BotTargetAccessEntry = {
      kind: 'bot_target_access',
      id: this.core.nextId(live),
      ...ask,
      expiresAt: this.core.now(),
      outcome,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    this.core.touch(live.id)
    if (live.saved) this.core.persist(live)
    return entry.id
  }

  /** Prompts a Just-In-Time target authorization card for a Bot accessing an unassigned host/project. */
  botTargetAccessAsked(
    sessionId: string,
    ask: BotTargetAccessAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotTargetAccessAnswer> } | null {
    if (this.core.stopped) return null
    const live = this.core.live.get(sessionId)
    // 会话已开始关闭或移除时不再挂入新的授权卡片，避免落盘出无法响应的孤儿卡片。
    if (!live || live.closing || live.removing) return null
    const expiresAt = this.core.now() + waitMs
    const entry: BotTargetAccessEntry = {
      kind: 'bot_target_access',
      id: this.core.nextId(live),
      ...ask,
      expiresAt,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    const waitKey = this.botTargetWaitKey(sessionId, entry.id)
    // 先注册活跃 waiter 并将条目写入线程，再登记 live.origins 与触发 touch/badge，
    // 保证任意时刻 live.origins 中存在 bot-target:* 时，thread 条目与 botTargetWaits 均已就绪。
    const answer = new Promise<BotTargetAccessAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleBotTargetAccess(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.botTargetWaits.set(waitKey, {
        sessionId,
        entryId: entry.id,
        botId: ask.botId,
        expiresAt,
        timer,
        resolve,
      })
    })
    this.core.emit(live, [{ op: 'entry.add', entry }])
    live.origins.set(`bot-target:${entry.id}`, entry.id)
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(live, { status: 'awaiting_permission' })
    }
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    const body = t('attention.botTargetAccess', { bot: ask.botName, host: ask.hostName })
    this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
      id: entry.id,
    })
    return { entryId: entry.id, answer }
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
    const record = this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    if (!live) {
      // 会话已不在内存中时，顺带异步收敛 SQLite 中可能残留的未决卡片，再返回 gone。
      void this.persistStaleBotTargetCards(record)
      throw notFound(t('session.waiting.botTarget.gone'))
    }
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'bot_target_access') {
      throw notFound(t('session.waiting.botTarget.gone'))
    }
    const waitKey = this.botTargetWaitKey(sessionId, entryId)
    const wait = this.botTargetWaits.get(waitKey)
    const expired = this.core.now() >= entry.expiresAt
    if (entry.outcome === null && (!wait || expired)) {
      // 卡片已无活跃 waiter 或已过超时时间：立刻收敛为终态并清除 needsYou，避免界面残留可点击按钮。
      this.settleBotTargetAccess(sessionId, entryId, {
        decision: expired ? 'expired' : 'ended',
      })
      throw new HostError('not_found', t('session.waiting.botTarget.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (entry.outcome !== null || !wait) {
      if (live.origins.has(`bot-target:${entryId}`) || live.lateCards.has(entryId)) {
        this.reconcileBotTargetAccess(live)
      }
      throw new HostError('not_found', t('session.waiting.botTarget.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'decline') {
      this.settleBotTargetAccess(sessionId, entryId, { decision: 'decline' }, device)
      return
    }
    const promote = registerProject === true
    const unregister = unregisterProject === true
    if (promote && unregister) {
      throw invalidParams('registerProject and unregisterProject cannot both be true.')
    }
    if (
      promote &&
      (decision !== 'allow_permanent' || entry.requestedFolder !== true || entry.hostId !== null)
    ) {
      throw invalidParams('Only an unregistered local folder can be added as a project.')
    }
    if (entry.registerProjectOnly === true && (!promote || decision !== 'allow_permanent')) {
      throw invalidParams('Confirming this card requires adding the folder as a project.')
    }
    if (
      unregister &&
      (decision !== 'allow_permanent' ||
        entry.unregisterProjectOnly !== true ||
        entry.hostId !== null)
    ) {
      throw invalidParams('Only a local project unregistration card can unregister projects.')
    }
    if (entry.unregisterProjectOnly === true && (!unregister || decision !== 'allow_permanent')) {
      throw invalidParams('Confirming this card requires unregistering the selected project(s).')
    }
    if (entry.unregisterProjectOnly === true && projectMode === 'all_projects') {
      throw invalidParams('Unregistering projects requires explicitly selecting project paths.')
    }
    // A plain folder's card grants that folder alone, whatever the answer names.
    const folder = entry.requestedFolder === true ? entry.requestedProjectPath : null
    const resolvedMode: BotHostProjectMode = folder
      ? 'selected_projects'
      : unregister
        ? 'selected_projects'
        : (projectMode ?? 'selected_projects')
    let resolvedPaths: string[] = folder ? [folder] : []
    if (!folder && resolvedMode === 'selected_projects') {
      const wantKeys = new Set(
        (projectPaths ?? [])
          .map((p) => normalizeBotProjectPath(p, entry.platform))
          .filter((k) => k.length > 0),
      )
      resolvedPaths = entry.availableProjects
        .filter((proj) => wantKeys.has(normalizeBotProjectPath(proj.path, entry.platform)))
        .map((proj) => proj.path)
      if (resolvedPaths.length === 0) {
        throw invalidParams(
          unregister
            ? 'Select at least one registered project to unregister.'
            : 'Select at least one registered project to authorize.',
        )
      }
    }
    // The user may lower the level the card asked for, never raise it.
    const asked = entry.level ?? 'read'
    const allowed = level ? minGrantLevel(asked, level) : asked
    this.settleBotTargetAccess(
      sessionId,
      entryId,
      {
        decision,
        projectMode: resolvedMode,
        projectPaths: resolvedPaths,
        ...(unregister ? { unregisteredProjects: true as const } : { level: allowed }),
        ...(promote ? { promotedProject: true as const } : {}),
      },
      device,
    )
  }

  /** Records an explicit settled outcome on a Bot target authorization card entry. */
  botTargetAccessSettled(
    sessionId: string,
    entryId: string,
    outcome: BotTargetAccessOutcome,
  ): void {
    const live = this.core.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'bot_target_access') return
    const waitKey = this.botTargetWaitKey(sessionId, entryId)
    const wait = this.botTargetWaits.get(waitKey)
    if (wait) {
      clearTimeout(wait.timer)
      this.botTargetWaits.delete(waitKey)
    }
    live.origins.delete(`bot-target:${entryId}`)
    live.lateCards.delete(entryId)
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
    this.parts.permissions.stopWaiting(live)
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    if (!this.core.stopped && !live.closing) this.parts.checkpoints.checkpoint(live)
  }

  /** The grant cards still waiting in a Bot's live sessions. */
  pendingBotTargetAsks(botId: string): BotGrantAsk[] {
    const asks: BotGrantAsk[] = []
    const now = this.core.now()
    for (const live of this.core.live.values()) {
      this.reconcileBotTargetAccess(live)
      for (const id of live.thread.order) {
        const entry = live.thread.byId[id]
        if (entry?.kind !== 'bot_target_access' || entry.botId !== botId) continue
        if (!this.isActiveBotTargetWait(live, entry.id, now)) continue
        asks.push({
          sessionId: live.id,
          entryId: entry.id,
          projectName: entry.requestedProjectName,
          hostId: entry.hostId,
          hostName: entry.hostName,
          level: entry.level ?? 'read',
          expiresAt: entry.expiresAt,
          ...(entry.registerProjectOnly ? { registerProjectOnly: true as const } : {}),
          ...(entry.unregisterProjectOnly
            ? {
                unregisterProjectOnly: true as const,
                unregisterProjectCount: entry.availableProjects.length,
              }
            : {}),
          ...(entry.existingFolderGrantLevel
            ? { existingFolderGrantLevel: entry.existingFolderGrantLevel }
            : {}),
        })
      }
      for (const id of live.thread.order) {
        const entry = live.thread.byId[id]
        if (entry?.kind !== 'bot_ssh_access' || entry.botId !== botId) continue
        if (entry.outcome !== null || !this.botSshWaits.has(entry.id)) continue
        asks.push({
          sessionId: live.id,
          entryId: entry.id,
          projectName: null,
          hostName: entry.endpoint,
          level: 'read',
          expiresAt: entry.expiresAt,
          ssh: { alias: entry.alias, level: entry.level },
        })
      }
    }
    return asks.sort((a, b) => a.expiresAt - b.expiresAt)
  }

  /** Whether a live local session is currently waiting on any user permission or confirmation card. */
  isSessionWaiting(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (!live) return false
    this.reconcileBotTargetAccess(live)
    return this.waitingCountOf(live) > 0
  }

  /** Whether a live local Bot chat has its own waiting cards, excluding escalated `bot_work_request` entries. */
  isChatDirectlyWaiting(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (!live) return false
    this.reconcileBotTargetAccess(live)
    return this.waitingCountOf(live) - live.workRequests.size > 0
  }

  private settleBotTargetAccess(
    sessionId: string,
    entryId: string,
    answer: BotTargetAccessAnswer,
    device?: FromDevice,
  ): void {
    const waitKey = this.botTargetWaitKey(sessionId, entryId)
    const wait = this.botTargetWaits.get(waitKey)
    if (wait) {
      clearTimeout(wait.timer)
      this.botTargetWaits.delete(waitKey)
    }
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`bot-target:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      let updated = false
      if (entry?.kind === 'bot_target_access' && entry.outcome === null) {
        const outcome: BotTargetAccessOutcome =
          answer.decision === 'allow_once' || answer.decision === 'allow_permanent'
            ? {
                decision: answer.decision,
                projectMode: answer.projectMode,
                projectPaths: answer.projectPaths,
                ...(answer.level ? { level: answer.level } : {}),
                ...(answer.promotedProject ? { promotedProject: true as const } : {}),
                ...(answer.unregisteredProjects ? { unregisteredProjects: true as const } : {}),
              }
            : { decision: answer.decision }
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: entryId,
            changes: { outcome, ...(device ? { device } : {}) },
          },
        ])
        updated = true
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
      // 终态变更立刻落盘，避免在 checkpoint 防抖窗口内进程强杀导致 SQLite 残留 outcome=null。
      if (updated && !this.core.stopped && !live.closing) this.parts.checkpoints.checkpoint(live)
    } else {
      const record = this.core.records.get(sessionId)
      if (record) void this.persistStaleBotTargetCards(record)
    }
    wait?.resolve(answer)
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
      this.botSshWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** The user's Deny, Just this once or Add to grants on a Bot's SSH ask, at its level or lower. */
  answerBotSshAccess(
    sessionId: string,
    entryId: string,
    decision: BotSshAccessDecision,
    level?: BotSshGrantLevel,
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'bot_ssh_access') {
      throw notFound(t('session.waiting.botTarget.gone'))
    }
    if (entry.outcome !== null || !this.botSshWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.botTarget.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'decline') {
      this.settleBotSshAccess(sessionId, entryId, { decision: 'decline' }, device)
      return
    }
    // The user may lower the level the card asked for, never raise it.
    const allowed: BotSshGrantLevel = level === 'read' ? 'read' : entry.level
    this.settleBotSshAccess(sessionId, entryId, { decision, level: allowed }, device)
  }

  private settleBotSshAccess(
    sessionId: string,
    entryId: string,
    outcome: BotSshAccessOutcome,
    device?: FromDevice,
  ): void {
    const resolve = this.botSshWaits.get(entryId)
    this.botSshWaits.delete(entryId)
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
        this.settleBotTargetAccess(live.id, entryId, { decision })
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
  }
}
