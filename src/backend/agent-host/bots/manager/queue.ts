// Each Bot's queue of work: the slots it has, the folders writers hold, and the launch of what may
// start.

import type { AgentStatus } from '@shared/agent-host'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import type { AgentId } from '@shared/agents'
import {
  botWorktreeForLevel,
  grantLevelOfScope,
  isOwnerBotSource,
  scopeOfLevel,
  workflowPermissionOfGrantLevel,
} from '@shared/bot-grants'
import {
  type Bot,
  BOT_KEPT_TRIGGERED_SESSIONS,
  BOT_QUEUE_MAX,
  BOT_TERMINAL_STATUSES,
  botDefaultWorkVisibility,
  type BotGrantLevel,
  botQueueKey,
  type BotRequest,
  type BotRequestSource,
  type BotSessionRef,
  compareBotQueue,
  holdsBotSlot,
  resolveAuthorizedTarget,
} from '@shared/bots'
import { isReadOnlyModeValue } from '@shared/permission-modes'
import { holdingLimit, modelOptionForValue } from '@shared/plan-limits'
import type { ConfigOption } from '@shared/thread'
import { pathKey } from '../../../../common/node/paths'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import { matchServiceTier, offeredServiceTierMeta } from '../../turns/started-options'
import { deliveryContext } from '../delivery'
import { isReleased } from './approvals'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'
import { isQueuedResume } from './resumes'
import { targetPolicy } from './targets'
import { cleanText } from './helpers'
import os from 'node:os'
import type { FromSession } from '@shared/thread'

/** 检查本地 Agent 目标模型所受约束的套餐窗口是否已达 90% 无人值守保护阈值。 */
function highPlanUsage(
  agent: AgentStatus | undefined,
  modelOption: ConfigOption | undefined,
  model: string | null | undefined,
  now: number,
): string | null {
  if (!agent || agent.limits.length === 0) return null
  const configured = typeof model === 'string' && model.trim() !== '' ? model.trim() : null
  const targetModel = configured ? modelOptionForValue(modelOption, configured) : modelOption
  // 跳过已开启按量付费兜底的窗口；holdingLimit 会按模型池过滤并自动忽略已过重置时间的过期窗口。
  const eligible = agent.limits.filter((limit) => !limit.extraUsage)
  const held = holdingLimit(eligible, targetModel, now)
  if (!held) return null
  const { limit } = held
  const percent = typeof limit.usedPercent === 'number' ? Math.round(limit.usedPercent) : 100
  return `${agent.name} (${limit.label}: ${percent}%)`
}

/** What decides whether work changes files in a folder without a worktree. */
type WriterProbe = Pick<BotRequest, 'targetHostId' | 'projectPath' | 'targetPlatform' | 'scope'> & {
  id?: string
  level?: BotGrantLevel
  requestedMode?: string | null
  workspace?: true
}

export class BotQueue {
  /** The queue pass running per Bot, and the Bots whose queue changed during it. */
  private readonly draining = new Map<string, Promise<void>>()
  private readonly drainAgain = new Set<string>()
  /** Work that may change files starting now, before it is known whether it got a worktree. */
  private readonly launchingWriters = new Set<string>()
  /** Folders a started session got a worktree in, so starting there needs no wait. */
  private readonly gitFolders = new Set<string>()

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      | 'agentOptions'
      | 'agents'
      | 'hostName'
      | 'isOfficialDisabled'
      | 'log'
      | 'refreshAgentLimits'
      | 'remote'
      | 'sessions'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'approvals'
      | 'deliveries'
      | 'dependencies'
      | 'dispatch'
      | 'handoffState'
      | 'handoffs'
      | 'levels'
      | 'lifecycle'
      | 'queries'
      | 'reconcile'
      | 'records'
      | 'reports'
      | 'restarts'
      | 'resumes'
      | 'targetAccess'
      | 'targets'
      | 'views'
      | 'waits'
    >,
  ) {}

  /** How many of a Bot's requests wait in line, for a slot or for earlier work. */
  private queuedCount(botId: string): number {
    let count = 0
    for (const r of this.core.requests.values()) {
      if (r.botId === botId && r.status === 'queued') count++
    }
    return count
  }

  /** Refuses work that would wait in a Bot's line once the line is full. */
  assertQueueRoom(bot: Bot): void {
    if (this.queuedCount(bot.id) < BOT_QUEUE_MAX) return
    throw new HostError(
      'conflict',
      t('bot.work.queueFull', { name: bot.name, max: BOT_QUEUE_MAX }),
      { reason: 'queue_full' },
    )
  }

  /** Puts work in line; its day in line counts from when it joined, not from moves within it. */
  markQueued(request: BotRequest): void {
    const now = this.core.now()
    if (request.status !== 'queued' || request.queuedSince === undefined) {
      request.queuedSince = now
    }
    request.status = 'queued'
    request.updatedAt = now
  }

  waitBehind(request: BotRequest, before: BotRequest, writer: boolean): void {
    request.waitsFor = before.id
    if (writer) request.waitsForWriter = true
    else delete request.waitsForWriter
  }

  clearWait(request: BotRequest): void {
    delete request.waitsFor
    delete request.waitsForWriter
  }

  /** Whether work may change files in its folder: any level above read, outside the Bot's space. */
  private writesFiles(work: WriterProbe): boolean {
    if (work.workspace) return false
    if (isReadOnlyModeValue(work.requestedMode)) return false
    return (work.level ?? grantLevelOfScope(work.scope.level)) !== 'read'
  }

  folderKey(work: WriterProbe): string {
    return `${work.targetHostId ?? ''}\0${pathKey(work.projectPath, work.targetPlatform)}`
  }

  /**
   * Whether work is changing files in its folder itself, without a worktree, or may be while it
   * starts in a folder not yet known to have a repository.
   */
  holdsFolder(request: BotRequest): boolean {
    if (!this.writesFiles(request)) return false
    if (
      request.status !== 'received' &&
      request.status !== 'running' &&
      request.status !== 'waiting_user'
    ) {
      return false
    }
    if (request.inPlace) return true
    return this.launchingWriters.has(request.id) && !this.gitFolders.has(this.folderKey(request))
  }

  /** The work changing files in the same folder that `work` must wait for, if it changes files. */
  writerAhead(work: WriterProbe): BotRequest | null {
    if (!this.writesFiles(work)) return null
    const key = this.folderKey(work)
    let ahead: BotRequest | null = null
    for (const other of this.core.requests.values()) {
      if (other.id === work.id || this.folderKey(other) !== key) continue
      if (!this.holdsFolder(other)) continue
      if (!ahead || other.createdAt < ahead.createdAt) ahead = other
    }
    return ahead
  }

  /** Records whether started work changes files in its folder itself or in a worktree. */
  private noteFolderKind(request: BotRequest): void {
    if (request.status !== 'running') return
    const key = this.folderKey(request)
    if (request.extraFolder || !request.worktree || request.branch === null) {
      request.inPlace = true
      request.worktree = false
      this.gitFolders.delete(key)
    } else {
      delete request.inPlace
      this.gitFolders.add(key)
    }
  }

  /** 统一调度跨 Bot 待恢复中断任务与目标 Bot 的普通排队任务，确保待恢复队列严格按全局优先级补位。 */
  scheduleDrainForBots(botIds: Iterable<string>): void {
    const ids = [...new Set(botIds)]
    if (this.parts.resumes.hasQueuedResumeWork()) {
      void this.parts.resumes
        .drainQueuedResumes()
        .catch((error: unknown) => {
          this.deps.log('warn', `Could not resume queued interrupted Bot work: ${String(error)}`)
        })
        .then(() => {
          if (this.core.disposed) return
          for (const botId of ids) void this.drainQueue(botId)
        })
      return
    }
    for (const botId of ids) void this.drainQueue(botId)
  }

  /** Runs the line of the request's Bot and of every other Bot with work waiting for it. */
  drainAfter(request: BotRequest, options?: { waitersOnly?: boolean }): void {
    const botIds = new Set(options?.waitersOnly ? [] : [request.botId])
    for (const other of this.core.requests.values()) {
      if (other.status === 'queued' && other.waitsFor === request.id) botIds.add(other.botId)
    }
    this.scheduleDrainForBots(botIds)
  }

  /** 检查父请求链中是否包含外部入口或外部群聊来源（不含用户当面发起的 handoff）。 */
  isRequestFromOutside(request: BotRequest): boolean {
    const bot = this.core.bots.get(request.botId)
    const seen = new Set<string>()
    let cur: BotRequest | undefined = request
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      if (!isOwnerBotSource(cur.source.kind) && cur.source.kind !== 'handoff') return true
      if (bot && this.parts.levels.outsideChatOf(bot, cur.source.sessionId)) return true
      cur = cur.parentRequestId ? this.core.requests.get(cur.parentRequestId) : undefined
    }
    return false
  }

  /** 判断本次派单是否源自用户当面交互（包含用户对话与用户发起的 handoff，不受无人值守 90% 配额保护拦截）。 */
  private isOwnerTriggeredDispatch(
    bot: Bot,
    source: BotRequestSource | undefined,
    fromMain: boolean,
    parent: BotRequest | undefined,
  ): boolean {
    if (this.parts.levels.outsideChatOf(bot, source?.sessionId)) return false
    if (parent) {
      if (this.isRequestFromOutside(parent)) return false
      if (parent.source.kind === 'routine' || parent.handoffOrigin === 'routine') return false
      if (source?.kind === 'handoff') {
        const served = this.parts.handoffs.handoffOfSource(source)
        if (served) return served.origin === 'owner'
      }
      return true
    }
    if (fromMain) {
      if (this.parts.levels.isMainChatSource(bot, source)) {
        const activeSlot = this.parts.reports.activeMainTurn(bot.id)
        const activeHandoff =
          activeSlot && activeSlot.kind !== 'other'
            ? this.parts.handoffState.handoffOf(activeSlot.handoffId)
            : undefined
        if (activeHandoff?.origin === 'routine') return false
      }
      return true
    }
    if (!source || source.kind === 'main') return true
    if (source.kind === 'handoff') {
      const served = this.parts.handoffs.handoffOfSource(source)
      if (served) return served.origin === 'owner'
      if (source.sessionId) {
        return this.parts.handoffs.handoffTrailOf(source.sessionId).origin === 'owner'
      }
      return false
    }
    return false
  }

  /**
   * 无人值守派单前核验本地 Agent 目标模型所受约束的套餐额度是否达到 90% 保护线；
   * 命中旧缓存时先尝试静默刷新一次最新配额，避免官方提前重置后仍被过时快照误拦。
   */
  async assertUnattendedPlanQuota(
    bot: Bot,
    agentId: AgentId,
    model: string | null,
    source: BotRequestSource | undefined,
    fromMain: boolean,
    parent: BotRequest | undefined,
  ): Promise<void> {
    if (this.isOwnerTriggeredDispatch(bot, source, fromMain, parent)) return
    if ((model && decodeProviderModelChoice(model)) || this.deps.isOfficialDisabled?.(agentId)) {
      return
    }
    const check = (): string | null => {
      const localAgent = this.deps.agents().find((a) => a.id === agentId)
      const modelOption = this.deps
        .agentOptions?.(agentId)
        ?.config.find((option) => option.category === 'model')
      return highPlanUsage(localAgent, modelOption, model, this.core.now())
    }
    let high = check()
    if (!high) return
    if (this.deps.refreshAgentLimits) {
      try {
        await this.deps.refreshAgentLimits(agentId)
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not refresh plan limits for ${agentId} before unattended Bot dispatch: ${String(error)}`,
        )
      }
      high = check()
      if (!high) return
    }
    throw new HostError(
      'conflict',
      `Plan usage reached 90% or more on ${high}. Pause unattended dispatches until it resets.`,
    )
  }

  /** Work someone or something other than the user started: an outside entry or a group chat. */
  isTriggered(request: BotRequest): boolean {
    if (!isOwnerBotSource(request.source.kind)) return true
    const bot = this.core.bots.get(request.botId)
    if (!bot) return false
    const seen = new Set<string>()
    let cur: BotRequest | undefined = request
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      if (this.parts.levels.outsideChatOf(bot, cur.source.sessionId)) return true
      cur = cur.parentRequestId ? this.core.requests.get(cur.parentRequestId) : undefined
    }
    return false
  }

  /**
   * Keeps the sessions of a Bot's latest triggered work; older ones go once idle and without a
   * worktree holding changes, their rows staying in the work record.
   */
  async trimTriggered(bot: Bot): Promise<void> {
    const kept = [...this.core.requests.values()]
      .filter((r) => r.botId === bot.id && r.sessionId !== null && this.isTriggered(r))
      .sort((a, b) => b.createdAt - a.createdAt)
    let removed = false
    for (const request of kept.slice(BOT_KEPT_TRIGGERED_SESSIONS)) {
      if (this.core.disposed) return
      const sessionId = request.sessionId
      if (!sessionId || !BOT_TERMINAL_STATUSES.has(request.status)) continue
      const delivery = request.delivery
      const worktreeLeft =
        request.worktree &&
        request.branch !== null &&
        delivery?.cleanedAt === undefined &&
        delivery?.choice !== 'discard'
      if (worktreeLeft) continue
      if (request.targetHostId === null) {
        if (
          this.deps.sessions.isSessionRunning(sessionId) ||
          this.deps.sessions.isSessionInFront?.(sessionId) === true
        ) {
          continue
        }
        try {
          await this.deps.sessions.deleteSession(sessionId)
        } catch (error) {
          this.deps.log('warn', `Could not remove an old session of ${bot.id}: ${String(error)}`)
          continue
        }
      } else {
        const res = await this.parts.targets
          .callRemote({
            kind: 'delete_session',
            hostId: request.targetHostId,
            sessionId,
          })
          .catch(() => null)
        if (!res?.ok) continue
      }
      request.sessionId = null
      request.updatedAt = this.core.now()
      this.parts.views.emitRequest(request)
      removed = true
    }
    if (removed) await this.parts.records.persistRequests()
  }

  /**
   * Moves queued work to the front of its Bot's line; the owner's call only. Work waiting for
   * other work still waits for it, then goes first.
   */
  async moveToFront(requestId: string): Promise<BotRequest> {
    await this.parts.lifecycle.load()
    const request = this.core.requests.get(requestId)
    if (!request) throw notFound(`Bot request ${requestId} not found`)
    const bot = this.core.bots.get(request.botId)
    if (!bot) throw notFound(`Bot ${request.botId} not found`)
    if (request.status !== 'queued') {
      throw new HostError('conflict', `Request ${requestId} is not waiting in line.`)
    }
    const queuedResume = isQueuedResume(request)
    const first = [...this.core.requests.values()]
      .filter(
        (r) =>
          r.status === 'queued' &&
          r.id !== request.id &&
          (r.botId === bot.id || (queuedResume && isQueuedResume(r))),
      )
      .reduce((min, r) => Math.min(min, botQueueKey(r)), Infinity)
    if (first <= botQueueKey(request)) {
      request.queueAt = first - 1
      request.updatedAt = this.core.now()
      await this.parts.records.persistRequests()
      this.parts.deliveries.syncMainDispatchCard(bot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(bot)
    }
    this.scheduleDrainForBots([bot.id])
    return request
  }

  hasConcurrencySlot(bot: Bot, options?: { excludeIds?: ReadonlySet<string> }): boolean {
    const botLimit = bot.limits.maxConcurrent
    const globalLimit = this.core.globalSettings().maxConcurrent
    if (botLimit === null && globalLimit === null) return true
    const excludeIds = options?.excludeIds
    let botRunning = 0
    let globalRunning = 0
    for (const r of this.core.requests.values()) {
      if (excludeIds?.has(r.id) || r.archivedAt !== null || r.supersededBy) continue
      if (holdsBotSlot(r)) {
        globalRunning++
        if (r.botId === bot.id) botRunning++
      }
    }
    return (
      (botLimit === null || botRunning < botLimit) &&
      (globalLimit === null || globalRunning < globalLimit)
    )
  }

  /** Step 5: launches the actual local or remote work session. */
  async launchRequest(
    bot: Bot,
    request: BotRequest,
    options?: { fromDispatch?: boolean },
  ): Promise<BotRequest> {
    if (!options?.fromDispatch) {
      this.parts.restarts.resetRequestForRestart(request)
    }
    const fromOutside = this.isRequestFromOutside(request)
    const botRef: BotSessionRef = {
      botId: bot.id,
      role: 'work',
      requestId: request.id,
      homeHostId: null,
      botName: bot.name,
      botHandle: bot.handle,
      sourceKind: fromOutside && request.source.kind === 'main' ? 'channel' : request.source.kind,
      visibility: request.workspace
        ? 'bot_private'
        : (request.visibility ?? botDefaultWorkVisibility(bot)),
    }
    const baseLevel = request.level ?? grantLevelOfScope(request.scope.level)
    const level: BotGrantLevel = isReadOnlyModeValue(request.requestedMode) ? 'read' : baseLevel
    request.level = level
    const launchScope = scopeOfLevel(level === 'full' ? 'commands' : level)
    request.scope = launchScope
    const useWorktree = botWorktreeForLevel(level, {
      workspace: request.workspace,
      extraFolder: request.extraFolder,
    })
    request.worktree = useWorktree
    const launchRequestedMode =
      botRef.sourceKind === 'main' ? (request.requestedMode ?? null) : null
    const workFrom = this.parts.levels.buildWorkFrom(bot, request, level)
    const writer = this.writesFiles(request)
    if (writer) this.launchingWriters.add(request.id)
    try {
      if (request.targetHostId === null) {
        const extraOptions: Record<string, string | boolean> = {}
        if (request.serviceTier) {
          const meta = offeredServiceTierMeta(this.deps.agentOptions?.(request.agentId) ?? null)
          if (meta) {
            const matched = matchServiceTier(meta.tiers, request.serviceTier)
            if (matched) {
              extraOptions[meta.optionId] =
                meta.type === 'boolean' ? matched.id !== 'standard' : matched.id
            }
          } else {
            extraOptions.service_tier = request.serviceTier
          }
        }
        const created = await this.deps.sessions.createWorkSession({
          projectPath: request.projectPath,
          agentId: request.agentId,
          model: request.model,
          ...(request.effort ? { effort: request.effort } : {}),
          prompt: request.prompt,
          title: request.title,
          level,
          ...(launchRequestedMode ? { mode: launchRequestedMode } : {}),
          ...(Object.keys(extraOptions).length > 0 ? { options: extraOptions } : {}),
          ...(request.role ? { role: request.role } : {}),
          worktree: useWorktree,
          ...(request.repositories && request.repositories.length > 0
            ? { repositories: request.repositories }
            : {}),
          ...(request.extraFolder || request.workspace ? { registerProject: false } : {}),
          bot: botRef,
          from: workFrom,
        })
        request.sessionId = created.sessionId
        request.branch = created.branch
        request.worktree = useWorktree && (created.worktree ?? created.branch !== null)
        request.status = 'running'
        request.startedAt = this.core.now()
        request.error = null
        request.summary = null
        this.parts.waits.noteWaitOver(bot, request)
        this.deps.sessions.refreshRelease?.(created.sessionId)
      } else {
        const remotePermissionMode =
          botRef.sourceKind === 'main' && level !== 'read'
            ? workflowPermissionOfGrantLevel(level)
            : level === 'full'
              ? ('full-access' as const)
              : undefined
        const localHostName = cleanText(this.deps.hostName()) ?? os.hostname()
        const remoteFrom: FromSession = {
          ...workFrom,
          ...(localHostName ? { hostName: localHostName } : {}),
        }
        const remoteRes = await this.parts.targets.callRemote({
          kind: 'dispatch_session',
          hostId: request.targetHostId,
          projectPath: request.projectPath,
          agentId: request.agentId,
          model: request.model,
          ...(request.effort ? { effort: request.effort } : {}),
          prompt: request.prompt,
          title: request.title,
          scope: launchScope,
          ...(remotePermissionMode ? { permissionMode: remotePermissionMode } : {}),
          ...(launchRequestedMode ? { mode: launchRequestedMode } : {}),
          ...(request.serviceTier ? { serviceTier: request.serviceTier } : {}),
          ...(request.role ? { role: request.role } : {}),
          worktree: useWorktree,
          ...(request.repositories && request.repositories.length > 0
            ? { repositories: request.repositories }
            : {}),
          ...(request.extraFolder ? { extraFolder: true } : {}),
          bot: botRef,
          from: remoteFrom,
          ...(useWorktree
            ? {
                context: deliveryContext({
                  botName: bot.name,
                  botHandle: bot.handle,
                  branch: null,
                  role: (await this.parts.records.refreshRole(bot.id)).markdown.trim(),
                }),
              }
            : {}),
        })
        if (!remoteRes.ok) {
          if (remoteRes.code === 'offline') {
            this.parts.waits.holdForHost(request)
          } else {
            request.status = 'failed'
            request.error = remoteRes.message
            request.endedAt = this.core.now()
          }
        } else {
          const data = remoteRes.data as {
            sessionId?: string
            branch?: string | null
            worktree?: boolean
          }
          request.sessionId = typeof data?.sessionId === 'string' ? data.sessionId : null
          request.branch = typeof data?.branch === 'string' ? data.branch : null
          request.worktree =
            useWorktree &&
            (typeof data?.worktree === 'boolean' ? data.worktree : request.branch !== null)
          request.status = 'running'
          request.startedAt = this.core.now()
          request.error = null
          request.summary = null
          this.parts.waits.noteWaitOver(bot, request)
        }
      }
    } catch (error) {
      request.status = 'failed'
      request.error = error instanceof Error ? error.message : String(error)
      request.endedAt = this.core.now()
    }
    if (writer) {
      this.launchingWriters.delete(request.id)
      this.noteFolderKind(request)
    }
    if (this.core.disposed) return request
    request.updatedAt = this.core.now()
    await this.parts.records.persistRequests()
    const latestBot = this.core.bots.get(bot.id) ?? bot
    this.parts.deliveries.syncMainDispatchCard(latestBot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(latestBot)
    if (!options?.fromDispatch) {
      await this.parts.handoffState.reconcileHandoffsForRequest(request, { allowSettle: true })
    }
    if (request.status === 'failed' || request.status === 'waiting_host') {
      this.parts.queries.refreshReleaseForRequest(latestBot, request)
    } else if (
      request.targetHostId === null &&
      request.status === 'running' &&
      request.sessionId &&
      typeof this.deps.sessions.workState === 'function'
    ) {
      // Catch fast local failures/completions that fired while createWorkSession was still awaiting.
      await this.parts.reconcile.reconcileLocalRequestState(request, {
        treatMissingAsFailed: false,
      })
    }
    // Work that waited while this one started goes now, unless it changes files in place.
    if (writer && !this.holdsFolder(request)) this.drainAfter(request, { waitersOnly: true })
    return request
  }

  /**
   * Starts the next queued request(s) for a Bot whenever concurrency slots open up. One pass runs at
   * a time per Bot, and a call during a pass runs another after it, so no queued request starts twice.
   */
  drainQueue(botId: string): Promise<void> {
    const running = this.draining.get(botId)
    if (running) {
      this.drainAgain.add(botId)
      return running
    }
    const pass = (async () => {
      try {
        do {
          this.drainAgain.delete(botId)
          await this.drainQueueOnce(botId)
        } while (this.drainAgain.has(botId) && !this.core.disposed)
      } finally {
        this.draining.delete(botId)
        this.drainAgain.delete(botId)
      }
    })()
    this.draining.set(botId, pass)
    return pass
  }

  private async drainQueueOnce(botId: string): Promise<void> {
    if (this.core.disposed) return
    const bot = this.core.bots.get(botId)
    if (!bot || bot.paused) return
    // What waited a day in line expires rather than starting late.
    await this.parts.waits.expireQueued(botId)
    if (this.core.disposed) return
    const queued = [...this.core.requests.values()]
      .filter((r) => r.botId === botId && r.status === 'queued')
      .sort(compareBotQueue)
    if (queued.length === 0) return
    const { targets: allTargets, remoteOk } =
      await this.parts.targets.discoverAllTargetsWithStatus()
    if (this.core.disposed) return
    const freshBot = this.core.bots.get(botId) ?? bot
    for (const next of queued) {
      if (this.core.disposed) return
      if (next.status !== 'queued') continue
      let waited = false
      if (next.waitsFor) {
        const wait = this.parts.dependencies.awaitedState(next)
        if (wait.kind === 'wait') continue
        if (wait.kind === 'fail') {
          await this.parts.dependencies.failAwaited(bot, next, wait.before)
          continue
        }
        if (wait.kind === 'cycle') {
          await this.parts.dependencies.failCyclicWait(bot, next, wait.before)
          continue
        }
        this.clearWait(next)
        waited = true
      }
      if (isQueuedResume(next)) {
        // 中断待恢复任务统一由跨 Bot 有序补位队列按优先级续跑，避免被普通队列新建会话或插队。
        void this.parts.resumes.drainQueuedResumes()
        continue
      }
      if (!this.hasConcurrencySlot(freshBot)) {
        // Its wait is over, so it now waits for a slot like any queued work.
        if (waited) await this.parts.restarts.queueAgain(bot, next)
        continue
      }
      if (isReleased(next)) {
        // Work that changes files in place carries on only once no other work does there.
        const ahead = next.inPlace ? this.writerAhead(next) : null
        if (ahead) {
          this.waitBehind(next, ahead, true)
          await this.parts.restarts.queueAgain(bot, next)
          continue
        }
        await this.parts.approvals.resumeReleased(freshBot, next)
        continue
      }
      if (next.workspace) {
        await this.launchRequest(bot, next)
        continue
      }
      const temporary = this.parts.dispatch.requestTemporaryGrants(freshBot, next)
      const verdict = resolveAuthorizedTarget(
        targetPolicy(freshBot),
        next.targetHostId,
        next.projectPath,
        allTargets,
        temporary,
      )
      if (!verdict.ok) {
        const transientRemoteUnavailable =
          next.targetHostId !== null &&
          (verdict.code === 'host_offline_unknown' ||
            (verdict.code === 'host_not_found' && Boolean(this.deps.remote) && !remoteOk))
        if (transientRemoteUnavailable) {
          this.parts.waits.holdForHost(next)
          await this.parts.records.persistRequests()
          this.parts.deliveries.syncMainDispatchCard(bot, next)
          this.parts.views.emitRequest(next)
          await this.parts.views.emitBotChanged(bot)
          await this.parts.handoffState.reconcileHandoffsForRequest(next, { allowSettle: false })
          this.parts.queries.refreshReleaseForRequest(this.core.bots.get(bot.id) ?? bot, next)
          continue
        }
        next.status = 'failed'
        next.error = verdict.reason
        next.endedAt = this.core.now()
        next.updatedAt = this.core.now()
        await this.parts.records.persistRequests()
        this.parts.deliveries.syncMainDispatchCard(bot, next)
        this.parts.views.emitRequest(next)
        await this.parts.views.emitBotChanged(bot)
        await this.parts.handoffState.reconcileHandoffsForRequest(next, { allowSettle: true })
        this.parts.queries.refreshReleaseForRequest(this.core.bots.get(bot.id) ?? bot, next)
        continue
      }
      if (verdict.source === 'extra_folder') {
        if (next.targetHostId === null) {
          try {
            next.projectPath = await this.parts.targetAccess.assertLocalExtraFolderSafeAtDispatch(
              verdict.project.path,
            )
          } catch (error) {
            if (this.core.disposed) return
            next.status = 'failed'
            next.error = error instanceof Error ? error.message : String(error)
            next.endedAt = this.core.now()
            next.updatedAt = this.core.now()
            await this.parts.records.persistRequests()
            this.parts.deliveries.syncMainDispatchCard(bot, next)
            this.parts.views.emitRequest(next)
            await this.parts.views.emitBotChanged(bot)
            await this.parts.handoffState.reconcileHandoffsForRequest(next, { allowSettle: true })
            this.parts.queries.refreshReleaseForRequest(this.core.bots.get(bot.id) ?? bot, next)
            continue
          }
          if (this.core.disposed) return
        } else {
          next.projectPath = verdict.project.path
        }
        next.extraFolder = true
        next.folderAccess = verdict.folderAccess ?? 'read'
      } else {
        next.projectPath = verdict.project.path
        delete next.extraFolder
        delete next.folderAccess
      }
      this.parts.dispatch.capRequestLevel(freshBot, next, verdict, temporary)
      next.projectName = verdict.project.name
      const ahead = this.writerAhead(next)
      if (ahead) {
        this.waitBehind(next, ahead, true)
        await this.parts.restarts.queueAgain(bot, next)
        continue
      }
      await this.launchRequest(bot, next)
    }
  }

  /** Whether a request's work is being launched right now. */
  isLaunching(requestId: string): boolean {
    return this.launchingWriters.has(requestId)
  }
}
