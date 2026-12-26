// The start_session tool: starting a session here or on a paired host.

import { PRODUCT_NAME } from '@shared/product'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { KettuRole, SessionSummary } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import type { HostBridgeTarget, RemoteAgentCatalogEntry } from '@shared/host-dispatch'
import { workflowPermissionForRank, type WorkflowPermissionMode } from '@shared/permission-modes'
import type { AgentId } from '@shared/thread'
import { samePath } from '../../../common/node/paths'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import type { SessionDispatcher } from '../lifecycle/session-dispatcher'
import {
  FULL_ACCESS_RANK,
  inheritedMode,
  isSafeUnrankedMode,
  modeLabel,
  type ModeRank,
  modeRank,
  normalizeModeAlias,
  startableModes,
  STARTED_MAX,
  unrankedCeiling,
  unrankedModeAllowed,
  startedMode,
  defaultMode,
} from '../turns/started-mode'
import { type StartPick, remotePickedValues } from '../turns/started-options'
import {
  afterArg,
  agent,
  type Args,
  hostArg,
  mode,
  option,
  projectTargetArg,
  replacesArg,
  report,
  repositoriesArg,
  retryOfArg,
  roleRef,
  text,
  title,
  visibilityArg,
  worktreeArg,
  omitted,
  detachArg,
  baseBranchArg,
} from './args'
import type { StartedTask } from './child-slots'
import { invalid, mapHostError, notFound, SessionToolError, listed, notAllowed } from './errors'
import type { SessionToolParts } from './parts'
import type { SessionToolsDeps, ToolMode, ToolSession } from './types'
import {
  basenameOf,
  choicesText,
  infoOf,
  modeText,
  result,
  titleOf,
  worktreeText,
  summaryToToolSession,
} from './text'
import { toolAgentStatus } from './status'
import { callingPlugin, pastCeiling } from './plugin-caller'
import type { Platform } from '@shared/platform'
import { CROSS_PROJECT_ARTIFACT_HINT, CROSS_HOST_ARTIFACT_HINT } from './limits'

export class SessionStarts {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'agentLabel'
      | 'agents'
      | 'botDispatch'
      | 'botFolderWork'
      | 'botIdOfSession'
      | 'carried'
      | 'choices'
      | 'defaultAgent'
      | 'dispatcher'
      | 'held'
      | 'info'
      | 'isDirectUserTurn'
      | 'mode'
      | 'role'
      | 'start'
    >,
    private readonly parts: Pick<
      SessionToolParts,
      'archive' | 'botMainStarts' | 'picks' | 'slots' | 'targets'
    >,
  ) {}

  async start(caller: Caller, o: Args): Promise<CallToolResult> {
    const ownerId = this.parts.targets.ownerId(caller)
    const external = caller.external !== undefined
    const prompt = text(o, 'prompt')
    const value = omitted(o.title) ? undefined : title(o)
    const asked = agent(o)
    const pick: StartPick = {
      model: option(o, 'model'),
      effort: option(o, 'effort'),
      serviceTier: option(o, 'service_tier'),
    }
    const rawWantedMode = mode(o)
    const detach = detachArg(o)
    const explicitReport = o.report === undefined || o.report === null ? undefined : report(o)
    // External MCP callers cannot receive turn-end reports, and detached top-level sessions never
    // report back to a parent; always disable reporting for both.
    const reported = external || detach ? false : (explicitReport ?? true)
    const named = roleRef(o)
    const projectParam = projectTargetArg(o)
    const explicitWorktreeFalse = o.worktree === false
    const repositories = repositoriesArg(o)
    const baseBranch = baseBranchArg(o)
    const useWorktree = worktreeArg(o)
    const retryOf = retryOfArg(o)
    const after = afterArg(o)
    const visibility = visibilityArg(o)
    const replaces = replacesArg(o)

    if (detach && explicitReport === true) {
      throw invalid(
        'detach: true cannot be combined with report: true; detached top-level sessions never report back.',
      )
    }
    if (detach && replaces) {
      throw invalid('detach: true cannot be combined with replaces.')
    }
    if (detach && external) {
      throw notAllowed(
        `detach: true is only allowed during a direct user prompt inside a ${PRODUCT_NAME} user session, not external MCP clients.`,
      )
    }

    const callerInfo = external ? null : this.deps.info(caller.sessionId)
    if (!external && !callerInfo) throw notFound(caller.sessionId)

    // Routines must explicitly enable `allowSubsessions` before calling `start_session`.
    if (callerInfo?.origin === 'routine' && callerInfo.routineAllowSubsessions !== true) {
      throw new SessionToolError(
        'not_allowed',
        'This Routine is not allowed to start sub-sessions. Enable "Allow sub-sessions" in the Routine settings first.',
      )
    }

    const botMainId =
      callerInfo?.origin === 'bot_main' && this.deps.botDispatch && this.deps.botIdOfSession
        ? this.deps.botIdOfSession(caller.sessionId)
        : null
    const isBotRoutineFolder =
      callerInfo?.origin === 'routine' && callerInfo.routineAllowSubsessions === true
    const botFolderId =
      (callerInfo?.origin === 'bot_work' || isBotRoutineFolder) &&
      this.deps.botDispatch &&
      this.deps.botIdOfSession &&
      this.deps.botFolderWork?.(caller.sessionId) === true
        ? this.deps.botIdOfSession(caller.sessionId)
        : null

    if (detach) {
      const callerOrigin = callerInfo?.origin ?? 'user'
      if (callerOrigin !== 'user' || botMainId !== null || botFolderId !== null) {
        throw notAllowed(
          'detach: true is only available in regular user sessions during a direct user-prompt turn, not Bot conversations, Bot work sessions, routines, or automated tasks.',
        )
      }
      if (this.deps.isDirectUserTurn?.(caller.sessionId) !== true) {
        throw notAllowed(
          'start_session with detach: true is only allowed during a turn started directly by a human user prompt, not an unattended, delegated, inter-session, or automated turn.',
        )
      }
    }

    const remoteHost = await this.parts.targets.resolveRemoteHost(
      hostArg(o),
      botMainId === null && botFolderId === null,
      caller,
      true,
    )
    // Work in the Bot's own folder goes to a project through the same path as the main chat;
    // a Bot workspace Routine always routes through botDispatch so Bot grants and limits apply.
    const hasExplicitProject = typeof projectParam === 'string' && projectParam.trim() !== ''
    const botDispatchId =
      botMainId ??
      (botFolderId !== null && (isBotRoutineFolder || remoteHost !== null || hasExplicitProject)
        ? botFolderId
        : null)

    if (repositories && explicitWorktreeFalse) {
      throw new SessionToolError('invalid', 'repositories cannot be combined with worktree: false.')
    }
    if (baseBranch !== undefined && explicitWorktreeFalse) {
      throw new SessionToolError('invalid', 'baseBranch cannot be combined with worktree: false.')
    }

    // Bot main conversations share `start_session`, routing through Bot quotas, offline queue, and ledger.
    if (botDispatchId && this.deps.botDispatch) {
      return this.parts.botMainStarts.startForBotMain(caller, botDispatchId, {
        ...(botMainId === null ? { fromFolderWork: true as const } : {}),
        remoteHost,
        projectParam,
        prompt,
        title: value,
        agentId: asked,
        model: pick.model ?? null,
        effort: pick.effort ?? null,
        mode: rawWantedMode,
        serviceTier: pick.serviceTier,
        ...(named !== undefined ? { roleRef: named } : {}),
        worktree: useWorktree,
        explicitWorktreeFalse,
        ...(repositories ? { repositories } : {}),
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(visibility ? { visibility } : {}),
        ...(retryOf ? { retryOf } : {}),
        ...(after ? { after } : {}),
        ...(replaces ? { replaces } : {}),
        report: explicitReport !== false,
      })
    }
    if (retryOf) {
      throw new SessionToolError('invalid', 'retry_of applies only to work a Bot starts.')
    }
    if (after) {
      throw new SessionToolError('invalid', 'after applies only to work a Bot starts.')
    }
    if (visibility) {
      throw new SessionToolError('invalid', 'visibility applies only to work a Bot starts.')
    }
    if (baseBranch !== undefined && projectParam === null) {
      throw new SessionToolError('invalid', 'baseBranch requires a git project path or name.')
    }
    const effectiveWorktree = useWorktree || repositories !== undefined || baseBranch !== undefined

    // A started or child session may not spawn nested sub-sessions (max depth is 1), which rules
    // out loops across hosts; only a regular user session on a direct human user-prompt turn may
    // pass `detach: true` to create an independent top-level session with no parent/report chain.
    // A Bot work session (or Bot-bound Routine in a project) may start only a local sub-session
    // in that project.
    const isProjectBotRoutine =
      callerInfo?.origin === 'routine' &&
      this.deps.botIdOfSession?.(caller.sessionId) !== null &&
      this.deps.botIdOfSession?.(caller.sessionId) !== undefined
    if (callerInfo?.origin === 'bot_work' || isProjectBotRoutine) {
      if (remoteHost !== null || projectParam !== undefined) {
        throw new SessionToolError(
          'not_allowed',
          "A Bot work session in a project may only start a local sub-session inside that project; only work in the Bot's own folder may start work in another project or computer.",
        )
      }
    } else if (
      !detach &&
      callerInfo &&
      (callerInfo.startedBy !== null || callerInfo.parentId !== null)
    ) {
      const isUserChild = callerInfo.origin === undefined || callerInfo.origin === 'user'
      throw new SessionToolError(
        'not_allowed',
        isUserChild
          ? 'A child or derived session cannot start nested sub-sessions (max depth is 1). During a direct user-prompt turn, pass detach: true to start an independent top-level session instead.'
          : 'A session started by another session cannot start sessions (max depth is 1). Only a top-level user session can.',
      )
    }

    // Check optional working concurrency and unarchived child limits (detached top-level sessions
    // are not owned child sessions of the caller and bypass per-parent child limits).
    // Idle owned children named in `replaces` will be archived right after the replacement starts,
    // so exclude them from the pre-flight unarchived count only when they are actually eligible.
    const replaceableLocalIds = new Set<string>()
    if (!detach && replaces && replaces.length > 0) {
      for (const targetId of replaces) {
        const check = await this.parts.archive.checkOwnedIdleChildLocal(caller, ownerId, targetId)
        if (check.ok) replaceableLocalIds.add(check.session.id)
      }
    }
    // How many sessions a plugin may have is set on its page, and counted before its call gets here.
    const task: StartedTask = {
      ownerId,
      where: JSON.stringify([
        remoteHost?.hostId ?? null,
        projectParam === undefined ? caller.project : projectParam,
        asked ?? callerInfo?.agentId ?? null,
        pick.model ?? null,
        named ?? null,
      ]),
      prompt,
    }
    const startSlot =
      detach || callingPlugin(caller) !== null
        ? null
        : await this.parts.slots.reserveStartSlot(ownerId, replaceableLocalIds, task)

    if (remoteHost && remoteHost.hostId) {
      try {
        return await this.startRemote(caller, callerInfo, remoteHost, {
          projectParam,
          prompt,
          title: value,
          askedAgent: asked,
          pick,
          rawWantedMode,
          roleRef: named,
          worktree: effectiveWorktree,
          ...(repositories ? { repositories } : {}),
          ...(baseBranch !== undefined ? { baseBranch } : {}),
          ...(replaces ? { replaces } : {}),
          ...(detach ? { detach: true } : {}),
          report: reported,
          onStarted: (sessionId) => {
            this.parts.slots.noteStarted(sessionId, task)
            if (startSlot) this.parts.slots.releaseChildSlot(startSlot)
          },
        })
      } finally {
        if (startSlot) this.parts.slots.releaseChildSlot(startSlot)
      }
    }

    let role: KettuRole | null
    let set: string[]
    let left: string[]
    let target: AgentId
    let wanted: string | undefined
    let started: string
    try {
      // Local start, in this project or another local one.
      let targetProjectPath: string | null | undefined = undefined
      if (projectParam !== undefined) {
        if (projectParam === null) {
          targetProjectPath = null
        } else if (this.deps.dispatcher) {
          try {
            const local = await this.deps.dispatcher.localTarget()
            const resolved = this.deps.dispatcher.resolveProject(
              local,
              projectParam,
              caller.project,
            )
            targetProjectPath = resolved.path
          } catch (error) {
            mapHostError(error)
          }
        } else {
          targetProjectPath = projectParam
        }
      } else if (external) {
        if (caller.project !== '') {
          targetProjectPath = caller.project
        } else {
          throw invalid(
            'project is required when start_session is called without a project of its own. ' +
              'Pass a registered project path or name from list_targets, or null for a ' +
              'no-project scratch session.',
          )
        }
      }

      role = named === undefined ? null : await this.deps.role(named)
      if (named !== undefined && !role) {
        throw new SessionToolError(
          'not_found',
          `No role ${named}. list_agents lists the roles you can name.`,
        )
      }

      set = []
      left = []
      let agentId = asked
      const wantedAgent = role?.suggests.agent
      const suggested =
        wantedAgent === undefined ? null : this.parts.picks.startableAgent(wantedAgent)
      if (asked === undefined && wantedAgent !== undefined) {
        if (suggested) {
          agentId = suggested.id
          if (suggested.id !== callerInfo?.agentId) set.push(`the agent ${suggested.name}`)
        } else {
          left.push(`the agent ${wantedAgent}`)
        }
      }
      if (agentId !== undefined && agentId !== callerInfo?.agentId)
        this.parts.picks.checkAgent(agentId)
      const resolvedTarget = agentId ?? callerInfo?.agentId
      if (!resolvedTarget) {
        const configuredDefault = this.deps.defaultAgent?.()
        const defaultUsable = configuredDefault
          ? this.parts.picks.startableAgent(configuredDefault)
          : null
        const fallback =
          defaultUsable ??
          this.deps.agents().find((status) => toolAgentStatus(status) === 'ready') ??
          this.deps.agents().find((status) => {
            const state = toolAgentStatus(status)
            return state !== null && state !== 'not_installed'
          })
        if (!fallback) {
          throw new SessionToolError(
            'not_allowed',
            'No installed agent is available on this computer. Call list_agents to inspect agents.',
          )
        }
        target = fallback.id
        agentId = target
      } else {
        target = resolvedTarget
      }
      const resolvedWanted =
        rawWantedMode === undefined
          ? undefined
          : await this.parts.picks.resolveWantedMode(
              target,
              rawWantedMode,
              await this.parts.picks.standing(caller, target, {
                projectPath: targetProjectPath === undefined ? caller.project : targetProjectPath,
              }),
              caller,
            )
      wanted = resolvedWanted?.kind === 'ranked' ? resolvedWanted.mode : undefined
      const carried = external ? {} : this.deps.carried(caller.sessionId, target)
      const wished =
        role !== null && (wantedAgent === undefined || suggested?.id === target)
          ? await this.parts.picks.wishedPick(target, role.suggests, pick)
          : null
      let options: Record<string, string | boolean>
      if (wished && (wished.pick.model !== pick.model || wished.pick.effort !== pick.effort)) {
        try {
          options = await this.parts.picks.picked(target, carried, wished.pick)
          set.push(...wished.set)
        } catch (error) {
          if (!(error instanceof SessionToolError)) throw error
          left.push(...wished.set)
          options = await this.parts.picks.pickedOrCarried(target, carried, pick)
        }
      } else {
        options = await this.parts.picks.pickedOrCarried(target, carried, pick)
      }
      if (resolvedWanted?.kind === 'unranked') {
        options = { ...options, [resolvedWanted.optionId]: resolvedWanted.value }
      }
      left.push(...(wished?.left ?? []))

      const localFailureKey = this.parts.botMainStarts.startFailureKey(ownerId, null, target)
      const localAgentName =
        this.deps.agents().find((status) => status.id === target)?.name ??
        this.deps.agentLabel?.(target) ??
        target
      this.parts.botMainStarts.assertStartNotCoolingDown(localFailureKey, {
        agentName: localAgentName,
      })
      try {
        started = await this.deps.start(ownerId, {
          prompt,
          ...(value === undefined ? {} : { title: value }),
          ...(agentId === undefined ? {} : { agentId }),
          ...(wanted === undefined ? {} : { mode: wanted }),
          ...(role ? { role: role.ref } : {}),
          ...(targetProjectPath === undefined ? {} : { projectPath: targetProjectPath }),
          ...(effectiveWorktree ? { worktree: true } : {}),
          ...(repositories ? { repositories } : {}),
          ...(baseBranch !== undefined ? { baseBranch } : {}),
          ...(detach ? { detach: true } : {}),
          ...(caller.external ? { externalTitle: caller.external.label } : {}),
          options,
          report: reported,
        })
        this.parts.slots.noteStarted(started, task)
        this.parts.botMainStarts.noteStartSuccess(localFailureKey)
      } catch (error) {
        this.parts.botMainStarts.noteStartFailure(localFailureKey, error)
        if (
          error instanceof HostError &&
          (error.code === 'invalid_params' || error.code === 'git_error')
        ) {
          throw new SessionToolError('invalid', error.message)
        }
        throw error
      }
    } finally {
      if (startSlot) this.parts.slots.releaseChildSlot(startSlot)
    }
    const session = this.deps.info(started)
    if (!session) throw notFound(started)
    const current = await this.deps.mode(started)
    const choices = await this.deps.choices(started)
    const lowered = wanted !== undefined && current !== null && current.id !== wanted
    const loweredNote =
      lowered && wanted !== undefined
        ? await this.parts.picks.loweredText(
            caller,
            target,
            wanted,
            await this.parts.picks.standing(caller, target, { projectPath: session.projectPath }),
          )
        : ''
    const held = this.deps.held(started)
    const replaced = await this.parts.archive.archiveReplacedSubsessions(
      caller,
      ownerId,
      replaces,
      started,
      null,
    )
    const targetProject = session.projectOwner ?? session.projectPath
    const crossProject =
      !external &&
      caller.project !== '' &&
      (session.scratch === true ||
        (targetProject !== '' &&
          !samePath(targetProject, caller.project, process.platform as Platform)))
    const artifactHint = crossProject ? CROSS_PROJECT_ARTIFACT_HINT : ''
    return result(
      `Started ${detach ? 'independent top-level session ' : ''}"${titleOf(session)}" (id: ${session.id}, agent: ${session.agentId})${modeText(current)}${choicesText(choices)}${worktreeText(session)}.` +
        (role && set.length > 0 ? ` The role ${role.title} set ${listed(set)}.` : '') +
        (role && left.length > 0
          ? ` The role ${role.title} suggested ${listed(left)}, which is not available here, ` +
            'so the usual values apply.'
          : '') +
        loweredNote +
        (held
          ? ` ${PRODUCT_NAME} could not set every value it starts with, so its first message waits for ` +
            'the user in that session, and no report comes until they send it.'
          : detach
            ? ' It runs as an independent top-level session with no parent or report link.'
            : external
              ? ' Use get_session or read_session_history to check progress and read the reply.'
              : '') +
        replaced.textNote +
        artifactHint,
      {
        ...infoOf(session, ownerId, undefined, current, choices),
        ...(detach ? { detached: true } : {}),
        ...(lowered ? { mode_lowered: true } : {}),
        ...(held ? { held: true } : {}),
        ...(role ? { role: role.title } : {}),
        ...(replaced.archived.length > 0 ? { archived_replaced: replaced.archived } : {}),
        ...(replaced.skipped.length > 0 ? { skipped_replaced: replaced.skipped } : {}),
      },
    )
  }

  /** Starts a session on a paired host, with an inherited or named mode, a worktree and a report. */
  private async startRemote(
    caller: Caller,
    callerInfo: ToolSession | null,
    remoteHost: HostBridgeTarget,
    params: {
      projectParam: string | null | undefined
      prompt: string
      title?: string
      askedAgent?: AgentId
      pick: StartPick
      rawWantedMode?: string
      roleRef?: string
      worktree: boolean
      repositories?: string[]
      baseBranch?: string
      replaces?: string[]
      detach?: boolean
      report: boolean
      onStarted?: (sessionId: string) => void
    },
  ): Promise<CallToolResult> {
    const ownerId = this.parts.targets.ownerId(caller)
    const external = caller.external !== undefined
    const dispatcher = this.deps.dispatcher!
    let resolvedProject: { path: string | null; name: string | null }
    try {
      resolvedProject = dispatcher.resolveProject(remoteHost, params.projectParam, null)
    } catch (error) {
      mapHostError(error, { host: remoteHost })
    }

    let catalog: Awaited<ReturnType<SessionDispatcher['listRemoteAgents']>>
    try {
      catalog = await dispatcher.listRemoteAgents(remoteHost.hostId!, params.askedAgent)
    } catch (error) {
      mapHostError(error, { host: remoteHost })
    }
    const usable = catalog.agents.filter((a) => a.status !== 'not_installed')
    let chosenAgent: RemoteAgentCatalogEntry | undefined
    if (params.askedAgent) {
      chosenAgent = catalog.agents.find((a) => a.id === params.askedAgent)
      if (!chosenAgent) {
        throw new SessionToolError(
          'not_found',
          `No agent ${params.askedAgent} on "${remoteHost.name}". Call list_agents(host: "${remoteHost.hostId}") to see available agents.`,
        )
      }
      if (chosenAgent.status === 'not_installed') {
        throw new SessionToolError(
          'not_allowed',
          `${chosenAgent.name} is not installed on "${remoteHost.name}".`,
        )
      }
    } else {
      const preferredAgent = callerInfo?.agentId ?? this.deps.defaultAgent?.() ?? null
      const preferredHarness = preferredAgent ? harnessOf(preferredAgent) : null
      chosenAgent =
        (preferredAgent
          ? usable.find((a) => a.id === preferredAgent && a.status === 'ready')
          : undefined) ??
        (preferredHarness
          ? usable.find((a) => harnessOf(a.id) === preferredHarness && a.status === 'ready')
          : undefined) ??
        usable.find((a) => a.status === 'ready') ??
        usable[0]
      if (!chosenAgent) {
        throw new SessionToolError(
          'not_allowed',
          `No installed agent is available to start on "${remoteHost.name}".`,
        )
      }
    }

    const targetHarness = harnessOf(chosenAgent.id)
    const picked = remotePickedValues(chosenAgent, params.pick, remoteHost.name)
    if ('error' in picked) throw invalid(picked.error)
    const options: Record<string, string | boolean> = { ...picked.options }

    // Permission mode: honor explicit mode within caller ceiling and target capabilities;
    // when omitted, inherit the caller's effective permission tier (including Full access).
    let resolvedMode: ToolMode | null = null
    const { starter, scope } = await this.parts.picks.standing(caller, chosenAgent.id, {
      hostId: remoteHost.hostId,
    })
    const rankedTarget = this.parts.picks.isRankedTarget(targetHarness, chosenAgent)
    const allowRemoteFull = scope === 'same-scope' && chosenAgent.offersFullAccess
    const remoteCeiling: ModeRank =
      scope === 'same-scope'
        ? (starter ?? FULL_ACCESS_RANK)
        : (Math.min(starter ?? STARTED_MAX, STARTED_MAX) as ModeRank)
    const unrankedCap = unrankedCeiling(starter, scope)
    let remotePermissionMode: WorkflowPermissionMode | undefined
    if (params.rawWantedMode !== undefined) {
      if (!rankedTarget) {
        const unrankedModes = chosenAgent.modes ?? []
        if (unrankedModes.length === 0) {
          throw new SessionToolError(
            'not_allowed',
            `The mode of ${chosenAgent.name} on "${remoteHost.name}" cannot be chosen here. Leave mode out.`,
          )
        }
        const trimmed = params.rawWantedMode.trim()
        const lower = trimmed.toLowerCase()
        const matched =
          unrankedModes.find((m) => m.id === trimmed) ??
          unrankedModes.find((m) => m.id.toLowerCase() === lower || m.name.toLowerCase() === lower)
        if (!matched) {
          throw new SessionToolError(
            'not_allowed',
            `${chosenAgent.name} on "${remoteHost.name}" has no mode ${params.rawWantedMode}.`,
          )
        }
        if (!unrankedModeAllowed(matched.id, unrankedCap)) {
          throw new SessionToolError(
            'not_allowed',
            `${chosenAgent.name} on "${remoteHost.name}" mode ${matched.id} ${pastCeiling(caller, unrankedCap)}.`,
          )
        }
        options.mode = matched.id
        resolvedMode = { id: matched.id, name: matched.name }
        remotePermissionMode = isSafeUnrankedMode(matched.id)
          ? 'ask'
          : workflowPermissionForRank(unrankedCap)
      } else {
        const normalized = normalizeModeAlias(targetHarness, params.rawWantedMode)
        if (!startableModes(targetHarness, FULL_ACCESS_RANK).includes(normalized)) {
          throw new SessionToolError(
            'not_allowed',
            `${chosenAgent.name} on "${remoteHost.name}" has no mode ${params.rawWantedMode}.`,
          )
        }
        const allowed = startableModes(targetHarness, remoteCeiling, {
          allowFullAccess: allowRemoteFull,
        })
        const effective = allowed.includes(normalized)
          ? normalized
          : (startableModes(
              targetHarness,
              Math.min(remoteCeiling, modeRank(targetHarness, normalized) ?? 1) as ModeRank,
              { allowFullAccess: allowRemoteFull },
            ).at(-1) ?? normalized)
        options.mode = effective
        resolvedMode = { id: effective, name: modeLabel(targetHarness, effective).name }
        remotePermissionMode = workflowPermissionForRank(modeRank(targetHarness, effective) ?? 1)
      }
    } else if (rankedTarget && (starter !== null || params.detach)) {
      // A plugin's session starts as the user's own would there; an agent's, as the agent works.
      const inherited =
        callingPlugin(caller) === null
          ? inheritedMode(targetHarness, remoteCeiling, { allowFullAccess: allowRemoteFull })
          : startedMode(
              targetHarness,
              chosenAgent.startMode ?? defaultMode(targetHarness),
              remoteCeiling,
              { allowFullAccess: allowRemoteFull },
            )
      if (starter !== null) {
        options.mode = inherited
        resolvedMode = { id: inherited, name: modeLabel(targetHarness, inherited).name }
      }
      remotePermissionMode = workflowPermissionForRank(modeRank(targetHarness, inherited) ?? 1)
    } else if (!rankedTarget) {
      if (starter !== null || harnessOf(chosenAgent.id) === 'pi' || params.detach) {
        remotePermissionMode = workflowPermissionForRank(unrankedCap)
      }
    }

    const remoteFailureKey = this.parts.botMainStarts.startFailureKey(
      ownerId,
      remoteHost.hostId!,
      chosenAgent.id,
    )
    this.parts.botMainStarts.assertStartNotCoolingDown(remoteFailureKey, {
      agentName: chosenAgent.name,
      host: remoteHost,
    })

    let created: SessionSummary
    try {
      const started = await dispatcher.startRemoteFromTool({
        originSessionId: ownerId,
        targetHost: remoteHost,
        targetProjectPath: resolvedProject.path,
        targetProjectName: resolvedProject.name,
        agentId: chosenAgent.id,
        agentName: chosenAgent.name,
        prompt: params.prompt,
        ...(params.title ? { title: params.title } : {}),
        ...(Object.keys(options).length > 0 ? { options } : {}),
        ...(remotePermissionMode ? { permissionMode: remotePermissionMode } : {}),
        ...(params.roleRef ? { role: params.roleRef } : {}),
        worktree: params.worktree,
        ...(params.repositories ? { repositories: params.repositories } : {}),
        ...(params.baseBranch !== undefined ? { baseBranch: params.baseBranch } : {}),
        ...(params.detach ? { detach: true } : {}),
        report: params.report,
      })
      this.parts.botMainStarts.noteStartSuccess(remoteFailureKey)
      created = started.summary
      params.onStarted?.(created.id)
    } catch (error) {
      this.parts.botMainStarts.noteStartFailure(remoteFailureKey, error)
      mapHostError(error, { host: remoteHost })
    }

    const session = summaryToToolSession(created, !params.detach, ownerId)
    const effectiveProjectName =
      resolvedProject.path === null || created.scratch
        ? null
        : (remoteHost.projects.find((p) =>
            samePath(p.path, created.projectPath, remoteHost.platform),
          )?.name ??
          (samePath(resolvedProject.path, created.projectPath, remoteHost.platform)
            ? resolvedProject.name
            : basenameOf(created.projectPath)))
    const whereProject = effectiveProjectName ? ` / ${effectiveProjectName}` : ' (no project)'
    const replaced = await this.parts.archive.archiveReplacedSubsessions(
      caller,
      ownerId,
      params.replaces,
      created.id,
      remoteHost,
    )
    const artifactHint = !external && caller.project !== '' ? CROSS_HOST_ARTIFACT_HINT : ''
    const text =
      `Started ${params.detach ? 'independent top-level session ' : ''}"${titleOf(session)}" (id: ${session.id}, agent: ${session.agentId}) ` +
      `on "${remoteHost.name}"${whereProject}${modeText(resolvedMode)}${worktreeText(session)}. ` +
      (params.detach
        ? 'It runs as an independent top-level session with no parent or report link.'
        : external
          ? 'Use get_session or read_session_history to check progress and read the reply.'
          : `${PRODUCT_NAME} will report back when its turn ends; do not poll in a loop.`) +
      replaced.textNote +
      artifactHint
    return result(text, {
      ...infoOf(session, ownerId, undefined, resolvedMode, undefined, {
        hostId: remoteHost.hostId,
        hostName: remoteHost.name,
      }),
      ...(params.detach ? { detached: true } : {}),
      ...(replaced.archived.length > 0 ? { archived_replaced: replaced.archived } : {}),
      ...(replaced.skipped.length > 0 ? { skipped_replaced: replaced.skipped } : {}),
    })
  }
}
