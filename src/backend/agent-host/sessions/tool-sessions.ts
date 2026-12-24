// What the session tools read and change, under the calling session's id and rights: which sessions
// it sees, the mode it may give or use, and what it may archive once the work there is done.

import type { RemoteSessionInspect } from '@shared/host-dispatch'
import {
  CODEX_COLLABORATION_OPTION_ID,
  effectiveModeOf,
  isReadOnlyModeValue,
  modeOptionIdFor,
  workflowPermissionRank,
} from '@shared/permission-modes'
import { autoArchiveRefusalMessage } from '@shared/session-auto-archive'
import { piPermissionModesEnabled } from '@shared/settings'
import {
  harnessOf,
  threadEntries,
  type AgentId,
  type ConfigOption,
  type QueuedPrompt,
  type SessionStatus,
} from '@shared/thread'
import { pathKey, samePath } from '../../../common/node/paths'
import { agentEntryBefore } from '../artifacts/entries'
import { latestTurnReply } from '../turns/carried-context'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import type { ToolChoices, ToolMode, ToolSession } from '../session-tools'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import type { SshSessionMode } from '../ssh/policy'
import {
  isRanked,
  modeLabel,
  resolveStartedScope,
  starterRank,
  type ModeRank,
  type StartedScope,
} from '../turns/started-mode'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { chosenConfig, isSyntheticOnlyConfig, modeOptionId } from './option-values'
import { isExternalBotSource } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { effectiveRecordTitle } from './titles'
import { isFullAccessMode } from '@shared/agents'
import { FULL_ACCESS_RANK } from '../turns/started-mode'

export class ToolSessions {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botChatLevel'
      | 'botMainScope'
      | 'diagnostics'
      | 'options'
      | 'platform'
      | 'settings'
      | 'threads'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botSessions'
      | 'checkpoints'
      | 'interSession'
      | 'pages'
      | 'prompts'
      | 'release'
      | 'removal'
      | 'startOptions'
      | 'summaries'
      | 'titles'
      | 'viewers'
      | 'worktrees'
    >,
  ) {}

  /** A session the tools list: its record and live view, narrowed. */
  private toolSession(record: SessionRecord): ToolSession {
    const live = this.core.live.get(record.id)
    const remoteStarter = record.remoteStartedBy
      ? `remote:${record.remoteStartedBy.hostId}:${record.remoteStartedBy.sessionId}`
      : null
    const worktreeGone = record.worktree?.removed === 'branch'
    const activeWorktree =
      record.worktree && record.worktree.path !== '' && record.worktree.removed === undefined
        ? record.worktree
        : null
    const error = this.parts.summaries.sessionErrorForTool(record, live)
    return {
      id: record.id,
      ...(record.acpSessionId ? { acpSessionId: record.acpSessionId } : {}),
      title:
        record.customTitle ??
        effectiveRecordTitle(record, live?.thread.session.title ?? record.title),
      agentId: record.agentId,
      status: live?.thread.session.status ?? 'closed',
      ...(live?.thread.session.status === 'running' &&
      !live.thread.session.waitingBackground &&
      live.thread.session.modelWait
        ? { modelWait: live.thread.session.modelWait }
        : {}),
      ...(error ? { error } : {}),
      ...(worktreeGone ? { worktreeGone: true as const } : {}),
      ...(activeWorktree ? { worktreePath: activeWorktree.cwd ?? activeWorktree.path } : {}),
      ...(activeWorktree?.branch ? { worktreeBranch: activeWorktree.branch } : {}),
      updatedAt: live?.thread.session.updatedAt ?? record.updatedAt,
      createdAt: record.createdAt,
      parentId: record.parentId,
      startedBy: record.startedBy ?? remoteStarter,
      archived: this.core.isArchived(record),
      projectPath: record.projectPath,
      ...(record.projectOwner ? { projectOwner: record.projectOwner } : {}),
      ...(this.parts.worktrees.isScratchRecord(record) ? { scratch: true } : {}),
      origin: record.origin,
      botId: record.bot?.botId ?? null,
      ...(record.origin === 'bot_work'
        ? { botVisibility: this.parts.botSessions.botWorkVisibilityOf(record) }
        : {}),
      ...(record.origin === 'routine'
        ? { routineAllowSubsessions: record.routineAllowSubsessions === true }
        : {}),
    }
  }

  /** The session as a tool sees it; null for one no session list shows. */
  sessionInfo(sessionId: string): ToolSession | null {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record || record.origin === 'subagent' || this.core.live.get(sessionId)?.prepared)
      return null
    return this.toolSession(record)
  }

  /** The project's sessions and their sub-sessions, as the tools list them, newest first. */
  toolSessions(projectPath: string): ToolSession[] {
    const key = pathKey(projectPath, this.deps.platform)
    const ids = new Set<string>([...this.core.records.keys(), ...this.core.live.keys()])
    const out: ToolSession[] = []
    for (const id of ids) {
      const info = this.sessionInfo(id)
      if (!info || pathKey(info.projectPath, this.deps.platform) !== key) continue
      out.push(info)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 列出本机所有项目中的非隐藏普通会话（用于跨项目 list_sessions 与已有会话协同）。 */
  allToolSessions(): ToolSession[] {
    const ids = new Set<string>([...this.core.records.keys(), ...this.core.live.keys()])
    const out: ToolSession[] = []
    for (const id of ids) {
      const info = this.sessionInfo(id)
      if (!info) continue
      out.push(info)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 一次性返回单会话摘要、最新回复、权限模式与模型选项（供跨机 sessions.toolInspect 使用）。 */
  async toolInspectSession(sessionId: string): Promise<RemoteSessionInspect> {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    if (live?.prepared) throw notFound(t('session.notFound'))
    const [lastReply, mode, choices] = await Promise.all([
      this.lastReply(sessionId),
      this.toolMode(sessionId),
      this.toolChoices(sessionId),
    ])
    const summary = this.parts.summaries.summary(sessionId)
    return {
      summary,
      lastReply,
      mode,
      choices,
      held: this.firstHeld(sessionId),
    }
  }

  /** The sessions in the index or in memory that the given session's agent started. */
  startedBy(callerId: string): ToolSession[] {
    return this.core.startedFrom(callerId).map((record) => this.toolSession(record))
  }

  /**
   * Server-authoritative inheritance scope between `callerId` and a target project/host.
   * Only a verified user-started session on this host targeting the same host and project returns
   * `'same-scope'`; anything else fails closed to `'cross-scope'`.
   */
  inheritanceScope(
    callerId: string,
    target?: { projectPath?: string | null; hostId?: string | null },
  ): StartedScope {
    const caller = this.core.live.get(callerId)?.record ?? this.core.records.get(callerId)
    const grant = this.parts.startOptions.resolveStarterGrant(caller)
    if (grant.scope === 'same-scope') return 'same-scope'
    const targetHostId = target?.hostId === undefined ? this.core.hostId : target.hostId
    const targetProject =
      target?.projectPath === undefined ? (caller?.projectPath ?? null) : target.projectPath
    return resolveStartedScope(
      {
        verifiedParent: false,
        parentHostId: null,
        targetHostId,
        parentProject: null,
        targetProject,
      },
      (a, b) => samePath(a, b, this.deps.platform),
    )
  }

  /**
   * The rank the caller's mode holds the sessions it starts to: planning counts as asking.
   * For unranked harnesses, planning clamps to rank 1 while non-planning returns null.
   * For sessions governed by an explicit permission policy (workflow step, routine with
   * `permissionMode`, or owner Bot work session), returns the minimum of the policy ceiling and
   * the session's live mode rank.
   */
  starterRank(sessionId: string): ModeRank | null {
    const record = this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    // Kettu 作用域把关下的 Bot 主对话（如未手动切换原生模式的 Claude Code / Codex）原生模式停留在询问态，
    // 其实际权限等级由 routineScope 决定，避免误判为 rank 1（read）。
    if (record.origin === 'bot_main') {
      const scope =
        live !== undefined
          ? live.routineScope
          : record.bot?.botId && !record.botModeChosen
            ? (this.deps.botMainScope?.(record.bot.botId, record.agentId, record.id) ?? null)
            : null
      if (scope) {
        return scope.level === 'commands' ? 3 : scope.level === 'edit' ? 2 : 1
      }
    }
    const config = live?.thread.session.config ?? []
    const hasLiveConfig = live !== undefined && config.length > 0 && !isSyntheticOnlyConfig(config)
    const savedMode = record.config ? this.savedModeRankOfRecord(record) : null
    const liveRank = hasLiveConfig
      ? this.starterRankFromConfig(record.agentId, config)
      : savedMode?.hasMode
        ? savedMode.rank
        : record.origin === 'bot_main' && record.bot?.botId && !record.botModeChosen
          ? (() => {
              const level = this.deps.botChatLevel?.(record.bot.botId, record.id) ?? null
              return level
                ? workflowPermissionRank(this.parts.botSessions.workflowPermissionOfBotLevel(level))
                : null
            })()
          : record.config
            ? this.starterRankFromRecord(record)
            : this.starterRankFromConfig(record.agentId, config)
    const policy = live?.taskPermission ?? record.permissionPolicy ?? null
    if (record.origin === 'task') {
      if (hasLiveConfig && effectiveModeOf(record.agentId, config)?.planning) return 1
      if (policy?.level) return workflowPermissionRank(policy.level)
      return liveRank
    }
    if (policy?.level && (record.origin === 'routine' || record.origin === 'bot_work')) {
      const policyRank = workflowPermissionRank(policy.level)
      return liveRank !== null ? (Math.min(policyRank, liveRank) as ModeRank) : policyRank
    }
    return liveRank
  }

  /** Reads the saved mode rank from `record.config` and reports whether a mode key was persisted. */
  private savedModeRankOfRecord(record: SessionRecord): {
    hasMode: boolean
    rank: ModeRank | null
  } {
    const harness = harnessOf(record.agentId)
    const saved = record.config
    const piNative = harness === 'pi' && !piPermissionModesEnabled(this.deps.settings())
    if (!saved) return { hasMode: false, rank: isRanked(harness) && !piNative ? 1 : null }
    const knownId = modeOptionIdFor(record.agentId)
    const cachedModeId =
      knownId === null
        ? this.deps.options?.get(record.agentId)?.config.find((o) => o.category === 'mode')?.id
        : null
    const rawMode =
      (knownId !== null && typeof saved[knownId] === 'string' ? saved[knownId] : undefined) ??
      (typeof saved[SYNTHETIC_MODE_ID] === 'string' ? saved[SYNTHETIC_MODE_ID] : undefined) ??
      (cachedModeId && typeof saved[cachedModeId] === 'string' ? saved[cachedModeId] : undefined)
    const planning =
      rawMode === 'plan' || (harness === 'codex' && saved[CODEX_COLLABORATION_OPTION_ID] === 'plan')
    const hasMode = rawMode !== undefined || planning
    if (piNative && rawMode === undefined) return { hasMode, rank: null }
    if (!isRanked(harness)) return { hasMode, rank: planning ? 1 : null }
    return { hasMode, rank: starterRank(harness, rawMode, planning) }
  }

  /** 从已持久化会话记录的 config 字段恢复权限模式等级（用于休眠或重启后尚未唤醒的会话）。 */
  private starterRankFromRecord(record: SessionRecord): ModeRank | null {
    return this.savedModeRankOfRecord(record).rank
  }

  starterRankFromConfig(agentId: AgentId, config: readonly ConfigOption[]): ModeRank | null {
    const harness = harnessOf(agentId)
    const effective = effectiveModeOf(agentId, config)
    if (harness === 'pi' && effective === null && !piPermissionModesEnabled(this.deps.settings())) {
      return null
    }
    if (!isRanked(harness)) {
      // Unranked agents in an explicit plan mode (e.g. OpenCode/Cline `plan`) stay capped to rank 1.
      return effective?.planning ? 1 : null
    }
    return starterRank(harness, effective?.value, effective?.planning === true)
  }

  /** Reads `starterRank` from memory when live, or from the stored thread when closed. */
  async resolvedStarterRank(sessionId: string): Promise<ModeRank | null> {
    const record = this.core.recordOf(sessionId)
    const config = await this.toolConfig(record)
    return this.starterRankFromConfig(record.agentId, config)
  }

  /** Whether the session's current effective permission mode is read-only or plan. */
  isReadOnlyOrPlanMode(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record) return true
    if (live) {
      const effective = effectiveModeOf(record.agentId, live.thread.session.config)
      if (!effective) return false
      return effective.planning || isReadOnlyModeValue(effective.value)
    }
    const saved = record.config
    if (!saved) return false
    const harness = harnessOf(record.agentId)
    const knownId = modeOptionIdFor(record.agentId)
    const cachedModeId =
      knownId === null
        ? this.deps.options?.get(record.agentId)?.config.find((o) => o.category === 'mode')?.id
        : null
    const rawMode =
      (knownId !== null && typeof saved[knownId] === 'string' ? saved[knownId] : undefined) ??
      (typeof saved[SYNTHETIC_MODE_ID] === 'string' ? saved[SYNTHETIC_MODE_ID] : undefined) ??
      (cachedModeId && typeof saved[cachedModeId] === 'string' ? saved[cachedModeId] : undefined)
    const planning =
      rawMode === 'plan' || (harness === 'codex' && saved[CODEX_COLLABORATION_OPTION_ID] === 'plan')
    return planning || (rawMode !== undefined && isReadOnlyModeValue(rawMode))
  }

  /**
   * Whether the session's agent may apply non-sensitive Kettu configuration directly (leaving an
   * inline Undo record instead of a confirmation card): a top-level user session or an
   * owner-direct `bot_main` chat whose current mode is not read-only or plan, and not running an
   * external channel or inter-session turn. Derived sessions, `bot_work`, external channels,
   * workflow steps, routines, and read-only/plan sessions always ask in a card.
   */
  directConfigAccess(sessionId: string): boolean {
    if (this.deps.settings().strictPermissions === true) return false
    return this.ownerSession(sessionId)
  }

  /**
   * Whether the session's agent may ask to read a secret of Kettu's settings, which always asks in
   * a card: the sessions `directConfigAccess` takes, whether or not Strict permissions are on.
   */
  secretAccess(sessionId: string): boolean {
    return this.ownerSession(sessionId)
  }

  /** A session the user started and talks to, outside read-only or plan mode. */
  private ownerSession(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record) return false
    const allowed =
      (record.origin === 'user' &&
        !record.parentId &&
        !record.startedBy &&
        !record.remoteStartedBy) ||
      this.parts.botSessions.isOwnerDirectBotMain(sessionId)
    if (!allowed) return false
    if (live?.channelTurn || live?.turn?.interSession) return false
    return !this.isReadOnlyOrPlanMode(sessionId)
  }

  /**
   * Whether the session may skip non-dangerous surface confirmation cards (user-opened tabs,
   * external browser profile switch, user-opened terminals, simulators, and non-blocked Computer
   * Use apps) while Strict permissions is off. Never bypasses read-only/plan mode, external
   * channels/webhooks, unattended routines, physical devices, or local file uploads.
   */
  relaxedSurfaceAccess(sessionId: string): boolean {
    if (this.deps.settings().strictPermissions === true) return false
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record) return false
    if (record.origin === 'routine') return false
    if (
      record.bot &&
      (record.bot.sourceKind === 'channel' || isExternalBotSource(record.bot.sourceKind))
    ) {
      return false
    }
    if (live?.channelTurn) return false
    return !this.isReadOnlyOrPlanMode(sessionId)
  }

  /**
   * Whether external `http(s)` browser navigation must stay gated by per-origin confirmation cards
   * for `sessionId` even when Strict permissions is off (external-channel / webhook Bot sessions).
   */
  requiresStrictBrowserOrigins(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record) return true
    if (live?.channelTurn) return true
    if (
      record.bot &&
      (record.bot.sourceKind === 'channel' || isExternalBotSource(record.bot.sourceKind))
    ) {
      return true
    }
    return false
  }

  /** Maps a session's active harness permission mode and origin for Managed SSH policy checks. */
  sshSessionMode(sessionId: string): {
    mode: SshSessionMode
    unattended: boolean
    agentName: string
  } {
    const record = this.core.records.get(sessionId) ?? this.core.live.get(sessionId)?.record
    if (!record) return { mode: 'unknown', unattended: true, agentName: 'Agent' }
    const live = this.core.live.get(sessionId)
    const agentName = this.deps.agents.name(record.agentId)
    const unattended = record.origin === 'routine'
    const harness = harnessOf(record.agentId)
    const config = live?.thread.session.config ?? []
    const effective = effectiveModeOf(record.agentId, config)
    if (effective?.planning) return { mode: 'plan', unattended, agentName }
    const policy = live?.taskPermission ?? record.permissionPolicy ?? null
    const liveRank =
      effective !== null
        ? isRanked(harness)
          ? starterRank(harness, effective.value, false)
          : isFullAccessMode(effective.value)
            ? FULL_ACCESS_RANK
            : null
        : null
    const rank: ModeRank | null =
      liveRank ?? (policy?.level ? workflowPermissionRank(policy.level) : null)
    const mode: SshSessionMode =
      rank === 4
        ? 'full_access'
        : rank === 3 || rank === 2
          ? 'auto'
          : rank === 1
            ? 'ask'
            : 'unknown'
    return { mode, unattended, agentName }
  }

  /**
   * What a session's mode lets its agent do with a terminal the user opened: Full access uses it
   * without asking, planning only reads it. Unranked or policy-governed sessions honor their
   * persisted task permission policy when no live ranked mode is active.
   */
  surfaceAccessOf(sessionId: string): { fullAccess: boolean; planning: boolean } {
    const record = this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const harness = harnessOf(record.agentId)
    const config = live?.thread.session.config ?? []
    const effective = effectiveModeOf(record.agentId, config)
    const planning = effective?.planning === true
    if (planning) return { fullAccess: false, planning: true }
    if (effective !== null) {
      if (isRanked(harness)) {
        const rank = starterRank(harness, effective.value, false)
        return { fullAccess: rank === 4, planning: false }
      }
      if (isFullAccessMode(effective.value)) {
        return { fullAccess: true, planning: false }
      }
    }
    const policy = live?.taskPermission ?? record.permissionPolicy ?? null
    return { fullAccess: policy?.level === 'full-access', planning: false }
  }

  /** Whether `sessionId` is currently running in Full access mode (never throws for unknown ids). */
  isSessionFullAccess(sessionId: string): boolean {
    if (!this.core.live.has(sessionId) && !this.core.records.has(sessionId)) return false
    return this.surfaceAccessOf(sessionId).fullAccess
  }

  /** A session's options, from memory or its stored thread (falling back to `record.config`). */
  async toolConfig(record: SessionRecord): Promise<ConfigOption[]> {
    const live = this.core.live.get(record.id)
    if (live) this.parts.pages.refreshLocalizedOmpConfig(live)
    const storedConfig = live
      ? []
      : ((await this.parts.checkpoints.readHead(record))?.session.config ?? [])
    const config = live
      ? live.thread.session.config
      : this.deps.agents.restoreConfig(record.agentId, storedConfig, record)
    if (config.length > 0 && !isSyntheticOnlyConfig(config)) return config
    if (!record.config) return config
    const cached = this.deps.options?.get(record.agentId)?.config ?? []
    return cached.length > 0 ? chosenConfig(cached, record.config) : config
  }

  /** A session's model and level as the session tools show them. */
  async toolChoices(sessionId: string): Promise<ToolChoices> {
    const config = await this.toolConfig(this.core.recordOf(sessionId))
    const shown = (category: ConfigOption['category']): ToolMode | null => {
      const option = config.find((o) => o.category === category && o.type === 'select')
      if (typeof option?.value !== 'string') return null
      const name = option.choices?.find((choice) => choice.value === option.value)?.name
      return { id: option.value, name: name ?? option.value }
    }
    return { model: shown('model'), effort: shown('thought_level') }
  }

  /** Whether a started session's first message waits in its paused queue for the user. */
  firstHeld(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    const starter = live?.record.startedBy
    if (!live || !starter || !live.thread.session.queuePaused) return false
    return live.thread.session.queue.some((item) => item.from?.sessionId === starter)
  }

  /** A session's permission mode, from memory or its stored thread; null when it has none. */
  async toolMode(sessionId: string): Promise<ToolMode | null> {
    const record = this.core.recordOf(sessionId)
    const config = await this.toolConfig(record)
    const optionId = modeOptionId(record.agentId)
    const option = config.find((candidate) =>
      optionId === null
        ? candidate.category === 'mode' && candidate.type === 'select'
        : candidate.id === optionId,
    )
    if (typeof option?.value !== 'string') return null
    const harness = harnessOf(record.agentId)
    if (isRanked(harness)) return { id: option.value, name: modeLabel(harness, option.value).name }
    const name = option.choices?.find((choice) => choice.value === option.value)?.name
    return { id: option.value, name: name ?? option.value }
  }

  /** The latest agent reply of a session's latest turn, from memory or the stored thread. */
  async lastReply(sessionId: string): Promise<string | null> {
    const live = this.core.live.get(sessionId)
    if (live) {
      this.core.flushPatches(live)
      return latestTurnReply(threadEntries(live.thread))
    }
    const record = this.core.recordOf(sessionId)
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    if (typeof store.latestTurnReply !== 'function') {
      const stored = await this.parts.checkpoints.readThread(record)
      return stored ? latestTurnReply(stored.entries.map((item) => item.entry)) : null
    }
    try {
      const stored = await store.latestTurnReply(record.id)
      if (!stored || !this.parts.checkpoints.isCurrent(record, stored.head)) return null
      return stored.reply
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the latest reply of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /**
   * Waits for an active turn on `sessionId` to settle, up to `timeoutMs`, returning immediately
   * when no turn is currently running.
   */
  async waitForTurnIdle(sessionId: string, timeoutMs = 15_000): Promise<void> {
    const live = this.core.live.get(sessionId)
    const activeTurn = live?.turn && !live.turn.ended ? live.turn : null
    if (!activeTurn || timeoutMs <= 0) return
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      timer.unref?.()
      activeTurn.ends.push(done)
    })
  }

  /** A session's agent's display name, for the notice an archive leaves. */
  agentName(sessionId: string): string {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return record ? this.deps.agents.name(record.agentId) : ''
  }

  /** The session's agent now, null for a session Kettu does not hold. */
  sessionAgent(sessionId: string): AgentId | null {
    return (
      (this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId))?.agentId ?? null
    )
  }

  /** The workflow task whose step the session does; null for any other session. */
  sessionTask(sessionId: string): SessionRecord['task'] | null {
    return (this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId))?.task ?? null
  }

  /** Whether `sessionId` is a workflow step session carrying persisted task metadata. */
  isTaskStepSession(sessionId: string): boolean {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return record !== undefined && record.origin === 'task' && record.task !== undefined
  }

  /** The skills and MCP servers commands added to the session; null when none did. */
  sessionCommandTools(sessionId: string): SessionRecord['commandTools'] | null {
    return (
      (this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId))?.commandTools ??
      null
    )
  }

  /** The folder of a session that has not ended, which its HTML previews are served from. */
  openWorkFolder(sessionId: string): string | null {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return record && record.archivedAt === undefined ? this.workFolder(sessionId) : null
  }

  /** The folder the session works in, its worktree or its project; null for one Kettu does not hold. */
  workFolder(sessionId: string): string | null {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record) return null
    const { worktree } = record
    return worktree && worktree.path !== '' && worktree.removed === undefined
      ? worktree.path
      : record.projectPath
  }

  /** The session's agent now and that agent's own id of it, null for a session Kettu does not hold. */
  agentSession(
    sessionId: string,
  ): { agentId: AgentId; agentSessionId: string; configDir: string | null } | null {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record) return null
    return {
      agentId: record.agentId,
      agentSessionId: record.acpSessionId,
      configDir: record.configDir ?? null,
    }
  }

  /** The session's title as another thread's label shows it, "Untitled session" when it has none. */
  toolName(sessionId: string): string {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    if (!record) return t('session.untitled')
    return (
      record.customTitle ??
      effectiveRecordTitle(
        record,
        this.core.live.get(sessionId)?.thread.session.title ?? record.title,
      ) ??
      t('session.untitled')
    )
  }

  /** A title an agent gives a session, its own or another. */
  renameByAgent(sessionId: string, title: string, options?: { ownSession?: boolean }): void {
    this.parts.titles.renameByAgent(sessionId, title, options)
  }

  /** Archives the session when its running turn ends, however it ends; at once when none runs. */
  archiveWhenIdle(sessionId: string, byAgent: string): void {
    const live = this.core.live.get(sessionId)
    if (live?.turn && !live.turn.ended) {
      live.archiveAfterTurn = byAgent
      return
    }
    const policy = this.parts.viewers.checkAgentArchiveAllowed(sessionId)
    if (!policy.allowed) {
      if (live && !live.closing) this.notArchivedPolicyNotice(live, byAgent)
      return
    }
    void this.archiveByAgent(sessionId, byAgent).catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `Could not archive session ${sessionId}: ${(error as Error).message}`,
      )
    })
  }

  /** Archives a session at once, as the session menu's Archive does; a sub-session, on its own. */
  async archiveByAgent(sessionId: string, byAgent: string): Promise<void> {
    const record = this.core.recordOf(sessionId)
    // A session that is not in memory gets its stored thread back, so the notice stays with it.
    if (!this.core.live.has(sessionId) && this.deps.threads) {
      const stored = await this.parts.checkpoints.readHead(record).catch(() => null)
      if (stored) await this.parts.release.revive(sessionId)
    }
    this.archiveNotice(sessionId, byAgent)
    await this.parts.removal.archive(sessionId)
  }

  /** Tool/remote-initiated archive enforcing auto-archive settings. */
  async archiveFromTool(sessionId: string, subSessions = true): Promise<void> {
    const policy = this.parts.viewers.checkAgentArchiveAllowed(sessionId)
    if (!policy.allowed) {
      throw new HostError('conflict', autoArchiveRefusalMessage(policy.reason, policy.title))
    }
    await this.parts.removal.archive(sessionId, subSessions)
  }

  /**
   * Archives a session for the session that started it, which is done with it, so the reports of
   * its turns still waiting in that session's inter-session channel (or legacy queue) go too. A
   * session that archives itself, or one the user archives, still reports: its starter may be
   * waiting for that.
   */
  async archiveStarted(sessionId: string, byAgent: string): Promise<void> {
    const starterId = this.core.recordOf(sessionId).startedBy
    await this.archiveByAgent(sessionId, byAgent)
    if (!starterId) return
    this.dropPendingReports(starterId, new Set([sessionId]), null)
  }

  /**
   * Archives every idle/finished direct sub-session started by `parentId` without touching
   * running sub-sessions, sessions with active background work, or unrelated user sessions.
   */
  async archiveCompletedSubsessions(
    parentId: string,
    options: { includeFailed?: boolean; excludeIds?: readonly string[]; by?: string } = {},
  ): Promise<{
    archived: Array<{ id: string; title: string }>
    skipped: Array<{ id: string; title: string; reason: string }>
  }> {
    this.parts.prompts.assertRegistered(parentId)
    const includeFailed = options.includeFailed ?? true
    const excluded = new Set(options.excludeIds ?? [])
    const working: ReadonlySet<SessionStatus> = new Set([
      'starting',
      'running',
      'awaiting_permission',
    ])
    const children = this.startedBy(parentId).filter(
      (child) => child.startedBy === parentId && child.origin !== 'subagent' && !child.archived,
    )
    const archived: Array<{ id: string; title: string }> = []
    const skipped: Array<{ id: string; title: string; reason: string }> = []

    for (const child of children) {
      const title = child.title ?? 'Untitled session'
      if (excluded.has(child.id)) {
        skipped.push({ id: child.id, title, reason: 'excluded' })
        continue
      }
      if (child.origin === 'bot_main') {
        skipped.push({ id: child.id, title, reason: 'bot main conversation' })
        continue
      }
      if (working.has(child.status)) {
        skipped.push({ id: child.id, title, reason: `still running (${child.status})` })
        continue
      }
      if (!includeFailed && (child.status === 'failed' || child.status === 'auth_required')) {
        skipped.push({ id: child.id, title, reason: 'failed' })
        continue
      }
      const running = this.parts.activity.runningWork([child.id])
      if (running.length > 0) {
        skipped.push({ id: child.id, title, reason: 'has running background work' })
        continue
      }
      try {
        if (options.by) {
          await this.archiveStarted(child.id, options.by)
        } else {
          await this.parts.removal.archive(child.id, true)
          this.dropPendingReports(parentId, new Set([child.id]), null)
        }
        archived.push({ id: child.id, title })
      } catch (error) {
        skipped.push({
          id: child.id,
          title,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return { archived, skipped }
  }

  /**
   * Removes pending completion reports originating from `stoppedSessionIds` (scoped to `hostId`,
   * or local reports when null) waiting in `targetSessionId`'s inter-session channel or queue.
   */
  dropPendingReports(
    targetSessionId: string,
    stoppedSessionIds: ReadonlySet<string>,
    hostId: string | null = null,
  ): number {
    if (stoppedSessionIds.size === 0) return 0
    const shouldDrop = (item: QueuedPrompt): boolean => {
      const from = item.from
      if (!from?.ended) return false
      if (!stoppedSessionIds.has(from.sessionId)) return false
      if (hostId !== null) return from.hostId === hostId
      return from.hostId === undefined || from.hostId === null
    }
    const target = this.core.live.get(targetSessionId)
    if (!target) {
      const record = this.core.records.get(targetSessionId)
      if (!record?.pendingInterSession?.length) return 0
      const rest = record.pendingInterSession.filter((item) => !shouldDrop(item))
      const dropped = record.pendingInterSession.length - rest.length
      if (dropped === 0) return 0
      if (rest.length > 0) record.pendingInterSession = rest
      else delete record.pendingInterSession
      this.core.saveIndex(targetSessionId)
      return dropped
    }
    let dropped = 0
    const nextPending = target.pendingInterSession.filter((item) => !shouldDrop(item))
    if (nextPending.length !== target.pendingInterSession.length) {
      dropped += target.pendingInterSession.length - nextPending.length
      target.pendingInterSession = nextPending
      this.parts.interSession.syncPendingInterSessionView(target)
      if (nextPending.length === 0 && target.interSessionTimer) {
        clearTimeout(target.interSessionTimer)
        target.interSessionTimer = null
      }
    }
    const { queue } = target.thread.session
    const rest = queue.filter((item) => !shouldDrop(item))
    if (rest.length !== queue.length) {
      dropped += queue.length - rest.length
      this.core.update(target, {
        queue: rest,
        ...(rest.length === 0 ? { queuePaused: false } : {}),
      })
    }
    if (dropped > 0) {
      this.core.persist(target)
      this.core.touch(target.id)
    }
    return dropped
  }

  /**
   * What an archive at the end of this turn would stop, named as the notice lists it: the
   * session's background work and anything its sub-sessions run. Null when nothing.
   */
  workLeft(live: Live): string | null {
    const names: string[] = []
    for (const work of this.parts.activity.runningWork([live.id])) {
      const own = work.sessionId === live.id
      if (!own && (work.turn || work.waiting > 0)) names.push(work.title ?? t('session.untitled'))
      names.push(...work.commands, ...work.tasks, ...work.subagents)
      if (work.scheduled > 0) names.push(t('notice.scheduledJobs', { count: work.scheduled }))
      if (work.unnamed) names.push(t('notice.backgroundWork'))
    }
    return names.length > 0 ? names.join(t('notice.listSeparator')) : null
  }

  /** The archive an agent asked for did not happen: the turn left work running. */
  notArchivedNotice(live: Live, byAgent: string, work: string): void {
    if (this.core.live.get(live.id) !== live) return
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('notice.notArchivedByAgent.title', { agent: byAgent }),
          description: t('notice.notArchivedByAgent.description', { work }),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** The archive an agent asked for did not happen because auto-archive is off. */
  notArchivedPolicyNotice(live: Live, byAgent: string): void {
    if (this.core.live.get(live.id) !== live) return
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('notice.notArchivedByAgent.title', { agent: byAgent }),
          description: t('notice.notArchivedByAgent.disabledDescription'),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** The info notice an archived session's thread gets, "Claude Code archived this session". */
  private archiveNotice(sessionId: string, byAgent: string): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('notice.archivedByAgent', { agent: byAgent }),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }
}
