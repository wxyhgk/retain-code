// The list_targets and list_agents tools: the hosts, projects and agents a session can start
// sessions with.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf } from '@shared/agents'
import { botProjectBasename } from '@shared/bots'
import type { HostBridgeTarget, RemoteAgentCatalogEntry } from '@shared/host-dispatch'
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
import { offered, type OfferedModel, type OfferedServiceTier } from '../turns/started-options'
import { agent, type Args, hostArg } from './args'
import type { SessionToolsDeps } from './deps'
import { mapHostError, SessionToolError } from './errors'
import type { SessionToolParts } from './parts'
import { modelsText, result } from './results'
import { toolAgentStatus, type ToolAgentStatus } from './rules'

export class AgentLists {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'agentOptions'
      | 'agents'
      | 'botIdOfSession'
      | 'botTargets'
      | 'dispatcher'
      | 'hasRawOptions'
      | 'info'
      | 'optionsStale'
      | 'readOptions'
      | 'roles'
      | 'starterRank'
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
        projects: t.projects,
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
          t.projects.length > 0
            ? t.projects.map((p) => `${p.name} (${p.path})`).join(', ')
            : '(none)'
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
      projects: t.projects,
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
        t.projects.length > 0 ? t.projects.map((p) => `${p.name} (${p.path})`).join(', ') : '(none)'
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
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    if (remoteHost && remoteHost.hostId) {
      return this.listRemoteAgents(caller, remoteHost, only)
    }

    const own = this.deps.info(caller.sessionId)?.agentId
    const starter = this.deps.starterRank(caller.sessionId)
    const scope = this.parts.picks.scopeOf(caller)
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
          modes: await this.parts.picks.modesOf(status.id, starter, caller, scope),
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
    return this.formatAgentList(agents, roles)
  }

  private async listRemoteAgents(
    caller: Caller,
    remoteHost: HostBridgeTarget,
    only: AgentId | undefined,
  ): Promise<CallToolResult> {
    let catalog: Awaited<ReturnType<SessionDispatcher['listRemoteAgents']>>
    try {
      catalog = await this.deps.dispatcher!.listRemoteAgents(remoteHost.hostId!, only)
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
    const scope = this.parts.picks.scopeOf(caller, { hostId: remoteHost.hostId })
    const starter = this.deps.starterRank(caller.sessionId)
    const agents = filtered.map((entry: RemoteAgentCatalogEntry) => {
      const harness = harnessOf(entry.id)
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
    })
    return this.formatAgentList(agents, catalog.roles, remoteHost.name)
  }

  private formatAgentList(
    agents: {
      id: string
      name: string
      harness: string
      is_you: boolean
      status: ToolAgentStatus
      modes: { id: string; name: string; description: string }[]
      models: OfferedModel[] | null
      efforts: string[] | null
      service_tiers?: OfferedServiceTier[] | null
    }[],
    roles: {
      id: string
      name: string
      description: string
      agent?: string
      model?: string
      effort?: string
    }[],
    hostLabel?: string,
  ): CallToolResult {
    const roleLines = roles.map((role) => {
      const details = [
        role.description || null,
        role.agent ? `agent: ${role.agent}` : null,
        role.model ? `model: ${role.model}` : null,
        role.effort ? `effort: ${role.effort}` : null,
      ].filter((part): part is string => part !== null)
      return details.length > 0
        ? `${role.id}: ${role.name} (${details.join('; ')})`
        : `${role.id}: ${role.name}`
    })
    const where = hostLabel ? ` on "${hostLabel}"` : ' here'
    const text =
      agents.length === 0
        ? `No agent can be started${where}.`
        : agents
            .map(
              (item) =>
                `${item.id}: ${item.name} (${item.harness}), ${item.status}` +
                (item.is_you ? ', yours' : '') +
                (item.modes.length > 0 ? `; modes ${item.modes.map((m) => m.id).join(', ')}` : '') +
                (item.models
                  ? `; models ${modelsText(item.models)}`
                  : item.efforts
                    ? `; efforts ${item.efforts.join(', ')}`
                    : '') +
                (item.service_tiers && item.service_tiers.length > 0
                  ? `; service_tiers ${item.service_tiers
                      .map((tier) =>
                        tier.name !== tier.id ? `${tier.id} (${tier.name})` : tier.id,
                      )
                      .join(', ')}`
                  : ''),
            )
            .join('\n')
    const header = hostLabel ? `Agents on "${hostLabel}":\n${text}` : text
    return result(roleLines.length > 0 ? `${header}\nRoles:\n${roleLines.join('\n')}` : header, {
      agents,
      roles,
    })
  }
}
