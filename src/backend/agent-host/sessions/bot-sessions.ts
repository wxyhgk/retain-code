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
} from '@shared/bot-grants'
import {
  BOT_GATED_HARNESSES,
  isWorkingSessionStatus,
  type Bot,
  type BotGrantLevel,
  type BotSessionRef,
  type BotWorkVisibility,
} from '@shared/bots'
import {
  botModeAllowedByCeiling,
  isReadOnlyModeValue,
  modeOptionIdFor,
  resolveWorkflowStepPermission,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import type { PermissionScope } from '@shared/routines'
import {
  harnessOf,
  retryableTurn,
  threadEntries,
  threadFromSnapshot,
  trailingRetryableNotice,
  type AgentId,
  type UserContent,
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { isInside, samePath } from '../../../common/node/paths'
import { isValueOf, startModeIn } from '../agent-config/agent-options'
import { chatTurnOrigin, type ChatTurnOrigin } from '../bots/channel-chats'
import { latestTurnReply, type RenderedTurn } from '../turns/carried-context'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { askingModeForScope } from '../routines/scope'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import { FULL_ACCESS_RANK, isRanked, normalizeModeAlias, startedMode } from '../turns/started-mode'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { joinNeeds, modeOptionId, sessionRole } from './option-values'
import { canSend, isExternalBotSource } from './records'
import { isConversationEntry } from './thread-entries'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import type { FromSession } from '@shared/thread'
import { hasActiveWorktree } from './records'
import { mergeStartValues } from '../agent-config/agent-options'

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
      | 'projects'
      | 'scratch'
      | 'settings'
      | 'worktrees'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'attach'
      | 'botCopies'
      | 'checkpoints'
      | 'config'
      | 'create'
      | 'pages'
      | 'projects'
      | 'prompts'
      | 'providers'
      | 'release'
      | 'removal'
      | 'startOptions'
      | 'summaries'
      | 'worktrees'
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

  /** Creates one of a Bot's chats, bound to its workspace directory. */
  async createBotMainSession(params: {
    bot: Bot
    workspaceDir: string
    workspaceScoped: boolean
    title: string
    level?: BotGrantLevel
    /** 是否允许个人对话继承目标智能体的全局默认权限模式（`settings.startModes[agentId]`）。 */
    inheritAgentMode?: boolean
    /** 个人对话首条消息显式选定的原生权限模式。 */
    mode?: string | null
    outside?: true
    /** 是否允许在首轮结束后按全局设置自动生成/同步短标题（仅未归档、非外部渠道、未手动重命名的个人对话开启）。 */
    autoTitle?: boolean
    /** Keeps the new session held across setup and persistence until the caller submits its opening message. */
    holdOpening?: true
  }): Promise<{ sessionId: string }> {
    const { agents } = this.deps
    if (!agents.has(params.bot.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: params.bot.agentId }))
    }
    agents.assertEnabled(params.bot.agentId)
    await mkdir(params.workspaceDir, { recursive: true })
    const now = this.core.now()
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
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.bot.agentId,
      acpSessionId: '',
      projectPath: params.workspaceDir,
      title: params.title,
      ...(autoTitle ? {} : { titleSource: 'written' as const }),
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'bot_main',
      ...(initialNativeMode ? { botModeChosen: true as const } : {}),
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
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const live = this.parts.attach.makeLive(record, false, 'starting')
    if (params.holdOpening) live.promptSubmitHolds += 1
    live.unread = false
    live.used = true
    if (initialNativeMode) {
      // 个人 Bot 对话直接以原生权限模式启动（不强锁 routineScope/routineMode），保留用户自由切换能力。
      live.routineScope = null
      live.routineMode = null
    } else {
      // 群聊或使用默认作用域把关的对话，仍按 Bot 级别启动。
      this.parts.startOptions.configureBotLevel(
        live,
        params.bot.agentId,
        params.level ?? BOT_WORKSPACE_LEVEL,
        null,
      )
    }
    this.core.touch(live.id)
    try {
      const rawRemembered = this.deps.options?.rememberedOf(params.bot.agentId) ?? {}
      const remembered = record.provider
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
      if (built.explicitCategories.size > 0) live.explicitStartCategories = built.explicitCategories
      const skipRemember = new Set(built.explicitKeys)
      if (record.provider) {
        for (const modelId of this.parts.providers.modelOptionIdsOf(params.bot.agentId)) {
          skipRemember.add(modelId)
        }
      }
      if (skipRemember.size > 0) live.skipRememberKeys = skipRemember
      live.startValues = this.parts.startOptions.scopedStartValues(params.bot.agentId, built.values)
      if (initialNativeMode) {
        const modeId =
          modeOptionId(params.bot.agentId) ??
          modeOptionIdFor(params.bot.agentId) ??
          this.deps.options?.get(params.bot.agentId)?.config.find((o) => o.category === 'mode')
            ?.id ??
          SYNTHETIC_MODE_ID
        live.startValues[modeId] = initialNativeMode
        live.explicitStartCategories = new Set([...(live.explicitStartCategories ?? []), 'mode'])
        if (!explicitMode) {
          live.skipRememberKeys = new Set([...(live.skipRememberKeys ?? []), modeId])
        }
      }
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
    /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
    repositories?: string[]
    /** Set false for Bot-only extra folders so they are never added to the sidebar project list. */
    registerProject?: boolean
    bot: BotSessionRef
    /** Authoritative origin attribution for the work session's opening prompt. */
    from?: FromSession
  }): Promise<{ sessionId: string; branch: string | null; worktree: boolean }> {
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
    const level: BotGrantLevel = isReadOnlyModeValue(params.mode) ? 'read' : params.level
    let worktree: WorktreeRecord | undefined
    let newWorktree = false
    if (botWorktreeForLevel(level, { extraFolder: params.registerProject === false })) {
      worktree = await this.parts.worktrees.createBotWorktree(
        projectPath,
        params.title,
        params.repositories,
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
    if (newWorktree && worktree) this.parts.worktrees.prepareWorktree(projectPath, worktree)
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
      await this.parts.create.startNew(live)
    } catch (error) {
      if (this.core.live.get(live.id) === live) {
        this.parts.attach.dropLive(live)
        this.parts.removal.forget(live.id)
      }
      if (newWorktree && worktree) {
        this.deps.worktrees?.stop(worktree.path)
        this.parts.worktrees.dropBranchName(worktree.path)
        void this.parts.worktrees.discardWorktree(projectPath, worktree)
      }
      throw error
    }
    return {
      sessionId: live.id,
      branch: live.record.branch,
      worktree: hasActiveWorktree(live.record.worktree),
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
    for (const user of this.parts.worktrees.worktreeUsers(worktreePath)) {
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
  private activeSessionHoldReason(live: Live): string | null {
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
    const state = await this.parts.worktrees.inspectWorktree(sessionId)
    return state.branchExists && state.merged && state.uncommitted === 0
  }

  async removeBotWorktree(
    sessionId: string,
    why: 'merged' | 'discarded',
  ): Promise<'removed' | 'merged_kept' | 'kept' | 'gone'> {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    const worktree = record?.worktree
    if (!worktree || worktree.path === '' || !this.deps.worktrees) return 'gone'
    if (worktree.removed !== undefined) return 'gone'
    const state = await this.parts.worktrees.inspectWorktree(sessionId)
    if (!state.exists && !state.branchExists) return 'gone'
    if (why === 'merged') {
      if (!state.merged || state.uncommitted > 0) return 'kept'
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
    }
    // Discarded work takes the branch Kettu made for it too, merged or not.
    await this.parts.worktrees.removeWorktree(
      sessionId,
      why === 'discarded' ? 'discard' : 'delete',
      state,
      `bot-${why}`,
    )
    return 'removed'
  }

  /**
   * What started a session's latest turn and its reply so far, for where a Bot chat's reply goes;
   * read at once, before a queued message starts the next turn. Null without a turn.
   */
  chatTurn(sessionId: string): { origin: ChatTurnOrigin; reply: string | null } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    this.core.flushPatches(live)
    const entries = threadEntries(live.thread)
    const origin = chatTurnOrigin(entries)
    return origin ? { origin, reply: latestTurnReply(entries) } : null
  }

  /** Re-evaluates idle-release timers for a live session (e.g. when Bot dispatched work settles). */
  refreshSessionRelease(sessionId: string): void {
    const live = this.core.live.get(sessionId)
    if (live) this.parts.release.refreshRelease(live)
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
  botChatState(sessionId: string, botId: string): 'active' | 'archived' | 'missing' {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record || record.origin !== 'bot_main' || record.bot?.botId !== botId) return 'missing'
    return record.archivedAt !== undefined ? 'archived' : 'active'
  }

  /** Takes a Bot's chat out of the archive and keeps it the Bot's, unlike `unarchive`. */
  async restoreBotChat(sessionId: string): Promise<void> {
    const record = this.core.recordOf(sessionId)
    if (record.origin !== 'bot_main') throw invalidParams(t('session.botWork.notBotWork'))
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

  /** 将 Bot 权限级别映射为通用工作流权限档位，供具备原生模式分级的 Agent 使用。 */
  workflowPermissionOfBotLevel(level: BotGrantLevel): WorkflowPermissionMode {
    return workflowPermissionOfGrantLevel(level)
  }

  /** 计算 Bot 对话在指定权限级别下应使用的 Kettu 作用域把关与 Agent 原生权限模式。 */
  private botChatLevelPlan(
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
   * turn: its scope gate now, and its mode as the takeover's start value.
   */
  applyBotChatLevelToTakeover(live: Live): void {
    const { record } = live
    const botId = record.origin === 'bot_main' ? record.bot?.botId : undefined
    if (!botId || !record.carry) return
    // 用户已在对话中自由选择原生权限模式且无渠道下限时，切换 Agent 不再强制降级回旧作用域。
    const ceiling =
      record.bot?.sourceKind === 'channel'
        ? (this.deps.botChatCeiling?.(botId, live.id) ?? 'read')
        : 'full'
    if (record.botModeChosen && ceiling === 'full') return
    const level = this.deps.botChatLevel?.(botId, live.id) ?? null
    if (level === null) return
    const { scope, mode } = this.botChatLevelPlan(record.agentId, level)
    live.routineScope = scope
    live.startedMode = null
    if (mode === null) return
    const values = { ...record.carry.values }
    for (const id of this.parts.startOptions.modeOptionIdsOf(record.agentId)) values[id] = mode
    record.carry = { ...record.carry, values }
    const config = live.thread.session.config.map((option) =>
      option.category === 'mode' && option.type === 'select' && isValueOf(option, mode)
        ? { ...option, value: mode }
        : option,
    )
    this.core.update(live, { config })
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
  private botRecords(botId: string): SessionRecord[] {
    const seen = new Set<string>()
    const out: SessionRecord[] = []
    for (const record of [
      ...this.core.records.values(),
      ...[...this.core.live.values()].map((l) => l.record),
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
      record.projectPath = await this.deps.scratch.create()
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
      ...[...this.core.live.values()].map((l) => l.record),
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
   * Cleans up local sessions after a Bot moves to another home computer: old `bot_main` sessions
   * are permanently removed (never converted into regular sessions), while `bot_work` sessions
   * remain owned by the Bot with their `homeHostId` pointed at the new home computer.
   */
  async rebindBotSessionsHome(botId: string, hostId: string): Promise<string[]> {
    const deleted: string[] = []
    let workUpdated = false
    for (const record of this.botRecords(botId)) {
      if (record.origin === 'bot_work' && record.bot) {
        const nextBot: BotSessionRef = { ...record.bot, homeHostId: hostId }
        record.bot = nextBot
        workUpdated = true
        const live = this.core.live.get(record.id)
        if (live) {
          this.core.update(live, { bot: nextBot })
          this.core.touch(live.id)
        } else {
          this.core.touch(record.id)
        }
      } else if (record.origin === 'bot_main') {
        try {
          await this.parts.removal.delete(record.id)
          deleted.push(record.id)
        } catch {
          // Ignore sessions already gone during concurrent cleanup.
        }
      }
    }
    if (workUpdated) this.core.saveIndex()
    return deleted
  }

  /** Permanently deletes all local `bot_work` and `bot_main` sessions owned by a Bot. */
  async deleteBotSessions(botId: string): Promise<string[]> {
    const deleted: string[] = []
    for (const record of this.botRecords(botId)) {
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
    const deleted: string[] = []
    const platform = this.deps.platform
    for (const record of this.botRecords(botId)) {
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
      const turns = await this.parts.pages.historyTurns(record.id).catch(() => null)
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
    record.origin = 'user'
    delete record.bot
    delete record.botDelivery
    delete record.startedBy
    delete record.remoteStartedBy
    this.core.indexRecordLinks(record)
    const live = this.core.live.get(record.id)
    if (live) {
      if (live.record !== record) {
        live.record.origin = 'user'
        delete live.record.bot
        delete live.record.botDelivery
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
    return true
  }

  /** Whether a session originated from an external/unattended Bot trigger (requires memory confirmation). */
  isExternalBotSession(sessionId: string): boolean {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return isExternalBotSource(record?.bot?.sourceKind)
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
    if (origin === 'user') return true
    return false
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
   * Whether `sessionId` is a personal owner-direct `bot_main` chat (never `bot_work`, external
   * channel groups/DMs, webhooks, routines, Kettu internal turns, or inter-session turns).
   */
  isOwnerDirectBotMain(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record || record.origin !== 'bot_main') return false
    if (record.bot?.sourceKind === 'channel' || isExternalBotSource(record.bot?.sourceKind)) {
      return false
    }
    if (live?.channelTurn) return false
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
    return text.length > 0 ? text.slice(0, 240) : null
  }

  /** Display title of a session if recorded, or null. */
  sessionTitle(sessionId: string): string | null {
    const title = this.core.records.get(sessionId)?.title?.trim()
    return title ? title : null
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
