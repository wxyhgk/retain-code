// Starting sessions: the user's, a workflow step's and a routine's, through `session/new` and up to
// the first message. Also the messages Kettu itself sends into a session, such as a step's prompt
// or a timer's.

import { REMOVED_WHILE_STARTING, type SessionSummary } from '@shared/agent-host'
import {
  botWorktreeForLevel,
  grantLevelOfScope,
  grantLevelOfWorkflowPermission,
  scopeOfLevel,
  requestedModeGrantLevel,
  workflowPermissionOfGrantLevel,
  minGrantLevel,
} from '@shared/bot-grants'
import {
  type BotGrantLevel,
  type BotSessionRef,
  BOT_MAX_AUTHORIZED_ROOTS,
  checkBotExtraFolderSafety,
  BOT_GATED_HARNESSES,
} from '@shared/bots'
import type { RemoteStarterRef } from '@shared/host-dispatch'
import {
  resolveWorkflowStepPermission,
  workflowPermissionForRank,
  workflowPermissionRank,
  type TaskPermissionPolicy,
  type WorkflowPermissionMode,
  applyStepDefaultPermissionFallback,
  needsStepDefaultPermissionFallback,
} from '@shared/permission-modes'
import type { PermissionScope } from '@shared/routines'
import {
  harnessOf,
  type AgentId,
  type CommandRun,
  type ConfigOption,
  type FromDevice,
  type FromSession,
  type SessionProviderView,
  type UserContent,
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { pathKey, samePath } from '../../../common/node/paths'
import { agyModelOptionOf, hasEmptyAgyModelTable, isAgyModelOptionId } from '../acp/agy-model'
import {
  isValueOf,
  wantedStartOptions,
  preValidateStartValues,
  mergeStartValues,
} from '../agent-config/agent-options'
import type { AgentRuntime } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import type { CommandNeeds } from '../commands/format'
import { lostValues, lostValuesMessage, lostValuesNotice } from '../agent-config/config-notice'
import type { SessionOptions, AgentConnection } from '../connection'
import { HostError, invalidParams, notFound } from '../errors'
import { currentLocale, t } from '../i18n'
import type { RoutineSessionStart } from '../routines/hooks'
import { fallbackTitle } from '../small-model/session-titles'
import {
  FULL_ACCESS_RANK,
  isRanked,
  modeRank,
  unrankedCeiling,
  unrankedModeAllowed,
} from '../turns/started-mode'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { StepSendDelivery, StepSendOptions, TaskStepStart } from '../workflow/engine'
import type { WorktreeManager } from '../worktrees/manager'
import type { SessionManagerDeps } from './deps'
import type { KettuQueuedMeta, Live, StartedModeAsk, TurnSender } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import {
  isWorkflowStepSystemPromptTitle,
  workflowStepFallbackTitle,
} from '@shared/workflow-step-title'
import { peerSpeedOptionId } from '../codex/config'
import { chosenConfig } from './config-values'
import { joinNeeds, sessionRole } from './session-values'
import { canSend } from './agent-tasks'
import {
  cloneWorktreeRecord,
  hasActiveWorktree,
  validateStepAllowedPaths,
} from './worktree-records'
import { attachmentIds } from './stored-entries'
import { busyError } from './notices'
import { removedWhileStarting, routineStartCancelled } from './start-cancelled'
import { SESSION_CREATE_SCOPE } from '@shared/pending-send'
import type { SessionManager } from '../sessions'
import { isExistingWorktreeRequest } from '@shared/existing-worktree'
import { homedir } from 'node:os'
import { isInBotWorkspace } from '../bots/own-workspace'
import { sanitizeLegacyBotWorkContext } from '../bots/delivery'
import { assertRunHold, assertHeldToRead } from './read-hold'
import { readStartValues } from '@shared/bot-read-agents'

export class SessionCreate {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agentProviders'
      | 'agents'
      | 'attachments'
      | 'commands'
      | 'diagnostics'
      | 'events'
      | 'fileAccess'
      | 'mcp'
      | 'options'
      | 'platform'
      | 'portOpen'
      | 'projects'
      | 'routine'
      | 'scratch'
      | 'task'
      | 'userDataPath'
      | 'worktrees'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'attach'
      | 'botCopies'
      | 'botSessions'
      | 'checkpoints'
      | 'connection'
      | 'failures'
      | 'limits'
      | 'permissions'
      | 'plans'
      | 'pluginRouting'
      | 'prepared'
      | 'projects'
      | 'prompts'
      | 'providers'
      | 'queue'
      | 'recovery'
      | 'release'
      | 'removal'
      | 'sends'
      | 'startOptions'
      | 'startTool'
      | 'summaries'
      | 'switching'
      | 'titles'
      | 'toolSessions'
      | 'upstreamTitles'
      | 'waits'
      | 'worktrees'
      | 'worktreesUnit'
    >,
  ) {}

  /** Without a `projectPath`, the session gets a scratch folder of its own. */
  /**
   * Without a `projectPath`, the session gets a scratch folder of its own. `portId` is the window
   * that sent the first message, whose draft a failed start hands it back to; the session tools
   * start sessions with no window and none.
   */
  async create(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      options?: Record<string, string | boolean>
      /** 显式指定模型服务商；传 null 表示显式切回官方账号；省略时沿用默认配置。 */
      provider?: SessionProviderView | null
      prompt?: UserContent[]
      preparedId?: string
      /** The session whose agent started it through the session tools. */
      startedBy?: string
      /** What the mode of a session an agent starts is held to. */
      startedMode?: StartedModeAsk
      /** Server-side host identity of the parent session when started across hosts. */
      parentHostId?: string
      /** Server-side host identity where the child session will execute. */
      targetHostId?: string
      /** Whose prompt the first message is, when another session's agent sends it. */
      from?: FromSession
      /** The paired device that sent the first message. */
      device?: FromDevice
      /** Its title, when another session's agent starts it; the prompt's first line otherwise. */
      title?: string
      /** Optional BCP 47 UI language tag of the client sending the first message. */
      language?: string
      /** A new worktree to work in (cut from `base`), or `{ path }` for an existing active worktree; omitted on a sub-session to inherit its parent's. */
      worktree?: { base?: string; branch?: string; repositories?: string[] } | { path: string }
      /** 已校验存在的关联 worktree（续用已有 worktree 时显式绑定，优先于父会话继承且不重新 prepare）。 */
      existingWorktree?: WorktreeRecord
      /** A role to start as, by its reference. */
      role?: string
      /** Permission ceiling enforced on this session (e.g. remote Bot work sessions). */
      scope?: PermissionScope
      /** Optional permission preset for remote Bot work sessions (`main`, or `full-access` for trusted `handoff`). */
      permissionMode?: WorkflowPermissionMode | null
      /** Optional relative file/folder allowlist constraining auto-approved edits (e.g. remote workflow steps). */
      allowedPaths?: string[]
      /** Bot ownership metadata for remote Bot work sessions (`origin: 'bot_work'`). */
      bot?: BotSessionRef
      /** What a remote Bot work session is told about delivering its change. */
      botContext?: string
      /** The Bot asked for the current branch, followed only where the project's setting allows it. */
      currentBranch?: boolean
      /** Set false to skip adding the folder to the main sidebar project list (used by Bot extra folders). */
      registerProject?: boolean
      /** No project was named, so it works where its starter does. */
      inStarterFolder?: boolean
      /**
       * Optional authorized grant roots that must contain the resolved `projectPath` via realpath
       * (enforced for remote Bot subdirectory dispatches to prevent symlink escapes).
       */
      authorizedRoots?: string[]
      /** Cross-host starter reference marking this session as a leaf node (max hop depth = 1). */
      remoteStartedBy?: RemoteStarterRef
      /**
       * Internal non-persisted starter session id used only to resolve the initial permission
       * ceiling of a detached top-level session without persisting `startedBy`.
       */
      modeStarterId?: string
      /** Internal: the desktop app its starter's browser is in, whose browser it uses too. */
      followedBrowser?: TurnSender | null
      /** Internal: the session that starts it came through a channel, read when it asked. */
      startedOutside?: boolean
      /** The client's id of this start: a retry with it gets the same session. */
      requestId?: string
      /** The user took the agent that was set rather than picking one, so a plugin may route it. */
      routable?: true
    },
    portId?: string,
  ): Promise<SessionSummary> {
    const { requestId } = params
    if (requestId !== undefined) {
      return this.parts.sends.onceFor(
        SESSION_CREATE_SCOPE,
        requestId,
        () => this.createInner(params, portId),
        (made) => this.parts.summaries.summary(made!),
        ({ id }) => id,
        (made) => this.core.records.has(made!),
      )
    }
    const botCreateKey =
      params.bot?.role === 'work' && params.bot.requestId
        ? `${params.bot.homeHostId ?? ''}\0${params.bot.botId}\0${params.bot.requestId}`
        : null
    if (botCreateKey !== null) {
      const existing = this.core.inFlightBotWorkCreates.get(botCreateKey)
      if (existing) return existing
      const run = this.createInner(params, portId).finally(() => {
        if (this.core.inFlightBotWorkCreates.get(botCreateKey) === run) {
          this.core.inFlightBotWorkCreates.delete(botCreateKey)
        }
      })
      this.core.inFlightBotWorkCreates.set(botCreateKey, run)
      return run
    }
    return this.createInner(params, portId)
  }

  private async createInner(
    params: Parameters<SessionManager['create']>[0],
    portId?: string,
  ): Promise<SessionSummary> {
    this.parts.worktrees.refuseWhileHeld()
    const { agents, projects, scratch } = this.deps
    if (!agents.has(params.agentId))
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    const stepAllowedPaths = validateStepAllowedPaths(params.allowedPaths)
    // Read before anything is awaited, since the starter may be in another turn by then.
    const starterId = params.startedBy ?? params.modeStarterId ?? params.parentId
    const startedOutside =
      params.startedOutside ??
      // Another computer's session that keeps no link to its starter counts as one that does.
      ((params.from?.hostId !== undefined && !params.bot) ||
        (starterId !== undefined && this.parts.botSessions.cameThroughChannel(starterId)))
    const preSendSwitch =
      this.parts.limits.resolveCreatePreSendSwitch(params) ??
      (params.routable && this.parts.pluginRouting.due(params.preparedId ?? '')
        ? await this.parts.limits.routeCreate(params)
        : null)
    if (preSendSwitch) {
      params = {
        ...params,
        agentId: preSendSwitch.backup.agentId,
        options: { ...(params.options ?? {}), ...preSendSwitch.backup.options },
        preparedId: undefined,
      }
    }
    agents.assertEnabled(params.agentId)
    if (params.bot !== undefined && params.parentId !== undefined) {
      throw invalidParams('Bot work sessions cannot specify parentId')
    }
    if (params.projectPath === null && params.parentId !== undefined) {
      throw invalidParams(t('session.subSessionProject'))
    }
    if (params.projectPath === null && isExistingWorktreeRequest(params.worktree)) {
      throw invalidParams(t('session.worktreeNeedsRepo'))
    }
    if (params.parentId !== undefined) {
      this.parts.startTool.assertValidParentForChild(params.parentId, {
        allowNonUserOrigin: params.startedBy !== undefined,
      })
    }
    // Before a prepared session is taken over, so a refused prompt leaves it prepared. What
    // another session's agent sends is no command of the user's.
    let prompt = params.prompt && this.parts.prompts.hydrate(params.prompt)
    let commandTools: CommandNeeds | null = null
    let commandRun: CommandRun | null = null
    if (prompt && params.from === undefined && params.startedBy === undefined) {
      const own = this.core.live.get(params.preparedId ?? '')?.thread.session.commands ?? []
      const found = await this.parts.prompts.commandContent(params.agentId, null, own, prompt)
      prompt = found.content
      commandTools = found.fresh
      commandRun = found.run
    }
    const role =
      params.role === undefined ? null : await this.parts.startOptions.resolveRole(params.role)
    const roleTools = role ? this.deps.commands?.extra(params.agentId, role.needs) : undefined
    // A prepared session's agent already works in its folder (the project's or its parent's
    // worktree), so a new worktree starts anew, and it is attached already, so a command that
    // names more tools or a role starts anew too. When the user sends before `sessions.prepare`
    // has answered the window, adopt the matching in-flight prepared session for this port instead
    // of launching a duplicate cold session concurrently.
    const preparedCandidate =
      !preSendSwitch && !commandTools && !role
        ? this.parts.prepared.preparedCandidateForCreate(params, portId)
        : null
    if (preparedCandidate) {
      const adopted = await this.parts.prepared.adopt({
        agentId: params.agentId,
        preparedId: preparedCandidate.preparedId,
        parentId: params.parentId,
        prompt,
        device: params.device,
        language: params.language,
        user:
          params.from === undefined &&
          params.startedBy === undefined &&
          params.remoteStartedBy === undefined,
        ...(preparedCandidate.explicit || preparedCandidate.options === undefined
          ? {}
          : { options: preparedCandidate.options }),
      })
      if (adopted) return adopted
    }
    if (params.authorizedRoots !== undefined) {
      if (params.projectPath === null) {
        throw invalidParams('authorizedRoots requires a projectPath')
      }
      if (
        !Array.isArray(params.authorizedRoots) ||
        params.authorizedRoots.length === 0 ||
        params.authorizedRoots.length > BOT_MAX_AUTHORIZED_ROOTS
      ) {
        throw invalidParams(
          `authorizedRoots must be a list of 1 to ${BOT_MAX_AUTHORIZED_ROOTS} absolute directory paths`,
        )
      }
      if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(params.projectPath)) {
        throw new HostError(
          'forbidden',
          `Path "${params.projectPath}" must not contain ".." traversal segments inside an authorized root.`,
        )
      }
      for (const root of params.authorizedRoots) {
        if (typeof root !== 'string' || !root.trim() || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(root)) {
          throw new HostError(
            'forbidden',
            'authorizedRoots entries must be valid absolute directory paths without ".." traversal segments.',
          )
        }
      }
    }
    let projectPath: string
    if (params.projectPath === null) {
      projectPath = await scratch.create()
    } else if (params.authorizedRoots !== undefined) {
      try {
        projectPath = await projects.resolveDirectory(params.projectPath)
      } catch (error) {
        throw new HostError(
          'forbidden',
          `Path "${params.projectPath}" cannot be verified within the authorized root: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      await this.parts.prepared.assertAuthorizedRootContainment(
        params.projectPath,
        projectPath,
        params.authorizedRoots,
      )
    } else {
      projectPath = await projects.resolveDirectory(params.projectPath)
    }
    if (
      params.authorizedRoots === undefined &&
      params.bot !== undefined &&
      params.registerProject === false
    ) {
      const safety = checkBotExtraFolderSafety(projectPath, this.deps.platform, {
        homeDir: this.deps.fileAccess?.homeDir ?? homedir(),
        ...(this.deps.userDataPath ? { userDataPath: this.deps.userDataPath } : {}),
      })
      if (!safety.ok) {
        throw new HostError('forbidden', safety.reason)
      }
    }
    let existingWorktree = params.existingWorktree
    const requestedExistingWorktree = isExistingWorktreeRequest(params.worktree)
      ? params.worktree
      : null
    const requestedNewWorktree =
      params.worktree !== undefined && !isExistingWorktreeRequest(params.worktree)
        ? params.worktree
        : undefined
    if (
      existingWorktree === undefined &&
      requestedExistingWorktree === null &&
      params.parentId === undefined &&
      params.startedBy === undefined &&
      params.bot === undefined &&
      params.authorizedRoots === undefined &&
      params.projectPath !== null &&
      (params.remoteStartedBy !== undefined || params.from !== undefined)
    ) {
      const resolved = await this.parts.projects.resolveExistingWorktreeTarget(projectPath, {
        requestedNewWorktree: requestedNewWorktree !== undefined,
      })
      projectPath = resolved.projectPath
      if (resolved.kind === 'existing_worktree') existingWorktree = resolved.worktree
    }
    if (params.parentId !== undefined) {
      const parent = this.parts.startTool.assertValidParentForChild(params.parentId, {
        allowNonUserOrigin: params.startedBy !== undefined,
      })
      if (!samePath(parent.projectPath, projectPath, this.deps.platform)) {
        throw invalidParams(t('session.subSessionProject'))
      }
    }
    const isScratch =
      params.projectPath === null ||
      (params.parentId !== undefined &&
        this.parts.worktrees.isScratchRecord(this.core.recordOf(params.parentId))) ||
      scratch.contains(projectPath)
    if (existingWorktree === undefined && requestedExistingWorktree !== null) {
      if (params.bot !== undefined) {
        throw invalidParams(
          'Bot work sessions cannot attach to an existing worktree via worktree.path',
        )
      }
      if (params.parentId !== undefined) {
        throw invalidParams(t('session.worktreeSubSession'))
      }
      if (isScratch) {
        throw invalidParams(t('session.worktreeNeedsRepo'))
      }
      existingWorktree = await this.parts.worktreesUnit.resolveRequestedExistingWorktree(
        projectPath,
        requestedExistingWorktree.path,
      )
    }
    const staysOut =
      params.inStarterFolder === true && (await isInBotWorkspace(projectPath, this.deps))
    if (!isScratch && params.registerProject !== false && !staysOut) {
      await projects.add(projectPath)
    }
    const projectOwner =
      params.registerProject === false
        ? undefined
        : params.parentId !== undefined
          ? (this.core.recordOf(params.parentId).projectOwner ??
            this.parts.projects.projectOwnerOf(projectPath))
          : this.parts.projects.projectOwnerOf(projectPath)
    const isTrustedBotSource =
      params.bot?.sourceKind === 'main' || params.bot?.sourceKind === 'handoff'
    const rawBotMode = typeof params.options?.mode === 'string' ? params.options.mode : null
    const botModeLevel =
      params.bot !== undefined ? requestedModeGrantLevel(params.agentId, rawBotMode) : null
    const explicitBotReadOnly = botModeLevel === 'read'
    const rawOwnerBotTier = explicitBotReadOnly
      ? null
      : isTrustedBotSource
        ? (params.permissionMode ?? null)
        : null
    const ownerBotTier =
      rawOwnerBotTier !== null && botModeLevel !== null
        ? workflowPermissionOfGrantLevel(
            minGrantLevel(grantLevelOfWorkflowPermission(rawOwnerBotTier), botModeLevel),
          )
        : rawOwnerBotTier
    const botLevel: BotGrantLevel | undefined =
      params.bot !== undefined
        ? minGrantLevel(
            explicitBotReadOnly
              ? 'read'
              : ownerBotTier !== null
                ? grantLevelOfWorkflowPermission(ownerBotTier)
                : params.scope
                  ? grantLevelOfScope(params.scope.level)
                  : 'read',
            botModeLevel,
          )
        : undefined
    let worktree: WorktreeRecord | undefined
    let newWorktree = false
    if (existingWorktree !== undefined) {
      worktree = cloneWorktreeRecord(existingWorktree)
    } else if (params.bot !== undefined) {
      if (
        botWorktreeForLevel(botLevel!, { extraFolder: params.registerProject === false }) &&
        !(
          params.currentBranch === true && this.parts.worktreesUnit.botsOnCurrentBranch(projectPath)
        )
      ) {
        const text = params.title?.trim() || (prompt && fallbackTitle(prompt)) || ''
        const explicitBase =
          requestedNewWorktree?.base && requestedNewWorktree.base !== 'HEAD'
            ? requestedNewWorktree.base
            : undefined
        worktree = await this.parts.worktreesUnit.createBotWorktree(
          projectPath,
          text,
          requestedNewWorktree?.repositories,
          explicitBase,
        )
        newWorktree = worktree !== undefined
      }
    } else if (requestedNewWorktree !== undefined) {
      if (isScratch) {
        throw invalidParams(t('session.worktreeNeedsRepo'))
      }
      const request: Parameters<WorktreeManager['create']>[1] = {
        ...(requestedNewWorktree.base === undefined ? {} : { base: requestedNewWorktree.base }),
        ...(requestedNewWorktree.branch === undefined
          ? {}
          : { branch: requestedNewWorktree.branch }),
        ...(requestedNewWorktree.repositories === undefined
          ? {}
          : { repositories: requestedNewWorktree.repositories }),
        text: (prompt && fallbackTitle(prompt)) ?? '',
      }
      worktree = await this.parts.worktreesUnit.createWorktree(
        projectPath,
        request,
        params,
        prompt ?? null,
      )
      newWorktree = true
    } else if (params.parentId !== undefined) {
      const inherited = this.core.recordOf(params.parentId).worktree
      if (inherited) worktree = cloneWorktreeRecord(inherited)
    }
    const now = this.core.now()
    const givenTitle = params.title?.trim() ? params.title : null
    const folders = worktree
      ? undefined
      : params.parentId !== undefined
        ? (this.core.recordOf(params.parentId).folders ??
          (await this.parts.projects.sessionFoldersOf(projectPath, projectOwner)))
        : await this.parts.projects.sessionFoldersOf(projectPath, projectOwner)
    const resolvedProvider = this.parts.providers.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(isScratch ? { scratch: true as const } : {}),
      ...(projectOwner ? { projectOwner } : {}),
      ...(folders && folders.length > 1 ? { folders: [...folders] } : {}),
      ...(worktree ? { worktree } : {}),
      title: givenTitle,
      ...(givenTitle === null
        ? {}
        : { titleSource: params.bot ? ('written' as const) : ('given' as const) }),
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: params.parentId ?? null,
      origin: params.bot ? 'bot_work' : 'user',
      ...(params.bot ? { bot: params.bot } : {}),
      ...(params.bot && botLevel !== undefined
        ? {
            botWorkPermission: {
              level: botLevel,
              ...(typeof rawBotMode === 'string' && rawBotMode.trim() !== ''
                ? { requestedMode: rawBotMode.trim() }
                : {}),
            },
          }
        : {}),
      ...(params.bot && params.botContext && hasActiveWorktree(worktree)
        ? {
            botContext: sanitizeLegacyBotWorkContext(params.botContext, {
              botName: params.bot.botName,
              botHandle: params.bot.botHandle,
              branch: worktree?.branch ?? null,
            }),
          }
        : {}),
      description: null,
      branch: worktree?.branch ?? null,
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    if (startedOutside) record.startedOutside = true
    if (params.startedBy !== undefined) record.startedBy = params.startedBy
    if (params.remoteStartedBy !== undefined) record.remoteStartedBy = params.remoteStartedBy
    if (stepAllowedPaths) {
      record.stepAllowedPaths = [...stepAllowedPaths]
      try {
        await this.parts.toolSessions.recordStepBase(record)
      } catch (error) {
        if (newWorktree && worktree)
          void this.parts.worktreesUnit.discardWorktree(projectPath, worktree)
        throw error
      }
    }
    const kept = joinNeeds(commandTools, roleTools)
    if (kept) record.commandTools = kept
    if (role) record.role = sessionRole(role)
    const options = resolvedProvider.options
    const externalConfigChanged =
      (await agents.syncExternalConfig?.(params.agentId, projectPath)) === true
    const live = this.parts.attach.makeLive(record, false, 'starting')
    live.followedBrowser = params.followedBrowser ?? null
    if (externalConfigChanged) live.externalConfigChanged = true
    if (Object.keys(options).length > 0) {
      live.explicitStartKeys = new Set(Object.keys(options))
    }
    live.unread = false
    live.used = true
    this.parts.titles.setLanguage(live, params.language)
    const rawRequestedMode =
      isTrustedBotSource && typeof options.mode === 'string' ? options.mode : null
    if (params.bot && ownerBotTier !== null) {
      this.parts.startOptions.configureScopedOrTieredPermission(live, {
        agentId: params.agentId,
        scope: params.scope ?? { level: 'edit', web: false },
        permissionMode: ownerBotTier,
        requestedMode: rawRequestedMode,
      })
    } else if (explicitBotReadOnly) {
      this.parts.startOptions.configureScopedOrTieredPermission(live, {
        agentId: params.agentId,
        scope: scopeOfLevel('read'),
        permissionMode: null,
        requestedMode: rawRequestedMode ?? rawBotMode,
      })
    } else if (params.scope) {
      this.parts.startOptions.configureScopedOrTieredPermission(live, {
        agentId: params.agentId,
        scope: params.scope,
        permissionMode: null,
        requestedMode: rawRequestedMode,
      })
    }
    if (
      (params.remoteStartedBy !== undefined ||
        (params.from?.hostId !== undefined && params.permissionMode != null)) &&
      !params.bot
    ) {
      const harness = harnessOf(params.agentId)
      if (params.permissionMode) {
        const effectiveLevel: WorkflowPermissionMode =
          params.permissionMode === 'full-access' &&
          isRanked(harness) &&
          !this.parts.startOptions.allowsAgentFullAccess(params.agentId)
            ? 'auto'
            : params.permissionMode
        if (params.remoteStartedBy !== undefined) {
          const policy: TaskPermissionPolicy = { source: 'explicit', level: effectiveLevel }
          live.taskPermission = policy
          live.record.permissionPolicy = { ...policy }
        }
        if (!params.startedMode && !params.scope) {
          const ceilingRank = workflowPermissionRank(effectiveLevel)
          live.startedMode = {
            starter: ceilingRank,
            wanted: typeof options.mode === 'string' ? options.mode : null,
            scope: 'same-scope',
            ceiling: ceilingRank,
          }
        }
      } else if (!params.startedMode && !params.scope && !isRanked(harness)) {
        // Remote starts without an explicit permissionMode ceiling fail closed on unranked targets.
        live.startedMode = {
          starter: 1,
          wanted: null,
          scope: 'cross-scope',
          ceiling: 1,
        }
      }
    }
    const targetHarness = harnessOf(params.agentId)
    const effectiveStartedMode =
      params.startedMode ??
      (params.startedBy !== undefined &&
      !params.bot &&
      !params.scope &&
      (!isRanked(targetHarness) || targetHarness === 'pi' || typeof options.mode === 'string')
        ? { starter: null, wanted: typeof options.mode === 'string' ? options.mode : null }
        : undefined)
    if (effectiveStartedMode) {
      live.startedMode = this.parts.startOptions.resolveStartedHold(
        { ...params, startedMode: effectiveStartedMode },
        projectPath,
      )
      if (
        params.startedBy !== undefined &&
        live.startedMode.scope === 'same-scope' &&
        !live.startedMode.byPlugin &&
        !isRanked(harnessOf(params.agentId)) &&
        live.startedMode.starter !== null
      ) {
        const level = workflowPermissionForRank(live.startedMode.starter)
        const policy: TaskPermissionPolicy = { source: 'inherited', level }
        live.taskPermission = policy
        live.record.permissionPolicy = { ...policy }
      }
    }
    if (
      harnessOf(params.agentId) === 'pi' &&
      live.routineScope === null &&
      live.record.origin === 'user' &&
      (params.startedBy !== undefined || params.remoteStartedBy !== undefined) &&
      !live.record.permissionPolicy
    ) {
      const enforcedLevel = this.parts.attach.enforcedPermissionModeOf(live, live.record)
      if (enforcedLevel) {
        live.record.permissionPolicy = { source: 'inherited', level: enforcedLevel }
      }
    }
    if (preSendSwitch) {
      const { fromAgentId, fromName, backup, why } = preSendSwitch
      if ('pluginId' in why) this.parts.limits.emitRouteNotice(live, backup, why)
      else {
        this.parts.limits.limitRelayChain.set(
          live.id,
          new Set<AgentId>([fromAgentId, backup.agentId]),
        )
        this.parts.limits.emitAccountAutoSwitchNotice(live, fromName, backup, why)
      }
    }
    // The message shows at once and goes out as the session's first turn, so it never enters the
    // index without it.
    if (prompt) {
      const sender =
        params.from ??
        (params.bot ? this.parts.botCopies.botWorkFromSession(params.bot, botLevel) : undefined)
      const from = sender && this.parts.botSessions.withOrigin(sender)
      live.first = {
        content: prompt,
        entryId: this.parts.prompts.addPrompt(
          live,
          prompt,
          now,
          from,
          params.device,
          undefined,
          undefined,
          params.language,
        ),
        ...(from ? { from } : {}),
        ...(params.device ? { device: params.device } : {}),
        ...(from === undefined &&
        params.startedBy === undefined &&
        params.remoteStartedBy === undefined
          ? { user: true as const }
          : {}),
        ...(portId === undefined ? {} : { portId }),
      }
      if (commandTools && commandRun)
        this.parts.prompts.noteCommandTools(live, commandRun.name, commandTools)
    }
    if (role) this.parts.startOptions.noteRole(live, role.title, roleTools)
    this.core.touch(live.id)
    if (newWorktree && worktree) this.parts.worktreesUnit.prepareWorktree(projectPath, worktree)
    try {
      // As a prepared session starts: remembered values (including last-used permission mode),
      // then any explicit Settings > Agents start mode, then parent-inherited mode for child
      // sub-sessions, then the referenced prepared session's effective options when it could not
      // be adopted, under what the caller picked explicitly. Scoped sessions never inherit Full
      // access or override their asking mode from global defaults, and tool-/plugin-started
      // sessions carry only their explicit options so stale remembered model_config values (such
      // as a removed Codex speed tier) never leak in and block auto-start.
      if (params.scope || params.bot) {
        const knownOptions = this.parts.startOptions.knownOptionsOf(params.agentId)
        const rawRemembered = this.deps.options?.rememberedOf(params.agentId) ?? {}
        const remembered = record.provider
          ? this.parts.providers.withoutRememberedModels(params.agentId, rawRemembered)
          : rawRemembered
        const base = mergeStartValues(knownOptions, remembered, options)
        if (params.bot) {
          const explicitModel =
            typeof options.model === 'string' && options.model ? options.model : null
          const rawExplicitEffort =
            options.thought_level ??
            options.effort ??
            options.reasoning_effort ??
            knownOptions
              .filter((option) => option.category === 'thought_level')
              .map((option) => options[option.id])
              .find((value) => typeof value === 'string' && value.length > 0)
          const explicitEffort =
            typeof rawExplicitEffort === 'string' && rawExplicitEffort ? rawExplicitEffort : null
          const built = this.parts.startOptions.buildBotStartOptions(params.agentId, base, {
            model: explicitModel,
            effort: explicitEffort,
          })
          if (built.explicitCategories.size > 0) {
            live.explicitStartCategories = built.explicitCategories
          }
          live.startValues = this.parts.startOptions.scopedStartValues(params.agentId, built.values)
        } else {
          live.startValues = this.parts.startOptions.scopedStartValues(params.agentId, base)
        }
        const harness = harnessOf(params.agentId)
        if (!isRanked(harness) && rawRequestedMode !== null && ownerBotTier !== null) {
          const modeOptId = Object.keys(options).find((k) => options[k] === rawRequestedMode)
          if (modeOptId) live.startValues[modeOptId] = rawRequestedMode
        }
      } else if (
        params.startedBy !== undefined ||
        params.remoteStartedBy !== undefined ||
        params.startedMode !== undefined ||
        live.startedMode !== null
      ) {
        live.startValues = mergeStartValues(
          this.parts.startOptions.knownOptionsOf(params.agentId),
          this.parts.startOptions.startModeOf(params.agentId),
          options,
        )
        const harness = harnessOf(params.agentId)
        if (live.startedMode && !isRanked(harness)) {
          const ceiling =
            live.startedMode.ceiling ??
            unrankedCeiling(live.startedMode.starter, live.startedMode.scope)
          if (ceiling < FULL_ACCESS_RANK) {
            const modeIds = new Set<string>([
              'mode',
              ...this.parts.startOptions.modeOptionIdsOf(params.agentId),
            ])
            for (const id of modeIds) {
              const raw = live.startValues[id]
              if (typeof raw === 'string' && !unrankedModeAllowed(raw, ceiling)) {
                delete live.startValues[id]
              }
            }
          }
        }
      } else {
        const knownOptions = this.parts.startOptions.knownOptionsOf(params.agentId)
        const rawRemembered = this.deps.options?.rememberedOf(params.agentId) ?? {}
        // 使用第三方模型服务商时跳过记忆中的官方模型，避免启动后被历史官方模型覆写。
        const remembered = record.provider
          ? this.parts.providers.withoutRememberedModels(params.agentId, rawRemembered)
          : rawRemembered
        const startMode = this.parts.startOptions.startModeOf(params.agentId)
        const inherited =
          params.parentId !== undefined
            ? await this.parts.startOptions.inheritedParentModeOf(params.parentId, params.agentId)
            : {}
        const rawPreparedOptions = this.parts.prepared.preparedOptionsOf(
          params,
          projectPath,
          options,
          portId,
        )
        const preparedOptions = record.provider
          ? this.parts.providers.withoutRememberedModels(params.agentId, rawPreparedOptions)
          : rawPreparedOptions
        const { options: effectiveOptions, stripped: strippedFollowModes } =
          this.parts.prepared.withoutUntouchedFollowPreparedMode(
            params,
            projectPath,
            options,
            portId,
          )
        if (strippedFollowModes.length > 0 && live.explicitStartKeys) {
          for (const id of strippedFollowModes) live.explicitStartKeys.delete(id)
        }
        live.startValues = mergeStartValues(
          knownOptions,
          remembered,
          startMode,
          inherited,
          preparedOptions,
          effectiveOptions,
        )
        const modeIds = this.parts.startOptions.modeOptionIdsOf(params.agentId)
        const hasAnyModeKey = (layer: Readonly<Record<string, string | boolean>>): boolean =>
          Object.keys(layer).some((k) => modeIds.has(k) || k === 'mode')
        const rememberedModes = new Set<string>()
        const inheritedModes = new Set<string>()
        const skipRemember = new Set<string>()
        if (record.provider) {
          for (const modelId of this.parts.providers.modelOptionIdsOf(params.agentId)) {
            skipRemember.add(modelId)
          }
        }
        const startHasMode = hasAnyModeKey(startMode)
        const inheritedHasMode = hasAnyModeKey(inherited)
        const preparedHasMode = hasAnyModeKey(preparedOptions)
        const optionsHasMode = hasAnyModeKey(effectiveOptions)
        for (const id of Object.keys(remembered)) {
          if (
            modeIds.has(id) &&
            !startHasMode &&
            !inheritedHasMode &&
            !preparedHasMode &&
            !optionsHasMode
          ) {
            rememberedModes.add(id)
            skipRemember.add(id)
          }
        }
        for (const id of Object.keys(startMode)) {
          if (!inheritedHasMode && !preparedHasMode && !optionsHasMode) {
            skipRemember.add(id)
          }
        }
        for (const id of Object.keys(inherited)) {
          if (!preparedHasMode && !optionsHasMode) {
            inheritedModes.add(id)
            skipRemember.add(id)
          } else if (
            !optionsHasMode ||
            (params.preparedId !== undefined && options[id] === inherited[id])
          ) {
            skipRemember.add(id)
          }
        }
        if (rememberedModes.size > 0) live.rememberedModeKeys = rememberedModes
        if (inheritedModes.size > 0) live.inheritedModeKeys = inheritedModes
        if (skipRemember.size > 0) live.skipRememberKeys = skipRemember
      }
      this.parts.recovery.syncRunningSnapshot()
      await this.startNew(live)
    } catch (error) {
      if (!(error instanceof HostError && error.code === 'auth_required')) {
        // Gone is dropped already; nothing left to show, so its message stays in its draft.
        const removed =
          error instanceof HostError &&
          error.code === 'not_found' &&
          (error.data as { reason?: unknown } | undefined)?.reason === REMOVED_WHILE_STARTING
        // The window that sent the message has gone, so the host keeps it for the next one.
        if (prompt && portId !== undefined && !removed && !this.deps.portOpen(portId)) {
          this.parts.prepared.keepReturned({
            sessionId: null,
            content: prompt,
            at: this.core.now(),
          })
          const ids = attachmentIds(prompt)
          if (ids.length > 0) this.deps.attachments?.held(ids)
          this.deps.events.returned(null)
        }
        // A session closed or deleted while it started is already dropped.
        if (this.core.live.get(live.id) === live) this.parts.attach.dropLive(live)
        this.parts.removal.forget(live.id)
        if (newWorktree && worktree) {
          this.deps.worktrees?.stop(worktree.path)
          this.parts.worktreesUnit.dropBranchName(worktree.path)
          void this.parts.worktreesUnit.discardWorktree(projectPath, worktree)
        }
        throw error
      }
    }
    return this.parts.summaries.summary(live.id)
  }

  /**
   * A workflow step's session: top-level with `origin: 'task'`, in its task's folder. Applies any
   * task-level permission policy safely to this step's harness (without polluting global remembered
   * agent modes), or holds to the default non-full-access start mode when none was inherited/chosen.
   * Kettu answers requests inside the step's scope while working. The step's prompt goes first.
   * A worktree it is handed is the task's: removing the session never removes it.
   */
  async createStep(params: TaskStepStart): Promise<SessionSummary> {
    const { agents, projects } = this.deps
    if (!agents.has(params.agentId))
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    agents.assertEnabled(params.agentId)
    const stepAllowedPaths = validateStepAllowedPaths(params.allowedPaths)
    const projectPath = await projects.resolveDirectory(params.projectPath)
    const role =
      params.role === undefined ? null : await this.parts.startOptions.resolveRole(params.role)
    const roleTools = role ? this.deps.commands?.extra(params.agentId, role.needs) : undefined
    const now = this.core.now()
    const worktree = params.worktree ? cloneWorktreeRecord(params.worktree) : undefined
    if (worktree) delete worktree.pending
    const resolvedProvider = this.parts.providers.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    const rawGivenTitle = params.title?.trim() || null
    const initialTitle =
      rawGivenTitle && !isWorkflowStepSystemPromptTitle(rawGivenTitle)
        ? rawGivenTitle
        : workflowStepFallbackTitle(params.task)
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(worktree ? { worktree } : {}),
      title: initialTitle,
      titleSource: 'given',
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'task',
      task: { ...params.task },
      ...(stepAllowedPaths ? { stepAllowedPaths: [...stepAllowedPaths] } : {}),
      description: null,
      branch: null,
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const kept = joinNeeds(null, roleTools)
    if (kept) record.commandTools = kept
    if (role) record.role = sessionRole(role)
    const live = this.parts.attach.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    const harness = harnessOf(params.agentId)
    const allowFullAccess = this.parts.startOptions.allowsAgentFullAccess(params.agentId)
    const givenPermission = params.permission ?? null
    const givenResolved = givenPermission
      ? resolveWorkflowStepPermission({
          policy: givenPermission,
          targetAgentId: params.agentId,
          allowFullAccess,
        })
      : { mode: null, fullAccess: false }
    // Fall back to Settings > Harness > New session mode (or remembered mode) when the task
    // carries no policy or an unranked policy from another harness that cannot map to this step,
    // then apply any step-declared ceiling/readOnly strictly as a narrowing cap.
    const rawFallback =
      givenResolved.mode === null &&
      needsStepDefaultPermissionFallback(givenPermission, params.agentId)
        ? this.parts.startTool.workflowDefaultPermission(params.agentId)
        : null
    const fallbackPermission =
      rawFallback !== null ? applyStepDefaultPermissionFallback(givenPermission, rawFallback) : null
    const effectivePermission = fallbackPermission ?? givenPermission
    const resolved =
      fallbackPermission !== null
        ? resolveWorkflowStepPermission({
            policy: fallbackPermission,
            targetAgentId: params.agentId,
            allowFullAccess,
          })
        : givenResolved
    live.taskPermission = effectivePermission ? { ...effectivePermission } : null
    live.stepFallbackPrompt = params.fallbackPrompt ?? null
    if (effectivePermission) live.record.permissionPolicy = { ...effectivePermission }
    if (effectivePermission?.readOnly === true && BOT_GATED_HARNESSES.has(harness)) {
      live.routineScope = scopeOfLevel('read')
    }
    if (effectivePermission) {
      if (isRanked(harness)) {
        if (resolved.mode !== null) {
          const rank = modeRank(harness, resolved.mode.value) ?? 1
          live.startedMode = {
            starter: rank,
            wanted: resolved.mode.value,
            scope: 'same-scope',
            ceiling: rank,
          }
        } else {
          const ceilingRank =
            effectivePermission.readOnly === true
              ? 1
              : effectivePermission.ceiling !== undefined
                ? workflowPermissionRank(effectivePermission.ceiling)
                : null
          live.startedMode = {
            starter: ceilingRank,
            wanted: null,
            scope: 'cross-scope',
            ceiling: null,
          }
        }
        if (harness === 'pi' && resolved.fullAccess) {
          live.sessionAlwaysAllow = true
          live.record.sessionAlwaysAllow = true
        }
      } else {
        const unrankedCapRank =
          effectivePermission.readOnly === true || effectivePermission.ceiling === 'ask' ? 1 : null
        live.startedMode =
          unrankedCapRank !== null
            ? {
                starter: unrankedCapRank,
                wanted: null,
                scope: 'cross-scope',
                ceiling: unrankedCapRank,
              }
            : null
      }
    } else {
      live.startedMode = { starter: null, wanted: null, scope: 'cross-scope', ceiling: null }
    }
    const content: UserContent[] = [{ type: 'text', text: params.prompt }]
    // The step's prompt is Kettu's, written from the workflow, not the user's.
    const entryId = this.parts.prompts.addPrompt(
      live,
      content,
      now,
      undefined,
      undefined,
      undefined,
      true,
    )
    live.first = { content, entryId, kettu: true }
    if (role) this.parts.startOptions.noteRole(live, role.title, roleTools)
    this.core.touch(live.id)
    this.deps.task?.current?.sessionCreated(live.id, params.task)
    if (worktree && params.prepare) this.parts.worktreesUnit.prepareWorktree(projectPath, worktree)
    try {
      live.startValues = mergeStartValues(
        this.parts.startOptions.knownOptionsOf(params.agentId),
        this.parts.startOptions.scopedStartValues(params.agentId, resolvedProvider.options),
      )
      if (record.provider) {
        live.skipRememberKeys = this.parts.providers.modelOptionIdsOf(params.agentId)
      }
      await this.startNew(live)
    } catch (error) {
      if (this.core.live.get(live.id) === live) {
        this.parts.attach.dropLive(live)
        this.parts.removal.forget(live.id)
      }
      throw error
    }
    return this.parts.summaries.summary(live.id)
  }

  /** Whether a workflow step session lacks Kettu MCP and reports via structured text. */
  usesStructuredReport(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    if (live) return live.stepStructuredReport
    const record = this.core.records.get(sessionId)
    if (!record || !this.deps.mcp) return false
    const status = this.deps.agents.status(record.agentId)
    return status.kettuServer?.runs === false || status.capabilities?.mcpHttp === false
  }

  /**
   * The user's answer on a card the session's thread shows, such as Do it here on a workflow's:
   * the agent gets it, but it is no bubble of the user's, since the card already says it.
   */
  async sendCardAnswer(sessionId: string, text: string): Promise<void> {
    const live = await this.parts.release.revive(sessionId)
    this.parts.permissions.sendForUser(live, text, { approval: true })
  }

  /**
   * Kettu's own message to a session, such as a step's prompt or reminder: sent now or queued.
   * `due` is asked again when it would go out, and the message is dropped unsent once it says no.
   * When `options.wakeInterruptible` is set and the active turn is blocked only in an interruptible
   * wait (such as clock.sleep), Kettu wakes/steers it immediately instead of deadlocking in queue.
   */
  async sendFromKettu(
    sessionId: string,
    text: string,
    due?: () => boolean,
    options?: StepSendOptions,
  ): Promise<StepSendDelivery> {
    const content: UserContent[] = [{ type: 'text', text }]
    this.parts.switching.refuseIfClosing(sessionId)
    const live = await this.parts.release.revive(sessionId)
    this.parts.switching.refuseIfClosing(sessionId)
    const { status, queue, queuePaused } = live.thread.session
    if (
      (canSend(status) || status === 'auth_required' || status === 'failed') &&
      !this.parts.switching.hasActiveTransition(live) &&
      !this.parts.worktrees.waitsForWorktree(live) &&
      (queue.length === 0 || queuePaused)
    ) {
      if (due && !due()) return 'dropped'
      await this.parts.limits.tryPreSendAutoSwitch(live)
      this.parts.switching.refuseIfClosing(sessionId)
      if (!this.parts.switching.isLiveCurrent(sessionId, live) || live.closing || live.removing) {
        throw busyError(live.thread.session.status)
      }
      if (due && !due()) return 'dropped'
      const nextStatus = live.thread.session.status
      if (
        canSend(nextStatus) &&
        !this.parts.switching.hasActiveTransition(live) &&
        !this.parts.worktrees.waitsForWorktree(live)
      ) {
        this.deps.agents.assertEnabled(live.record.agentId)
        this.parts.prompts.sendPrompt(
          live,
          content,
          undefined,
          undefined,
          undefined,
          undefined,
          true,
        )
        return 'sent'
      }
      if (
        !canSend(nextStatus) &&
        nextStatus !== 'running' &&
        nextStatus !== 'awaiting_permission'
      ) {
        throw busyError(nextStatus)
      }
    }
    if (!canSend(status) && status !== 'running' && status !== 'awaiting_permission') {
      throw busyError(status)
    }
    if (due && !due()) return 'dropped'
    const id = randomUUID()
    const meta: KettuQueuedMeta = {
      ...(due ? { due } : {}),
      ...(options?.wakeInterruptible ? { wakeInterruptible: true } : {}),
      ...(options?.beforeDelivery ? { beforeDelivery: options.beforeDelivery } : {}),
      ...(options?.onDelivered ? { onDelivered: options.onDelivered } : {}),
      ...(options?.onDropped ? { onDropped: options.onDropped } : {}),
    }
    if (Object.keys(meta).length > 0) live.kettuQueued.set(id, meta)
    this.core.update(live, { queue: [...queue, { id, content, at: this.core.now(), kettu: true }] })
    this.core.persist(live)
    this.core.touch(live.id)
    this.parts.queue.dropStaleKettuPrefix(live)
    const front = live.thread.session.queue[0]
    if (front?.id !== id) return 'queued'
    if (!live.thread.session.queuePaused && this.parts.queue.canAutoSteer(live)) {
      return await this.parts.queue.wakeQueuedItem(live, id, true)
    }
    if (options?.wakeInterruptible && this.parts.waits.canWakeInterruptible(live)) {
      return await this.parts.queue.wakeQueuedItem(live, id, false)
    }
    return 'queued'
  }

  /**
   * Whether the session is one its agent may set timers in and be woken by them: the user's own or
   * one another session started, still in the list.
   */
  takesTimers(sessionId: string): boolean {
    const record = this.core.live.get(sessionId)?.record ?? this.core.records.get(sessionId)
    return (
      record?.origin === 'user' &&
      !this.core.isArchived(record) &&
      !this.parts.worktrees.isProjectArchived(record)
    )
  }

  /** The agent's own timer came due: its session gets `text` from Kettu, after a running turn. */
  async wakeByTimer(
    sessionId: string,
    text: string,
    due: () => boolean,
  ): Promise<StepSendDelivery> {
    if (!this.takesTimers(sessionId)) throw notFound(t('session.notFound'))
    this.parts.worktrees.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: false })
    const tokenLimit = this.parts.plans.tokenLimitReached(
      await this.parts.release.revive(sessionId),
    )
    if (tokenLimit !== null) {
      throw new HostError(
        'restricted',
        t('session.startedTokens', { limit: tokenLimit.toLocaleString(currentLocale()) }),
      )
    }
    return this.sendFromKettu(sessionId, text, due)
  }

  /** The thread says that timers of its agent went without waking it. */
  async noteDroppedTimers(sessionId: string, title: string, description: string): Promise<void> {
    if (!this.takesTimers(sessionId)) return
    const live = await this.parts.release.revive(sessionId)
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'warning',
          title,
          description,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /**
   * A routine's run's session: created as `sessions.create` creates one, but top-level with
   * `origin: 'routine'`, in the routine's folder, in the mode its scope names, with the
   * routine's prompt as its first message.
   */
  async createRun(params: RoutineSessionStart): Promise<SessionSummary> {
    const { agents, projects, scratch } = this.deps
    if (!agents.has(params.agentId))
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    agents.assertEnabled(params.agentId)
    assertRunHold(params, agents)
    if (params.signal?.aborted) throw routineStartCancelled()
    const projectPath = await projects.resolveDirectory(params.projectPath)
    if (params.signal?.aborted) throw routineStartCancelled()
    if (!scratch.contains(projectPath) && params.registerProject !== false) {
      await projects.add(projectPath)
      if (params.signal?.aborted) throw routineStartCancelled()
    }
    let worktree: WorktreeRecord | undefined
    let newWorktree = false
    const shouldBotWorktree =
      params.bot !== undefined &&
      params.worktree !== false &&
      botWorktreeForLevel(grantLevelOfScope(params.scope.level))
    if (shouldBotWorktree) {
      worktree = await this.parts.worktreesUnit.createBotWorktree(
        projectPath,
        params.worktreeText ?? params.routine.routineId,
      )
      newWorktree = worktree !== undefined
      if (params.signal?.aborted) {
        if (newWorktree && worktree) {
          this.deps.worktrees?.stop(worktree.path)
          this.parts.worktreesUnit.dropBranchName(worktree.path)
          void this.parts.worktreesUnit.discardWorktree(projectPath, worktree)
        }
        throw routineStartCancelled()
      }
    }
    const now = this.core.now()
    const givenTitle = params.title?.trim().replace(/\s+/g, ' ') || null
    const projectOwner =
      params.registerProject === false ? undefined : this.parts.projects.projectOwnerOf(projectPath)
    const resolvedProvider = this.parts.providers.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(projectOwner ? { projectOwner } : {}),
      ...(worktree ? { worktree } : {}),
      title: givenTitle,
      ...(givenTitle === null ? {} : { titleSource: 'written' as const }),
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'routine',
      routine: params.routine,
      ...(params.startedOutside ? { startedOutside: true as const } : {}),
      ...(params.bot ? { bot: params.bot } : {}),
      ...(params.allowSubsessions ? { routineAllowSubsessions: true } : {}),
      description: null,
      branch: worktree?.branch ?? null,
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const live = this.parts.attach.makeLive(record, false, 'starting')
    if (params.signal) live.startSignal = params.signal
    live.unread = false
    live.used = true
    live.routineReadRoots = params.readRoots ? [...params.readRoots] : []
    if (params.permissionMode) {
      this.parts.startOptions.configureScopedOrTieredPermission(live, {
        agentId: params.agentId,
        scope: params.scope,
        permissionMode: params.permissionMode,
        requestedMode: null,
      })
    } else {
      live.routineMode = params.mode
      live.routineScope = params.scope
    }
    const content: UserContent[] = [{ type: 'text', text: params.prompt }]
    live.first = { content, entryId: this.parts.prompts.addPrompt(live, content, now) }
    this.core.touch(live.id)
    if (newWorktree && worktree) this.parts.worktreesUnit.prepareWorktree(projectPath, worktree)
    // The run knows its session before anything goes out, so a permission request has somewhere
    // to go from its first moment.
    this.deps.routine?.current?.sessionCreated(live.id, params.routine)
    try {
      live.startValues = mergeStartValues(
        this.parts.startOptions.knownOptionsOf(params.agentId),
        resolvedProvider.options,
      )
      if (record.provider) {
        live.skipRememberKeys = this.parts.providers.modelOptionIdsOf(params.agentId)
      }
      if (params.routine.outside === 'read') {
        live.startValues = readStartValues(params.agentId, live.startValues)
      }
      await this.startNew(live)
    } catch (error) {
      const wasSaved = live.saved
      if (this.core.live.get(live.id) === live) {
        this.parts.attach.dropLive(live)
        this.parts.removal.forget(live.id)
      }
      if (wasSaved) {
        this.core.saveIndex([])
        this.parts.removal.removeThreads([live.id])
      }
      if (newWorktree && worktree) {
        this.deps.worktrees?.stop(worktree.path)
        this.parts.worktreesUnit.dropBranchName(worktree.path)
        void this.parts.worktreesUnit.discardWorktree(projectPath, worktree)
      }
      throw error
    }
    return this.parts.summaries.summary(live.id)
  }

  /**
   * `session/new`, then the start values that differ from the new session's own; on
   * `auth_required` the session waits in that state and stays live. It enters the index once
   * `session/new` answers, so one closed while its values are set stays listed, closed. One
   * deleted, or whose project is removed, before or while it starts is not saved again, and the
   * start fails with `not_found`.
   */
  startNew(live: Live): Promise<void> {
    const start = this.deps.agents.whileOpening(live.record.agentId, this.openNew(live))
    this.core.starts.add(start)
    const settled = (): void => void this.core.starts.delete(start)
    start.then(settled, settled)
    return start
  }

  /**
   * Waits for the new sessions still starting when the host quits, whose first message is stored
   * once their agent answers. Its caller limits the wait and calls `endStarts` after it.
   */
  async startsSettled(): Promise<void> {
    await Promise.allSettled([...this.core.starts])
  }

  /** The thread store closes now: a session that starts later is dropped, not listed empty. */
  endStarts(): void {
    this.core.startsEnded = true
  }

  private async openNew(live: Live): Promise<void> {
    const gone = (): boolean => live.closing || this.core.live.get(live.id) !== live
    const aborted = (): boolean => live.startSignal?.aborted === true
    if (this.isNonInteractiveStart(live.record) && live.first !== null && !live.record.provider) {
      const cachedOptions = this.deps.options?.get(live.record.agentId) ?? null
      if (cachedOptions && !this.isDegradedAgyConfig(live.record.agentId, cachedOptions.config)) {
        const stale =
          (await this.deps.agents
            .hasStaleConfigOptions?.(live.record.agentId, live.record.projectPath)
            .catch(() => true)) === true
        if (gone()) throw removedWhileStarting()
        if (aborted()) throw routineStartCancelled()
        if (!stale) {
          const invalidStart = preValidateStartValues(
            live.record.agentId,
            this.deps.agents.name(live.record.agentId),
            live.startValues,
            cachedOptions,
          )
          if (invalidStart !== null) {
            this.deps.diagnostics.log(
              'warn',
              `Pre-start rejected non-interactive ${live.record.origin} session ${live.id} before launching ${live.record.agentId}: ${invalidStart}`,
            )
            throw invalidParams(invalidStart)
          }
        }
      }
    }
    let runtime: AgentRuntime
    try {
      await this.deps.agentProviders?.ensureAddedAgentConfig?.(live.record.agentId)
      await this.deps.agentProviders?.ensureOpenCodeProviderCached?.(
        live.record.agentId,
        live.record.provider,
      )
      if (gone()) throw removedWhileStarting()
      if (aborted()) throw routineStartCancelled()
      runtime = await this.deps.agents.ensureReady(live.record.agentId)
    } catch (error) {
      // Its failure, such as the agent's exit, no longer belongs to a session that went meanwhile.
      if (gone()) throw removedWhileStarting()
      if (aborted()) throw routineStartCancelled()
      throw this.parts.connection.failStart(live, error, { action: 'create' })
    }
    if (gone()) throw removedWhileStarting()
    if (aborted()) throw routineStartCancelled()
    let setup
    let attach: SessionOptions | undefined
    const openNewOnce = async (currentRuntime: AgentRuntime) => {
      let nextAttach = await this.parts.attach.attachOptions(live.id, live.record, currentRuntime)
      try {
        if (gone()) throw removedWhileStarting()
        if (aborted()) throw routineStartCancelled()
        const cwd = await this.parts.worktrees.cwdOf(live)
        if (gone()) throw removedWhileStarting()
        if (aborted()) throw routineStartCancelled()
        const ignoreRememberedMode = live.externalConfigChanged === true
        const effectiveStartValues =
          ignoreRememberedMode && live.rememberedModeKeys?.size
            ? Object.fromEntries(
                Object.entries(live.startValues).filter(([k]) => !live.rememberedModeKeys?.has(k)),
              )
            : live.startValues
        if (this.parts.startOptions.startsInFullAccess(live, effectiveStartValues)) {
          nextAttach = { ...nextAttach, fullAccess: true }
        }
        const explicitMode = await this.parts.startOptions.explicitInitialMode(
          live,
          live.startValues,
          cwd,
          {
            ignoreRememberedMode,
          },
        )
        if (explicitMode !== undefined) {
          nextAttach = { ...nextAttach, initialMode: explicitMode }
        }
        if (gone()) throw removedWhileStarting()
        if (aborted()) throw routineStartCancelled()
        const nextSetup = await currentRuntime.connection.newSession(cwd, nextAttach)
        return { setup: nextSetup, attach: nextAttach }
      } catch (error) {
        nextAttach.providerLaunch?.bridgeLease?.release()
        throw error
      }
    }
    try {
      const opened = await openNewOnce(runtime)
      setup = opened.setup
      attach = opened.attach
    } catch (error) {
      // Its failure, such as the agent's exit, no longer belongs to a session that went meanwhile.
      if (gone()) throw removedWhileStarting()
      if (aborted()) throw routineStartCancelled()
      const failed = this.parts.connection.failStart(live, error, { action: 'create' })
      // The first message waits for the sign-in, which retries the start and then sends it.
      if (failed.code === 'auth_required' && live.first) this.signInNotice(live, failed)
      throw failed
    }
    const cachedBeforeStart = this.deps.options?.get(live.record.agentId)?.config ?? []
    const expectsAgyModel =
      !live.record.provider &&
      harnessOf(live.record.agentId) === 'antigravity' &&
      (agyModelOptionOf(cachedBeforeStart) !== undefined ||
        Object.keys(live.startValues).some((id) => isAgyModelOptionId(id, cachedBeforeStart)))
    const isPoisonedAgySetup = (
      currentRuntime: AgentRuntime,
      currentSetup: { sessionId: string; config: ConfigOption[] },
    ): boolean =>
      this.isDegradedAgyConfig(live.record.agentId, currentSetup.config, {
        provider: live.record.provider,
        connection: currentRuntime.connection,
        acpSessionId: currentSetup.sessionId,
        requireModelOption: expectsAgyModel,
      })
    if (
      expectsAgyModel &&
      isPoisonedAgySetup(runtime, setup) &&
      !gone() &&
      !aborted() &&
      !this.core.stopped
    ) {
      // Antigravity occasionally returns a mode-only or empty-model session/new from a poisoned
      // subprocess; recycle once and open a clean session before applying start options.
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} (${live.record.agentId}): session/new returned an empty or missing model table; retrying once with a fresh connection`,
      )
      this.deps.diagnostics.event(
        live.record.agentId,
        'agy poisoned process evicted',
        `${live.id}: empty model table on session/new`,
      )
      attach.providerLaunch?.bridgeLease?.release()
      await this.removeUnlisted(live.id, runtime, setup.sessionId)
      if (!runtime.init.capabilities.closeSession) {
        await this.deps.agents
          .recycleUnhealthy?.(live.record.agentId, 'empty model table on session/new')
          .catch(() => {})
      }
      if (gone()) throw removedWhileStarting()
      if (aborted()) throw routineStartCancelled()
      try {
        runtime = await this.deps.agents.ensureReady(live.record.agentId)
        if (gone()) throw removedWhileStarting()
        if (aborted()) throw routineStartCancelled()
        const retried = await openNewOnce(runtime)
        setup = retried.setup
        attach = retried.attach
      } catch (error) {
        if (gone()) throw removedWhileStarting()
        if (aborted()) throw routineStartCancelled()
        const failed = this.parts.connection.failStart(live, error, { action: 'create' })
        if (failed.code === 'auth_required' && live.first) this.signInNotice(live, failed)
        throw failed
      }
    }
    if (live.startedMode) this.parts.startOptions.holdStartedMode(live, setup.config)
    if (gone() || aborted()) {
      attach.providerLaunch?.bridgeLease?.release()
      // It never reached the index, so the agent's new session goes the way a hidden one does.
      await this.removeUnlisted(live.id, runtime, setup.sessionId)
      throw gone() ? removedWhileStarting() : routineStartCancelled()
    }
    if (this.core.stopped) {
      attach.providerLaunch?.bridgeLease?.release()
      if (this.core.startsEnded) return
      // The quit ran while `session/new` was pending: the message waits in its queue and the
      // session goes into the index and the thread store as the quit closes them.
      live.record.acpSessionId = setup.sessionId
      this.parts.connection.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
      this.core.update(live, {
        acpSessionId: setup.sessionId,
        config: chosenConfig(setup.config, live.startValues),
        status: 'closed',
      })
      this.core.save(live)
      this.holdFirst(live)
      this.parts.checkpoints.checkpoint(live, { afterShutdown: true })
      return
    }
    live.record.acpSessionId = setup.sessionId
    this.parts.connection.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
    this.parts.connection.stampConfig(live.record)
    this.parts.providers.adoptBridgeLease(live, attach.providerLaunch)
    this.parts.attach.attach(live, runtime.connection)
    this.parts.release.attachedOn(live, setup.harnessVersion, false)
    const pinnedOnNew = await this.parts.providers.pinCodexProviderFromSetup(live, setup)
    if (gone()) {
      if (live.removing || !this.core.has(live.id)) throw removedWhileStarting()
      return
    }
    if (aborted()) {
      await this.parts.switching.letGo(live).catch(() => {})
      throw routineStartCancelled()
    }
    if (pinnedOnNew && live.record.provider) {
      if (
        live.record.startedBy === undefined &&
        live.record.remoteStartedBy === undefined &&
        !live.explicitStartCategories?.has('model')
      ) {
        live.startValues = this.parts.providers.withoutRememberedModels(
          live.record.agentId,
          live.startValues,
          setup.config,
        )
      }
      const skip = new Set(live.skipRememberKeys ?? [])
      for (const modelId of this.parts.providers.modelOptionIdsOf(
        live.record.agentId,
        setup.config,
      )) {
        skip.add(modelId)
      }
      live.skipRememberKeys = skip
    }
    live.failure = null
    const { agentId } = live.record
    // The cache names options the agent may fail to report on start, so read it before `started`.
    const cached = this.deps.options?.get(agentId)?.config ?? []
    const own = setup.config
    const cacheConfig =
      attach.fullAccess || attach.initialMode !== undefined
        ? this.parts.startOptions.defaultConfigForCache(agentId, own, cached, {
            explicitMode: attach.initialMode !== undefined,
          })
        : own
    const poisonedAgyNew = isPoisonedAgySetup(runtime, setup)
    const replaced =
      poisonedAgyNew || live.record.provider !== undefined
        ? []
        : (this.deps.options?.started(
            agentId,
            cacheConfig,
            pathKey(live.record.projectPath, this.deps.platform),
            setup.modelLevels,
            setup.modelSpeeds,
            live.externalConfigChanged ? { externalConfigChanged: true } : undefined,
          ) ?? [])
    if (own.length > 0 && !poisonedAgyNew && live.record.provider === undefined)
      void this.deps.agents.noteOptionsObserved?.(agentId, live.record.projectPath)
    // A remembered value that a later change outside Kettu replaced is not set again.
    // Workflow step sessions and tool-dispatched sessions carry explicit picks rather than
    // remembered defaults, and Bot sessions preserve explicitly configured model/effort overrides
    // against folder changes.
    if (
      live.record.origin !== 'task' &&
      live.record.startedBy === undefined &&
      live.record.remoteStartedBy === undefined
    ) {
      const isBotSession = live.record.origin === 'bot_main' || live.record.origin === 'bot_work'
      for (const { option, wanted, rememberedId } of replaced) {
        if (isBotSession && live.explicitStartCategories?.has(option.category)) continue
        const keysToCheck =
          rememberedId && rememberedId !== option.id ? [rememberedId, option.id] : [option.id]
        const explicitlyPicked = keysToCheck.some((k) => {
          if (live.explicitStartKeys?.has(k)) return true
          const peer = peerSpeedOptionId(k)
          return peer !== null && Boolean(live.explicitStartKeys?.has(peer))
        })
        if (explicitlyPicked) continue
        if (rememberedId && rememberedId !== option.id && rememberedId in live.startValues) {
          delete live.startValues[rememberedId]
        }
        if (live.startValues[option.id] === wanted) delete live.startValues[option.id]
      }
    }
    // Re-clamp auto-inherited child permission modes against the live `session/new` choices so a
    // target session with a narrower menu degrades safely without holding the first message.
    if (live.inheritedModeKeys && live.record.parentId !== null) {
      const exact = await this.parts.startOptions.inheritedParentModeOf(
        live.record.parentId,
        agentId,
        own,
      )
      if (aborted()) {
        await this.parts.switching.letGo(live).catch(() => {})
        throw routineStartCancelled()
      }
      for (const id of live.inheritedModeKeys) {
        if (id in exact) live.startValues[id] = exact[id]!
        else delete live.startValues[id]
      }
    }
    // Apply unranked same-harness workflow step permission modes against live `session/new` choices.
    if (
      live.taskPermission &&
      (!live.startedMode || !isRanked(harnessOf(agentId))) &&
      harnessOf(agentId) !== 'pi'
    ) {
      const resolved = resolveWorkflowStepPermission({
        policy: live.taskPermission,
        targetAgentId: agentId,
        targetConfig: own,
        allowFullAccess: this.parts.startOptions.allowsAgentFullAccess(agentId),
      })
      if (resolved.mode !== null) {
        const harness = harnessOf(agentId)
        const ceiling =
          live.startedMode && !isRanked(harness)
            ? (live.startedMode.ceiling ??
              unrankedCeiling(live.startedMode.starter, live.startedMode.scope))
            : FULL_ACCESS_RANK
        if (isRanked(harness) || unrankedModeAllowed(resolved.mode.value, ceiling)) {
          live.startValues[resolved.mode.optionId] = resolved.mode.value
        }
      }
    }
    // Drop stale remembered permission modes that the agent no longer offers so new sessions fall
    // back to the agent's default mode cleanly without holding the first message.
    if (live.rememberedModeKeys) {
      for (const id of live.rememberedModeKeys) {
        const value = live.startValues[id]
        const option = own.find((o) => o.id === id)
        if (value === undefined || !option || !isValueOf(option, value)) {
          delete live.startValues[id]
        }
      }
    }
    this.core.update(live, {
      acpSessionId: setup.sessionId,
      config: setup.config,
      provider: live.record.provider ? { ...live.record.provider } : null,
      error: null,
    })
    live.agyPoisonedProcess = poisonedAgyNew
    this.core.save(live)
    live.startValues = mergeStartValues(setup.config, live.startValues)
    const config = await this.parts.startOptions.applyStartOptions(
      live,
      runtime.connection,
      live.startValues,
      {
        remember:
          live.record.startedBy === undefined &&
          live.record.remoteStartedBy === undefined &&
          live.record.origin !== 'task' &&
          live.record.origin !== 'bot_work' &&
          live.routineScope === null &&
          live.routineMode === null,
        skipRemember: live.skipRememberKeys,
        stop: () => gone() || aborted() || runtime.connection.isClosed,
      },
    )
    if (gone()) {
      // Closing or deleting it already closed or deleted the agent's session; closing it kept the
      // first message in its paused queue.
      if (live.removing || !this.core.has(live.id)) throw removedWhileStarting()
      return
    }
    if (aborted()) {
      await this.parts.switching.letGo(live).catch(() => {})
      throw routineStartCancelled()
    }
    if (runtime.connection.isClosed) {
      // The agent went while the values were set, which leaves the session stored and closed. Its
      // values were not refused, only not set, so there is nothing to say.
      this.core.update(live, {
        config: chosenConfig(config, live.startValues),
        status: 'closed',
      })
      this.core.persist(live)
      this.core.touch(live.id)
      const first = live.first
      live.first = null
      if (first) this.parts.prompts.startFirst(live, first)
      return
    }
    // Scoped sessions (routines and Bot work sessions) start in their asking mode before anything is sent.
    if (live.routineMode !== null)
      await this.parts.startOptions.applyRoutineMode(live, runtime.connection)
    if (aborted()) {
      await this.parts.switching.letGo(live).catch(() => {})
      throw routineStartCancelled()
    }
    if (live.startedMode) await this.parts.startOptions.applyStartedMode(live, runtime.connection)
    assertHeldToRead(live, this.deps.agents)
    if (gone()) {
      if (live.removing || !this.core.has(live.id)) throw removedWhileStarting()
      return
    }
    if (aborted()) {
      await this.parts.switching.letGo(live).catch(() => {})
      throw routineStartCancelled()
    }
    const finalConfig = live.thread.session.config
    // Clear the startup-only mode hold once a user session's, Bot main/work session's, or
    // policy-resolved task step's initial mode is settled so later resumes preserve the effective mode directly.
    if (
      live.record.origin === 'user' ||
      ((live.record.origin === 'task' ||
        live.record.origin === 'bot_main' ||
        live.record.origin === 'bot_work') &&
        live.startedMode?.scope === 'same-scope')
    ) {
      live.startedMode = null
    }
    this.core.update(live, { status: 'ready' })
    this.core.save(live)
    this.parts.upstreamTitles.syncInitialUpstreamTitle(live)
    if (!live.record.provider) this.deps.agents.signedIn(agentId)
    this.core.touch(live.id)
    const first = live.first
    live.first = null
    if (!first) return
    if (aborted()) {
      await this.parts.switching.letGo(live).catch(() => {})
      throw routineStartCancelled()
    }
    if (this.parts.worktrees.waitsForWorktreeSetup(live)) {
      live.heldFirst = first
      this.parts.release.refreshRelease(live)
      return
    }
    if (this.parts.worktrees.waitsForWorktree(live)) {
      // Worktree setup already failed; clear the pending first prompt and re-evaluate idle release.
      this.parts.release.refreshRelease(live)
      this.core.touch(live.id)
      return
    }
    // The first message never goes out with a value the user did not choose. Per-model capability
    // options (`thought_level` and `model_config`, such as Codex speed tiers) that the target
    // model/session does not expose at all are not treated as fatal missing options. When the
    // session uses a custom model provider (`record.provider`), the model itself is enforced by
    // the provider launch configuration rather than the harness's built-in model menu.
    const providerModelIds = live.record.provider
      ? this.parts.providers.modelOptionIdsOf(agentId, [...finalConfig, ...own, ...cached])
      : null
    const wanted = wantedStartOptions(live.startValues, finalConfig, [own, cached], (id, value) =>
      Boolean(providerModelIds?.has(id) && value === live.record.provider?.model),
    )
    const missing = lostValues(wanted, finalConfig)
    const notice = lostValuesNotice(missing, {
      subject: 'start',
      held: true,
    })
    if (!notice) {
      this.parts.prompts.startFirst(live, first)
      return
    }
    if (this.isNonInteractiveStart(live.record)) {
      // Headless background sessions have no composer or Resume button, so pausing the queue
      // would deadlock them permanently; detach cleanly and fail fast to the caller.
      const detail = lostValuesMessage(missing, 'start') ?? notice.description
      this.deps.diagnostics.log(
        'warn',
        `Failing non-interactive ${live.record.origin} session ${live.id} instead of pausing queue: ${detail}`,
      )
      if (live.agyPoisonedProcess) {
        await this.parts.failures.evictPoisonedAgySession(
          live,
          'missing start option on non-interactive start',
        )
      } else {
        await this.parts.switching.letGo(live).catch(() => {})
      }
      throw new HostError('agent_error', detail)
    }
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          ...notice,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.core.update(live, {
      queue: [
        {
          id: randomUUID(),
          content: first.content,
          at: this.core.now(),
          ...(first.from ? { from: first.from } : {}),
          ...(first.device ? { device: first.device } : {}),
          ...(first.kettu ? { kettu: first.kettu } : {}),
        },
        ...live.thread.session.queue,
      ],
      queuePaused: true,
    })
    this.core.persist(live)
    this.parts.release.refreshRelease(live)
    if (live.record.bot) this.core.touch(live.id)
  }

  /** Whether `record` belongs to a headless background session with no interactive composer. */
  private isNonInteractiveStart(record: SessionRecord): boolean {
    return (
      record.origin === 'bot_work' ||
      record.origin === 'routine' ||
      record.origin === 'task' ||
      record.startedBy !== undefined ||
      record.remoteStartedBy !== undefined
    )
  }

  /** Whether an official Antigravity config snapshot indicates a degraded/poisoned model table. */
  isDegradedAgyConfig(
    agentId: AgentId,
    config: readonly ConfigOption[],
    options?: {
      provider?: unknown
      connection?: AgentConnection | null
      acpSessionId?: string
      requireModelOption?: boolean
    },
  ): boolean {
    if (options?.provider || harnessOf(agentId) !== 'antigravity') return false
    const requireModelOption =
      options?.requireModelOption ??
      agyModelOptionOf(this.deps.options?.get(agentId)?.config ?? []) !== undefined
    return (
      hasEmptyAgyModelTable(config, { requireModelOption }) ||
      (options?.acpSessionId !== undefined &&
        options.acpSessionId !== '' &&
        options.connection?.isAgySessionPoisoned?.(options.acpSessionId) === true)
    )
  }

  /**
   * A new session closed, or stopped by the quit, before its first message went out: the message
   * waits at the front of its paused queue, and the thread says so, as it does for a prompt held
   * when the mode was lost.
   */
  holdFirst(live: Live): void {
    const pending = live.first ?? live.heldFirst
    live.first = null
    live.heldFirst = null
    if (!live.saved || !pending) return
    this.holdPendingFirst(live, pending)
  }

  /** 将尚未发出的首条消息转入暂停队列并补发提示，避免会话提前关闭时静默丢消息。 */
  holdPendingFirst(live: Live, first: NonNullable<Live['first']>): void {
    if (!live.saved) return
    const { content, from, kettu } = first
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('notice.closedBeforeSent.title'),
          description: t('notice.closedBeforeSent.description'),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    const queue = live.thread.session.queue
    this.core.update(live, {
      queue: [
        {
          id: randomUUID(),
          content,
          at: this.core.now(),
          ...(from ? { from } : {}),
          ...(kettu ? { kettu } : {}),
          unsentEntry: first.entryId,
        },
        ...queue,
      ],
      queuePaused: true,
    })
    this.core.persist(live)
  }

  /** The thread's notice that the agent asks to sign in, as a failed turn adds it. */
  private signInNotice(live: Live, error: HostError): void {
    const id = this.core.nextId(live)
    live.signInNotices.push(id)
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id,
          severity: 'error',
          title: t('notice.signInNeeded', { agent: this.deps.agents.name(live.record.agentId) }),
          description: error.message,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** Removes an agent's session that no thread or index entry holds, leaving no trace. */
  async removeUnlisted(
    sessionId: string,
    runtime: AgentRuntime,
    acpSessionId: string,
  ): Promise<void> {
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `Could not remove the session of ${sessionId}: ${message}`)
    if (runtime.connection.hiddenSessions) {
      await runtime.connection.removeHidden(acpSessionId, log)
    } else if (runtime.init.capabilities.closeSession) {
      runtime.connection.unregister(acpSessionId)
      await runtime.connection.closeSession(acpSessionId).catch((error: unknown) => {
        log((error as Error).message)
      })
    }
  }
}
