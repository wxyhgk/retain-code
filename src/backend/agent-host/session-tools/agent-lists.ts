// The list_targets and list_agents tools: the hosts, projects and agents a session can start
// sessions with.

import { PRODUCT_NAME } from '@shared/product'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf } from '@shared/agents'
import { botProjectBasename } from '@shared/bots'
import type {
  HostBridgeTarget,
  RemoteAgentCatalogEntry,
  HostBridgeRef,
} from '@shared/host-dispatch'
import type { AgentId } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import type { SessionDispatcher } from '../lifecycle/session-dispatcher'
import {
  FULL_ACCESS_RANK,
  modeLabel,
  type ModeRank,
  startableModes,
  unrankedCeiling,
  unrankedModeAllowed,
} from '../turns/started-mode'
import { offered } from '../turns/started-options'
import { agent, type Args, hostArg, limitsArg } from './args'
import { mapHostError, SessionToolError } from './errors'
import type { SessionToolParts } from './parts'
import type { SessionToolsDeps } from './types'
import { result, formatStructuredTargetProject, formatTargetProjectText } from './text'
import { toolAgentStatus } from './status'
import { agentListText } from './agent-list'

export class AgentLists {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'agentOptions'
      | 'agents'
      | 'botIdOfSession'
      | 'botTargets'
      | 'cameThroughChannel'
      | 'dispatcher'
      | 'hasRawOptions'
      | 'info'
      | 'optionsStale'
      | 'planLimits'
      | 'readOptions'
      | 'roles'
    >,
    private readonly parts: Pick<SessionToolParts, 'picks' | 'targets'>,
  ) {}

  /** Lists local and paired remote computers with projects (and extra folders for Bot main sessions). */
  async listTargets(caller: Caller): Promise<CallToolResult> {
    const callerInfo = this.deps.info(caller.sessionId)
    // A Bot's sessions see only the computers, projects and folders it is granted.
    const botMainId =
      (callerInfo?.origin === 'bot_main' ||
        callerInfo?.origin === 'bot_work' ||
        callerInfo?.origin === 'routine') &&
      this.deps.botIdOfSession &&
      this.deps.botTargets
        ? this.deps.botIdOfSession(caller.sessionId)
        : null
    if (botMainId && this.deps.botTargets) {
      const botTargets = await this.deps.botTargets(botMainId, caller.sessionId)
      const structured = botTargets.map((t) => ({
        host_id: t.hostId,
        name: t.name,
        platform: t.platform,
        online: t.online,
        self: t.self,
        working_sessions: t.load?.workingSessions ?? null,
        projects: t.projects.map(formatStructuredTargetProject),
        ...(t.extraFolders && t.extraFolders.length > 0
          ? {
              extra_folders: t.extraFolders.map((f) => ({
                path: f.path,
                name: f.name ?? botProjectBasename(f.path, t.platform),
                access: f.access,
              })),
            }
          : {}),
        agents: t.agents.map((a) => ({
          id: a.id,
          name: a.name,
          status: a.ready ? 'ready' : 'unavailable',
        })),
      }))
      const lines = botTargets.map((t) => {
        const idLabel = t.hostId ?? 'local'
        const tag = t.self ? 'this computer' : 'paired remote'
        const load = t.load ? `, working: ${t.load.workingSessions}` : ''
        const projects =
          t.projects.length > 0 ? t.projects.map(formatTargetProjectText).join(', ') : '(none)'
        const extraLine =
          t.extraFolders && t.extraFolders.length > 0
            ? `\n  extra_folders: ${t.extraFolders
                .map(
                  (f) =>
                    `${f.name ?? botProjectBasename(f.path, t.platform)} (${f.path}, ${f.access === 'write' ? 'read-write' : 'read-only'})`,
                )
                .join(', ')}`
            : ''
        const agents =
          t.agents.length > 0
            ? t.agents.map((a) => `${a.id}${a.ready ? '' : ' [not ready]'}`).join(', ')
            : '(none)'
        return (
          `- ${t.name} [host: ${idLabel}, ${tag}, ${t.platform}, ${t.online ? 'online' : 'offline'}${load}]\n` +
          `  projects: ${projects}${extraLine}\n` +
          `  agents: ${agents}`
        )
      })
      const workspaceHint =
        "For non-project tasks (e.g. SSH/server/Docker ops or general work), omit project (or pass project: null) on this computer to run in this Bot's own workspace instead of picking an unrelated project."
      const textOut = lines.length > 0 ? `${lines.join('\n')}\n\n${workspaceHint}` : workspaceHint
      return result(textOut, { targets: structured })
    }

    let targets: HostBridgeTarget[]
    if (this.deps.dispatcher) {
      targets = await this.deps.dispatcher.listTargets()
    } else {
      const agents = this.deps.agents().flatMap((status) => {
        const state = toolAgentStatus(status)
        if (!state) return []
        return [
          {
            id: status.id,
            name: status.name,
            harnessId: status.harnessId,
            harnessName: status.harnessName,
            ready: state === 'ready',
            status: state,
            mcp: status.kettuServer?.runs !== false && status.capabilities?.mcpHttp !== false,
          },
        ]
      })
      targets = [
        {
          hostId: null,
          name: 'This computer',
          platform:
            process.platform === 'win32'
              ? 'win32'
              : process.platform === 'linux'
                ? 'linux'
                : 'darwin',
          online: true,
          self: true,
          projects: [],
          agents,
          load: { cpuPct: null, memPct: null, workingSessions: 0 },
        },
      ]
    }
    const structured = targets.map((t) => ({
      host_id: t.hostId,
      name: t.name,
      platform: t.platform,
      online: t.online,
      self: t.self,
      working_sessions: t.load?.workingSessions ?? null,
      projects: t.projects.map(formatStructuredTargetProject),
      agents: t.agents.map((a) => ({
        id: a.id,
        name: a.name,
        harness: a.harnessName,
        status: a.status,
      })),
    }))
    const lines = targets.map((t) => {
      const idLabel = t.hostId ?? 'local'
      const tag = t.self ? 'this computer' : 'paired remote'
      const load = t.load ? `, working: ${t.load.workingSessions}` : ''
      const projects =
        t.projects.length > 0 ? t.projects.map(formatTargetProjectText).join(', ') : '(none)'
      const agents =
        t.agents.length > 0
          ? t.agents.map((a) => `${a.id}${a.status === 'ready' ? '' : ` [${a.status}]`}`).join(', ')
          : '(none)'
      return (
        `- ${t.name} [host: ${idLabel}, ${tag}, ${t.platform}, ${t.online ? 'online' : 'offline'}${load}]\n` +
        `  projects: ${projects}\n` +
        `  agents: ${agents}`
      )
    })
    return result(lines.join('\n'), { targets: structured })
  }

  async listAgents(caller: Caller, o: Args): Promise<CallToolResult> {
    const only = agent(o)
    const asked = limitsArg(o)
    const withLimits = asked && this.mayReadLimits(caller)
    const refused = asked && !withLimits ? 'Plan limits are not available to this session.' : null
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    if (remoteHost && remoteHost.hostId) {
      return this.listRemoteAgents(caller, remoteHost, only, withLimits, refused)
    }

    const own = this.deps.info(caller.sessionId)?.agentId
    const listed = this.deps
      .agents()
      .filter((status) => only === undefined || status.id === only)
      .flatMap((status) => {
        const state = toolAgentStatus(status)
        return state ? [{ status, state }] : []
      })
    if (only !== undefined && listed.length === 0) {
      throw new SessionToolError(
        'not_found',
        `No agent ${only} can be started here. list_agents without agent lists the ones that can.`,
      )
    }
    for (const { status, state } of listed) {
      if (state !== 'ready') continue
      if (status.officialDisabled === true || status.signIn === 'required') continue
      const hasCached = this.deps.hasRawOptions
        ? this.deps.hasRawOptions(status.id)
        : this.deps.agentOptions(status.id) !== null
      const missing =
        (only !== undefined || status.harnessId === 'cursor' || status.harnessId === 'hermes') &&
        !hasCached
      const stale = !missing && ((await this.deps.optionsStale?.(status.id)) ?? false)
      if (missing || stale) {
        await this.deps.readOptions(status.id).catch(() => {})
      }
    }
    const agents = await Promise.all(
      listed.map(async ({ status, state }) => {
        const offer = offered(this.deps.agentOptions(status.id))
        return {
          id: status.id,
          name: status.name,
          harness: status.harnessName,
          is_you: status.id === own,
          status: state,
          modes: await this.parts.picks.modesOf(
            status.id,
            caller,
            await this.parts.picks.standing(caller, status.id),
          ),
          models: offer.models,
          efforts: offer.efforts,
          ...(offer.serviceTiers ? { service_tiers: offer.serviceTiers } : {}),
        }
      }),
    )
    const roles = (await this.deps.roles()).map((role) => ({
      id: role.ref,
      name: role.title,
      description: role.description,
      ...role.suggests,
    }))
    return agentListText(agents, roles, {
      limits: withLimits ? this.deps.planLimits?.(only) : undefined,
      note: refused,
    })
  }

  /** Whether the caller may see plan limits: a Kettu session no channel or client outside opened. */
  private mayReadLimits(caller: Caller): boolean {
    return !caller.external && this.deps.cameThroughChannel?.(caller.sessionId) === false
  }

  private async listRemoteAgents(
    caller: Caller,
    remoteHost: HostBridgeRef,
    only: AgentId | undefined,
    withLimits: boolean,
    refused: string | null,
  ): Promise<CallToolResult> {
    let catalog: Awaited<ReturnType<SessionDispatcher['listRemoteAgents']>>
    try {
      catalog = await this.deps.dispatcher!.listRemoteAgents(
        remoteHost.hostId!,
        only,
        ...(withLimits ? [true] : []),
      )
    } catch (error) {
      mapHostError(error)
    }
    const filtered = catalog.agents.filter((entry) => only === undefined || entry.id === only)
    if (only !== undefined && filtered.length === 0) {
      throw new SessionToolError(
        'not_found',
        `No agent ${only} can be started on "${remoteHost.name}". Call list_agents(host: "${remoteHost.hostId}") to inspect available agents.`,
      )
    }
    const agentOf = async (entry: RemoteAgentCatalogEntry) => {
      const harness = harnessOf(entry.id)
      const { starter, scope } = await this.parts.picks.standing(caller, entry.id, {
        hostId: remoteHost.hostId,
      })
      const modes = this.parts.picks.isRankedTarget(harness, entry)
        ? startableModes(
            harness,
            scope === 'same-scope'
              ? (starter ?? FULL_ACCESS_RANK)
              : (Math.min(starter ?? 3, 3) as ModeRank),
            {
              allowFullAccess: scope === 'same-scope' && entry.offersFullAccess,
            },
          ).map((id) => ({ id, ...modeLabel(harness, id) }))
        : (entry.modes ?? []).filter((mode) =>
            unrankedModeAllowed(mode.id, unrankedCeiling(starter, scope)),
          )
      return {
        id: entry.id,
        name: entry.name,
        harness: entry.harnessName,
        is_you: false,
        status: entry.status,
        modes,
        models: entry.models,
        efforts: entry.efforts,
        ...(entry.serviceTiers ? { service_tiers: entry.serviceTiers } : {}),
      }
    }
    const agents = await Promise.all(filtered.map(agentOf))
    const old = withLimits && !catalog.limits
    return agentListText(agents, catalog.roles, {
      hostLabel: remoteHost.name,
      limits: withLimits ? catalog.limits : undefined,
      note: old
        ? `"${remoteHost.name}" runs an older ${PRODUCT_NAME} that does not share plan limits; update it there.`
        : refused,
    })
  }
}
