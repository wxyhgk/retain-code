// Dispatching work to a Bot: the request built, its level capped and its workspace picked.

import os from 'node:os'
import type { AgentId } from '@shared/agents'
import {
  type BotGrantTarget,
  botWorktreeForLevel,
  entryCeiling,
  grantLevelForTarget,
  grantLevelOfScope,
  maxGrantLevel,
  minGrantLevel,
  scopeOfLevel,
  requestedModeGrantLevel,
  effectiveBotRequestLevel,
  grantLevelRank,
  resolveBotHandoffWorkspaceLevel,
} from '@shared/bot-grants'
import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  botDefaultChat,
  botDefaultWorkVisibility,
  type BotFolderAccess,
  type BotGrantLevel,
  type BotHostTarget,
  type BotRequest,
  type BotRequestSource,
  botTaskIdOf,
  type BotTemporaryGrant,
  isBotWorkVisibility,
  DEFAULT_BOT_CHAT_LEVEL,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams, notFound } from '../../errors'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps, DispatchParams } from '../manager-deps'
import { cleanText, makeId } from '../chat-text'
import type { PortErrorCode } from '@shared/port-rpc'
import { checkWorktreeBase } from '../../worktrees/names'
import { validateTargetWorktreeRepositories } from '../../worktrees/task-folder'
import { t } from '../../i18n'
import { couldStillStart } from '../replaced-work'

export class BotDispatch {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'hostName' | 'log' | 'platform' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chatTitles'
      | 'deliveries'
      | 'dependencies'
      | 'folderReports'
      | 'grants'
      | 'handoffState'
      | 'handoffs'
      | 'levels'
      | 'lifecycle'
      | 'queries'
      | 'queue'
      | 'records'
      | 'reports'
      | 'resumes'
      | 'stops'
      | 'targetAccess'
      | 'targets'
      | 'targetsUnit'
      | 'views'
      | 'waits'
      | 'workLevels'
      | 'workState'
    >,
  ) {}

  /**
   * Starts work a Bot's chat or folder work asked for. A target with no grant asks the user first
   * (a plain folder only once it exists and passes the folder checks); anything still refused comes
   * back as a reason for the agent rather than an error.
   */
  async dispatchAsking(
    params: Omit<DispatchParams, 'once'>,
    sessionId: string,
    ask: (target: {
      hostId: string | null
      projectPath: string
      folder?: { path: string; name: string }
    }) => Promise<
      | { kind: 'granted'; level: BotGrantLevel; once: boolean }
      | { kind: 'not_granted'; message: string; waiting: boolean }
    >,
  ): Promise<
    | { ok: true; request: BotRequest }
    | { ok: false; hostName: string; error: string; code?: PortErrorCode }
  > {
    await this.parts.lifecycle.load()
    const useWorkspace =
      params.workspace === true ||
      (await this.parts.levels.isOwnWorkspacePath(
        params.botId,
        params.targetHostId,
        params.projectPath,
      ))
    if (useWorkspace) {
      const hostName = this.deps.hostName().trim() || os.hostname()
      try {
        return {
          ok: true,
          request: await this.dispatch({
            ...params,
            targetHostId: null,
            projectPath: '',
            workspace: true,
          }),
        }
      } catch (error) {
        if (error instanceof HostError) {
          return { ok: false, hostName, error: error.message, code: error.code }
        }
        throw error
      }
    }
    const checked = await this.parts.targetsUnit.checkDispatchTarget({
      botId: params.botId,
      sessionId,
      targetHostId: params.targetHostId,
      projectPath: params.projectPath,
    })
    const hostName = checked.verdict.host?.name ?? ''
    let once: BotGrantLevel | undefined
    if (!checked.verdict.ok) {
      const code = checked.verdict.code
      if (
        code !== 'host_unauthorized' &&
        code !== 'project_unauthorized' &&
        code !== 'project_unregistered'
      ) {
        return { ok: false, hostName, error: checked.verdict.reason }
      }
      let folder: { path: string; name: string } | undefined
      if (code === 'project_unregistered') {
        const found = await this.parts.targetsUnit.checkFolder({
          hostId: params.targetHostId,
          path: params.projectPath,
        })
        if (!found.ok) return { ok: false, hostName, error: found.reason }
        folder = { path: found.path, name: found.name }
      }
      const answer = await ask({
        hostId: params.targetHostId,
        projectPath: params.projectPath,
        ...(folder ? { folder } : {}),
      })
      if (answer.kind === 'not_granted') {
        return {
          ok: false,
          hostName,
          error: answer.waiting
            ? `${answer.message} Call start_session again with the same arguments to keep waiting.`
            : answer.message,
        }
      }
      if (answer.once) once = answer.level
    }
    try {
      return { ok: true, request: await this.dispatch({ ...params, ...(once ? { once } : {}) }) }
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, hostName, error: error.message, code: error.code }
      }
      throw error
    }
  }

  /**
   * 6-step host dispatch pipeline:
   * 1. Validate -> 2. Deduplicate -> 3. Route & clamp scope -> 4. Guardrails (daily/quota/offline/concurrency)
   * -> 5. Local or cross-computer dispatch -> 6. Persist ledger & update main dispatch card.
   */
  async dispatch(params: DispatchParams): Promise<BotRequest> {
    await this.parts.lifecycle.load()
    await this.core.requests.recall([params.retryOf, params.after])
    if (params.parentSessionId) await this.parts.queries.recallWorkOf(params.parentSessionId)
    const bot = this.core.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    if (bot.paused) {
      throw new HostError('conflict', `Bot "${bot.name}" is paused. Resume it before dispatching.`)
    }
    const title = params.title.trim()
    const prompt = params.prompt.trim()
    if (!title || !prompt) throw invalidParams('Dispatch requires a non-empty title and prompt.')
    const retried =
      params.retryOf !== undefined
        ? this.parts.dependencies.retriedRequest(bot.id, params.retryOf)
        : null
    let before =
      params.after !== undefined
        ? this.parts.dependencies.awaitedRequest(bot.id, params.after)
        : null
    this.parts.dependencies.assertNoDependencyCycle(retried, before)
    if (retried) this.parts.dependencies.assertRetryable(retried)

    const quiet = params.report === false ? { reportPolicy: 'on_error' as const } : {}
    if (params.report === false) {
      params = { ...params, source: { ...(params.source ?? { kind: 'main' }), ...quiet } }
    }
    const parent =
      params.parentSessionId !== undefined
        ? this.parts.levels.folderRequestOf(params.parentSessionId, bot.id)
        : undefined
    if (params.parentSessionId !== undefined && !parent) {
      throw new HostError(
        'forbidden',
        "Only work in the Bot's own folder may start work in a project.",
      )
    }
    if (
      !parent &&
      params.source?.sessionId &&
      this.parts.levels.outsideChatOf(bot, params.source.sessionId)
    ) {
      const { source: asked } = params
      params = {
        ...params,
        source: { ...asked, ...this.parts.queries.askerOfTurn(params.source.sessionId) },
      }
    }
    // Work from the Bot's own folder keeps its entry but carries none of its reply routing.
    const source: BotRequestSource | undefined = parent
      ? {
          kind: parent.source.kind,
          sessionId: params.parentSessionId,
          hostId: null,
          ...(parent.source.channelTitle ? { channelTitle: parent.source.channelTitle } : {}),
          ...(parent.source.channelShortLabel
            ? { channelShortLabel: parent.source.channelShortLabel }
            : {}),
          ...(parent.source.senderLabel ? { senderLabel: parent.source.senderLabel } : {}),
          ...(parent.source.webhookId ? { webhookId: parent.source.webhookId } : {}),
          ...(parent.source.handoffId ? { handoffId: parent.source.handoffId } : {}),
          ...(parent.source.routineId ? { routineId: parent.source.routineId } : {}),
          ...(parent.source.runId ? { runId: parent.source.runId } : {}),
          ...(this.parts.queries.narrowTurn(params.parentSessionId)
            ? this.parts.queries.askerOfTurn(params.parentSessionId!)
            : this.parts.queries.askerOf(parent)),
          ...quiet,
        }
      : params.source
    const fromMain = !parent && (!source || source.kind === 'main')
    // Only the main chat's turns can be answering a hand-off; other chats are the owner's own.
    const fromMainChat = fromMain && this.parts.levels.isMainChatSource(bot, source)

    // Step 2: idempotency deduplication.
    if (params.dedupKey) {
      for (const existing of this.core.requests.values()) {
        if (
          existing.botId === bot.id &&
          existing.dedupKey === params.dedupKey &&
          !BOT_TERMINAL_STATUSES.has(existing.status)
        ) {
          if (fromMainChat) {
            const linked = this.parts.queue.attachToHandoff(
              this.parts.handoffState.mainTurnOf(bot, source),
              existing.id,
            )
            if (linked) {
              await this.parts.handoffState.persistHandoffs()
              await this.parts.handoffState.syncHandoffEntry(linked)
            }
          }
          return existing
        }
      }
    }

    // Step 3: the target must be granted; the session runs at the lower of its grant and the
    // entry's ceiling, or lower when the caller asked for less. The Bot's own folder needs no grant.
    if (
      params.workspace ||
      (await this.parts.levels.isOwnWorkspacePath(
        bot.id,
        params.targetHostId ?? null,
        params.projectPath,
      ))
    ) {
      return this.dispatchToWorkspace(bot, params, title, prompt, fromMain, retried, before, parent)
    }
    const targetHostId = params.targetHostId ?? null
    const requestedPaths = await this.parts.targetsUnit.targetPaths(
      targetHostId,
      params.projectPath,
    )
    const allTargets = await this.parts.targetsUnit.discoverAllTargets()
    const freshBot = this.core.bots.get(bot.id) ?? bot
    const callerSessionId = source?.sessionId ?? freshBot.mainSessionId
    const temporary = [
      ...this.parts.grants.getTemporaryGrants(freshBot.id, callerSessionId),
      ...(params.once
        ? [
            {
              hostId: targetHostId,
              projectMode: 'selected_projects' as const,
              projectPaths: requestedPaths,
              // The card may have been for a plain folder; it goes through the folder checks.
              folderPaths: requestedPaths,
              level: params.once,
            },
          ]
        : []),
    ]
    const authorized = await this.parts.targetsUnit.authorizeTarget(
      freshBot,
      targetHostId,
      params.projectPath,
      allTargets,
      temporary,
    )
    if (!authorized.ok) throw new HostError('forbidden', authorized.reason)
    const isExtraFolder = authorized.source === 'extra_folder'
    const hostInfo = authorized.host
    const targetHostName = hostInfo.name
    const targetPlatform: Platform = hostInfo.platform
    let projectPath = authorized.project.path
    if (isExtraFolder && targetHostId === null) {
      projectPath = await this.parts.targetAccess.assertLocalExtraFolderSafeAtDispatch(
        projectPath,
        this.parts.targetsUnit.localExtraFolderAuthorizingRoots(freshBot, authorized, temporary),
      )
    }
    const projectName = authorized.project.name
    const agentId = params.agentId ?? bot.agentId
    const model = this.modelFor(bot, agentId, params.model)
    const effort = this.effortFor(bot, agentId, params.effort)
    const rawGranted = grantLevelForTarget(
      freshBot.grants,
      temporary,
      {
        hostId: targetHostId,
        path: authorized.project.path,
        source: authorized.source,
        ...(authorized.inheritedProjectPath
          ? { inheritedProjectPath: authorized.inheritedProjectPath }
          : {}),
      },
      targetPlatform,
    )
    const granted = rawGranted ?? 'read'
    const authorizedRoots =
      isExtraFolder && targetHostId !== null
        ? this.parts.targetsUnit.remoteAuthorizedRootsForTarget(
            freshBot,
            targetHostId,
            authorized,
            rawGranted,
            temporary,
          )
        : undefined
    const folderAccess: BotFolderAccess | undefined = isExtraFolder
      ? authorized.inheritedProjectPath
        ? granted === 'read'
          ? 'read'
          : 'write'
        : (authorized.folderAccess ?? (granted === 'read' ? 'read' : 'write'))
      : undefined
    const entry = this.parts.handoffs.entryOf(freshBot, source, fromMainChat, parent)
    const callerLevel = this.parts.levels.ownerCallerLevel(entry, source, parent, callerSessionId)
    const effectiveGrant = callerLevel !== null ? maxGrantLevel(granted, callerLevel) : granted
    // Narrow explicit mode requests (e.g. auto, accept-edits, workspace-write, default, plan,
    // read-only) so BotRequest.level, receipts, worktree isolation, and writer serialization stay
    // consistent with the session's actual permission policy.
    const modeLevel = requestedModeGrantLevel(agentId, params.mode)
    const level = minGrantLevel(
      effectiveGrant,
      entryCeiling(entry),
      params.level,
      modeLevel,
      parent ? effectiveBotRequestLevel(parent) : null,
      this.parts.queries.narrowTurn(source?.sessionId),
    )
    const scope = scopeOfLevel(level === 'full' ? 'commands' : level)

    // Step 4: 可选每日防跑飞上限（仅约束无人值守/外部触发，用户当面对话派活永不拦截）与 90% 套餐保护。
    const now = this.core.now()
    const todayCount = this.parts.views.todayCount(bot.id, now)
    const isOwnerDirect = fromMain && !this.parts.levels.outsideChatOf(bot, source?.sessionId)
    if (bot.limits.maxDaily !== null && !isOwnerDirect && todayCount >= bot.limits.maxDaily) {
      throw new HostError(
        'conflict',
        `Bot "${bot.name}" reached its daily dispatch limit (${bot.limits.maxDaily}).`,
        { reason: 'daily_limit' },
      )
    }
    if (targetHostId === null) {
      await this.parts.queue.assertUnattendedPlanQuota(
        bot,
        agentId,
        model,
        source,
        fromMain,
        parent,
      )
    }

    // Only the owner's personal conversation or a trusted handoff chain may narrow its session
    // further with an explicit mode (never recording a mode wider than the resolved level).
    const rawRequestedMode =
      typeof params.mode === 'string' && params.mode.trim() !== '' ? params.mode.trim() : null
    const isTrustedHandoffChild =
      entry.kind === 'handoff' &&
      !this.parts.levels.outsideChatOf(freshBot, source?.sessionId) &&
      (!parent || !this.parts.queue.isRequestFromOutside(parent))
    const modeWithinLevel =
      rawRequestedMode !== null &&
      (modeLevel === null || grantLevelRank(modeLevel) <= grantLevelRank(level))
    const requestedMode =
      ((fromMain && !this.parts.levels.outsideChatOf(freshBot, source?.sessionId)) ||
        (isTrustedHandoffChild && modeWithinLevel)) &&
      rawRequestedMode !== null
        ? rawRequestedMode
        : null
    const requestedServiceTier =
      typeof params.serviceTier === 'string' && params.serviceTier.trim() !== ''
        ? params.serviceTier.trim()
        : null
    const requestedRole =
      typeof params.role === 'string' && params.role.trim() !== '' ? params.role.trim() : null
    const requestedBaseBranch =
      typeof params.baseBranch === 'string' && params.baseBranch.trim() !== ''
        ? checkWorktreeBase(params.baseBranch.trim(), 'baseBranch')
        : undefined
    const isolates = botWorktreeForLevel(level, { extraFolder: isExtraFolder })
    const currentBranch =
      isolates &&
      params.currentBranch === true &&
      authorized.source === 'project' &&
      authorized.project.botsOnCurrentBranch === true
    const useWorktree = isolates && !currentBranch
    if (useWorktree && !isExtraFolder && authorized.source === 'project') {
      const repoCheck = validateTargetWorktreeRepositories({
        project: authorized.project,
        platform: targetPlatform,
        requested: params.repositories,
        baseMessage: t('worktree.tooManyRepos'),
      })
      if (!repoCheck.ok) {
        throw invalidParams(repoCheck.message)
      }
    }

    // Re-evaluate `after` and check for cycles after all earlier awaits, right before registering
    // or superseding so concurrent dispatches cannot slip a cycle in across async boundaries.
    if (params.after !== undefined) {
      before = this.parts.dependencies.awaitedRequest(bot.id, params.after)
    }
    this.parts.dependencies.assertNoDependencyCycle(retried, before)
    if (retried) this.parts.dependencies.assertRetryable(retried)

    // Work that would wait in line is not taken once the line is full.
    const offline = targetHostId !== null && (!hostInfo || !hostInfo.online)
    const writesInPlace = currentBranch || (isExtraFolder && level !== 'read')
    const writerAhead = offline
      ? null
      : this.parts.queue.writerAhead({
          agentId,
          targetHostId,
          projectPath,
          targetPlatform,
          level,
          scope,
          requestedMode,
          ...(writesInPlace ? { inPlace: true as const } : {}),
        })
    const activeSlot = fromMainChat ? this.parts.handoffState.mainTurnOf(bot, source) : null
    const handedOff =
      (activeSlot !== null && activeSlot.kind !== 'other') ||
      this.parts.handoffState.isRequestFromHandoff(parent) ||
      source?.kind === 'handoff'
    const trail = this.parts.handoffState.handoffTrailForRequest(activeSlot, parent)
    const madeAt = this.core.requests.madeAt(now)
    const request: BotRequest = {
      id: makeId('req'),
      botId: bot.id,
      title,
      prompt,
      source: source ?? { kind: 'main' },
      ...this.parts.queries.channelMark(
        source?.sessionId ?? (fromMainChat ? bot.mainSessionId : null),
      ),
      ...(parent ? { parentRequestId: parent.id } : {}),
      ...(handedOff ? { handedOff: true as const } : {}),
      ...trail,
      targetHostId,
      targetHostName,
      targetPlatform,
      projectPath,
      projectName,
      ...(isExtraFolder ? { extraFolder: true, folderAccess } : {}),
      ...(authorizedRoots ? { authorizedRoots } : {}),
      agentId,
      model,
      ...(effort ? { effort } : {}),
      scope,
      level,
      ...(params.once ? { once: true as const } : {}),
      ...(requestedMode ? { requestedMode } : {}),
      ...(requestedServiceTier ? { serviceTier: requestedServiceTier } : {}),
      ...(requestedRole ? { role: requestedRole } : {}),
      visibility: isBotWorkVisibility(params.visibility)
        ? params.visibility
        : botDefaultWorkVisibility(bot),
      worktree: useWorktree,
      ...(params.repositories && params.repositories.length > 0
        ? { repositories: [...params.repositories] }
        : {}),
      ...(requestedBaseBranch !== undefined ? { baseBranch: requestedBaseBranch } : {}),
      ...(writesInPlace ? { inPlace: true as const } : {}),
      ...(currentBranch ? { currentBranch: true as const } : {}),
      branch: null,
      sessionId: null,
      status: 'received',
      summary: null,
      error: null,
      dedupKey: params.dedupKey ?? null,
      createdAt: madeAt,
      updatedAt: madeAt,
      startedAt: null,
      endedAt: null,
      archivedAt: null,
    }
    this.core.requests.set(request.id, request)
    this.parts.queries.recordBotWork(bot.id, now)
    if (retried) this.supersede(retried, request)
    if (before) this.parts.queue.waitBehind(request, before, false)
    const titleSync = await this.parts.chatTitles.syncChatTitleFromTask(bot, request)
    const titledBot = titleSync.bot
    this.parts.targets.syncRemoteEventsNeeded()
    const linkedHandoff = fromMainChat
      ? this.parts.queue.attachToHandoff(
          this.parts.handoffState.mainTurnOf(titledBot, source),
          request.id,
        )
      : null

    // Work that comes after other work waits for it first, wherever it runs.
    if (before) {
      await this.parts.dependencies.queueBehind(titledBot, request, before, linkedHandoff)
      return request
    }

    // D2: when the target computer is offline, hold locally on Home Host without cloud storage.
    if (offline) {
      this.parts.waits.holdForHost(request)
      await this.parts.records.persistRequests()
      if (linkedHandoff) {
        await this.parts.handoffState.persistHandoffs()
        await this.parts.handoffState.syncHandoffEntry(linkedHandoff)
      }
      this.parts.deliveries.syncMainDispatchCard(titledBot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? titledBot)
      return request
    }

    // A folder without a worktree takes one change at a time; this waits for the one under way.
    if (writerAhead) {
      await this.parts.dependencies.queueBehind(titledBot, request, writerAhead, linkedHandoff, {
        writer: true,
      })
      return request
    }

    // Concurrency limits: queue if either per-Bot or host-wide slot is full.
    if (!this.parts.queue.hasConcurrencySlot(titledBot)) {
      this.parts.queue.markQueued(request)
      await this.parts.records.persistRequests()
      if (linkedHandoff) {
        await this.parts.handoffState.persistHandoffs()
        await this.parts.handoffState.syncHandoffEntry(linkedHandoff)
      }
      this.parts.deliveries.syncMainDispatchCard(titledBot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? titledBot)
      return request
    }

    let launched: BotRequest
    try {
      launched = await this.parts.queue.launchRequest(titledBot, request, { fromDispatch: true })
    } catch (error) {
      const restored = await this.parts.chatTitles.restoreChatTitleFromTask(titleSync.rollback)
      if (restored) await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? restored)
      throw error
    }
    if (launched.status === 'failed' && titleSync.rollback) {
      const restored = await this.parts.chatTitles.restoreChatTitleFromTask(titleSync.rollback)
      if (restored) await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? restored)
    }
    if (linkedHandoff) {
      await this.parts.handoffState.persistHandoffs()
      await this.parts.handoffState.syncHandoffEntry(linkedHandoff)
    }
    return launched
  }

  /**
   * Makes `next` the latest attempt of the task `retried` belongs to: the attempt that was latest
   * is marked superseded by it, so only `next` counts as the result. One that has not started is
   * cancelled in the same step, so nothing can start it in between.
   */
  private supersede(retried: BotRequest, next: BotRequest): void {
    const taskId = botTaskIdOf(retried)
    const group = [...this.core.requests.values()].filter(
      (r) => r.id !== next.id && r.botId === next.botId && botTaskIdOf(r) === taskId,
    )
    next.taskId = taskId
    next.attempt = Math.max(...group.map((r) => r.attempt ?? 1)) + 1
    const now = this.core.now()
    for (const earlier of group) {
      if (earlier.supersededBy) continue
      earlier.supersededBy = next.id
      earlier.updatedAt = now
      this.parts.workState.forgetTurns(earlier.id)
      this.parts.resumes.releaseStartupAutoResumeSlot(earlier.id)
      this.parts.reports.dropPendingReport(earlier.botId, earlier.id)
      if (!BOT_TERMINAL_STATUSES.has(earlier.status)) {
        this.cancelReplaced(earlier, next)
        continue
      }
      this.parts.views.emitRequest(earlier)
      this.parts.queries.refreshReleaseForRequest(this.core.bots.get(earlier.botId), earlier)
      // Cancel any scheduled plan-limit auto-continuation on the replaced work session so an
      // older attempt cannot wake up and push again after a retry took over.
      if (earlier.sessionId) {
        if (earlier.targetHostId === null) {
          void Promise.resolve(this.deps.sessions.cancelContinue?.(earlier.sessionId)).catch(
            () => {},
          )
        } else if (earlier.status === 'failed') {
          void this.parts.targets
            .callRemote({
              kind: 'stop_session',
              hostId: earlier.targetHostId,
              sessionId: earlier.sessionId,
            })
            .catch(() => {})
        }
      }
    }
  }

  private cancelReplaced(earlier: BotRequest, next: BotRequest): void {
    // Whoever waits for the replaced work now waits for `next`, and hears nothing of the switch.
    this.parts.folderReports.folderReported.add(earlier.id)
    for (const handoff of this.parts.handoffState.handoffs.values()) {
      if (handoff.requestIds.includes(earlier.id)) handoff.requestIds.push(next.id)
    }
    // Its status changes before the first await in there.
    void this.parts.stops
      .cancelRequestInternal(earlier.id, new Set())
      .then(() => this.parts.handoffState.persistHandoffs())
      .catch((error: unknown) => {
        this.deps.log('warn', `Could not clear replaced Bot work ${earlier.id}: ${String(error)}`)
      })
  }

  /** Cancels work an earlier version left in line after it was replaced. */
  cancelReplacedAtStart(): void {
    const now = this.core.now()
    for (const request of this.core.requests.values()) {
      if (!couldStillStart(request)) continue
      request.status = 'cancelled'
      request.endedAt = now
      request.updatedAt = now
      this.parts.queue.clearWait(request)
      delete request.queuedSince
      delete request.queueAt
      delete request.waitingSince
      const bot = this.core.bots.get(request.botId)
      if (bot) this.parts.deliveries.syncMainDispatchCard(bot, request)
    }
  }

  /** The model asked for, or else the Bot's own when the work runs on the Bot's agent. */
  modelFor(bot: Bot, agentId: AgentId, asked: string | null | undefined): string | null {
    if (asked !== undefined) return cleanText(asked)
    return agentId === bot.agentId ? cleanText(bot.model) : null
  }

  /** The effort asked for, or else the Bot's own when the work runs on the Bot's agent. */
  effortFor(bot: Bot, agentId: AgentId, asked: string | null | undefined): string | null {
    if (asked !== undefined) return cleanText(asked)
    return agentId === bot.agentId ? cleanText(bot.effort) : null
  }

  /**
   * 在 Bot 自身工作区启动无需项目授权的工作会话：按目标 Bot 对话/配置级别（或外部入口上限）与发起方上限取较小值，
   * 双方均允许 full 时继承 Full access，并遵循显式降级的 level / mode 约束。
   */
  private async dispatchToWorkspace(
    bot: Bot,
    params: DispatchParams,
    title: string,
    prompt: string,
    fromMain: boolean,
    retried: BotRequest | null,
    before: BotRequest | null,
    parent?: BotRequest,
  ): Promise<BotRequest> {
    const fromMainChat = fromMain && this.parts.levels.isMainChatSource(bot, params.source)
    const now = this.core.now()
    const todayCount = this.parts.views.todayCount(bot.id, now)
    const outsideChat = this.parts.levels.outsideChatOf(bot, params.source?.sessionId)
    const isOwnerDirect = fromMain && !outsideChat
    if (bot.limits.maxDaily !== null && !isOwnerDirect && todayCount >= bot.limits.maxDaily) {
      throw new HostError(
        'conflict',
        `Bot "${bot.name}" reached its daily dispatch limit (${bot.limits.maxDaily}).`,
        { reason: 'daily_limit' },
      )
    }
    const agentId = params.agentId ?? bot.agentId
    const model = this.modelFor(bot, agentId, params.model)
    await this.parts.queue.assertUnattendedPlanQuota(
      bot,
      agentId,
      model,
      params.source,
      fromMain,
      parent,
    )
    const entry = this.parts.handoffs.entryOf(bot, params.source, fromMainChat)
    const ceiling = entryCeiling(entry)
    // 外部渠道与 Webhook 按用户配置的入口上限运行（若源自外部群聊对话，则同时不高于该对话自身级别）；
    // handoff_to_bot 在主人/定时任务受信任链路下不锁死在目标 Bot 旧主对话模式，按
    // min(callerLevel, targetBase) 计算（未显式固定 bot.chatLevel 时取最高授权与配置级别较大值），
    // 并严格向下收窄可选 mode；主对话派发仍按目标对话实时/配置级别运行。
    const targetChatSessionId = fromMain
      ? (params.source?.sessionId ?? bot.mainSessionId)
      : (botDefaultChat(bot)?.sessionId ?? bot.mainSessionId)
    const isDirectHandoff = entry.kind === 'handoff' && params.source?.kind === 'handoff'
    const turnLevel = this.parts.queries.narrowTurn(
      params.parentSessionId ?? params.source?.sessionId,
    )
    const parentLevel = parent
      ? minGrantLevel(effectiveBotRequestLevel(parent), turnLevel)
      : turnLevel
    const modeLevel = requestedModeGrantLevel(agentId, params.mode)
    const level = isDirectHandoff
      ? resolveBotHandoffWorkspaceLevel({
          callerLevel: ceiling,
          targetChatLevel: bot.chatLevel,
          targetConfiguredLevel:
            this.parts.levels.inheritedAgentStartLevel(bot, null) ?? DEFAULT_BOT_CHAT_LEVEL,
          targetGrants: bot.grants,
          targetAgentId: agentId,
          levelCap: parentLevel ? minGrantLevel(parentLevel, params.level) : params.level,
          requestedMode: params.mode,
        })
      : minGrantLevel(
          entry.kind === 'external'
            ? outsideChat
              ? minGrantLevel(
                  ceiling,
                  this.parts.levels.workspaceBaseLevel(bot, outsideChat.sessionId),
                )
              : ceiling
            : this.parts.levels.workspaceBaseLevel(bot, targetChatSessionId),
          ceiling,
          params.level,
          modeLevel,
          parentLevel,
        )
    // 仅个人主对话与受信任交接允许附带显式更窄的原生 mode，保持与项目派单一致的安全收窄语义。
    const rawRequestedMode =
      typeof params.mode === 'string' && params.mode.trim() !== '' ? params.mode.trim() : null
    const modeWithinLevel =
      rawRequestedMode !== null &&
      (modeLevel === null || grantLevelRank(modeLevel) <= grantLevelRank(level))
    const requestedMode =
      ((fromMain && !outsideChat) || (isDirectHandoff && modeWithinLevel)) &&
      rawRequestedMode !== null
        ? rawRequestedMode
        : null
    const requestedServiceTier =
      typeof params.serviceTier === 'string' && params.serviceTier.trim() !== ''
        ? params.serviceTier.trim()
        : null
    const requestedRole =
      typeof params.role === 'string' && params.role.trim() !== '' ? params.role.trim() : null
    const effort = this.effortFor(bot, agentId, params.effort)
    const projectPath = await this.core.storage.ensureWorkspace(bot.id)
    const resolvedBefore =
      params.after !== undefined
        ? this.parts.dependencies.awaitedRequest(bot.id, params.after)
        : before
    this.parts.dependencies.assertNoDependencyCycle(retried, resolvedBefore)
    if (retried) this.parts.dependencies.assertRetryable(retried)
    const activeSlot = fromMainChat ? this.parts.handoffState.mainTurnOf(bot, params.source) : null
    const handedOff =
      (activeSlot !== null && activeSlot.kind !== 'other') || params.source?.kind === 'handoff'
    // A job handed over through the tools carries its own hand-off's chain.
    const served = this.parts.handoffs.handoffOfSource(params.source)
    const trail: Pick<BotRequest, 'handoffChain' | 'handoffOrigin'> = served
      ? {
          handoffChain: [...served.chain],
          ...(served.origin === 'owner' ? {} : { handoffOrigin: served.origin }),
        }
      : this.parts.handoffState.handoffTrailForRequest(activeSlot, undefined)
    const madeAt = this.core.requests.madeAt(now)
    const request: BotRequest = {
      id: makeId('req'),
      botId: bot.id,
      title,
      prompt,
      source: params.source ?? { kind: 'main' },
      ...this.parts.queries.channelMark(
        params.source?.sessionId ?? (fromMainChat ? bot.mainSessionId : null),
      ),
      ...(parent ? { parentRequestId: parent.id } : {}),
      ...(handedOff ? { handedOff: true as const } : {}),
      ...trail,
      targetHostId: null,
      targetHostName: this.deps.hostName().trim() || os.hostname(),
      targetPlatform: this.deps.platform,
      projectPath,
      projectName: bot.name,
      workspace: true,
      agentId,
      model,
      ...(effort ? { effort } : {}),
      scope: scopeOfLevel(level === 'full' ? 'commands' : level),
      level,
      ...(requestedMode ? { requestedMode } : {}),
      ...(requestedServiceTier ? { serviceTier: requestedServiceTier } : {}),
      ...(requestedRole ? { role: requestedRole } : {}),
      visibility: 'bot_private',
      worktree: false,
      branch: null,
      sessionId: null,
      status: 'received',
      summary: null,
      error: null,
      dedupKey: params.dedupKey ?? null,
      createdAt: madeAt,
      updatedAt: madeAt,
      startedAt: null,
      endedAt: null,
      archivedAt: null,
    }
    this.core.requests.set(request.id, request)
    this.parts.queries.recordBotWork(bot.id, now)
    if (retried) this.supersede(retried, request)
    if (resolvedBefore) this.parts.queue.waitBehind(request, resolvedBefore, false)
    const linkedWorkHandoff = served
      ? this.parts.handoffs.linkWorkHandoff(served, request.id)
      : null
    const titleSync = await this.parts.chatTitles.syncChatTitleFromTask(bot, request)
    const titledBot = titleSync.bot
    const linkedHandoff =
      linkedWorkHandoff ??
      (fromMainChat
        ? this.parts.queue.attachToHandoff(
            this.parts.handoffState.mainTurnOf(titledBot, params.source),
            request.id,
          )
        : null)
    if (resolvedBefore) {
      await this.parts.dependencies.queueBehind(titledBot, request, resolvedBefore, linkedHandoff)
      return request
    }
    if (!this.parts.queue.hasConcurrencySlot(titledBot)) {
      this.parts.queue.markQueued(request)
      await this.parts.records.persistRequests()
      if (linkedHandoff) {
        await this.parts.handoffState.persistHandoffs()
        await this.parts.handoffState.syncHandoffEntry(linkedHandoff)
      }
      this.parts.deliveries.syncMainDispatchCard(titledBot, request)
      this.parts.views.emitRequest(request)
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? titledBot)
      return request
    }
    let launched: BotRequest
    try {
      launched = await this.parts.queue.launchRequest(titledBot, request, { fromDispatch: true })
    } catch (error) {
      const restored = await this.parts.chatTitles.restoreChatTitleFromTask(titleSync.rollback)
      if (restored) await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? restored)
      throw error
    }
    if (launched.status === 'failed' && titleSync.rollback) {
      const restored = await this.parts.chatTitles.restoreChatTitleFromTask(titleSync.rollback)
      if (restored) await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? restored)
    }
    if (linkedHandoff) {
      await this.parts.handoffState.persistHandoffs()
      await this.parts.handoffState.syncHandoffEntry(linkedHandoff)
    }
    return launched
  }

  /** The one-time grants a held request may still use when it starts later. */
  requestTemporaryGrants(bot: Bot, request: BotRequest): BotTemporaryGrant[] {
    return [
      ...this.parts.grants.getTemporaryGrants(
        bot.id,
        request.source.sessionId ?? bot.mainSessionId,
      ),
      ...(request.once
        ? [
            {
              hostId: request.targetHostId,
              projectMode: 'selected_projects' as const,
              projectPaths: [request.projectPath],
              ...(request.extraFolder ? { folderPaths: [request.projectPath] } : {}),
              level: request.level ?? 'read',
            },
          ]
        : []),
    ]
  }

  /** Lowers a held request's level to what its grant (or live owner chat level) allows now. */
  capRequestLevel(
    bot: Bot,
    request: BotRequest,
    target: {
      host: BotHostTarget
      project: { path: string }
      source: BotGrantTarget['source']
      inheritedProjectPath?: string
    },
    temporary: readonly BotTemporaryGrant[],
  ): BotGrantLevel | null {
    const rawGranted = grantLevelForTarget(
      bot.grants,
      temporary,
      {
        hostId: request.targetHostId,
        path: target.project.path,
        source: target.source,
        ...(target.inheritedProjectPath
          ? { inheritedProjectPath: target.inheritedProjectPath }
          : {}),
      },
      target.host.platform,
    )
    const granted = rawGranted ?? 'read'
    let effectiveGrant = granted
    if (!request.handedOff && !this.parts.queue.isRequestFromOutside(request)) {
      const parent = request.parentRequestId
        ? this.core.requests.get(request.parentRequestId)
        : undefined
      const fromMain = !parent && request.source.kind === 'main'
      const fromMainChat = fromMain && this.parts.levels.isMainChatSource(bot, request.source)
      const entry = this.parts.handoffs.entryOf(bot, request.source, fromMainChat)
      const callerSessionId = request.source.sessionId ?? bot.mainSessionId
      const callerLevel = this.parts.levels.ownerCallerLevel(
        entry,
        request.source,
        parent,
        callerSessionId,
      )
      if (callerLevel !== null) effectiveGrant = maxGrantLevel(granted, callerLevel)
    }
    const modeLevel = requestedModeGrantLevel(request.agentId, request.requestedMode)
    const level = minGrantLevel(
      request.level ?? grantLevelOfScope(request.scope.level),
      effectiveGrant,
      modeLevel,
    )
    request.level = level
    request.scope = scopeOfLevel(level === 'full' ? 'commands' : level)
    this.parts.workLevels.capToEntry(request)
    if (request.level === 'read') {
      delete request.inPlace
      delete request.currentBranch
    }
    request.worktree =
      botWorktreeForLevel(request.level, {
        workspace: request.workspace,
        extraFolder: target.source === 'extra_folder',
      }) && !request.currentBranch
    return rawGranted
  }
}
