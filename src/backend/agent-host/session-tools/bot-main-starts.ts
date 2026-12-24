// start_session from a Bot's main session: the work it hands to the Bot's dispatcher.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf } from '@shared/agents'
import {
  type BotHostTarget,
  botProjectBasename,
  type BotWorkVisibility,
  normalizeBotProjectPath,
  resolveOfflineBotProject,
} from '@shared/bots'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import type { AgentId } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import type { SessionDispatcher } from '../lifecycle/session-dispatcher'
import type { SessionToolsDeps } from './deps'
import { HostError } from '../errors'
import { formatPortErrorMessage, isPortError } from '@shared/port-rpc'
import { mapHostError, SessionToolError, type SessionToolErrorCode } from './errors'
import type { SessionToolParts } from './parts'
import { iso, listed, result } from './results'
import { decodeProviderModelChoice } from '@shared/agent-providers'

interface StartFailureRecord {
  failures: number[]
  cooldownUntil: number
  lastError: string
}

// Guards against runaway agent retry loops that repeatedly cold-start a harness after startup
// failures and trigger upstream auth/connection bursts.
const START_FAILURE_WINDOW_MS = 2 * 60 * 1000
const START_FAILURE_THRESHOLD = 3
const START_FAILURE_COOLDOWN_MS = 60 * 1000
const MAX_START_FAILURE_ENTRIES = 256

const NON_STORM_HOST_CODES: ReadonlySet<string> = new Set([
  'invalid_params',
  'not_found',
  'restricted',
  'forbidden',
  'terminal_not_allowed',
  'git_error',
  'busy',
  'conflict',
])

const NON_STORM_TOOL_CODES: ReadonlySet<SessionToolErrorCode> = new Set([
  'invalid',
  'not_found',
  'not_allowed',
  'busy',
  'limit',
])

function isStartupStormFailure(error: unknown): boolean {
  if (error instanceof SessionToolError) return !NON_STORM_TOOL_CODES.has(error.code)
  if (error instanceof HostError) return !NON_STORM_HOST_CODES.has(error.code)
  if (isPortError(error)) return !NON_STORM_HOST_CODES.has(error.code)
  return true
}

function summarizeStartFailure(error: unknown): string {
  const raw = formatPortErrorMessage(error).trim()
  if (!raw || raw === '[object Object]') return ''
  return raw.length > 240 ? `${raw.slice(0, 237)}...` : raw
}

export class BotMainStarts {
  readonly now: () => number
  private readonly startFailures = new Map<string, StartFailureRecord>()

  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'agentOptions'
      | 'agents'
      | 'botDispatch'
      | 'botTargets'
      | 'dispatcher'
      | 'info'
      | 'now'
      | 'role'
    >,
    private readonly parts: Pick<SessionToolParts, 'archive' | 'picks' | 'targets'>,
  ) {
    this.now = deps.now ?? Date.now
  }

  startFailureKey(ownerId: string, hostId: string | null, agentId: AgentId): string {
    return `${ownerId}\0${hostId ?? 'local'}\0${agentId}`
  }

  assertStartNotCoolingDown(
    key: string,
    target: { agentName: string; host?: HostBridgeTarget },
  ): void {
    const record = this.startFailures.get(key)
    if (!record) return
    const now = this.now()
    if (record.cooldownUntil > now) {
      const remainingSeconds = Math.max(1, Math.ceil((record.cooldownUntil - now) / 1000))
      const where = target.host ? ` on "${target.host.name}"` : ''
      const detail = record.lastError ? ` Latest error: ${record.lastError}` : ''
      throw new SessionToolError(
        'limit',
        `Paused starting ${target.agentName}${where} for ${remainingSeconds}s after ` +
          `${START_FAILURE_THRESHOLD} recent startup failures to avoid repeated agent cold-starts ` +
          `and upstream connection bursts.${detail} Fix the underlying issue or check with the ` +
          'user before retrying.',
        {
          reason: 'start_failure_cooldown',
          ...(target.host?.hostId ? { host_id: target.host.hostId } : {}),
          ...(target.host?.name ? { host_name: target.host.name } : {}),
        },
      )
    }
    if (record.cooldownUntil > 0) {
      this.startFailures.delete(key)
      return
    }
    const recent = record.failures.filter((at) => now - at < START_FAILURE_WINDOW_MS)
    if (recent.length === 0) {
      this.startFailures.delete(key)
    } else if (recent.length !== record.failures.length) {
      record.failures = recent
    }
  }

  noteStartSuccess(key: string): void {
    this.startFailures.delete(key)
  }

  noteStartFailure(key: string, error: unknown): void {
    if (!isStartupStormFailure(error)) return
    const now = this.now()
    const existing = this.startFailures.get(key)
    const failures = (existing?.failures ?? []).filter((at) => now - at < START_FAILURE_WINDOW_MS)
    failures.push(now)
    const lastError = summarizeStartFailure(error) || existing?.lastError || ''
    const cooldownUntil =
      failures.length >= START_FAILURE_THRESHOLD ? now + START_FAILURE_COOLDOWN_MS : 0
    this.startFailures.delete(key)
    this.startFailures.set(key, { failures, cooldownUntil, lastError })
    if (this.startFailures.size > MAX_START_FAILURE_ENTRIES) {
      const oldestKey = this.startFailures.keys().next().value
      if (oldestKey !== undefined) this.startFailures.delete(oldestKey)
    }
  }

  /** Dispatches `start_session` from a Bot main conversation through BotManager. */
  async startForBotMain(
    caller: Caller,
    botId: string,
    params: {
      remoteHost: HostBridgeTarget | null
      projectParam: string | null | undefined
      prompt: string
      title?: string
      agentId?: AgentId
      model: string | null
      effort: string | null
      mode?: string
      serviceTier?: string
      roleRef?: string
      worktree: boolean
      explicitWorktreeFalse: boolean
      repositories?: string[]
      visibility?: BotWorkVisibility
      fromFolderWork?: true
      retryOf?: string
      after?: string
      replaces?: string[]
    },
  ): Promise<CallToolResult> {
    let targetHost: HostBridgeTarget
    if (params.remoteHost) {
      targetHost = params.remoteHost
    } else if (this.deps.dispatcher) {
      const targets = await this.deps.dispatcher.listTargets()
      targetHost = targets[0]!
    } else {
      throw new SessionToolError('not_allowed', 'Target discovery is unavailable.')
    }
    let projectPath = ''
    let dispatchWorkspace = false
    let matchedExtraFolder: string | null = null
    let hostEntry: BotHostTarget | undefined
    const cleanParam = typeof params.projectParam === 'string' ? params.projectParam.trim() : ''
    if (cleanParam === '') {
      if (targetHost.hostId !== null) {
        // Never silently fall back to the first/only project on a paired remote computer.
        throw new SessionToolError(
          'invalid',
          `Specify an authorized project or extra folder path/name when targeting remote computer "${targetHost.name}". ` +
            "For non-project work that belongs to no project, omit host and omit project (or pass project: null) to run in this Bot's own workspace on the Home Host.",
        )
      }
      if (params.repositories && params.repositories.length > 0) {
        throw new SessionToolError('invalid', 'repositories requires a git project path or name.')
      }
      dispatchWorkspace = true
    } else if (this.deps.botTargets) {
      const botTargets = await this.deps.botTargets(botId, caller.sessionId)
      const entry = botTargets.find((h) => h.hostId === targetHost.hostId)
      hostEntry = entry
      if (entry?.extraFolders && entry.extraFolders.length > 0) {
        const wantKey = normalizeBotProjectPath(cleanParam, entry.platform)
        const lower = cleanParam.toLowerCase()
        const exactExtra = entry.extraFolders.find(
          (f) => normalizeBotProjectPath(f.path, entry.platform) === wantKey,
        )
        const byNameExtra =
          exactExtra ??
          entry.extraFolders.find((f) => {
            const label = f.name ?? botProjectBasename(f.path, entry.platform)
            return (
              label.toLowerCase() === lower ||
              botProjectBasename(f.path, entry.platform).toLowerCase() === lower
            )
          })
        if (byNameExtra) matchedExtraFolder = byNameExtra.path
      }
    }
    if (dispatchWorkspace) {
      projectPath = ''
    } else if (matchedExtraFolder !== null) {
      projectPath = matchedExtraFolder
    } else if (targetHost.hostId !== null && !targetHost.online) {
      // An offline computer lists no projects, so a name resolves against what the Bot knows there.
      const known = resolveOfflineBotProject(
        cleanParam,
        hostEntry ?? {
          name: targetHost.name,
          platform: targetHost.platform,
          projects: targetHost.projects,
        },
      )
      if (!known.ok) throw new SessionToolError('not_found', known.reason)
      projectPath = known.path
    } else if (this.deps.dispatcher) {
      try {
        const resolved = this.deps.dispatcher.resolveProject(targetHost, cleanParam, null)
        if (!resolved.path) {
          throw new SessionToolError('invalid', 'A registered project path or name is required.')
        }
        projectPath = resolved.path
      } catch (error) {
        mapHostError(error)
      }
    } else {
      projectPath = cleanParam
    }
    let resolvedAgentId = params.agentId
    let resolvedModel = params.model
    let resolvedEffort = params.effort
    let resolvedRoleRef: string | undefined
    let resolvedRoleTitle: string | undefined
    const roleSet: string[] = []
    const roleLeft: string[] = []
    if (params.roleRef !== undefined) {
      if (targetHost.hostId === null) {
        const role = await this.deps.role(params.roleRef)
        if (!role) {
          throw new SessionToolError(
            'not_found',
            `No role ${params.roleRef}. list_agents lists the roles you can name.`,
          )
        }
        resolvedRoleRef = role.ref
        resolvedRoleTitle = role.title
        const wantedAgent = role.suggests.agent
        const suggested =
          wantedAgent === undefined || typeof this.deps.agents !== 'function'
            ? null
            : this.parts.picks.startableAgent(wantedAgent)
        if (resolvedAgentId === undefined && wantedAgent !== undefined) {
          if (suggested) {
            resolvedAgentId = suggested.id
            roleSet.push(`the agent ${suggested.name}`)
          } else {
            roleLeft.push(`the agent ${wantedAgent}`)
          }
        }
        const effectiveTarget = resolvedAgentId ?? this.deps.info(caller.sessionId)?.agentId
        const fits = wantedAgent === undefined || suggested?.id === effectiveTarget
        if (fits && effectiveTarget && typeof this.deps.agentOptions === 'function') {
          const wished = await this.parts.picks.wishedPick(effectiveTarget, role.suggests, {
            model: resolvedModel ?? undefined,
            effort: resolvedEffort ?? undefined,
          })
          resolvedModel = wished.pick.model ?? null
          resolvedEffort = wished.pick.effort ?? null
          roleSet.push(...wished.set)
          roleLeft.push(...wished.left)
        }
      } else if (
        targetHost.online &&
        this.deps.dispatcher &&
        typeof this.deps.dispatcher.listRemoteAgents === 'function'
      ) {
        let catalog: Awaited<ReturnType<SessionDispatcher['listRemoteAgents']>>
        try {
          catalog = await this.deps.dispatcher.listRemoteAgents(targetHost.hostId, resolvedAgentId)
        } catch (error) {
          mapHostError(error)
        }
        const remoteRole = catalog.roles?.find((entry) => entry.id === params.roleRef)
        if (!remoteRole) {
          throw new SessionToolError(
            'not_found',
            `No role ${params.roleRef} on "${targetHost.name}". list_agents(host: "${targetHost.hostId}") lists the roles you can name.`,
          )
        }
        resolvedRoleRef = remoteRole.id
        resolvedRoleTitle = remoteRole.name
        const usable = catalog.agents.filter((entry) => entry.status !== 'not_installed')
        const suggested =
          remoteRole.agent === undefined
            ? null
            : (usable.find((entry) => entry.id === remoteRole.agent) ??
              usable.find((entry) => harnessOf(entry.id) === remoteRole.agent) ??
              null)
        if (resolvedAgentId === undefined && remoteRole.agent !== undefined) {
          if (suggested) {
            resolvedAgentId = suggested.id
            roleSet.push(`the agent ${suggested.name}`)
          } else {
            roleLeft.push(`the agent ${remoteRole.agent}`)
          }
        }
        const targetEntry = resolvedAgentId
          ? usable.find((entry) => entry.id === resolvedAgentId)
          : undefined
        const fits = remoteRole.agent === undefined || suggested?.id === targetEntry?.id
        if (fits) {
          let chosenModel: { id: string; name: string; efforts: string[] | null } | undefined
          if (resolvedModel === null && remoteRole.model !== undefined) {
            const wantedModel = remoteRole.model.toLowerCase()
            chosenModel = targetEntry?.models?.find((m) => {
              const bare = decodeProviderModelChoice(m.id)?.modelId
              return (
                m.id === remoteRole.model ||
                bare === remoteRole.model ||
                [m.id, m.name, ...(bare ? [bare] : [])].some((v) => v.toLowerCase() === wantedModel)
              )
            })
            if (chosenModel) {
              resolvedModel = chosenModel.id
              roleSet.push(`the model ${chosenModel.name}`)
            } else if (!targetEntry?.models) {
              resolvedModel = remoteRole.model
              roleSet.push(`the model ${remoteRole.model}`)
            } else {
              roleLeft.push(`the model ${remoteRole.model}`)
            }
          }
          if (resolvedEffort === null && remoteRole.effort !== undefined) {
            const knownEfforts = chosenModel?.efforts ?? targetEntry?.efforts ?? null
            const wantedEffort = remoteRole.effort.toLowerCase()
            const matchedEffort = knownEfforts?.find((e) => e.toLowerCase() === wantedEffort)
            if (knownEfforts && !matchedEffort) {
              roleLeft.push(`the effort ${remoteRole.effort}`)
            } else {
              resolvedEffort = matchedEffort ?? remoteRole.effort
              roleSet.push(`the effort ${resolvedEffort}`)
            }
          }
        }
      } else {
        resolvedRoleRef = params.roleRef
      }
    }
    const dispatchTitle = params.title ?? params.prompt.replace(/\s+/g, ' ').trim().slice(0, 80)
    const outcome = await this.deps.botDispatch!({
      botId,
      hostId: targetHost.hostId,
      projectPath,
      ...(dispatchWorkspace ? { workspace: true } : {}),
      title: dispatchTitle,
      prompt: params.prompt,
      ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
      ...(resolvedRoleRef ? { role: resolvedRoleRef } : {}),
      worktree: dispatchWorkspace ? false : params.worktree,
      ...(params.repositories ? { repositories: params.repositories } : {}),
      ...(params.visibility ? { visibility: params.visibility } : {}),
      sourceSessionId: caller.sessionId,
      ...(params.fromFolderWork ? { fromFolderWork: true as const } : {}),
      ...(params.retryOf ? { retryOf: params.retryOf } : {}),
      ...(params.after ? { after: params.after } : {}),
    })
    if (outcome.status === 'failed') {
      throw new SessionToolError('not_allowed', outcome.error ?? 'Failed to dispatch Bot session.')
    }
    const sessionId = outcome.sessionId ?? outcome.requestId
    const nowIso = iso(this.now())
    const isPending = outcome.status === 'waiting_host' || outcome.status === 'queued'
    const isWorkspaceRun = dispatchWorkspace || outcome.workspace === true
    const targetPlace = isWorkspaceRun ? `${outcome.projectName} workspace` : outcome.projectName
    const isolatedInWorktree =
      typeof outcome.branch === 'string' && outcome.branch !== ''
        ? true
        : isPending && outcome.worktree === true
    const worktreeForced = params.explicitWorktreeFalse && isolatedInWorktree
    const worktreeNote = worktreeForced
      ? (outcome.branch
          ? ` Note: worktree: false was overridden because write-capable Bot work in registered projects always isolates in a git worktree (branch: ${outcome.branch}).`
          : ' Note: worktree: false was overridden because write-capable Bot work in registered projects always isolates in a git worktree.') +
        ' To run directly in the project folder without a worktree, use a read-only grant, an authorized extra folder, or a regular user session.'
      : ''
    const baseMessage =
      outcome.status === 'waiting_host'
        ? `Target computer "${outcome.targetHostName}" is offline. Saved request ${outcome.requestId} for "${dispatchTitle}" on ${targetPlace} as waiting for the computer: it starts by itself once the computer is back online, or expires if it is not back within 24 hours, and the user is notified once at each. Kettu will report back when it finishes.`
        : outcome.status === 'queued' && outcome.waitsFor
          ? `Queued request ${outcome.requestId} for "${dispatchTitle}" on ${outcome.targetHostName} / ${targetPlace}; it starts once request ${outcome.waitsFor} is done, and fails if that is not done. Kettu will report back when it finishes.`
          : outcome.status === 'queued'
            ? `Concurrency limit reached. Queued request ${outcome.requestId} for "${dispatchTitle}" on ${outcome.targetHostName} / ${targetPlace}.`
            : `Started "${dispatchTitle}" (id: ${sessionId}, request: ${outcome.requestId}) on "${outcome.targetHostName}" / ${targetPlace}. Kettu will report back when it finishes.`
    const replaced = await this.parts.archive.archiveReplacedSubsessions(
      caller,
      this.parts.targets.ownerId(caller),
      params.replaces,
      outcome.sessionId,
      params.remoteHost,
    )
    const roleNote =
      (resolvedRoleTitle && roleSet.length > 0
        ? ` The role ${resolvedRoleTitle} set ${listed(roleSet)}.`
        : '') +
      (resolvedRoleTitle && roleLeft.length > 0
        ? ` The role ${resolvedRoleTitle} suggested ${listed(roleLeft)}, which is not available here, ` +
          'so the usual values apply.'
        : '')
    return result(`${baseMessage}${roleNote}${worktreeNote}${replaced.textNote}`, {
      id: sessionId,
      request_id: outcome.requestId,
      title: dispatchTitle,
      agent: resolvedAgentId ?? 'auto',
      status: isPending ? 'starting' : 'running',
      updated_at: nowIso,
      parent_id: null,
      started_by_you: true,
      is_you: false,
      archived: false,
      host_id: targetHost.hostId,
      host_name: outcome.targetHostName,
      project: outcome.projectPath ?? projectPath,
      ...(resolvedRoleTitle ? { role: resolvedRoleTitle } : {}),
      ...(worktreeForced ? { worktree_forced: true } : {}),
      ...(replaced.archived.length > 0 ? { archived_replaced: replaced.archived } : {}),
      ...(replaced.skipped.length > 0 ? { skipped_replaced: replaced.skipped } : {}),
    })
  }
}
