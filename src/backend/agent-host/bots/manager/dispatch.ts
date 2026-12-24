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
  type BotWorkVisibility,
  isBotWorkVisibility,
} from '@shared/bots'
import { isReadOnlyModeValue } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams, notFound } from '../../errors'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { cleanText, makeId } from './helpers'
import type { BotParts } from './parts'

export interface DispatchParams {
  botId: string
  targetHostId: string | null
  projectPath: string
  title: string
  prompt: string
  agentId?: AgentId
  model?: string | null
  effort?: string | null
  mode?: string
  serviceTier?: string
  /** Optional explicit role reference to apply to the dispatched Bot work session. */
  role?: string | null
  /** A lower level than the grant and entry allow, asked for by the caller. */
  level?: BotGrantLevel
  /** Level the user allowed for this one target from a "Just this once" card. */
  once?: BotGrantLevel
  worktree?: boolean
  /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
  repositories?: string[]
  /** Placement/visibility override for this work session (`bot_private` or `project`). */
  visibility?: BotWorkVisibility
  dedupKey?: string | null
  source?: BotRequestSource
  /** Runs in the Bot's own folder on its home computer instead of a granted target. */
  workspace?: true
  /**
   * The Bot work session in the Bot's own folder this work comes from: it runs no wider than that
   * session and its outcome goes back to it instead of the main chat.
   */
  parentSessionId?: string
  /** An earlier request of this Bot that this work redoes; its task's latest attempt becomes superseded. */
  retryOf?: string
  /** Earlier work of this Bot that must be done before this work starts. */
  after?: string
}

export class BotDispatch {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'hostName' | 'platform' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'chatTitles'
      | 'deliveries'
      | 'dependencies'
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
      | 'targetAccess'
      | 'targets'
      | 'views'
      | 'waits'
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
  ): Promise<{ ok: true; request: BotRequest } | { ok: false; hostName: string; error: string }> {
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
        if (error instanceof HostError) return { ok: false, hostName, error: error.message }
        throw error
      }
    }
    const checked = await this.parts.targets.checkDispatchTarget({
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
        const found = await this.parts.targetAccess.checkFolder({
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
      if (error instanceof HostError) return { ok: false, hostName, error: error.message }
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
            const linked = this.parts.handoffState.attachRequestIdToActiveHandoff(
              bot.id,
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
    const requestedPaths = await this.parts.targets.targetPaths(targetHostId, params.projectPath)
    const allTargets = await this.parts.targets.discoverAllTargets()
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
    const authorized = await this.parts.targets.authorizeTarget(
      freshBot,
      targetHostId,
      params.projectPath,
      allTargets,
      temporary,
    )
    if (!authorized.ok) throw new HostError('forbidden', authorized.reason)
    const isExtraFolder = authorized.source === 'extra_folder'
    const folderAccess: BotFolderAccess | undefined = isExtraFolder
      ? (authorized.folderAccess ?? 'read')
      : undefined
    const hostInfo = authorized.host
    const targetHostName = hostInfo.name
    const targetPlatform: Platform = hostInfo.platform
    let projectPath = authorized.project.path
    if (isExtraFolder && targetHostId === null) {
      projectPath = await this.parts.targetAccess.assertLocalExtraFolderSafeAtDispatch(projectPath)
    }
    const projectName = authorized.project.name
    const agentId = params.agentId ?? bot.agentId
    const model = this.modelFor(bot, agentId, params.model)
    const effort = this.effortFor(bot, agentId, params.effort)
    const granted =
      grantLevelForTarget(
        freshBot.grants,
        temporary,
        { hostId: targetHostId, path: authorized.project.path, source: authorized.source },
        targetPlatform,
      ) ?? 'read'
    const entry = this.parts.handoffs.entryOf(freshBot, source, fromMainChat)
    const callerLevel = this.parts.levels.ownerCallerLevel(entry, source, parent, callerSessionId)
    const effectiveGrant = callerLevel !== null ? maxGrantLevel(granted, callerLevel) : granted
    // Narrow explicitly read-only mode requests to read-only level so Kettu enforces read scope
    // and avoids forcing worktree isolation or writer serialization.
    const modeLevel: BotGrantLevel | null = isReadOnlyModeValue(params.mode) ? 'read' : null
    const level = minGrantLevel(
      effectiveGrant,
      entryCeiling(entry),
      params.level,
      modeLevel,
      parent ? (parent.level ?? grantLevelOfScope(parent.scope.level)) : null,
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

    // Only the owner's personal conversation may narrow its session further with an explicit mode.
    const requestedMode =
      fromMain &&
      !this.parts.levels.outsideChatOf(freshBot, source?.sessionId) &&
      typeof params.mode === 'string' &&
      params.mode.trim() !== ''
        ? params.mode.trim()
        : null
    const requestedServiceTier =
      typeof params.serviceTier === 'string' && params.serviceTier.trim() !== ''
        ? params.serviceTier.trim()
        : null
    const requestedRole =
      typeof params.role === 'string' && params.role.trim() !== '' ? params.role.trim() : null

    // Re-evaluate `after` and check for cycles after all earlier awaits, right before registering
    // or superseding so concurrent dispatches cannot slip a cycle in across async boundaries.
    if (params.after !== undefined) {
      before = this.parts.dependencies.awaitedRequest(bot.id, params.after)
    }
    this.parts.dependencies.assertNoDependencyCycle(retried, before)

    // Work that would wait in line is not taken once the line is full.
    const offline = targetHostId !== null && (!hostInfo || !hostInfo.online)
    const writesInPlace = isExtraFolder && level !== 'read'
    const writerAhead = offline
      ? null
      : this.parts.queue.writerAhead({ targetHostId, projectPath, targetPlatform, level, scope })
    if (before || writerAhead || (!offline && !this.parts.queue.hasConcurrencySlot(bot))) {
      this.parts.queue.assertQueueRoom(bot)
    }

    const activeSlot = fromMainChat ? this.parts.reports.activeMainTurn(bot.id) : null
    const handedOff =
      (activeSlot !== null && activeSlot.kind !== 'other') ||
      this.parts.handoffState.isRequestFromHandoff(parent) ||
      source?.kind === 'handoff'
    const trail = this.parts.handoffState.handoffTrailForRequest(activeSlot, parent)
    const request: BotRequest = {
      id: makeId('req'),
      botId: bot.id,
      title,
      prompt,
      source: source ?? { kind: 'main' },
      ...(parent ? { parentRequestId: parent.id } : {}),
      ...(handedOff ? { handedOff: true as const } : {}),
      ...trail,
      targetHostId,
      targetHostName,
      targetPlatform,
      projectPath,
      projectName,
      ...(isExtraFolder ? { extraFolder: true, folderAccess } : {}),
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
      worktree: botWorktreeForLevel(level, { extraFolder: isExtraFolder }),
      ...(params.repositories && params.repositories.length > 0
        ? { repositories: [...params.repositories] }
        : {}),
      ...(writesInPlace ? { inPlace: true as const } : {}),
      branch: null,
      sessionId: null,
      status: 'received',
      summary: null,
      error: null,
      dedupKey: params.dedupKey ?? null,
      createdAt: now,
      updatedAt: now,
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
      ? this.parts.handoffState.attachRequestIdToActiveHandoff(titledBot.id, request.id)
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
   * is marked superseded by it, so only `next` counts as the result.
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
    // 主对话与交接入口按目标 Bot 主对话/配置级别运行，不再硬编码截断为 BOT_WORKSPACE_LEVEL，
    // 最终仍通过 minGrantLevel 严格受限于发起方 ceiling 与显式 params.level。
    const targetChatSessionId = fromMain
      ? (params.source?.sessionId ?? bot.mainSessionId)
      : (botDefaultChat(bot)?.sessionId ?? bot.mainSessionId)
    const baseLevel =
      entry.kind === 'external'
        ? outsideChat
          ? minGrantLevel(ceiling, this.parts.levels.workspaceBaseLevel(bot, outsideChat.sessionId))
          : ceiling
        : this.parts.levels.workspaceBaseLevel(bot, targetChatSessionId)
    const modeLevel: BotGrantLevel | null = isReadOnlyModeValue(params.mode) ? 'read' : null
    const level = minGrantLevel(baseLevel, ceiling, params.level, modeLevel)
    // 仅个人主对话派发允许附带显式更窄的原生 mode，保持与项目派单一致的安全收窄语义。
    const requestedMode =
      fromMain && !outsideChat && typeof params.mode === 'string' && params.mode.trim() !== ''
        ? params.mode.trim()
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
    if (resolvedBefore || !this.parts.queue.hasConcurrencySlot(bot))
      this.parts.queue.assertQueueRoom(bot)
    const activeSlot = fromMainChat ? this.parts.reports.activeMainTurn(bot.id) : null
    const handedOff =
      (activeSlot !== null && activeSlot.kind !== 'other') || params.source?.kind === 'handoff'
    // A job handed over through the tools carries its own hand-off's chain.
    const served = this.parts.handoffs.handoffOfSource(params.source)
    const trail: Pick<BotRequest, 'handoffChain' | 'handoffOrigin'> = served
      ? {
          handoffChain: [...served.chain],
          ...(served.origin === 'routine' ? { handoffOrigin: 'routine' as const } : {}),
        }
      : this.parts.handoffState.handoffTrailForRequest(activeSlot, undefined)
    const request: BotRequest = {
      id: makeId('req'),
      botId: bot.id,
      title,
      prompt,
      source: params.source ?? { kind: 'main' },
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
      createdAt: now,
      updatedAt: now,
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
        ? this.parts.handoffState.attachRequestIdToActiveHandoff(titledBot.id, request.id)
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
    target: { host: BotHostTarget; project: { path: string }; source: BotGrantTarget['source'] },
    temporary: readonly BotTemporaryGrant[],
  ): void {
    const granted =
      grantLevelForTarget(
        bot.grants,
        temporary,
        { hostId: request.targetHostId, path: target.project.path, source: target.source },
        target.host.platform,
      ) ?? 'read'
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
    const modeLevel: BotGrantLevel | null = isReadOnlyModeValue(request.requestedMode)
      ? 'read'
      : null
    const level = minGrantLevel(
      request.level ?? grantLevelOfScope(request.scope.level),
      effectiveGrant,
      modeLevel,
    )
    request.level = level
    request.scope = scopeOfLevel(level === 'full' ? 'commands' : level)
    request.worktree = botWorktreeForLevel(level, {
      workspace: request.workspace,
      extraFolder: target.source === 'extra_folder',
    })
  }
}
