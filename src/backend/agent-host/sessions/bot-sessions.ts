import { cameThroughChannel } from '../turn-origin'
import { pluginHold } from './routine-holds'
// The chats and work sessions of Bots: created, given the level their Bot may work at, rebound to
// another home and deleted. What a Bot's session is, and what the user may do in it, is asked here.

import type { SessionSummary } from '@shared/agent-host'
import { ANTIGRAVITY_FULL_ACCESS, isFullAccessMode } from '@shared/agents'
import {
  BOT_WORKSPACE_LEVEL,
  botWorktreeForLevel,
  scopeLevelOf,
  scopeOfLevel,
  workflowPermissionOfGrantLevel,
  minGrantLevel,
  requestedModeGrantLevel,
} from '@shared/bot-grants'
import {
  BOT_GATED_HARNESSES,
  isWorkingSessionStatus,
  type BotGrantLevel,
  type BotSessionRef,
  type BotWorkVisibility,
} from '@shared/bots'
import {
  botModeAllowedByCeiling,
  modeOptionIdFor,
  resolveWorkflowStepPermission,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import type { PermissionScope, RoutineHold } from '@shared/routines'
import {
  harnessOf,
  retryableTurn,
  threadEntries,
  threadFromSnapshot,
  trailingRetryableNotice,
  type AgentId,
  type UserContent,
  type FromSession,
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { isInside, samePath, pathKey } from '../../../common/node/paths'
import { isValueOf, startModeIn, mergeStartValues } from '../agent-config/agent-options'
import { type ChatTurn, chatTurnOf } from '../bots/channel-chats'
import type { RenderedTurn } from '../turns/carried-context'
import { HostError, invalidParams, isHostError } from '../errors'
import { t } from '../i18n'
import { askingModeForScope } from '../routines/scope'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import { FULL_ACCESS_RANK, isRanked, normalizeModeAlias, startedMode } from '../turns/started-mode'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import { type Live, type StartedModeHold, botPreparedKey } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { joinNeeds, sessionRole } from './session-values'
import { modeOptionId } from './config-values'
import { canSend } from './agent-tasks'
import { isExternalBotSource } from './bot-session-values'
import { isConversationEntry } from './stored-entries'
import { hasActiveWorktree } from './worktree-records'
import { assertReadHold } from './read-hold'
import { readStartValues } from '@shared/bot-read-agents'
import { normalizeWorktreeBaseBranch } from '@shared/branch-name'
import { worktreeUnsettled, type WorktreeUnsettled, worktreeHeld } from '../worktrees/held-work'
import { botDeliveryOver } from '@shared/bot-delivery'
import type { WorktreeInspection } from '@shared/git'
import { DeliveryGoesOnError, isMissingWorktreeOrRepoError } from '../bots/delivery'
import { WorktreeWentOnError } from './turn-error-types'
import { type BotWorkActivitySnapshot, inspectThreadWorkActivity } from './thread-activity'
import { refuseMovedChat, type LeavingBotChats } from './moved-bot-chats'
import {
  type TurnPrompt,
  originOfPrompt,
  joinedOrigin,
  keepTurnPrompts,
  type TurnOrigin,
  turnOriginOf,
  type SessionStart,
  holdsOutsideText,
} from '../turn-origin'
import { type LevelPrompt, levelLeft } from './outside-turns'
import { DROPPED_CALLS_KEPT } from './constants'
import { holdWithoutSession, routineHoldOfTurn } from './routine-holds'
import { cutText } from '@shared/whole-text'
import { pluginOfCaller, pluginOfStarter } from '@shared/plugin-caller'
import type { BotMainSessionPrepareParams, BotMainLaunchPlan } from './create-types'

export class BotSessions {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botChatCeiling'
      | 'botChatLevel'
      | 'botDefaultWorkVisibility'
      | 'botWorkHasActiveRequest'
      | 'botWorkHasUnfinishedRequest'
      | 'commands'
      | 'diagnostics'
      | 'mcp'
      | 'onBotWorkVisibilityChanged'
      | 'options'
      | 'platform'
      | 'plugins'
      | 'projects'
      | 'scratch'
      | 'sessionStart'
      | 'settings'
      | 'task'
      | 'threads'
      | 'worktrees'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'attach'
      | 'botCopies'
      | 'botEntries'
      | 'botLevels'
      | 'checkpoints'
      | 'config'
      | 'connection'
      | 'create'
      | 'movedChats'
      | 'outsideTurns'
      | 'ownerTurns'
      | 'pages'
      | 'prepared'
      | 'projects'
      | 'prompts'
      | 'providers'
      | 'refresh'
      | 'release'
      | 'removal'
      | 'startOptions'
      | 'summaries'
      | 'threadPages'
      | 'toolSessions'
      | 'worktrees'
      | 'worktreesUnit'
    >,
  ) {}

  /**
   * 解析个人 Bot 对话继承自目标智能体全局默认权限模式（`settings.startModes[agentId]`）的原生模式值：
   * - 未配置（跟随智能体默认）时返回 null，交由 Bot 默认权限策略处理；
   * - 若为满权限模式但当前宿主机不允许该智能体启用完全访问，则对分级 Harness 安全收口为最高非满权限模式（无分级返回 null）。
   */
  private resolveBotInheritedStartMode(agentId: AgentId): string | null {
    const raw = startModeIn(this.deps.settings(), agentId)
    if (!raw) return null
    const harness = harnessOf(agentId)
    const normalized = isRanked(harness) ? normalizeModeAlias(harness, raw) : raw
    if (isFullAccessMode(normalized) && !this.parts.startOptions.allowsAgentFullAccess(agentId)) {
      if (!isRanked(harness)) return null
      return startedMode(harness, normalized, FULL_ACCESS_RANK, { allowFullAccess: false })
    }
    return normalized
  }

  /** Resolves all launch-time options, permission mode, provider, and prepare cache key for a Bot chat. */
  resolveBotMainLaunchPlan(params: BotMainSessionPrepareParams): BotMainLaunchPlan {
    const effectiveLevel = params.level ?? BOT_WORKSPACE_LEVEL
    const harness = harnessOf(params.bot.agentId)
    const rawMode = typeof params.mode === 'string' ? params.mode.trim() : ''
    const normalizedMode =
      rawMode.length > 0 && isRanked(harness) ? normalizeModeAlias(harness, rawMode) : rawMode
    const explicitMode =
      normalizedMode.length > 0 &&
      (!params.outside ||
        botModeAllowedByCeiling(params.bot.agentId, normalizedMode, effectiveLevel))
        ? normalizedMode
        : null
    const shouldInheritAgentMode =
      !params.outside && (params.inheritAgentMode ?? params.level === undefined)
    const inheritedAgentMode =
      !explicitMode && shouldInheritAgentMode
        ? this.resolveBotInheritedStartMode(params.bot.agentId)
        : null
    const agyNativeMode =
      !params.outside && !explicitMode && !inheritedAgentMode && harness === 'antigravity'
        ? effectiveLevel === 'commands'
          ? 'auto'
          : effectiveLevel === 'write'
            ? 'accept-edits'
            : effectiveLevel === 'full'
              ? ANTIGRAVITY_FULL_ACCESS
              : null
        : null
    const initialNativeMode = explicitMode ?? inheritedAgentMode ?? agyNativeMode
    const autoTitle = params.autoTitle === true && !params.outside
    const resolvedProvider = this.parts.providers.resolveInitialProvider(
      params.bot.agentId,
      undefined,
      params.bot.model ? { model: params.bot.model } : undefined,
    )
    const rawRemembered = this.deps.options?.rememberedOf(params.bot.agentId) ?? {}
    const remembered = resolvedProvider.provider
      ? this.parts.providers.withoutRememberedModels(params.bot.agentId, rawRemembered)
      : rawRemembered
    const resolvedBotModel = params.bot.model
      ? typeof resolvedProvider.options.model === 'string'
        ? resolvedProvider.options.model
        : params.bot.model
      : null
    const built = this.parts.startOptions.buildBotStartOptions(params.bot.agentId, remembered, {
      model: resolvedBotModel,
      effort: params.bot.effort,
    })
    const skipRememberKeys = new Set(built.explicitKeys)
    if (resolvedProvider.provider) {
      for (const modelId of this.parts.providers.modelOptionIdsOf(params.bot.agentId)) {
        skipRememberKeys.add(modelId)
      }
    }
    const explicitStartCategories = new Set(built.explicitCategories)
    const startValues = this.parts.startOptions.scopedStartValues(params.bot.agentId, built.values)
    if (initialNativeMode) {
      const modeId =
        modeOptionId(params.bot.agentId) ??
        modeOptionIdFor(params.bot.agentId) ??
        this.deps.options?.get(params.bot.agentId)?.config.find((o) => o.category === 'mode')?.id ??
        SYNTHETIC_MODE_ID
      startValues[modeId] = initialNativeMode
      explicitStartCategories.add('mode')
      if (!explicitMode) {
        skipRememberKeys.add(modeId)
      }
    }
    const probe = {
      record: {
        agentId: params.bot.agentId,
        origin: 'bot_main' as const,
      } as SessionRecord,
      routineScope: null as PermissionScope | null,
      routineMode: null as string | null,
      startedMode: null as StartedModeHold | null,
      sessionAlwaysAllow: false,
    }
    if (!initialNativeMode) {
      this.parts.startOptions.configureBotLevel(probe, params.bot.agentId, effectiveLevel, null)
    }
    const startsFullAccess = this.parts.startOptions.startsInFullAccess(probe, startValues)
    const key = botPreparedKey({
      botId: params.bot.id,
      chatId: params.chatId ?? null,
      agentId: params.bot.agentId,
      workspaceDir: params.workspaceDir,
      platform: this.deps.platform,
      outside: Boolean(params.outside),
      autoTitle,
      level: effectiveLevel,
      botModeChosen: Boolean(initialNativeMode),
      provider: resolvedProvider.provider,
      explicitOfficial: resolvedProvider.explicitOfficial,
      fullAccess: startsFullAccess,
    })
    return {
      effectiveLevel,
      explicitMode,
      initialNativeMode,
      autoTitle,
      resolvedProvider,
      startValues,
      explicitStartCategories,
      skipRememberKeys,
      startsFullAccess,
      key,
    }
  }

  /** Creates one of a Bot's chats, bound to its workspace directory. */
  async createBotMainSession(
    params: BotMainSessionPrepareParams & {
      title: string
      /** Keeps the new session held across setup and persistence until the caller submits its opening message. */
      holdOpening?: true
      /** Port initiating the send, used to adopt a matching ready or in-flight Bot prepared session. */
      portId?: string
      /** Explicit prepared session id returned by `bots.prepareChat`. */
      preparedId?: string
    },
  ): Promise<{ sessionId: string }> {
    const { agents } = this.deps
    if (!agents.has(params.bot.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: params.bot.agentId }))
    }
    agents.assertEnabled(params.bot.agentId)
    await mkdir(params.workspaceDir, { recursive: true })
    const plan = this.resolveBotMainLaunchPlan(params)
    if (params.portId !== undefined || params.preparedId !== undefined) {
      const adopted = await this.parts.prepared.adoptBotPrepared(params, plan)
      if (adopted) return adopted
      if (params.portId !== undefined) {
        void this.parts.prepared
          .discardPreparedBotSession(params.bot.id, params.portId, params.preparedId)
          .catch(() => {})
      }
    }
    const now = this.core.now()
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.bot.agentId,
      acpSessionId: '',
      projectPath: params.workspaceDir,
      title: params.title,
      ...(plan.autoTitle ? {} : { titleSource: 'written' as const }),
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'bot_main',
      ...(plan.initialNativeMode ? { botModeChosen: true as const } : {}),
      bot: {
        botId: params.bot.id,
        role: 'main',
        homeHostId: null,
        botName: params.bot.name,
        botHandle: params.bot.handle,
        // A group's chat reads someone else's text: its memory writes wait for the owner's card.
        ...(params.outside ? { sourceKind: 'channel' as const } : {}),
      },
      description: null,
      branch: null,
      ...(plan.resolvedProvider.provider ? { provider: plan.resolvedProvider.provider } : {}),
      ...(plan.resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const live = this.parts.attach.makeLive(record, false, 'starting')
    if (params.chatId) live.botChatId = params.chatId
    if (params.holdOpening) live.promptSubmitHolds += 1
    live.unread = false
    live.used = true
    if (plan.initialNativeMode) {
      // Personal Bot chats start directly in their native permission mode so the user can switch freely.
      live.routineScope = null
      live.routineMode = null
    } else {
      // Group chats or default-scoped chats stay governed by the Bot chat level.
      this.parts.startOptions.configureBotLevel(live, params.bot.agentId, plan.effectiveLevel, null)
    }
    this.core.touch(live.id)
    try {
      if (plan.explicitStartCategories.size > 0) {
        live.explicitStartCategories = new Set(plan.explicitStartCategories)
      }
      if (plan.skipRememberKeys.size > 0) {
        live.skipRememberKeys = new Set(plan.skipRememberKeys)
      }
      live.startValues = { ...plan.startValues }
      await this.parts.create.startNew(live)
    } catch (error) {
      if (this.core.live.get(live.id) === live) {
        this.parts.attach.dropLive(live)
        this.parts.removal.forget(live.id)
      }
      throw error
    }
    return { sessionId: live.id }
  }

  /** Acquires an opening-send hold on an existing live Bot chat so concurrent release defers until prompt start. */
  holdBotMainOpening(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (!live || this.parts.release.isLeaving(live)) return false
    live.promptSubmitHolds += 1
    return true
  }

  /** Releases an opening-send hold acquired by `createBotMainSession({ holdOpening: true })` or `holdBotMainOpening`. */
  releaseBotMainOpening(sessionId: string): void {
    const live = this.core.live.get(sessionId)
    if (!live || live.promptSubmitHolds <= 0) return
    live.promptSubmitHolds -= 1
    if (this.core.live.get(sessionId) === live) {
      this.parts.release.refreshRelease(live)
    }
  }

  /** Creates a local Bot work session in the target project with worktree and scope support. */
  async createBotWorkSession(params: {
    projectPath: string
    agentId: AgentId
    model: string | null
    prompt: string
    title: string
    /** Level to run at: the lower of the grant and the entry's ceiling. */
    level: BotGrantLevel
    /** Optional explicit mode requested via `start_session(mode: ...)` after clamping. */
    mode?: string | null
    /** Reasoning effort to start with; absent keeps the agent's own. */
    effort?: string | null
    /** Optional extra config options (e.g. resolved speed tier). */
    options?: Record<string, string | boolean>
    /** Optional explicit role reference to apply to the Bot work session. */
    role?: string | null
    /** Legacy hint; worktree allocation is decided from `level` and target folder. */
    worktree?: boolean
    /** The Bot asked for the current branch, followed only where the project's setting allows it. */
    currentBranch?: boolean
    /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
    repositories?: string[]
    /** Optional explicit base branch/ref for the new worktree. */
    baseBranch?: string
    /** Set false for Bot-only extra folders so they are never added to the sidebar project list. */
    registerProject?: boolean
    bot: BotSessionRef
    /** Authoritative origin attribution for the work session's opening prompt. */
    from?: FromSession
  }): Promise<{
    sessionId: string
    branch: string | null
    worktree: boolean
    baseBranch?: string | null
  }> {
    const { agents, projects, scratch } = this.deps
    if (!agents.has(params.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    }
    agents.assertEnabled(params.agentId)
    const role = params.role ? await this.parts.startOptions.resolveRole(params.role) : null
    const roleTools = role ? this.deps.commands?.extra(params.agentId, role.needs) : undefined
    const projectPath = await projects.resolveDirectory(params.projectPath)
    if (!scratch.contains(projectPath) && params.registerProject !== false) {
      await projects.add(projectPath)
    }
    // 权限边界完全由用户配置的资源授权与渠道上限决定，框架层面不再强行截断外部来源的 full 级别。
    const level: BotGrantLevel = minGrantLevel(
      params.level,
      requestedModeGrantLevel(params.agentId, params.mode),
    )
    assertReadHold(params, level, agents)
    let worktree: WorktreeRecord | undefined
    let newWorktree = false
    if (
      botWorktreeForLevel(level, { extraFolder: params.registerProject === false }) &&
      !(params.currentBranch === true && this.parts.worktreesUnit.botsOnCurrentBranch(projectPath))
    ) {
      worktree = await this.parts.worktreesUnit.createBotWorktree(
        projectPath,
        params.title,
        params.repositories,
        params.baseBranch,
      )
      newWorktree = worktree !== undefined
    }
    const now = this.core.now()
    const projectOwner =
      params.registerProject === false ? undefined : this.parts.projects.projectOwnerOf(projectPath)
    const folders = worktree
      ? undefined
      : await this.parts.projects.sessionFoldersOf(projectPath, projectOwner)
    const rawExtraOptions = params.options ?? {}
    const resolvedProvider = this.parts.providers.resolveInitialProvider(
      params.agentId,
      undefined,
      params.model ? { ...rawExtraOptions, model: params.model } : rawExtraOptions,
    )
    const extraOptions = { ...resolvedProvider.options }
    const resolvedWorkModel = params.model
      ? typeof resolvedProvider.options.model === 'string'
        ? resolvedProvider.options.model
        : params.model
      : null
    if (params.model) delete extraOptions.model
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(projectOwner ? { projectOwner } : {}),
      ...(folders && folders.length > 1 ? { folders: [...folders] } : {}),
      ...(worktree ? { worktree } : {}),
      title: params.title,
      titleSource: 'written',
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'bot_work',
      bot: params.bot,
      botWorkPermission: {
        level,
        ...(typeof params.mode === 'string' && params.mode.trim() !== ''
          ? { requestedMode: params.mode.trim() }
          : {}),
      },
      ...(params.bot.sourceKind === 'webhook' ? { botOutsideOnly: true as const } : {}),
      description: null,
      branch: worktree?.branch ?? null,
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const keptTools = joinNeeds(null, roleTools)
    if (keptTools) record.commandTools = keptTools
    if (role) record.role = sessionRole(role)
    const live = this.parts.attach.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    const requestedMode = params.mode ?? null
    this.parts.startOptions.configureBotLevel(live, params.agentId, level, requestedMode)
    const content: UserContent[] = [{ type: 'text', text: params.prompt }]
    const fromBot = params.from ?? this.parts.botCopies.botWorkFromSession(params.bot, level)
    live.first = {
      content,
      entryId: this.parts.prompts.addPrompt(live, content, now, fromBot),
      from: fromBot,
    }
    if (role) this.parts.startOptions.noteRole(live, role.title, roleTools)
    this.core.touch(live.id)
    if (newWorktree && worktree) this.parts.worktreesUnit.prepareWorktree(projectPath, worktree)
    try {
      const rawRemembered = this.deps.options?.rememberedOf(params.agentId) ?? {}
      const remembered = record.provider
        ? this.parts.providers.withoutRememberedModels(params.agentId, rawRemembered)
        : rawRemembered
      const built = this.parts.startOptions.buildBotStartOptions(
        params.agentId,
        mergeStartValues(
          this.parts.startOptions.knownOptionsOf(params.agentId),
          remembered,
          extraOptions,
        ),
        { model: resolvedWorkModel, effort: params.effort ?? null },
      )
      if (built.explicitCategories.size > 0) live.explicitStartCategories = built.explicitCategories
      if (record.provider)
        live.skipRememberKeys = this.parts.providers.modelOptionIdsOf(params.agentId)
      const mergedOptions = built.values
      if (live.routineScope !== null || live.routineMode !== null) {
        live.startValues = this.parts.startOptions.scopedStartValues(params.agentId, mergedOptions)
      } else {
        live.startValues = this.parts.startOptions.scopedStartValues(params.agentId, mergedOptions)
        // Carry over an explicit non-ranked mode (e.g. OpenCode plan/build) when allowed.
        const harness = harnessOf(params.agentId)
        if (!isRanked(harness) && requestedMode !== null) {
          const modeOptId = Object.keys(extraOptions).find((k) => extraOptions[k] === requestedMode)
          if (modeOptId) live.startValues[modeOptId] = requestedMode
        }
      }
      if (level === 'read') live.startValues = readStartValues(params.agentId, live.startValues)
      await this.parts.create.startNew(live)
    } catch (error) {
      if (this.core.live.get(live.id) === live) {
        this.parts.attach.dropLive(live)
        this.parts.removal.forget(live.id)
      }
      if (newWorktree && worktree) {
        this.deps.worktrees?.stop(worktree.path)
        this.parts.worktreesUnit.dropBranchName(worktree.path)
        void this.parts.worktreesUnit.discardWorktree(projectPath, worktree)
      }
      throw error
    }
    const baseBranch = normalizeWorktreeBaseBranch(live.record.worktree?.base)
    return {
      sessionId: live.id,
      branch: live.record.branch,
      worktree: hasActiveWorktree(live.record.worktree),
      ...(baseBranch !== null ? { baseBranch } : {}),
    }
  }

  /** 返回会话当前阻止空闲释放或自动清理的持有原因（如 background/scheduled/turn）；无持有时返回 null。 */
  sessionHoldReason(sessionId: string): string | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    return this.activeSessionHoldReason(live)
  }

  /** 检查目标工作树下的会话是否仍被后台任务、定时唤醒或活跃运行持有，持有期间禁止自动清理。 */
  private worktreeActiveHold(
    worktreePath: string,
    primarySessionId: string,
  ): { sessionId: string; reason: string } | null {
    const seen = new Set<string>()
    const candidates: Live[] = []
    const primary = this.core.live.get(primarySessionId)
    if (primary && !primary.prepared) {
      seen.add(primary.id)
      candidates.push(primary)
    }
    for (const user of this.parts.worktreesUnit.worktreeUsers(worktreePath)) {
      if (seen.has(user.id)) continue
      const live = this.core.live.get(user.id)
      if (!live || live.prepared) continue
      seen.add(live.id)
      candidates.push(live)
    }
    for (const live of candidates) {
      const reason = this.activeSessionHoldReason(live)
      if (reason !== null) return { sessionId: live.id, reason }
    }
    return null
  }

  /** Returns the active hold reason preventing automatic worktree cleanup, or null when idle. */
  activeSessionHoldReason(live: Live): string | null {
    const held = this.parts.release.holdReason(live)
    if (held !== null) {
      // A failed session with no running turn, attach, background work, subagents, or active Bot
      // request is no longer active and must not block undelivered worktree cleanup.
      if (held !== 'failed') return held
      if (live.turn || live.agentTurn) return 'turn'
      if (live.opening || live.attaching) return 'attach'
      if (live.detaching) return 'detach'
      if (live.background || live.thread.session.waitingBackground === true) return 'background'
      if (live.scheduled > 0) return 'scheduled'
      const [first] = this.parts.activity.workingSubagents(live)
      if (first) return first.waiting ? 'subagent waiting' : 'subagent'
      if (live.record.origin === 'bot_work' && this.deps.botWorkHasActiveRequest?.(live.id)) {
        return 'bot work'
      }
    }
    if (live.thread.session.waitingBackground === true) return 'background'
    for (const task of live.thread.session.background ?? []) {
      if (task.status !== 'running') continue
      if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') return 'scheduled'
      return 'background'
    }
    return null
  }

  /** Read-only check for whether a Bot worktree is cleanly merged with no uncommitted edits. */
  async isBotWorktreeMerged(sessionId: string): Promise<boolean> {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    const worktree = record?.worktree
    if (!worktree || worktree.path === '' || !this.deps.worktrees) return false
    if (worktree.removed !== undefined) return false
    const state = await this.parts.worktreesUnit.inspectWorktree(sessionId)
    return worktreeUnsettled(state) === null
  }

  private markBotWorktreeGone(worktreePath: string): void {
    const key = pathKey(worktreePath, this.deps.platform)
    this.parts.worktrees.preparing.delete(key)
    this.parts.worktrees.missingWorktrees.delete(key)
    this.parts.worktrees.keptWorktrees.delete(key)
    this.parts.worktreesUnit.markWorktree(worktreePath, (item) => {
      item.removed = 'branch'
      delete item.pending
    })
  }

  /** The session's latest turn, running or ended, to tell later whether another one started. */
  turnMark(sessionId: string): string | number | null {
    const live = this.core.live.get(sessionId)
    if (live?.turn && !live.turn.ended) return live.turn.turnId
    return (live?.record ?? this.core.records.get(sessionId))?.lastTurn?.endedAt ?? null
  }

  /** Whether the session works, or will by itself, on something sent since `mark`. */
  wentOnSince(sessionId: string, mark: string | number | null): boolean {
    if (this.turnMark(sessionId) !== mark) return true
    const live = this.core.live.get(sessionId)
    if (!live) return false
    const { status, queue, queuePaused } = live.thread.session
    return (
      live.turn !== null ||
      live.heldFirst !== null ||
      isWorkingSessionStatus(status) ||
      this.parts.refresh.goesOnAfterRestart(live) ||
      (queue.length > 0 && !queuePaused)
    )
  }

  /** The user sent on a Bot's work session of another computer, whose home reads it from here. */
  noteUserResumed(sessionId: string, at: number): void {
    if (!this.parts.botEntries.isRemoteBotWork(sessionId)) return
    const record = this.core.recordOf(sessionId)
    record.botResumedAt = Math.max(at, (record.botResumedAt ?? 0) + 1)
    // A change already merged or thrown away is not the one the work goes on to make.
    if (record.botDelivery && botDeliveryOver(record.botDelivery)) delete record.botDelivery
    this.core.saveRecord(sessionId)
  }

  /**
   * Says once in the session why its worktree was not cleaned up. The thread is asked too, since a
   * restart forgets what was said.
   */
  private async tellWorktreeKept(
    sessionId: string,
    worktreePath: string,
    reason: WorktreeUnsettled | 'turn',
  ): Promise<void> {
    const key = `${pathKey(worktreePath, this.deps.platform)}\0${reason}`
    const told = this.parts.worktrees.keptWorktreesTold.get(sessionId) ?? new Set<string>()
    if (told.has(key)) return
    told.add(key)
    this.parts.worktrees.keptWorktreesTold.set(sessionId, told)
    const title = t('notice.worktreeKept.title')
    const description = t(`notice.worktreeKept.${reason}`, { path: worktreePath })
    await this.parts.botEntries.addBotNotice(
      sessionId,
      { severity: 'info', title, description },
      { once: true },
    )
  }

  /**
   * Removes a Bot work session's worktree once its change is merged, or when the user discarded
   * it. Unless the user discarded it, it stays while it holds anything not kept elsewhere, when
   * that cannot be told, and when the session went on after the turn it is cleaned up after. A
   * discard is refused while the session works, which it never stops.
   */
  async removeBotWorktree(
    sessionId: string,
    why: 'merged' | 'discarded',
    options: {
      /** Whether the work is still as it was when its cleanup was asked for. */
      stillWanted?: () => boolean
      /** When the turn to clean up after ended. */
      turnEndedAt?: number
      /** The work ended by then, so a turn started later is not the one to clean up after. */
      workEndedAt?: number
      /** Says in the session why its worktree stays, also when the change is just not merged yet. */
      explain?: boolean
      /** Called when the worktree could not be looked at, which says nothing of what it holds. */
      onUnread?: () => void
      /** What the user was shown before discarding; without it only what holds nothing goes. */
      expected?: WorktreeInspection
    } = {},
  ): Promise<'removed' | 'merged_kept' | 'kept' | 'gone'> {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    const worktree = record?.worktree
    if (!worktree || worktree.path === '' || !this.deps.worktrees) return 'gone'
    const mark = this.turnMark(sessionId)
    const idle = () =>
      !this.wentOnSince(sessionId, mark) &&
      this.parts.summaries.summary(sessionId).workPending !== true
    if (why === 'discarded' && !idle()) throw new DeliveryGoesOnError('running')
    if (record.externalWorktree === true || worktree.externalWorktree === true) return 'kept'
    if (worktree.removed !== undefined) return 'gone'
    const key = pathKey(worktree.path, this.deps.platform)
    const keep = async (reason: WorktreeUnsettled | 'turn'): Promise<'kept'> => {
      if (reason === 'unknown') options.onUnread?.()
      this.deps.diagnostics.log(
        'info',
        `Kept worktree of session ${sessionId} (branch=${worktree.branch}, reason=${reason})`,
      )
      await this.tellWorktreeKept(sessionId, worktree.path, reason).catch(() => {})
      return 'kept'
    }
    if (why === 'merged' && this.turnIsLater(sessionId, options)) return keep('turn')
    let state: WorktreeInspection & { others: string[] }
    try {
      state = await this.parts.worktreesUnit.inspectWorktree(sessionId)
    } catch (error) {
      if (why === 'merged') await keep('unknown')
      if (why === 'discarded' && isMissingWorktreeOrRepoError(error)) {
        this.deps.diagnostics.log(
          'warn',
          `Worktree or repository missing during bot discard for session ${sessionId} (path=${worktree.path}): ${error instanceof Error ? error.message : String(error)}`,
        )
        this.markBotWorktreeGone(worktree.path)
        return 'gone'
      }
      throw error
    }
    if (state.unreachable) return keep('unknown')
    if (!state.exists && !state.branchExists && !(why === 'merged' && state.unlisted)) {
      this.markBotWorktreeGone(worktree.path)
      return 'gone'
    }
    if (why === 'merged') {
      const unsettled = worktreeUnsettled(
        state,
        this.parts.worktrees.partlyRemovedWorktrees.has(key),
      )
      if (unsettled !== null) {
        // A delivered change that waits for its merge is where it should be; nothing to say.
        if (options.explain || (state.merged && unsettled !== 'unpushed')) return keep(unsettled)
        return 'kept'
      }
      const held = this.worktreeActiveHold(worktree.path, sessionId)
      if (held !== null) {
        this.deps.diagnostics.log(
          'info',
          `Skipped worktree cleanup for session ${sessionId} (branch=${worktree.branch}, reason=bot-${why}): held by session ${held.sessionId} (${held.reason})`,
        )
        return 'merged_kept'
      }
      if (state.others.length > 0) return 'merged_kept'
    } else if (state.others.length > 0) {
      return 'kept'
    } else if (!options.expected) {
      const held = worktreeHeld(state)
      if (held !== null) return keep(held)
    }
    // Discarded work takes the branch Kettu made for it too, merged or not.
    try {
      const { worktree: left } = await this.parts.worktreesUnit.removeWorktree(
        sessionId,
        why === 'discarded' ? 'discard' : 'delete',
        options.expected ?? state,
        `bot-${why}`,
        why === 'discarded'
          ? undefined
          : () =>
              this.turnMark(sessionId) === mark &&
              options.stillWanted?.() !== false &&
              this.worktreeActiveHold(worktree.path, sessionId) === null,
        why === 'discarded' ? idle : undefined,
      )
      return left?.kept?.length ? 'kept' : 'removed'
    } catch (error) {
      if (error instanceof WorktreeWentOnError) {
        if (why === 'discarded') throw new DeliveryGoesOnError('running')
        // Without a newer turn it was only held for the moment, such as while its context is read.
        const wentOn = this.turnMark(sessionId) !== mark || options.stillWanted?.() === false
        return wentOn ? keep('turn') : 'merged_kept'
      }
      if (why !== 'discarded') {
        if (!isHostError(error) || error.code !== 'conflict') throw error
        // Something in it changed after it was looked at.
        const now = await this.parts.worktreesUnit.inspectWorktree(sessionId).catch(() => null)
        if (!now) return keep('unknown')
        if (!now.exists && !now.branchExists && !now.unlisted) return 'gone'
        const reason = worktreeUnsettled(now)
        return reason === null ? 'kept' : keep(reason)
      }
      if (isMissingWorktreeOrRepoError(error)) {
        this.markBotWorktreeGone(worktree.path)
        return 'gone'
      }
      if (isHostError(error) && error.code === 'conflict') {
        // Worktree or branch may have been deleted externally between inspect and remove;
        // re-inspect once so discard converges cleanly instead of failing.
        let refreshed: WorktreeInspection & { others: string[] }
        try {
          refreshed = await this.parts.worktreesUnit.inspectWorktree(sessionId)
        } catch (reInspectError) {
          if (isMissingWorktreeOrRepoError(reInspectError)) {
            this.markBotWorktreeGone(worktree.path)
            return 'gone'
          }
          throw error
        }
        if (!refreshed.exists && !refreshed.branchExists) {
          this.markBotWorktreeGone(worktree.path)
          return 'gone'
        }
        if (refreshed.others.length > 0) return 'kept'
        if (options.expected) throw error
        const held = worktreeHeld(refreshed)
        if (held !== null) return keep(held)
        try {
          await this.parts.worktreesUnit.removeWorktree(
            sessionId,
            'discard',
            refreshed,
            'bot-discarded',
            undefined,
            idle,
          )
          return 'removed'
        } catch (retryError) {
          if (retryError instanceof WorktreeWentOnError) throw new DeliveryGoesOnError('running')
          if (isMissingWorktreeOrRepoError(retryError)) {
            this.markBotWorktreeGone(worktree.path)
            return 'gone'
          }
          throw retryError
        }
      }
      throw error
    }
  }

  /** Whether the session's latest turn is another than the one its worktree is cleaned up after. */
  private turnIsLater(
    sessionId: string,
    after: { turnEndedAt?: number; workEndedAt?: number },
  ): boolean {
    const live = this.core.live.get(sessionId)
    const last = (live?.record ?? this.core.records.get(sessionId))?.lastTurn
    if (after.turnEndedAt !== undefined && last && last.endedAt !== after.turnEndedAt) return true
    if (after.workEndedAt === undefined || !last) return false
    // Work is ended before its session is stopped, so what counts is when the turn started.
    return last.endedAt - (last.workedMs ?? 0) > after.workEndedAt
  }

  /**
   * What started a session's latest turn and its reply so far, for where a Bot chat's reply goes;
   * read at once, before a queued message starts the next turn. Null without a turn.
   */
  chatTurn(sessionId: string): ChatTurn | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    this.core.flushPatches(live)
    const entries = threadEntries(live.thread)
    return chatTurnOf(entries)
  }

  endedEmpty(sessionId: string): Promise<boolean> {
    return this.parts.threadPages.endedEmpty(sessionId)
  }

  /** Re-evaluates idle-release timers for a live session (e.g. when Bot dispatched work settles). */
  refreshSessionRelease(sessionId: string): void {
    const live = this.core.live.get(sessionId)
    if (live) this.parts.release.refreshRelease(live)
  }

  /** Inspects live turn activity for a local `bot_work` session for stall/inactivity guardrails. */
  workActivity(sessionId: string): BotWorkActivitySnapshot | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const turn = live.turn
    const running =
      !this.core.stopped &&
      !live.closing &&
      !live.removing &&
      live.thread.session.status === 'running' &&
      ((turn !== null && !turn.ended) || live.agentTurn)
    const lastActivityAt = turn?.lastActivityAt ?? live.record.updatedAt
    if (!running) {
      return {
        running: false,
        lastActivityAt,
        segmentEntryId: null,
        hasFinalReply: false,
        hasActiveForegroundTool: false,
        hasBlockingWait: false,
        waitingBackground: live.thread.session.waitingBackground === true,
        lingeringBackgroundTasks: [],
      }
    }
    const hasRuntimeBlockingWait =
      live.permissions.size > 0 ||
      live.origins.size > 0 ||
      live.apps.size > 0 ||
      live.setups.size > 0 ||
      live.fileAccessRequests.size > 0 ||
      live.ask !== null ||
      live.workRequests.size > 0 ||
      live.interruptibleWaits.size > 0 ||
      this.parts.activity.workingSubagents(live).length > 0
    return {
      running: true,
      lastActivityAt,
      ...inspectThreadWorkActivity(live.thread, { hasRuntimeBlockingWait }),
    }
  }

  /** Every local chat session of a Bot, archived ones included. */
  botMainSessions(botId: string): {
    id: string
    title: string
    archivedAt: number | null
    createdAt: number
    updatedAt: number
    nonEmpty: boolean
  }[] {
    return this.botRecords(botId)
      .filter((record) => record.origin === 'bot_main')
      .map((record) => ({
        id: record.id,
        title: record.customTitle ?? record.title ?? '',
        archivedAt: record.archivedAt ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        nonEmpty: this.isNonEmptyBotMain(record),
      }))
  }

  /** Whether a Bot's chat session is open, archived, or no longer one of its chats. */
  botChatState(sessionId: string, botId: string): 'active' | 'archived' | 'missing' | 'unreadable' {
    if (this.core.isUnreadable(sessionId)) return 'unreadable'
    const live = this.core.live.get(sessionId)
    if (live?.prepared) return 'missing'
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record || record.origin !== 'bot_main' || record.bot?.botId !== botId) return 'missing'
    return record.archivedAt !== undefined ? 'archived' : 'active'
  }

  /** Takes a Bot's chat out of the archive and keeps it the Bot's, unlike `unarchive`. */
  async restoreBotChat(sessionId: string): Promise<void> {
    const record = this.core.recordOf(sessionId)
    if (record.origin !== 'bot_main') throw invalidParams(t('session.botWork.notBotWork'))
    refuseMovedChat(record)
    if (record.archivedAt === undefined) return
    await this.parts.removal.syncUpstreamArchive(
      this.parts.removal.activeArchiveTree(record),
      false,
    )
    delete record.archivedAt
    this.core.syncRecordWaitingDecision(record)
    this.core.syncSessionBusy(record.id)
    this.core.saveRecord(record.id)
    this.parts.summaries.emitRestoredDescendants(record.id)
  }

  /**
   * Puts one of a Bot's chats at another level while it lives: Kettu answers inside the new scope
   * from the next request on, and the agent's mode follows, so a closed chat never comes back in
   * a wider mode than its level.
   */
  async setBotChatLevel(sessionId: string, level: BotGrantLevel): Promise<void> {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record || record.origin !== 'bot_main') return
    const { agentId } = record
    const { scope, mode: wanted } = this.botChatLevelPlan(agentId, level)
    let live = this.core.live.get(sessionId)
    if (live && this.parts.outsideTurns.keepOwn(live, scope, wanted)) {
      return this.parts.outsideTurns.lower(live)
    }
    if (live) {
      live.routineScope = scope
      live.routineMode = null
      live.startedMode = null
    }
    if (wanted === null) return
    live ??= await this.parts.release.revive(sessionId)
    live.routineScope = scope
    live.routineMode = null
    live.startedMode = null
    const option = live.thread.session.config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
    if (!option || option.value === wanted) return
    if (!option.choices?.some((choice) => choice.value === wanted)) return
    await this.parts.config.setConfigOptionInternal(sessionId, option.id, wanted, {
      remember: false,
      fromBotLevel: true,
    })
  }

  /** Lowers a group's chat that goes further than its channel lets it now; fails when it cannot be. */
  async capBotChat(sessionId: string): Promise<void> {
    await this.parts.botLevels.capChat(sessionId)
    const live = this.core.live.get(sessionId)
    if (live) await this.parts.outsideTurns.lower(live)
  }

  /** Lowers a Bot's work session before its work goes on; false when its agent cannot be. */
  lowerBotWork(sessionId: string, level: BotGrantLevel): Promise<boolean> {
    return this.parts.botLevels.lowerWork(sessionId, level)
  }

  /** 将 Bot 权限级别映射为通用工作流权限档位，供具备原生模式分级的 Agent 使用。 */
  workflowPermissionOfBotLevel(level: BotGrantLevel): WorkflowPermissionMode {
    return workflowPermissionOfGrantLevel(level)
  }

  /** 计算 Bot 对话在指定权限级别下应使用的 Kettu 作用域把关与 Agent 原生权限模式。 */
  botChatLevelPlan(
    agentId: AgentId,
    level: BotGrantLevel,
  ): { scope: PermissionScope | null; mode: string | null } {
    const harness = harnessOf(agentId)
    const scope = level !== 'full' && BOT_GATED_HARNESSES.has(harness) ? scopeOfLevel(level) : null
    // 非 Kettu 细粒度把关但支持原生模式分级的 Agent（如 Antigravity、DeepSeek）直接映射到对应原生模式，
    // 避免在 write/commands 级别下被锁回 default 询问模式。
    const mode =
      level === 'full' || (!BOT_GATED_HARNESSES.has(harness) && isRanked(harness))
        ? (resolveWorkflowStepPermission({
            policy: { source: 'explicit', level: this.workflowPermissionOfBotLevel(level) },
            targetAgentId: agentId,
            allowFullAccess: this.parts.startOptions.allowsAgentFullAccess(agentId),
          }).mode?.value ?? null)
        : askingModeForScope(agentId, scopeLevelOf(level))
    return { scope, mode }
  }

  /**
   * A Bot chat taken over by another agent runs at the chat's level from the new agent's first
   * turn: its scope gate now, and its mode as the takeover's start value. When the user already
   * chose a native permission mode with no channel ceiling, switching agents keeps their chosen,
   * remembered, startMode, or same-harness mode and only falls back to the Bot chat's level when
   * none of those specify a mode.
   */
  applyBotChatLevelToTakeover(live: Live): void {
    const { record } = live
    const botId = record.origin === 'bot_main' ? record.bot?.botId : undefined
    if (!botId || !record.carry) return
    const ceiling =
      record.bot?.sourceKind === 'channel'
        ? (this.deps.botChatCeiling?.(botId, live.id) ?? 'read')
        : 'full'
    const freeNativeMode = Boolean(record.botModeChosen && ceiling === 'full')
    if (
      freeNativeMode &&
      this.parts.connection.takeoverTargetMode(record.agentId, record.carry) !== undefined
    ) {
      return
    }
    const level = this.deps.botChatLevel?.(botId, live.id) ?? null
    if (level === null) return
    const { scope, mode } = this.botChatLevelPlan(record.agentId, level)
    if (!freeNativeMode) {
      live.routineScope = scope
      live.startedMode = null
    }
    if (mode === null) return
    if (freeNativeMode) {
      const fallbackValues = { ...record.carry.fallbackValues }
      const canonicalModeId = modeOptionId(record.agentId) ?? 'mode'
      fallbackValues[canonicalModeId] = mode
      record.carry = { ...record.carry, fallbackValues }
    } else {
      const values = { ...record.carry.values }
      for (const id of this.parts.startOptions.modeOptionIdsOf(record.agentId)) values[id] = mode
      record.carry = { ...record.carry, values }
    }
    const config = live.thread.session.config.map((option) =>
      option.category === 'mode' && option.type === 'select' && isValueOf(option, mode)
        ? { ...option, value: mode }
        : option,
    )
    this.core.update(live, { config })
    if (live.saved) this.core.save(live)
  }

  /** Returns whether a live session already holds conversation content. */
  private liveHasContent(live: Live): boolean {
    if (live.thread.session.queue.length > 0 || live.pendingInterSession.length > 0) return true
    return live.thread.order.some((id) => isConversationEntry(live.thread.byId[id]))
  }

  /** Returns whether a `bot_main` record has real conversation content (live or persisted). */
  isNonEmptyBotMain(record: SessionRecord): boolean {
    if (record.origin !== 'bot_main') return false
    if (record.hasMessages) return true
    const live = this.core.live.get(record.id)
    if (live) {
      if (this.liveHasContent(live)) {
        record.hasMessages = true
        return true
      }
      return false
    }
    // Fallback for persisted records created before `hasMessages` was recorded.
    return (
      record.lastTurn !== undefined ||
      record.cache !== undefined ||
      (record.queue?.length ?? 0) > 0 ||
      (record.pendingInterSession?.length ?? 0) > 0 ||
      record.customTitle !== undefined ||
      record.titleSource === 'agent'
    )
  }

  /** Returns whether a local `bot_main` session (by ID) has real conversation content. */
  isBotMainNonEmpty(sessionId: string): boolean {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return record ? this.isNonEmptyBotMain(record) : false
  }

  /** Returns all local `bot_work` and `bot_main` records owned by the given Bot. */
  botRecords(botId: string): SessionRecord[] {
    const seen = new Set<string>()
    const out: SessionRecord[] = []
    for (const record of [
      ...this.core.records.values(),
      ...[...this.core.live.values()].filter((l) => !l.prepared).map((l) => l.record),
    ]) {
      if (seen.has(record.id)) continue
      if (
        record.bot?.botId === botId &&
        (record.origin === 'bot_work' || record.origin === 'bot_main')
      ) {
        seen.add(record.id)
        out.push(record)
      }
    }
    return out
  }

  /**
   * Detaches a `bot_main` session into a standalone project-less (`scratch`) user session so it
   * never references a deleted Bot's internal workspace or registers that folder as a project.
   */
  async detachBotMainRecordToScratch(
    record: SessionRecord,
    options: { unarchive?: boolean } = {},
  ): Promise<void> {
    await this.parts.removal.settled(record.id)
    if (this.core.live.has(record.id)) {
      await this.parts.removal.closeAll([record], true)
    }
    if (!this.parts.worktrees.isScratchRecord(record)) {
      // Detached Bot main sessions always stay in an isolated scratch-* subfolder.
      record.projectPath = await this.deps.scratch.create({ isolated: true })
    }
    record.scratch = true
    delete record.projectOwner
    delete record.pinScope
    record.origin = 'user'
    delete record.bot
    if (options.unarchive) {
      delete record.archivedAt
      this.core.syncRecordWaitingDecision(record)
      this.core.syncSessionBusy(record.id)
      this.parts.removal.takeBackSubSessions(record)
    }
    this.core.saveRecord(record.id)
    if (options.unarchive) this.parts.summaries.emitRestoredDescendants(record.id)
  }

  /**
   * 同步本机 Bot 修改名称或 handle 后所有关联会话中持久化的 `botName` / `botHandle` 快照，
   * 并批量落盘与广播 `session.summary`，确保灵动岛、移动/远端客户端与历史列表立即展示最新名称；
   * 仅更新归属本机（`homeHostId == null`）的会话，避免误改远端主机 Bot 派发到本机的工作会话。
   */
  syncBotIdentity(botId: string, identity: { botName: string; botHandle: string }): number {
    const seen = new Set<string>()
    const dirtyIds: string[] = []
    let updated = 0
    for (const record of [
      ...this.core.records.values(),
      ...[...this.core.live.values()].filter((l) => !l.prepared).map((l) => l.record),
    ]) {
      if (seen.has(record.id)) continue
      seen.add(record.id)
      const bot = record.bot
      if (!bot || bot.botId !== botId || bot.homeHostId != null) continue
      if (bot.botName === identity.botName && bot.botHandle === identity.botHandle) continue
      const nextBot: BotSessionRef = {
        ...bot,
        botName: identity.botName,
        botHandle: identity.botHandle,
      }
      record.bot = nextBot
      const live = this.core.live.get(record.id)
      if (live) {
        live.record.bot = nextBot
        this.core.update(live, { bot: nextBot })
      }
      if (this.core.records.has(record.id)) dirtyIds.push(record.id)
      this.core.touch(record.id)
      updated++
    }
    if (dirtyIds.length > 0) this.core.saveIndex(dirtyIds)
    return updated
  }

  /**
   * After a Bot moved to another home computer: its chats stay here, archived and read-only, while
   * `bot_work` sessions remain owned by the Bot with their `homeHostId` pointed at the new home.
   */
  async rebindBotSessionsHome(
    botId: string,
    hostId: string,
    leaving: LeavingBotChats,
  ): Promise<string[]> {
    await this.parts.prepared.dropPreparedForBot(botId)
    this.parts.movedChats.sendWorkAway(botId, hostId)
    return this.parts.movedChats.keep(botId, leaving)
  }

  /** Permanently deletes all local `bot_work` and `bot_main` sessions owned by a Bot. */
  async deleteBotSessions(botId: string): Promise<string[]> {
    await this.parts.prepared.dropPreparedForBot(botId)
    const deleted: string[] = []
    for (const record of this.botRecords(botId)) {
      if (record.movedChat) continue
      try {
        await this.parts.removal.delete(record.id)
        deleted.push(record.id)
      } catch {
        // Ignore sessions already gone during concurrent cleanup.
      }
    }
    return deleted
  }

  /**
   * Lets go of a deleted Bot's local sessions: its chats are removed, its work sessions in projects
   * become the user's own with their worktrees, and work in the Bot's own folder, which goes with
   * the Bot, is removed. Returns the removed ids.
   */
  async releaseBotSessions(botId: string, spaceDir: string): Promise<string[]> {
    await this.parts.prepared.dropPreparedForBot(botId)
    const deleted: string[] = []
    const platform = this.deps.platform
    for (const record of this.botRecords(botId)) {
      if (record.movedChat) continue
      const inSpace =
        samePath(record.projectPath, spaceDir, platform) ||
        isInside(record.projectPath, spaceDir, platform)
      if (record.origin === 'bot_work' && !inSpace) {
        this.detachSession(record.id)
        continue
      }
      try {
        await this.parts.removal.delete(record.id)
        deleted.push(record.id)
      } catch {
        // Ignore sessions already gone during concurrent cleanup.
      }
    }
    return deleted
  }

  /** A Bot's chats, oldest first, as turns, for an export of the Bot. */
  async botChatTurns(
    botId: string,
  ): Promise<{ title: string; createdAt: number; turns: RenderedTurn[] }[]> {
    const chats = this.botRecords(botId)
      .filter((record) => record.origin === 'bot_main' && this.isNonEmptyBotMain(record))
      .sort((a, b) => a.createdAt - b.createdAt)
    const out: { title: string; createdAt: number; turns: RenderedTurn[] }[] = []
    for (const record of chats) {
      const turns = await this.parts.pages.historyTurns(record.id, true).catch(() => null)
      if (!turns || turns.length === 0) continue
      out.push({
        title: record.customTitle ?? record.title ?? '',
        createdAt: record.createdAt,
        turns,
      })
    }
    return out
  }

  /** Permanently deletes a single local `bot_work` session when its owning Bot is deleted. */
  async deleteBotWorkSession(sessionId: string): Promise<void> {
    if (!this.core.has(sessionId)) return
    const record = this.core.recordOf(sessionId)
    if (record.origin !== 'bot_work') {
      throw invalidParams(t('session.botWork.notBotWork'))
    }
    await this.parts.removal.delete(sessionId)
  }

  /** True when `sessionId` is a Bot-owned work session (`origin: 'bot_work'`). */
  isBotWork(sessionId: string): boolean {
    return (
      (this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId))?.origin ===
      'bot_work'
    )
  }

  /** Whether a local session (or its active turns, subagents, or background work) is currently running. */
  isWorkSessionActive(sessionId: string): boolean {
    const own = this.core.live.get(sessionId)
    if (own?.opening != null) return true
    return this.parts.activity.familyBusy(sessionId, true)
  }

  /**
   * Validates whether a user may permanently delete `sessionId`:
   * regular sessions and Bot main chats keep existing rules; Bot work sessions (`bot_work`) are
   * deletable only once finished and archived, while running, approval-pending, or unarchived
   * Bot work sessions stay protected.
   */
  assertUserDeletable(sessionId: string): void {
    const record = this.core.records.get(sessionId)
    if (!record) return
    if (record.origin !== 'bot_work') return
    if (
      this.isWorkSessionActive(sessionId) ||
      this.deps.botWorkHasActiveRequest?.(sessionId) ||
      this.deps.botWorkHasUnfinishedRequest?.(sessionId)
    ) {
      throw new HostError('restricted', t('session.botWork.deleteRunning'))
    }
    if (!this.core.isArchived(record)) {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
  }

  /** Resolves the effective visibility of a local `bot_work` session (`bot_private` or `project`). */
  botWorkVisibilityOf(record: Pick<SessionSummary, 'origin' | 'bot'>): BotWorkVisibility {
    if (record.bot?.visibility === 'project' || record.bot?.visibility === 'bot_private') {
      return record.bot.visibility
    }
    const botId = record.bot?.botId
    return (botId ? this.deps.botDefaultWorkVisibility?.(botId) : undefined) ?? 'bot_private'
  }

  /** Whether a local `bot_work` session is read-only to the user (`bot_private`); `project` visibility allows collaboration. */
  isBotWorkReadOnly(sessionId: string): boolean {
    const record = this.core.records.get(sessionId) ?? this.core.live.get(sessionId)?.record
    if (!record || record.origin !== 'bot_work') return false
    return this.botWorkVisibilityOf(record) !== 'project'
  }

  /**
   * Toggles a `bot_work` session's visibility (`bot_private` ↔ `project`) in place without
   * interrupting any running turn, moving directories/worktrees, or copying context.
   */
  setBotWorkVisibility(sessionId: string, visibility: BotWorkVisibility): void {
    this.parts.prompts.assertRegistered(sessionId)
    const record = this.core.recordOf(sessionId)
    if (record.origin !== 'bot_work' || !record.bot) {
      throw new HostError('restricted', 'Only Bot work sessions support changing visibility.')
    }
    if (!record.projectPath || this.parts.worktrees.isScratchRecord(record)) {
      throw new HostError(
        'restricted',
        'Only project-scoped Bot work sessions can be shown in a project.',
      )
    }
    if (visibility === 'project') {
      const registered =
        this.deps.projects.find(record.projectPath) ??
        (record.projectOwner !== undefined
          ? this.deps.projects.findPrimary(record.projectOwner)
          : undefined)
      if (!registered) {
        throw new HostError(
          'restricted',
          'Only Bot work sessions in a registered project can be moved to the project list.',
        )
      }
    }
    if (record.bot.visibility === visibility) return
    const nextBot: BotSessionRef = { ...record.bot, visibility }
    record.bot = nextBot
    const live = this.core.live.get(record.id)
    if (live) {
      if (live.record !== record) {
        live.record.bot = { ...nextBot }
      }
      this.core.update(live, { bot: { ...nextBot } })
      this.core.touch(live.id)
      if (live.saved) this.core.persist(live)
    } else {
      this.core.touch(record.id)
    }
    this.core.saveIndex(record.id)
    this.deps.onBotWorkVisibilityChanged?.(record.id, visibility)
  }

  /** 拒绝用户对 `bot_private` 态的 Bot 所属工作会话执行写操作；`project` 态允许用户直接协作。 */
  assertUserWritable(sessionId: string): void {
    if (this.isBotWorkReadOnly(sessionId)) {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
  }

  /**
   * 仅允许用户在 `bot_private` 的 `bot_work` 工作会话非运行态且末轮明确处于失败/可重试态时原地点击重试；
   * `project` 态工作会话已开放用户协作，直接放行。
   */
  async assertUserRetryableBotWork(sessionId: string): Promise<void> {
    this.parts.prompts.assertRegistered(sessionId)
    const record = this.core.recordOf(sessionId)
    if (record.origin !== 'bot_work') return
    if (!this.isBotWorkReadOnly(sessionId)) return
    if (this.core.isArchived(record)) {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
    const live = this.core.live.get(sessionId)
    if (live) {
      const { status } = live.thread.session
      if (
        live.opening !== null ||
        live.turn !== null ||
        status === 'running' ||
        status === 'starting' ||
        status === 'awaiting_permission'
      ) {
        throw new HostError('restricted', t('session.botWork.readOnly'))
      }
      const retryable =
        status === 'failed' ||
        status === 'auth_required' ||
        (canSend(status) &&
          (retryableTurn(live.thread) !== null || trailingRetryableNotice(live.thread) !== null))
      if (!retryable) {
        throw new HostError('restricted', t('session.botWork.readOnly'))
      }
      return
    }
    const stored = await this.parts.checkpoints.readThread(record)
    if (stored) {
      const thread = threadFromSnapshot({
        session: this.parts.attach.closedView(record),
        entries: stored.entries.map((item) => item.entry),
        seq: 0,
      })
      if (retryableTurn(thread) !== null || trailingRetryableNotice(thread) !== null) {
        return
      }
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
    if (record.lastTurn?.reason !== 'failed' && record.lastTurn?.reason !== 'limit') {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
  }

  /**
   * 校验用户是否可从侧边栏或顶栏独立归档该会话：
   * 普通顶层会话与普通子会话照常放行；禁止直接归档子智能体（`subagent`）、Bot 主对话（`bot_main`）
   * 与工作流任务步骤（`task`）；Bot 工作会话（`bot_work`）仅允许顶层且处于非运行态时归档，
   * 避免误杀仍在执行或等待审批中的 Bot 任务。
   */
  assertUserArchivable(sessionId: string): void {
    const record = this.core.records.get(sessionId)
    if (!record) return
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.archivedWithParent'))
    }
    if (record.origin === 'bot_main' || record.origin === 'task') {
      throw new HostError('restricted', t('session.cannotArchive'))
    }
    if (record.origin !== 'bot_work') return
    if (record.parentId !== null) {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
    if (this.isWorkSessionActive(sessionId) || this.deps.botWorkHasActiveRequest?.(sessionId)) {
      throw new HostError('restricted', t('session.botWork.archiveRunning'))
    }
  }

  /** Detaches a single Bot work session and promotes it to a regular user project session. */
  detachSession(sessionId: string): boolean {
    const record = this.core.records.get(sessionId)
    if (!record || record.origin !== 'bot_work') return false
    const wasSearchExcluded = this.parts.threadPages.isSearchIndexExcluded(record)
    this.keepStart(record, sessionId)
    record.origin = 'user'
    delete record.bot
    delete record.botDelivery
    delete record.botResumedAt
    delete record.startedBy
    delete record.remoteStartedBy
    this.core.indexRecordLinks(record)
    const live = this.core.live.get(record.id)
    if (live) {
      if (live.record !== record) {
        if (record.startedOutside) live.record.startedOutside = true
        live.record.origin = 'user'
        delete live.record.bot
        delete live.record.botDelivery
        delete live.record.botResumedAt
        delete live.record.startedBy
        delete live.record.remoteStartedBy
      }
      live.routineScope = null
      live.routineMode = null
      this.core.update(live, { origin: 'user', bot: null })
      this.core.touch(live.id)
      this.deps.mcp?.toolsChanged?.(live.id)
    } else {
      this.core.touch(record.id)
    }
    this.core.saveIndex(record.id)
    if (wasSearchExcluded) {
      const reIncludedIds = [record, ...this.core.descendants(record.id)]
        .filter((item) => !this.parts.threadPages.isSearchIndexExcluded(item))
        .map((item) => item.id)
      if (reIncludedIds.length > 0) {
        this.deps.threads?.includeSearchSessions?.(reIncludedIds)?.catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not re-include detached session in search index: ${(error as Error).message}`,
          )
        })
      }
    }
    return true
  }

  /**
   * Keeps who set off the session's turn; `joins` when the prompts reach a turn already running,
   * which then never counts as more trusted than it was.
   */
  noteTurnOrigin(live: Live, prompts: readonly TurnPrompt[], options?: { joins?: boolean }): void {
    const { record } = live
    for (const { from } of prompts) if (from) this.keepOutsideScope(live, from)
    const added = prompts
      .map((prompt) => originOfPrompt(record, prompt, (from) => this.isFromOutside(from)))
      .reduce(joinedOrigin)
    const joins = options?.joins === true
    const own = keepTurnPrompts(record, prompts, added, { now: this.core.now(), joins })
    if (own) this.deps.task?.current?.userJoined?.(live.id)
    this.parts.ownerTurns.note(live, prompts, joins)
  }

  /**
   * A webhook's later call may find its session let go since the last one. The session then answers
   * within the level it was opened at again, and never above the one the call came with.
   */
  private keepOutsideScope(live: Live, from: FromSession): void {
    const { record } = live
    if (!record.botOutsideOnly || !record.botWorkPermission || !from.bot?.level) return
    if (live.routineScope !== null || !BOT_GATED_HARNESSES.has(harnessOf(record.agentId))) return
    const level = minGrantLevel(record.botWorkPermission.level, from.bot.level)
    if (level !== 'full') live.routineScope = scopeOfLevel(level)
  }

  /**
   * Turns down a message from outside whose level the session's agent cannot be held to, since it
   * has no mode that asks first: `fresh`, straight from its sender, by saying so; one that waited
   * in the queue is noted as dropped.
   */
  refuseUnheld(live: Live, item: LevelPrompt, fresh = false): boolean {
    // Whoever else sent one that waited is told by its turn, which then fails.
    const told = fresh
      ? item.channel !== undefined || item.from?.outside === true
      : item.from?.webhookCall !== undefined
    if (!told || !this.parts.outsideTurns.refuses(live, item)) return false
    if (fresh) {
      throw new HostError(
        'conflict',
        'The session was changed since it opened, and its agent has no mode narrow enough.',
        { reason: 'no_mode' },
      )
    }
    this.deps.diagnostics.log(
      'warn',
      `Dropped a webhook's call to session ${live.id}: its agent has no mode narrow enough.`,
    )
    this.noteDroppedCall(live, item)
    return true
  }

  /** Keeps which webhook call will not run, for the Bot to say so in its list of calls. */
  noteDroppedCall(live: Live, item: LevelPrompt): void {
    const call = item.from?.webhookCall
    if (!call || live.record.bot?.sourceKind !== 'webhook') return
    const { botDroppedCalls: before = [] } = live.record
    live.record.botDroppedCalls = [...before, call].slice(-DROPPED_CALLS_KEPT)
    this.core.persist(live)
    this.core.touch(live.id)
  }

  /** The owner made a webhook's session go further, so no call from outside may use it again. */
  noteOwnerWidened(live: Live): void {
    if (!live.record.botOutsideOnly) return
    delete live.record.botOutsideOnly
    if (live.saved) this.core.save(live)
    this.core.touch(live.id)
  }

  /**
   * The level a message from outside runs at in the session now; `own` in a turn of the owner's in
   * a chat other people write in, and null where nothing tells.
   */
  turnLevel(sessionId: string): BotGrantLevel | 'own' | null {
    const live = this.core.live.get(sessionId)
    if (!live) return this.pluginHold(sessionId)?.level ?? null
    return (
      this.parts.outsideTurns.levelOf(live) ??
      (live.record.turnLevel === 'own' ? live.record.turnLevel : null)
    )
  }

  /**
   * The role of whoever the turn that runs at `turnLevel` answers, also where the thread no longer
   * tells: after a restart, or once Kettu carried it on.
   */
  turnRole(sessionId: string): string | undefined {
    return this.core.live.get(sessionId)?.outsideTurn?.sender.role
  }

  /** Who set off the session's last turn; a subagent's work belongs to its session's turn. */
  turnOrigin(sessionId: string): TurnOrigin {
    let record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    while (record?.origin === 'subagent' && record.parentId) {
      const parent =
        this.core.live.get(record.parentId)?.record ?? this.core.records.get(record.parentId)
      if (!parent) break
      record = parent
    }
    if (record) return turnOriginOf(record)
    return this.pluginHold(sessionId)?.outside ? 'outside' : 'unattended'
  }

  /** Whether a message's sender was itself acting on someone else's text. */
  isFromOutside(from: FromSession): boolean {
    return from.outside === true || this.turnOrigin(from.sessionId) === 'outside'
  }

  /** `from` with that mark kept, since the sender may be in another turn when it is delivered. */
  withOrigin(from: FromSession): FromSession {
    const marked: FromSession =
      from.outside !== true && this.isFromOutside(from) ? { ...from, outside: true } : from
    // What its own turn may do goes with what it hands on; a report is no request.
    if (marked.ended || marked.access) return marked
    const sender = this.core.live.get(marked.sessionId)
    const record = sender?.record ?? this.core.records.get(marked.sessionId)
    const level =
      (sender && this.parts.outsideTurns.levelOf(sender)) ??
      (marked.outside && record ? levelLeft(record) : this.pluginHold(marked.sessionId)?.level)
    if (!level) return marked
    const { bot } = marked
    return {
      ...marked,
      access: level === 'full' ? 'act' : 'ask',
      ...(bot ? { bot: { ...bot, level: minGrantLevel(level, bot.level) } } : {}),
    }
  }

  /** Whether a session originated from an external/unattended Bot trigger (requires memory confirmation). */
  isExternalBotSession(sessionId: string): boolean {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return isExternalBotSource(record?.bot?.sourceKind)
  }

  /**
   * Whether the session came through a channel, itself or through the sessions that started it.
   * `deps.sessionStart` adds what the Bots and the workflow tasks know. One another computer started
   * counts too, since only that computer knows where it began.
   */
  cameThroughChannel(sessionId: string): boolean {
    if (this.parts.toolSessions.isChannelTurn(sessionId)) return true
    return cameThroughChannel(sessionId, (id) => {
      const record = this.core.live.get(id)?.record ?? this.core.records.get(id)
      if (!record) return null
      const start: SessionStart = this.deps.sessionStart?.(id) ?? { channel: false, from: [] }
      return {
        channel:
          start.channel ||
          holdsOutsideText(record) ||
          record.startedOutside === true ||
          record.remoteStartedBy !== undefined ||
          record.bot?.homeHostId != null,
        from: [record.parentId, record.startedBy, ...start.from].filter((from) => from != null),
      }
    })
  }

  /** What a Routine keeps of the session's turn; null for one that is the owner's own. */
  routineHold(sessionId: string): RoutineHold | null {
    const without = holdWithoutSession(sessionId, (id) => this.askerHold(id))
    if (without) return without
    return routineHoldOfTurn({
      came: this.cameThroughChannel(sessionId),
      origin: this.turnOrigin(sessionId),
      turnLevel: this.turnLevel(sessionId),
      record: this.core.recordOf(sessionId),
      rank: () => this.parts.toolSessions.starterRank(sessionId),
    })
  }

  /** What holds a plugin back while it works for a session, by its id as a caller or a starter. */
  pluginHold(id: string): RoutineHold | null {
    return pluginHold(id, (sessionId) => this.askerHold(sessionId))
  }

  /** How far a session that called a plugin's tool may go now; null for one that is gone. */
  private askerHold(sessionId: string): RoutineHold | null {
    return this.core.has(sessionId) ? this.routineHold(sessionId) : null
  }

  /** Marks a record made from `sourceId`, or let go by its Bot, when that came through a channel. */
  keepStart(record: SessionRecord, sourceId: string): void {
    if (this.cameThroughChannel(sourceId)) record.startedOutside = true
  }

  /** Returns the owning Bot ID for either a Bot main session or a Bot work session. */
  botIdOfSession(sessionId: string): string | null {
    return (
      (this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId))?.bot?.botId ??
      null
    )
  }

  /** The Bot a session belongs to, with its role and where its work came from. */
  botRefOf(sessionId: string): BotSessionRef | null {
    return (this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId))?.bot ?? null
  }

  /** The Bot chat a session was opened for, known before the chat names the session. */
  botChatIdOf(sessionId: string): string | null {
    return this.core.live.get(sessionId)?.botChatId ?? null
  }

  /** The folder a session works in: its worktree's, else its project's; null once it is gone. */
  folderOf(sessionId: string): string | null {
    const info = this.parts.toolSessions.sessionInfo(sessionId)
    if (!info || info.worktreeGone) return null
    return info.worktreePath ?? info.projectPath
  }

  /**
   * Whether `sessionId` is currently running a turn started by the user's own message in a
   * user session (top-level, sub-session, or derived) or a personal Bot main chat (never a
   * work session, routine, subagent, task, report, Kettu internal prompt, channel message,
   * or agent-dispatched/inter-session turn).
   */
  isUserMessageTurn(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (!live || !live.userTurn || live.channelTurn) return false
    const { origin } = live.record
    // A group's chat holds someone else's text, however its turn started.
    if (origin === 'bot_main') return live.record.bot?.sourceKind !== 'channel'
    return origin === 'user'
  }

  /**
   * Whether `sessionId` is currently running a turn initiated directly by a human user prompt in a
   * regular user session (`origin === 'user'`, including top-level, manual child, and derived user
   * sessions; never `bot_main`, `bot_work`, `routine`, `task`, `subagent`, external channel,
   * inter-session, report, Kettu internal, or idle/ended turns).
   */
  isDirectUserSessionTurn(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (!live || !live.turn || live.turn.ended || live.turn.interSession) return false
    if (!live.userTurn || live.channelTurn) return false
    return live.record.origin === 'user'
  }

  /**
   * Whether `sessionId` is a child sub-session (`parentId`) or an agent-derived session
   * (`startedBy` / `remoteStartedBy`).
   */
  isSubOrDerivedSession(sessionId: string): boolean {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record) return false
    return record.parentId != null || record.startedBy != null || record.remoteStartedBy != null
  }

  /**
   * Whether the session is the user's own, whose agent, model and level the next one starts with:
   * never a Bot's, a routine's or a workflow's, nor a sub-session.
   */
  isOwnSession(sessionId: string): boolean {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return record !== undefined && this.isOwnRecord(record)
  }

  isOwnRecord(record: SessionRecord): boolean {
    return (
      record.origin === 'user' &&
      record.parentId == null &&
      record.startedBy == null &&
      record.remoteStartedBy == null
    )
  }

  /**
   * Whether `sessionId` is a personal owner-direct `bot_main` chat (never `bot_work`, external
   * channel groups/DMs, webhooks, routines, Kettu internal turns, or inter-session turns).
   */
  isOwnerDirectBotMain(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record || record.origin !== 'bot_main') return false
    if (
      isExternalBotSource(record.bot?.sourceKind) ||
      this.parts.toolSessions.isChannelTurn(sessionId)
    )
      return false
    if (live?.turn && !live.userTurn) return false
    return true
  }

  /**
   * Whether `sessionId` is currently running a turn started by the user's own direct message in a
   * personal Bot conversation (`bot_main`) — never `bot_work`, routines, webhooks, external
   * channels (groups or DMs), Kettu internal turns, or inter-session/`from` turns.
   */
  isUserBotMainTurn(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (!live || !live.userTurn || live.channelTurn) return false
    if (live.record.origin !== 'bot_main') return false
    if (live.record.bot?.sourceKind === 'channel') return false
    return true
  }

  /** Plain-text excerpt of the current turn's user message, used for Bot creation provenance. */
  currentTurnPromptSnippet(sessionId: string): string | null {
    const content = this.core.live.get(sessionId)?.turn?.content
    if (!content || content.length === 0) return null
    const text = content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    return text.length > 0 ? cutText(text, 240) : null
  }

  /** Display title of a session if recorded, or null. */
  sessionTitle(sessionId: string): string | null {
    const record = this.core.records.get(sessionId)
    const title = record && this.core.effectiveRecordTitle(record)?.trim()
    return title || this.pluginName(sessionId)
  }

  /** The title of the plugin that acts where a session usually does; null for anything else. */
  pluginName(id: string): string | null {
    const pluginId = pluginOfCaller(id) ?? pluginOfStarter(id)
    return pluginId === null ? null : (this.deps.plugins?.title(pluginId) ?? 'A plugin')
  }

  /** Counts local work sessions currently owned by the given Bot. */
  countBotWorkSessions(botId: string): number {
    let count = 0
    for (const record of this.botRecords(botId)) {
      if (record.origin === 'bot_work') count++
    }
    return count
  }

  /** Counts local non-empty main conversations (current and archived) owned by the given Bot. */
  countBotMainSessions(botId: string): number {
    let count = 0
    for (const record of this.botRecords(botId)) {
      if (record.origin === 'bot_main' && this.isNonEmptyBotMain(record)) count++
    }
    return count
  }

  /** Counts all local historical sessions (work + non-empty main) owned by the given Bot. */
  countBotSessions(botId: string): number {
    return this.countBotWorkSessions(botId) + this.countBotMainSessions(botId)
  }

  /** Whether any Bot work session on this host is working now. */
  hasWorkingBotWork(): boolean {
    for (const live of this.core.live.values()) {
      if (live.record.origin !== 'bot_work') continue
      if (isWorkingSessionStatus(live.thread.session.status)) return true
    }
    return false
  }

  /** Whether the user marked a session unread and has not opened it since. */
  isMarkedUnread(sessionId: string): boolean {
    const record = this.core.records.get(sessionId)
    return record !== undefined && this.parts.summaries.markedUnread(record)
  }

  /** Returns whether a local session currently has an active turn running. */
  isSessionWorking(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (!live) return false
    return isWorkingSessionStatus(live.thread.session.status)
  }

  /**
   * Counts listed live sessions currently working on this host using the same definition as
   * remote `BotHostTarget.load.workingSessions` (excluding prepared, routine, and task sessions).
   */
  countWorkingSessions(): number {
    let count = 0
    for (const live of this.core.live.values()) {
      if (live.prepared) continue
      if (live.record.origin === 'routine' || live.record.origin === 'task') continue
      if (isWorkingSessionStatus(live.thread.session.status)) count++
    }
    return count
  }

  /** Whether `record` is a personal interactive Bot chat (excluding external channels/webhooks/routines). */
  isPersonalBotMain(record: SessionRecord): boolean {
    return record.origin === 'bot_main' && !isExternalBotSource(record.bot?.sourceKind)
  }

  /** The agent that had the session before any takeover. */
  firstAgentOf(record: SessionRecord): AgentId {
    return record.earlier?.[0]?.agentId ?? record.agentId
  }
}
