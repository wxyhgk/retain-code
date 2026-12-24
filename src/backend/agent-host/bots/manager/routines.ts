// Routine runs carried out by Bots: prepared, recorded and reported when they end.

import os from 'node:os'
import path from 'node:path'
import type { AgentId } from '@shared/agents'
import {
  BOT_WORKSPACE_LEVEL,
  botWorktreeForLevel,
  grantLevelForTarget,
  grantLevelOfScope,
  grantLevelRank,
  minGrantLevel,
  scopeLevelOf,
} from '@shared/bot-grants'
import type { BotGrantLevel, BotRequest, BotSessionRef } from '@shared/bots'
import { PRODUCT_NAME } from '@shared/product'
import type { PermissionScope, Routine, RoutineRun } from '@shared/routines'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import { makeId } from './helpers'
import type { BotParts } from './parts'
import { holdsBotSlot } from '@shared/bots'
import type { Bot } from '@shared/bots'
import { DEFAULT_TIME_LIMIT } from '@shared/routines'
import type { ConfigOption } from '@shared/thread'
import { decodeProviderModelChoice, providerEffortOptionId } from '@shared/agent-providers'
import { cleanText } from './helpers'
import { harnessOf } from '@shared/agents'

export class BotRoutines {
  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'agentOptions' | 'hostName' | 'platform' | 'projects'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'deliveries' | 'front' | 'lifecycle' | 'queries' | 'queue' | 'records' | 'targets' | 'views'
    >,
  ) {}

  /**
   * Resolves effective agent, model, effort and config options for a Bot-bound Routine.
   * Inherits the Bot's current agent/model/effort when `inheritBotAgent` is set, or fills
   * omitted model/effort from the Bot for legacy routines on the Bot's agent while preserving
   * explicit routine-level overrides.
   */
  private resolveRoutineExecution(
    bot: Bot,
    routine: Pick<Routine, 'agentId' | 'options' | 'inheritBotAgent'>,
  ): {
    agentId: AgentId
    options: Record<string, string | boolean>
    model: string | null
    effort: string | null
  } {
    const inheritsAgent = routine.inheritBotAgent === true
    const agentId: AgentId = inheritsAgent ? bot.agentId : routine.agentId
    const cached = this.deps.agentOptions?.(agentId) ?? null
    const knownOptions: ConfigOption[] = [
      ...(cached?.config ?? []),
      ...Object.values(cached?.levels ?? {}),
    ]
    const routineOpts = Array.isArray(routine.options) ? routine.options : []
    const options: Record<string, string | boolean> = {}
    if (!inheritsAgent) {
      for (const opt of routineOpts) options[opt.id] = opt.value
    }

    const isModelOpt = (opt: { id: string; value: string | boolean }): boolean =>
      opt.id === 'model' ||
      (typeof opt.value === 'string' && decodeProviderModelChoice(opt.value) !== null) ||
      knownOptions.some((known) => known.id === opt.id && known.category === 'model')

    const isEffortOpt = (opt: { id: string; value: string | boolean }): boolean =>
      opt.id === 'thought_level' ||
      opt.id === 'effort' ||
      opt.id === 'reasoning_effort' ||
      opt.id === 'thinking' ||
      knownOptions.some((known) => known.id === opt.id && known.category === 'thought_level')

    const hasExplicitModel = !inheritsAgent && routineOpts.some(isModelOpt)
    const hasExplicitEffort = !inheritsAgent && routineOpts.some(isEffortOpt)
    const modelOpt = cached?.config.find((o) => o.category === 'model')
    const modelKey = modelOpt?.id ?? 'model'

    let model: string | null = null
    if (hasExplicitModel) {
      const explicitModel =
        routineOpts.find((opt) => opt.id === modelKey)?.value ??
        routineOpts.find((opt) => opt.id === 'model')?.value ??
        routineOpts.find(isModelOpt)?.value
      model = typeof explicitModel === 'string' ? explicitModel : null
    } else if (agentId === bot.agentId) {
      const botModel = cleanText(bot.model)
      if (botModel) {
        options[modelKey] = botModel
        model = botModel
      }
    }

    let effort: string | null = null
    if (hasExplicitEffort) {
      const explicitEffort = routineOpts.find(isEffortOpt)?.value
      effort = typeof explicitEffort === 'string' ? explicitEffort : null
    } else if (agentId === bot.agentId && (!hasExplicitModel || model === cleanText(bot.model))) {
      const botEffort = cleanText(bot.effort)
      if (botEffort) {
        const providerChoice = model ? decodeProviderModelChoice(model) : null
        const effortKey =
          (providerChoice ? providerEffortOptionId(harnessOf(agentId)) : null) ??
          (model && cached?.levels[model]?.id) ??
          cached?.config.find((o) => o.category === 'thought_level')?.id ??
          knownOptions.find((o) => o.category === 'thought_level')?.id ??
          'thought_level'
        options[effortKey] = botEffort
        effort = botEffort
      }
    }

    return { agentId, options, model, effort }
  }

  /** Synchronously resolves effective agent and model for a Bot-bound routine (used by scheduler). */
  resolveRoutineAgent(
    botId: string,
    routine: Pick<Routine, 'agentId' | 'options' | 'inheritBotAgent'>,
  ): { agentId: AgentId; model: string | null } | null {
    const bot = this.core.bots.get(botId)
    if (!bot) return null
    const resolved = this.resolveRoutineExecution(bot, routine)
    return { agentId: resolved.agentId, model: resolved.model }
  }

  /** Prepares a Routine run assigned to a Bot: enforces pause, guardrails, inheritance & grants. */
  async prepareRoutineRun(
    botId: string,
    routine: Routine,
  ): Promise<
    | {
        ok: true
        scope: PermissionScope
        prompt: string
        agentId: AgentId
        options: Record<string, string | boolean>
        model: string | null
        effort: string | null
        worktree: boolean
        workspace: boolean
        workspaceDir?: string
        registerProject: boolean
        timeLimitMinutes: number
        botTimeLimitMinutes: number | null
        bot: BotSessionRef
      }
    | { ok: false; reason: string; skipReason?: RoutineRun['reason'] }
  > {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) {
      return {
        ok: false,
        reason: `Assigned Bot (${botId}) no longer exists.`,
        skipReason: 'bot_unavailable',
      }
    }
    if (bot.paused) {
      return {
        ok: false,
        reason: `Assigned Bot "${bot.name}" is paused.`,
        skipReason: 'bot_unavailable',
      }
    }

    const now = this.core.now()
    if (bot.limits.maxDaily !== null) {
      const todayCount = this.parts.views.todayCount(bot.id, now)
      if (todayCount >= bot.limits.maxDaily) {
        return {
          ok: false,
          reason: `Bot "${bot.name}" reached its daily dispatch limit (${bot.limits.maxDaily}).`,
          skipReason: 'bot_limit',
        }
      }
    }
    const botConcurrentLimit = bot.limits.maxConcurrent
    const globalConcurrentLimit = this.core.globalSettings().maxConcurrent
    if (botConcurrentLimit !== null || globalConcurrentLimit !== null) {
      let botRunning = 0
      let globalRunning = 0
      for (const req of this.core.requests.values()) {
        if (req.archivedAt !== null || req.supersededBy) continue
        if (holdsBotSlot(req)) {
          globalRunning++
          if (req.botId === bot.id) botRunning++
        }
      }
      if (botConcurrentLimit !== null && botRunning >= botConcurrentLimit) {
        return {
          ok: false,
          reason: `Bot "${bot.name}" reached its concurrent session limit (${botConcurrentLimit}).`,
          skipReason: 'bot_limit',
        }
      }
      if (globalConcurrentLimit !== null && globalRunning >= globalConcurrentLimit) {
        return {
          ok: false,
          reason: `Host reached its Bot concurrent session limit (${globalConcurrentLimit}).`,
          skipReason: 'bot_limit',
        }
      }
    }

    // A run with projectPath === null uses the Bot's own workspace; a project path needs a grant.
    let granted: BotGrantLevel = BOT_WORKSPACE_LEVEL
    let isExtraFolder = false
    let workspaceDir: string | undefined
    const isWorkspace = routine.projectPath === null
    if (routine.projectPath === null) {
      workspaceDir = await this.core.storage.ensureWorkspace(bot.id)
    } else {
      const candidates = await this.parts.targets.targetPaths(null, routine.projectPath)
      let level: BotGrantLevel | null = null
      let folder: BotGrantLevel | null = null
      for (const candidate of candidates) {
        const projLevel = grantLevelForTarget(
          bot.grants,
          [],
          { hostId: null, path: candidate, source: 'project' },
          this.deps.platform,
        )
        if (projLevel && (level === null || grantLevelRank(projLevel) > grantLevelRank(level))) {
          level = projLevel
        }
        const folderLevel = grantLevelForTarget(
          bot.grants,
          [],
          { hostId: null, path: candidate, source: 'extra_folder' },
          this.deps.platform,
        )
        if (
          folderLevel &&
          (folder === null || grantLevelRank(folderLevel) > grantLevelRank(folder))
        ) {
          folder = folderLevel
        }
      }
      const best =
        level && folder
          ? grantLevelRank(level) >= grantLevelRank(folder)
            ? level
            : folder
          : (level ?? folder)
      if (best === null) {
        return {
          ok: false,
          reason: `Bot "${bot.name}" has no grant for ${routine.projectPath}.`,
          skipReason: 'bot_unavailable',
        }
      }
      granted = best
      isExtraFolder = level === null
    }
    const capped = minGrantLevel(granted, grantLevelOfScope(routine.scope.level))
    const scope: PermissionScope = {
      level: scopeLevelOf(capped === 'full' ? 'commands' : capped),
      web: routine.scope.web,
    }
    const worktree = botWorktreeForLevel(capped, {
      workspace: isWorkspace,
      extraFolder: isExtraFolder,
    })
    const resolved = this.resolveRoutineExecution(bot, routine)
    const routineLimit =
      typeof routine.timeLimitMinutes === 'number' && Number.isFinite(routine.timeLimitMinutes)
        ? routine.timeLimitMinutes
        : DEFAULT_TIME_LIMIT
    const botTimeLimitMinutes = bot.limits.timeLimitMinutes
    const timeLimitMinutes =
      botTimeLimitMinutes !== null ? Math.min(routineLimit, botTimeLimitMinutes) : routineLimit
    const role = (await this.parts.records.refreshRole(bot.id)).markdown.trim()
    // The run's session gets the Bot's memory index with its memory, as a work session does.
    const header = [
      `<kettu-bot-routine bot="${bot.name}" handle="@${bot.handle}" routine="${routine.name}">`,
      role ? `Role instructions:\n${role}` : '',
      isWorkspace && routine.allowSubsessions === true
        ? 'Workspace mode: This scheduled run executes in this Bot’s own workspace without a project worktree. Use `list_targets` and `start_session` to dispatch isolated project work sessions within this Bot’s grants.'
        : '',
      'Note: This run was triggered automatically by a scheduled Routine. Any Bot memory writes require user confirmation in Kettu.',
      '</kettu-bot-routine>',
    ]
      .filter(Boolean)
      .join('\n')
    return {
      ok: true,
      scope,
      prompt: `${header}\n\n${routine.prompt}`,
      agentId: resolved.agentId,
      options: resolved.options,
      model: resolved.model,
      effort: resolved.effort,
      worktree,
      workspace: isWorkspace,
      ...(workspaceDir !== undefined ? { workspaceDir } : {}),
      registerProject: !isWorkspace && !isExtraFolder,
      timeLimitMinutes,
      botTimeLimitMinutes,
      bot: {
        botId: bot.id,
        role: 'work',
        requestId: makeId('req'),
        homeHostId: null,
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'routine',
        ...(isWorkspace ? { visibility: 'bot_private' as const } : {}),
      },
    }
  }

  /** Records a Routine run session inside the Bot ledger so it appears under the Bot subtree. */
  async recordRoutineRun(params: {
    botId: string
    routine: Routine
    run: RoutineRun
    sessionId: string
    projectPath: string
    scope: PermissionScope
    agentId: AgentId
    model?: string | null
    effort?: string | null
    workspace?: boolean
    worktree?: boolean
    branch?: string | null
    /** The Bot reference the run's session carries; its request ID names the ledger row. */
    bot?: BotSessionRef
  }): Promise<void> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(params.botId)
    if (!bot) return
    const now = this.core.now()
    const isWorkspace = params.workspace ?? params.routine.projectPath === null
    const matched = isWorkspace
      ? undefined
      : this.deps.projects().find((p) => p.path === params.projectPath)
    const modelValue =
      params.model !== undefined
        ? params.model
        : params.routine.options.find((opt) => opt.id === 'model')?.value
    const request: BotRequest = {
      id: params.bot?.requestId ?? makeId('req'),
      botId: bot.id,
      title: params.routine.name,
      prompt: params.routine.prompt,
      source: {
        kind: 'routine',
        routineId: params.routine.id,
        runId: params.run.id,
        senderLabel: params.routine.name,
      },
      targetHostId: null,
      targetHostName: this.deps.hostName().trim() || os.hostname(),
      targetPlatform: this.deps.platform,
      projectPath: params.projectPath,
      projectName: isWorkspace
        ? bot.name
        : (matched?.name ?? (path.basename(params.projectPath) || params.projectPath)),
      ...(isWorkspace ? { workspace: true, visibility: 'bot_private' as const } : {}),
      agentId: params.agentId,
      model: typeof modelValue === 'string' ? modelValue : null,
      ...(params.effort ? { effort: params.effort } : {}),
      scope: params.scope,
      level: grantLevelOfScope(params.scope.level),
      worktree: params.worktree ?? false,
      branch: params.branch ?? null,
      sessionId: params.sessionId,
      status: 'running',
      summary: null,
      error: null,
      dedupKey: `routine:${params.run.id}`,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      endedAt: null,
      archivedAt: null,
    }
    this.core.requests.set(request.id, request)
    this.parts.queries.recordBotWork(bot.id, now)
    await this.parts.records.persistRequests()
    this.parts.deliveries.syncMainDispatchCard(bot, request)
    this.parts.views.emitRequest(request)
    await this.parts.views.emitBotChanged(bot)
  }

  /** Updates the Bot ledger when a bound Routine finishes and alerts the owner on failure/timeout. */
  async notifyRoutineRunEnded(botId: string, routine: Routine, run: RoutineRun): Promise<void> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) return
    const req =
      [...this.core.requests.values()].find(
        (r) =>
          r.botId === botId &&
          r.source.kind === 'routine' &&
          r.dedupKey === `routine:${run.id}` &&
          !r.parentRequestId,
      ) ??
      [...this.core.requests.values()].find(
        (r) =>
          r.botId === botId &&
          r.source.kind === 'routine' &&
          r.source.runId === run.id &&
          !r.parentRequestId,
      )
    if (req) {
      const prevStatus = req.status
      if (run.status === 'succeeded') {
        req.status = 'delivered'
        req.summary = run.output ?? null
        req.error = null
      } else if (run.status === 'cancelled') {
        req.status = 'cancelled'
      } else {
        req.status = 'failed'
        req.error = run.error?.message ?? `Routine ${run.status}`
        req.summary = run.output ?? null
      }
      req.endedAt = run.endedAt ?? this.core.now()
      req.updatedAt = this.core.now()
      await this.parts.records.persistRequests()
      this.parts.deliveries.syncMainDispatchCard(bot, req)
      this.parts.views.emitRequest(req)
      const latestBot = this.core.bots.get(bot.id)
      if (
        latestBot &&
        req.status === 'delivered' &&
        prevStatus !== 'delivered' &&
        !run.quiet &&
        !this.parts.front.isBotInFront(latestBot)
      ) {
        await this.parts.front.setBotUnread(latestBot.id, true, { emit: false })
      }
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
      if (holdsBotSlot({ status: prevStatus }) && !holdsBotSlot(req)) {
        this.parts.queue.scheduleDrainForBots([bot.id])
      }
    }

    if (run.status === 'failed' || run.status === 'timed_out') {
      const reason = run.error?.message ?? `Routine ${run.status}`
      await this.core.channels.notifyOwnerAlert(
        botId,
        `Routine failed: ${routine.name}`,
        `Scheduled routine "${routine.name}" ended with ${run.status}: ${reason}\n\nOpen ${PRODUCT_NAME} to inspect the session.`,
      )
    }
  }
}
