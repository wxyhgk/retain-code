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
import { mapHostError, SessionToolError } from './errors'
import type { SessionToolParts } from './parts'
import { iso, listed, result } from './results'

export class BotMainStarts {
  private readonly now: () => number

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
            chosenModel = targetEntry?.models?.find(
              (m) =>
                m.id === remoteRole.model ||
                [m.id, m.name].some((v) => v.toLowerCase() === wantedModel),
            )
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
