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

export class BotRoutines {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'hostName' | 'platform' | 'projects'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'deliveries' | 'front' | 'lifecycle' | 'records' | 'targets' | 'views'
    >,
  ) {}

  /** Prepares a Routine run assigned to a Bot: enforces pause & scope ceiling and prepends ROLE.md. */
  async prepareRoutineRun(
    botId: string,
    routine: Routine,
  ): Promise<
    | {
        ok: true
        scope: PermissionScope
        prompt: string
        agentId?: AgentId
        worktree: boolean
        bot: BotSessionRef
      }
    | { ok: false; reason: string }
  > {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) return { ok: false, reason: `Assigned Bot (${botId}) no longer exists.` }
    if (bot.paused) return { ok: false, reason: `Assigned Bot "${bot.name}" is paused.` }

    // A run in the routine's own scratch folder touches nothing granted; a project needs a grant.
    let granted: BotGrantLevel = BOT_WORKSPACE_LEVEL
    let isExtraFolder = false
    if (routine.projectPath !== null) {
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
      workspace: routine.projectPath === null,
      extraFolder: isExtraFolder,
    })
    const role = (await this.parts.records.refreshRole(bot.id)).markdown.trim()
    // The run's session gets the Bot's memory index with its memory, as a work session does.
    const header = [
      `<kettu-bot-routine bot="${bot.name}" handle="@${bot.handle}" routine="${routine.name}">`,
      role ? `Role instructions:\n${role}` : '',
      'Note: This run was triggered automatically by a scheduled Routine. Any Bot memory writes require user confirmation in Kettu.',
      '</kettu-bot-routine>',
    ]
      .filter(Boolean)
      .join('\n')
    return {
      ok: true,
      scope,
      prompt: `${header}\n\n${routine.prompt}`,
      agentId: routine.agentId,
      worktree,
      bot: {
        botId: bot.id,
        role: 'work',
        requestId: makeId('req'),
        homeHostId: null,
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'routine',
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
    worktree?: boolean
    branch?: string | null
    /** The Bot reference the run's session carries; its request ID names the ledger row. */
    bot?: BotSessionRef
  }): Promise<void> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(params.botId)
    if (!bot) return
    const now = this.core.now()
    const matched = this.deps.projects().find((p) => p.path === params.projectPath)
    const modelValue = params.routine.options.find((opt) => opt.id === 'model')?.value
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
      projectName: matched?.name ?? (path.basename(params.projectPath) || params.projectPath),
      agentId: params.agentId,
      model: typeof modelValue === 'string' ? modelValue : null,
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
    const req = [...this.core.requests.values()].find(
      (r) => r.botId === botId && r.source.kind === 'routine' && r.source.runId === run.id,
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
