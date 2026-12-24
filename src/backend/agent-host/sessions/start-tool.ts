// Sessions started by a tool, a plugin or a Bot, and the work delegated to them, each held to the
// mode its starter may give. A Bot's turn runs in its narrower mode, put back when it ends.

import type {
  AgentStatus,
  DelegateAgentsResult,
  DelegateTargetAgent,
  DelegateUnavailableReason,
  RemoteDelegationRecordParams,
  SessionSummary,
} from '@shared/agent-host'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { HarnessId } from '@shared/agents'
import { botTurnLevel, scopeLevelOf, scopeOfLevel } from '@shared/bot-grants'
import { BOT_GATED_HARNESSES, type BotGrantLevel } from '@shared/bots'
import { isExternalStarter } from '@shared/external-mcp'
import {
  captureTaskPermissionFromConfig,
  CODEX_COLLABORATION_OPTION_ID,
  explicitTaskPermission,
  modeOptionIdFor,
  type TaskPermissionPolicy,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import { pluginStarter } from '@shared/plugins'
import type { PermissionScope } from '@shared/routines'
import { piPermissionModesEnabled } from '@shared/settings'
import {
  harnessOf,
  type AgentId,
  type FromDevice,
  type FromSession,
  type QueuedPrompt,
  type RemoteDelegationEntry,
  type UserContent,
} from '@shared/thread'
import { samePath } from '../../../common/node/paths'
import { startModeIn } from '../agent-config/agent-options'
import { agentEntryBefore, startedPatch } from '../artifacts/entries'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { askingModeForScope } from '../routines/scope'
import { toolAgentStatus, type ToolDelivery } from '../session-tools'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import {
  defaultMode,
  FULL_ACCESS_RANK,
  inheritedMode,
  isRanked,
  modeLabel,
  startableModes,
  startedCeiling,
  startedMode,
  type ModeRank,
  type RankedHarness,
} from '../turns/started-mode'
import type { SessionRecord, WorktreeRecord } from '../storage'
import { workflowOptionsFromConfig } from '../workflow/host-agents'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { canSend } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

export class SessionStartTool {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'botMainScope' | 'diagnostics' | 'options' | 'platform' | 'projects' | 'settings'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'config'
      | 'create'
      | 'interSession'
      | 'projects'
      | 'prompts'
      | 'queue'
      | 'release'
      | 'reports'
      | 'startOptions'
      | 'switching'
      | 'toolSessions'
      | 'turns'
      | 'viewers'
      | 'waits'
      | 'worktrees'
    >,
  ) {}

  /**
   * Resolves the agent's default permission mode as an inherited `TaskPermissionPolicy` for
   * workflow steps when no parent or explicit mode applies: Settings > Harness > New session mode
   * first, then the last non-plan mode remembered for that agent.
   */
  workflowDefaultPermission(agentId: AgentId): TaskPermissionPolicy | null {
    const configured = startModeIn(this.deps.settings(), agentId)
    if (configured !== undefined) {
      const policy = explicitTaskPermission({ agentId, mode: configured })
      return policy ? { ...policy, source: 'inherited' } : null
    }
    const remembered = this.deps.options?.rememberedOf(agentId)
    if (!remembered) return null
    const knownId = modeOptionIdFor(agentId)
    const cachedModeId =
      knownId === null
        ? this.deps.options?.get(agentId)?.config.find((o) => o.category === 'mode')?.id
        : null
    const rawMode =
      (knownId !== null && typeof remembered[knownId] === 'string'
        ? remembered[knownId]
        : undefined) ??
      (typeof remembered[SYNTHETIC_MODE_ID] === 'string'
        ? remembered[SYNTHETIC_MODE_ID]
        : undefined) ??
      (cachedModeId && typeof remembered[cachedModeId] === 'string'
        ? remembered[cachedModeId]
        : undefined)
    if (rawMode === undefined || rawMode === 'plan') return null
    const policy = explicitTaskPermission({ agentId, mode: rawMode })
    return policy ? { ...policy, source: 'inherited' } : null
  }

  /**
   * Recovers an inherited `TaskPermissionPolicy` directly from `record.config` when neither live
   * session options nor cached agent option definitions are populated yet.
   */
  private taskPermissionFromRecord(record: SessionRecord): TaskPermissionPolicy | null {
    const saved = record.config
    if (!saved) return null
    const knownId = modeOptionIdFor(record.agentId)
    const cachedModeId =
      knownId === null
        ? this.deps.options?.get(record.agentId)?.config.find((o) => o.category === 'mode')?.id
        : null
    const rawMode =
      (knownId !== null && typeof saved[knownId] === 'string' ? saved[knownId] : undefined) ??
      (typeof saved[SYNTHETIC_MODE_ID] === 'string' ? saved[SYNTHETIC_MODE_ID] : undefined) ??
      (cachedModeId && typeof saved[cachedModeId] === 'string' ? saved[cachedModeId] : undefined)
    if (rawMode === undefined) return null
    const harness = harnessOf(record.agentId)
    const planning =
      rawMode === 'plan' || (harness === 'codex' && saved[CODEX_COLLABORATION_OPTION_ID] === 'plan')
    if (planning) {
      return isRanked(harness)
        ? { source: 'inherited', level: 'ask', agentId: record.agentId }
        : null
    }
    const policy = explicitTaskPermission({ agentId: record.agentId, mode: rawMode })
    return policy ? { ...policy, source: 'inherited' } : null
  }

  /**
   * Captures the effective permission policy from `sourceSessionId` for a workflow task started
   * from it, reading live memory, stored thread config, persisted `record.config`, or falling back
   * to Settings > Harness > New session mode when no session-specific mode is recorded.
   */
  async workflowPermission(sourceSessionId: string): Promise<TaskPermissionPolicy | null> {
    const live = this.core.live.get(sourceSessionId)
    const record = live?.record ?? this.core.records.get(sourceSessionId)
    if (!record) return null
    // Respect active Kettu scope gates on Bot main sessions so workflows never widen beyond them.
    if (record.origin === 'bot_main') {
      const scope =
        live !== undefined
          ? live.routineScope
          : record.bot?.botId && !record.botModeChosen
            ? (this.deps.botMainScope?.(record.bot.botId, record.agentId, record.id) ?? null)
            : null
      if (scope) {
        const level: WorkflowPermissionMode =
          scope.level === 'commands' ? 'auto' : scope.level === 'edit' ? 'accept-edits' : 'ask'
        return { source: 'inherited', level, agentId: record.agentId }
      }
    }
    const config = await this.parts.toolSessions.toolConfig(record)
    const fromConfig = captureTaskPermissionFromConfig(record.agentId, config, 'inherited')
    if (fromConfig !== null) return fromConfig
    const fromRecord = this.taskPermissionFromRecord(record)
    if (fromRecord !== null) return fromRecord
    const existingPolicy = live?.taskPermission ?? record.permissionPolicy ?? null
    if (existingPolicy !== null) return { ...existingPolicy, source: 'inherited' }
    if (record.origin === 'user' || record.origin === 'bot_main') {
      return this.workflowDefaultPermission(record.agentId)
    }
    return null
  }

  /**
   * The model and reasoning-effort options inherited from `sourceSessionId` for a workflow step
   * starting on `targetAgentId`. Reads memory when live and falls back to the stored thread when
   * closed; cross-agent starts only inherit the source model when `targetAgentId` offers it.
   */
  async workflowOptions(
    sourceSessionId: string,
    targetAgentId: AgentId,
  ): Promise<Record<string, string | boolean>> {
    const record =
      this.core.live.get(sourceSessionId)?.record ?? this.core.records.get(sourceSessionId)
    if (!record) return {}
    const rawConfig = await this.parts.toolSessions.toolConfig(record)
    const encodedProvider = record.provider
      ? encodeProviderModelChoice(record.provider.providerId, record.provider.model)
      : null
    const config = encodedProvider
      ? rawConfig.map((o) =>
          o.category === 'model' && o.type === 'select' ? { ...o, value: encodedProvider } : o,
        )
      : rawConfig
    return workflowOptionsFromConfig(
      record.agentId,
      config,
      encodedProvider ?? record.model ?? null,
      targetAgentId,
      this.deps.options?.get(targetAgentId) ?? null,
    )
  }

  /**
   * Starts a sub-session of the caller with its first prompt and start values. Within the same
   * host and project, the child inherits the caller's current effective permission mode (including
   * Full access) unless a narrower mode is requested, and never escalates above it; across
   * projects or hosts, Full access is never carried over automatically.
   */
  async startFromTool(
    callerId: string,
    params: {
      prompt: string
      title?: string
      agentId?: AgentId
      mode?: string
      options: Record<string, string | boolean>
      report: boolean
      /** A role to start as, by its reference. */
      role?: string
      /** Optional target project path; null creates a no-project scratch session. */
      projectPath?: string | null
      /** Optional target host identity. */
      targetHostId?: string
      /** Optional: start the new session in an isolated git worktree (when not sharing parent worktree). */
      worktree?: boolean
      /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
      repositories?: string[]
      /** 外部 MCP 发起时的来源展示名（写入会话 `from.title`）。 */
      externalTitle?: string
    },
  ): Promise<string> {
    if (isExternalStarter(callerId)) {
      if (!params.agentId) {
        throw new HostError('invalid_params', 'agent is required when starting from external MCP')
      }
      const targetHostId = params.targetHostId ?? this.core.hostId
      let resolvedTarget: string | null
      let existingWorktree: WorktreeRecord | undefined
      if (params.projectPath === null || params.projectPath === undefined) {
        resolvedTarget = null
      } else {
        const canonicalTarget = await this.deps.projects.resolveDirectory(params.projectPath)
        const resolved = await this.parts.projects.resolveExistingWorktreeTarget(canonicalTarget, {
          requestedNewWorktree: params.worktree === true,
        })
        resolvedTarget = resolved.projectPath
        if (resolved.kind === 'existing_worktree') existingWorktree = resolved.worktree
      }
      const from: FromSession = {
        sessionId: callerId,
        title: params.externalTitle ?? 'External MCP',
        report: false,
      }
      const options = {
        ...this.parts.startOptions.startModeOf(params.agentId),
        ...this.parts.startOptions.rememberedModelOptions(params.agentId),
        ...params.options,
      }
      const summary = await this.parts.create.create({
        agentId: params.agentId,
        projectPath: resolvedTarget,
        ...(existingWorktree ? { existingWorktree } : {}),
        options,
        prompt: [{ type: 'text', text: params.prompt }],
        startedBy: callerId,
        startedMode: { starter: null, wanted: params.mode ?? null },
        parentHostId: this.core.hostId,
        targetHostId,
        from,
        ...(params.worktree && !existingWorktree
          ? {
              worktree: {
                base: 'HEAD',
                ...(params.repositories ? { repositories: params.repositories } : {}),
              },
            }
          : {}),
        ...(params.role === undefined ? {} : { role: params.role }),
        ...(params.title === undefined ? {} : { title: params.title }),
      })
      return summary.id
    }
    const caller = this.core.recordOf(callerId)
    const agentId = params.agentId ?? caller.agentId
    const targetHostId = params.targetHostId ?? this.core.hostId
    let resolvedTarget: string | null
    let existingWorktree: WorktreeRecord | undefined
    if (params.projectPath === undefined) {
      resolvedTarget = caller.projectPath
    } else if (params.projectPath === null) {
      resolvedTarget = null
    } else {
      const canonicalTarget = await this.deps.projects.resolveDirectory(params.projectPath)
      const resolved = await this.parts.projects.resolveExistingWorktreeTarget(canonicalTarget, {
        caller,
        requestedNewWorktree: params.worktree === true,
      })
      resolvedTarget = resolved.projectPath
      if (resolved.kind === 'existing_worktree') existingWorktree = resolved.worktree
    }
    const sameProject =
      resolvedTarget !== null && samePath(caller.projectPath, resolvedTarget, this.deps.platform)
    const sameHost = targetHostId === this.core.hostId
    const from: FromSession = {
      sessionId: callerId,
      title: this.parts.toolSessions.toolName(callerId),
      ...(params.report ? {} : { report: false }),
    }
    const options = { ...this.parts.startOptions.startModeOf(agentId), ...params.options }
    const callerLive = this.core.live.get(callerId)
    if (callerLive?.turn && !callerLive.turn.ended) {
      this.parts.waits.noteTurnStreamActivity(callerLive.turn)
    }
    const inheritedScope =
      callerLive?.routineScope !== null && callerLive?.routineScope !== undefined
        ? callerLive.routineScope
        : undefined
    const summary = await this.parts.create.create({
      agentId,
      projectPath: resolvedTarget,
      ...(sameProject && sameHost ? { parentId: callerId } : {}),
      ...(existingWorktree ? { existingWorktree } : {}),
      options,
      prompt: [{ type: 'text', text: params.prompt }],
      startedBy: callerId,
      startedMode: {
        starter: this.parts.toolSessions.starterRank(callerId),
        wanted: params.mode ?? null,
      },
      parentHostId: this.core.hostId,
      targetHostId,
      from,
      ...(inheritedScope ? { scope: inheritedScope } : {}),
      ...(params.worktree && !existingWorktree
        ? {
            worktree: {
              base: 'HEAD',
              ...(params.repositories ? { repositories: params.repositories } : {}),
            },
          }
        : {}),
      ...(params.role === undefined ? {} : { role: params.role }),
      ...(params.title === undefined ? {} : { title: params.title }),
    })
    const live = this.core.live.get(callerId)
    if (live) {
      this.core.emit(live, [startedPatch(live.thread, summary.id, () => this.core.nextId(live))])
      live.used = true
    }
    return summary.id
  }

  /**
   * Validates that `parentId` can parent a new child session, enforcing the same single-level
   * session-tree depth (`parentId === null`) and archive boundaries as manual delegation.
   */
  assertValidParentForChild(
    parentId: string,
    options: { allowNonUserOrigin: boolean },
  ): SessionRecord {
    const parent = this.core.recordOf(parentId)
    if (this.core.live.get(parentId)?.prepared) throw notFound(t('session.notFound'))
    if (parent.parentId !== null || parent.origin === 'subagent') {
      throw new HostError('restricted', t('session.subSessionNested'))
    }
    if (!options.allowNonUserOrigin && parent.origin !== 'user') {
      throw new HostError('restricted', t('session.subSessionNotUser'))
    }
    if (this.core.isArchived(parent)) {
      throw new HostError('restricted', t('session.archived'))
    }
    if (this.parts.worktrees.isProjectArchived(parent)) {
      throw new HostError('restricted', t('session.projectArchived'))
    }
    return parent
  }

  /**
   * Why a session cannot manually delegate tasks to another agent, or null when allowed.
   * Nesting depth is determined solely by the session tree (`parentId === null`): top-level user
   * sessions launched via `start_session` carry `startedBy` provenance metadata and remain
   * eligible to delegate, while child sessions (`parentId !== null`) cannot nest further.
   */
  private delegateUnavailableReason(record: SessionRecord): DelegateUnavailableReason | null {
    if (record.origin !== 'user') return 'not_user_session'
    if (record.parentId !== null) return 'nested_session'
    if (this.core.isArchived(record)) return 'archived'
    if (this.parts.worktrees.isProjectArchived(record)) return 'project_archived'
    return null
  }

  /** Whether `harness` exposes Kettu's ranked permission modes on this host. */
  private isRankedTarget(harness: HarnessId): harness is RankedHarness {
    return isRanked(harness) && (harness !== 'pi' || piPermissionModesEnabled(this.deps.settings()))
  }

  /**
   * Lists agents on this host available for manual task delegation from `sessionId`, together with
   * each target agent's #2727 permission ceiling and inherited default mode.
   */
  async delegateAgents(
    sessionId: string,
    agentStatuses: readonly AgentStatus[],
    defaultModeOf?: (agentId: AgentId, callerId: string) => Promise<string | null>,
  ): Promise<DelegateAgentsResult> {
    const record = this.core.recordOf(sessionId)
    if (this.core.live.get(sessionId)?.prepared) throw notFound(t('session.notFound'))
    const reason = this.delegateUnavailableReason(record)
    if (reason !== null) return { canDelegate: false, reason, agents: [] }

    const scope = this.parts.toolSessions.inheritanceScope(sessionId, {
      projectPath: record.projectPath,
      hostId: this.core.hostId,
    })
    const starter = await this.parts.toolSessions.resolvedStarterRank(sessionId)
    const listed = agentStatuses.flatMap((status) => {
      const state = toolAgentStatus(status)
      return state && state !== 'not_installed' ? [{ status, state }] : []
    })

    const agents: DelegateTargetAgent[] = await Promise.all(
      listed.map(async ({ status, state }) => {
        const harness = harnessOf(status.id)
        if (!this.isRankedTarget(harness)) {
          return {
            id: status.id,
            name: status.name,
            harnessId: status.harnessId,
            harnessName: status.harnessName,
            isCurrent: status.id === record.agentId,
            status: state,
            modes: [],
            inheritedMode: null,
          }
        }
        const allowFullAccess = this.parts.startOptions.allowsAgentFullAccess(status.id)
        let ceiling: ModeRank
        let defaultId: string
        if (scope === 'same-scope' && starter !== null) {
          ceiling = startedCeiling(starter, harness, null, scope)
          defaultId = inheritedMode(harness, ceiling, { allowFullAccess })
        } else {
          const configured =
            startModeIn(this.deps.settings(), status.id) ??
            (await defaultModeOf?.(status.id, sessionId)) ??
            defaultMode(harness)
          ceiling = startedCeiling(starter, harness, configured, scope)
          defaultId = startedMode(harness, configured, ceiling, { allowFullAccess })
        }
        const allowed = startableModes(harness, ceiling, { allowFullAccess })
        const modes = allowed.map((id) => ({ id, ...modeLabel(harness, id) }))
        return {
          id: status.id,
          name: status.name,
          harnessId: status.harnessId,
          harnessName: status.harnessName,
          isCurrent: status.id === record.agentId,
          status: state,
          modes,
          inheritedMode: { id: defaultId, name: modeLabel(harness, defaultId).name },
        }
      }),
    )

    return { canDelegate: true, agents }
  }

  /**
   * Manually delegates a user-authored task from `params.sessionId` directly to `params.agentId`
   * in a child session on the same host and project. Enforces #2727 server-authoritative permission
   * inheritance and reports completion or failure back to the parent session.
   */
  async delegate(
    params: {
      sessionId: string
      agentId: AgentId
      content: UserContent[]
      mode?: string
      title?: string
      language?: string
    },
    agentStatuses: readonly AgentStatus[],
    device?: FromDevice,
  ): Promise<SessionSummary> {
    const parent = this.core.recordOf(params.sessionId)
    if (this.core.live.get(params.sessionId)?.prepared) throw notFound(t('session.notFound'))
    const reason = this.delegateUnavailableReason(parent)
    if (reason === 'not_user_session') {
      throw new HostError('restricted', t('session.delegate.notUserSession'))
    }
    if (reason === 'nested_session') {
      throw new HostError('restricted', t('session.delegate.nestedSession'))
    }
    if (reason === 'archived') {
      throw new HostError('restricted', t('session.archived'))
    }
    if (reason === 'project_archived') {
      throw new HostError('restricted', t('session.projectArchived'))
    }

    const targetStatus = agentStatuses.find((status) => status.id === params.agentId)
    const targetState = targetStatus ? toolAgentStatus(targetStatus) : null
    if (!targetStatus || !targetState) {
      throw invalidParams(t('session.delegate.agentUnavailable', { agent: params.agentId }))
    }
    if (targetState === 'not_installed') {
      throw new HostError('restricted', t('agent.notInstalled', { agent: targetStatus.name }))
    }
    if (targetState === 'installing') {
      throw new HostError('busy', t('agent.busyInstalling', { agent: targetStatus.name }))
    }

    if (params.mode !== undefined) {
      const harness = harnessOf(params.agentId)
      if (!this.isRankedTarget(harness)) {
        throw invalidParams(t('session.delegate.modeUnsupported', { agent: targetStatus.name }))
      }
      if (!startableModes(harness, FULL_ACCESS_RANK).includes(params.mode)) {
        throw invalidParams(
          t('session.delegate.modeInvalid', { agent: targetStatus.name, mode: params.mode }),
        )
      }
    }

    const hasContent = params.content.some((item) =>
      item.type === 'text' ? item.text.trim().length > 0 : true,
    )
    if (!hasContent) {
      throw invalidParams(t('session.delegate.emptyPrompt'))
    }

    // Revive a closed parent into memory (without starting its agent) so `starterRank` reads its
    // real persisted config and `session_started` is emitted cleanly into its thread.
    const parentLive =
      this.core.live.get(params.sessionId) ?? (await this.parts.release.revive(params.sessionId))
    // User-initiated delegation resets report pausing so the child's result always returns.
    this.parts.reports.resumeReports(params.sessionId)

    const options = {
      ...this.parts.startOptions.carriedOptions(params.sessionId, params.agentId),
      ...this.parts.startOptions.startModeOf(params.agentId),
    }
    const from: FromSession = {
      sessionId: params.sessionId,
      title: this.parts.toolSessions.toolName(params.sessionId),
    }
    const summary = await this.parts.create.create({
      agentId: params.agentId,
      projectPath: parent.projectPath,
      parentId: params.sessionId,
      options,
      prompt: params.content,
      startedBy: params.sessionId,
      startedMode: {
        starter: this.parts.toolSessions.starterRank(params.sessionId),
        wanted: params.mode ?? null,
      },
      parentHostId: this.core.hostId,
      targetHostId: this.core.hostId,
      from,
      ...(device ? { device } : {}),
      ...(params.title === undefined ? {} : { title: params.title }),
      ...(params.language === undefined ? {} : { language: params.language }),
    })
    this.core.emit(parentLive, [
      startedPatch(parentLive.thread, summary.id, () => this.core.nextId(parentLive)),
    ])
    parentLive.used = true
    this.core.persist(parentLive)
    this.core.touch(parentLive.id)
    return summary
  }

  /**
   * Records a user-initiated cross-host delegation notice (`phase: 'started'`) or its completion
   * or failure report (`phase: 'report'`) in the origin session's thread. Idempotent by
   * `delegationId` and `phase` so reconnects or duplicate events never append duplicate entries.
   */
  async recordRemoteDelegation(params: RemoteDelegationRecordParams): Promise<{ entryId: string }> {
    this.core.recordOf(params.sessionId)
    if (this.core.live.get(params.sessionId)?.prepared) throw notFound(t('session.notFound'))
    const live =
      this.core.live.get(params.sessionId) ?? (await this.parts.release.revive(params.sessionId))
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const existing = live.thread.byId[live.thread.order[i]!]
      if (
        existing?.kind === 'remote_delegation' &&
        existing.delegationId === params.delegationId &&
        existing.phase === params.phase
      ) {
        return { entryId: existing.id }
      }
    }
    const entry: RemoteDelegationEntry = {
      kind: 'remote_delegation',
      id: this.core.nextId(live),
      delegationId: params.delegationId,
      phase: params.phase,
      targetHostId: params.targetHostId,
      targetHostName: params.targetHostName,
      ...(params.targetHostPlatform !== undefined
        ? { targetHostPlatform: params.targetHostPlatform }
        : {}),
      targetSessionId: params.targetSessionId,
      targetProjectPath: params.targetProjectPath,
      targetProjectName: params.targetProjectName,
      targetAgentId: params.targetAgentId,
      targetAgentName: params.targetAgentName,
      targetTitle: params.targetTitle,
      ...(params.promptPreview !== undefined ? { promptPreview: params.promptPreview } : {}),
      ...(params.outcome !== undefined ? { outcome: params.outcome } : {}),
      ...(params.summary !== undefined ? { summary: params.summary } : {}),
      ...(params.error !== undefined ? { error: params.error } : {}),
      at: params.at ?? this.core.now(),
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    live.used = true
    if (params.phase === 'report' && !this.parts.viewers.inFrontForUnread(live.id, live.sender)) {
      live.unread = true
    }
    this.core.persist(live)
    this.core.touch(live.id)
    if (params.phase === 'report') this.parts.activity.updateBadge()
    return { entryId: entry.id }
  }

  /**
   * Starts a top-level session for a plugin in `projectPath`, or in a scratch folder of its own
   * when that is null. As for a session an agent starts, its mode is held to Auto at most and
   * never full access, and it is marked as started by the plugin.
   */
  async startFromPlugin(
    pluginId: string,
    params: {
      prompt: string
      projectPath: string | null
      agentId: AgentId
      mode?: string
      title?: string
    },
  ): Promise<string> {
    const summary = await this.parts.create.create({
      agentId: params.agentId,
      projectPath: params.projectPath,
      options: this.parts.startOptions.rememberedModelOptions(params.agentId),
      prompt: [{ type: 'text', text: params.prompt }],
      startedBy: pluginStarter(pluginId),
      startedMode: { starter: null, wanted: params.mode ?? null },
      ...(params.title === undefined ? {} : { title: params.title }),
    })
    return summary.id
  }

  /** Prompts a session the plugin started, as an agent's message to one it started goes. */
  async sendFromPlugin(pluginId: string, sessionId: string, text: string): Promise<ToolDelivery> {
    if (this.core.recordOf(sessionId).startedBy !== pluginStarter(pluginId)) {
      throw new HostError('restricted', 'The plugin can message only the sessions it started')
    }
    return this.parts.interSession.sendFromTool(sessionId, text, undefined, false)
  }

  /**
   * How a Bot's turn at `level` runs in the session now: as it is, or in `mode` with Kettu
   * answering inside `scope`; null when the agent has no mode narrow enough.
   */
  botTurnPlan(
    live: Live,
    level: BotGrantLevel,
  ): { optionId: string; mode: string; scope: PermissionScope | null } | { mode: null } | null {
    const config = live.thread.session.config
    const restore = live.record.botTurnRestore
    // While a Bot's lowered mode is still set, the user's own mode is the one to compare with.
    const userConfig = restore
      ? config.map((option) =>
          option.id === restore.optionId ? { ...option, value: restore.value } : option,
        )
      : config
    const turn = botTurnLevel(
      level,
      this.parts.toolSessions.starterRankFromConfig(live.record.agentId, userConfig),
    )
    if (!turn.lowers || turn.level === 'full') return { mode: null }
    const agentId = live.record.agentId
    const asking = askingModeForScope(agentId, scopeLevelOf(turn.level))
    const option = config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
    if (asking === null || !option || !option.choices?.some((c) => c.value === asking)) {
      return null
    }
    return {
      optionId: option.id,
      mode: asking,
      scope: BOT_GATED_HARNESSES.has(harnessOf(agentId)) ? scopeOfLevel(turn.level) : null,
    }
  }

  /** Starts a Bot's queued message once its narrower mode is set; puts it back on a failure. */
  async startBotTurn(
    live: Live,
    item: QueuedPrompt,
    plan: { optionId: string; mode: string; scope: PermissionScope | null },
  ): Promise<void> {
    const option = live.thread.session.config.find((candidate) => candidate.id === plan.optionId)
    const userValue =
      live.record.botTurnRestore?.value ?? (typeof option?.value === 'string' ? option.value : null)
    live.deliveringInterSession = true
    let ok = userValue !== null
    try {
      // A put-back still on its way is serialized before this, so it is set again after it.
      if (ok && (option?.value !== plan.mode || live.record.botTurnRestore)) {
        await this.parts.config.setConfigOptionInternal(live.id, plan.optionId, plan.mode, {
          remember: false,
        })
      }
    } catch (error) {
      ok = false
      this.deps.diagnostics.log(
        'warn',
        `Could not lower session ${live.id} for a Bot's message: ${(error as Error).message}`,
      )
    } finally {
      live.deliveringInterSession = false
    }
    if (this.core.live.get(live.id) !== live || live.closing || live.removing) return
    if (ok && userValue !== null && userValue !== plan.mode) {
      live.record.botTurnRestore = { optionId: plan.optionId, value: userValue, applied: plan.mode }
    }
    if (
      !ok ||
      !canSend(live.thread.session.status) ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(live.id)
    ) {
      // Something else took the session first; the message waits for its next idle moment.
      this.parts.interSession.enqueueInterSession(live, item, true)
      if (!ok) {
        this.restoreBotMode(live)
        // The user's own queue is not held up by a Bot's message that could not start.
        if (canSend(live.thread.session.status)) this.parts.queue.drainQueue(live)
      }
      this.parts.interSession.maybeResumeInterSessionDelivery(live)
      return
    }
    live.routineScope = plan.scope
    live.botTurn = true
    live.used = true
    live.userTurn = false
    live.channelTurn = false
    const now = this.core.now()
    const entryId = this.parts.prompts.addPrompt(
      live,
      item.content,
      now,
      item.from,
      undefined,
      undefined,
      item.kettu,
      undefined,
      undefined,
      { deferTouch: true },
    )
    this.core.persist(live)
    this.parts.turns.startTurn(live, item.content, now, entryId, null, true)
  }

  /** Ends a Bot's turn: its scope goes at once, and the user's mode comes back. */
  endBotTurn(live: Live): void {
    if (live.botTurn) {
      live.botTurn = false
      live.routineScope = null
    }
    // After the caller marks the session idle; a closing session keeps it for its next turn's end.
    if (live.record.botTurnRestore && !live.closing && !live.removing) {
      queueMicrotask(() => {
        if (this.core.live.get(live.id) === live && !live.closing) this.restoreBotMode(live)
      })
    }
  }

  /** Puts back the user's mode a Bot's turn lowered, unless the user changed it since. */
  private restoreBotMode(live: Live): void {
    const restore = live.record.botTurnRestore
    // Another Bot turn is being set up or runs: its own end puts the mode back.
    if (!restore || live.botTurn || live.deliveringInterSession) return
    const forget = () => {
      if (live.record.botTurnRestore !== restore) return
      delete live.record.botTurnRestore
      this.core.persist(live)
    }
    const option = live.thread.session.config.find((candidate) => candidate.id === restore.optionId)
    if (option?.value !== restore.applied) {
      forget()
      return
    }
    void this.parts.config
      .setConfigOptionInternal(live.id, restore.optionId, restore.value, { remember: false })
      .then(forget)
      .catch((error: unknown) => {
        // Kept for the next turn's end; until then the session stays in the narrower mode.
        this.deps.diagnostics.log(
          'warn',
          `Could not put back session ${live.id}'s mode after a Bot's turn: ${(error as Error).message}`,
        )
      })
  }
}
