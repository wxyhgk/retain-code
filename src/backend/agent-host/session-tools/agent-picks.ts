// Choosing what a started session runs with: the agent, its model, effort and service tier, and its
// permission mode, which never goes above the caller's.

import { PRODUCT_NAME } from '@shared/product'
import type { AgentStatus, RoleSuggests } from '@shared/agent-host'
import { type HarnessId, harnessOf } from '@shared/agents'
import type { RemoteAgentCatalogEntry } from '@shared/host-dispatch'
import type { AgentId } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { allowsBypassPermissions as allowsClaudeBypass } from '../claude/config'
import {
  defaultMode,
  FULL_ACCESS_RANK,
  isRanked,
  modeLabel,
  modeRank,
  normalizeModeAlias,
  type RankedHarness,
  startableModes,
  startedCeiling,
  type StartedScope,
  unrankedCeiling,
  unrankedModeAllowed,
} from '../turns/started-mode'
import {
  offered,
  type OfferedModel,
  pickedValues,
  type StartPick,
  unrankedModesOf,
} from '../turns/started-options'
import { invalid, SessionToolError } from './errors'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import { plainModelName } from '../turns/model-names'
import type { SessionToolsDeps } from './types'
import { toolAgentStatus } from './status'
import {
  type StandingTarget,
  type Standing,
  callingPlugin,
  pluginStanding,
  pastCeiling,
} from './plugin-caller'

export class AgentPicks {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'agentOptions'
      | 'agents'
      | 'defaultMode'
      | 'hasRawOptions'
      | 'info'
      | 'inheritanceScope'
      | 'isDirectUserTurn'
      | 'offersFullAccess'
      | 'optionsStale'
      | 'piPermissionModes'
      | 'plugins'
      | 'readOptions'
      | 'startMode'
      | 'starterRank'
    >,
  ) {}

  /** The start values with the model and effort asked for, checked against what the agent offers. */
  async picked(
    agentId: AgentId,
    carried: Record<string, string | boolean>,
    pick: StartPick,
  ): Promise<Record<string, string | boolean>> {
    const agentStatus = this.deps.agents().find((status) => status.id === agentId)
    const name = agentStatus?.name ?? agentId
    const skipOfficialProbe =
      agentStatus?.officialDisabled === true || agentStatus?.signIn === 'required'
    const hasCached = this.deps.hasRawOptions
      ? this.deps.hasRawOptions(agentId)
      : this.deps.agentOptions(agentId) !== null
    if (!skipOfficialProbe && (!hasCached || (await this.deps.optionsStale?.(agentId)))) {
      try {
        await this.deps.readOptions(agentId)
      } catch (error) {
        if (!this.deps.agentOptions(agentId)) {
          throw new SessionToolError(
            'not_allowed',
            `${PRODUCT_NAME} could not read the models of ${name}: ${(error as Error).message.replace(/\.$/, '')}. ` +
              'Leave model and effort out, or try again.',
          )
        }
      }
    }
    const options = this.deps.agentOptions(agentId)
    if (!options) {
      throw new SessionToolError(
        'not_allowed',
        `${PRODUCT_NAME} has not read the models of ${name} yet; it may need the user to sign in. ` +
          'Leave model and effort out.',
      )
    }
    const out = pickedValues(options, carried, pick, { id: agentId, name })
    if ('error' in out) throw invalid(out.error)
    return out.values
  }

  isRankedTarget(
    harness: HarnessId,
    remote?: Pick<RemoteAgentCatalogEntry, 'permissionModes'>,
  ): harness is RankedHarness {
    if (!isRanked(harness)) return false
    if (harness === 'pi') {
      return remote ? remote.permissionModes === true : this.deps.piPermissionModes?.() === true
    }
    return true
  }

  async agentModeOf(
    agentId: AgentId,
    callerId: string,
  ): Promise<{ mode: string; fromSettings: boolean } | null> {
    const harness = harnessOf(agentId)
    if (!this.isRankedTarget(harness)) return null
    const set = this.deps.startMode(agentId)
    if (set !== undefined) return { mode: set, fromSettings: true }
    const own = (await this.deps.defaultMode?.(agentId, callerId)) ?? defaultMode(harness)
    return { mode: own, fromSettings: false }
  }

  scopeOf(
    caller: Caller,
    target?: { projectPath?: string | null; hostId?: string | null },
  ): StartedScope {
    if (this.deps.inheritanceScope) {
      return this.deps.inheritanceScope(caller.sessionId, target ?? { projectPath: caller.project })
    }
    const info = this.deps.info(caller.sessionId)
    if (!info) return 'cross-scope'
    const isUserOrigin = info.origin === undefined || info.origin === 'user'
    if (!isUserOrigin) return 'cross-scope'
    // Top-level user sessions, and derived user sessions during a direct human user turn,
    // pass their live mode ceiling on across projects and hosts, Full access too.
    if (info.startedBy === null || this.deps.isDirectUserTurn?.(caller.sessionId) === true) {
      return 'same-scope'
    }
    return 'cross-scope'
  }

  /** How far a session the caller starts or switches may go. */
  async standing(caller: Caller, agentId: AgentId, target?: StandingTarget): Promise<Standing> {
    const pluginId = callingPlugin(caller)
    if (pluginId !== null) {
      const at = target ?? { projectPath: caller.project }
      return pluginStanding(this.deps.plugins?.(), pluginId, agentId, at)
    }
    return {
      starter: this.deps.starterRank(caller.sessionId),
      scope: this.scopeOf(caller, target),
    }
  }

  allowsFullAccess(agentId: AgentId): boolean {
    if (this.deps.offersFullAccess) return this.deps.offersFullAccess(agentId)
    return harnessOf(agentId) === 'claude-code' ? allowsClaudeBypass() : true
  }

  async modesOf(
    agentId: AgentId,
    caller: Caller,
    { starter, scope }: Standing,
  ): Promise<{ id: string; name: string; description: string }[]> {
    const harness = harnessOf(agentId)
    if (!this.isRankedTarget(harness)) {
      const unranked = unrankedModesOf(this.deps.agentOptions(agentId))
      if (!unranked) return []
      const ceiling = unrankedCeiling(starter, scope)
      return unranked.modes.filter((mode) => unrankedModeAllowed(mode.id, ceiling))
    }
    const allowFullAccess = this.allowsFullAccess(agentId)
    if (scope === 'same-scope') {
      const ceiling = startedCeiling(starter, harness, null, scope)
      return startableModes(harness, ceiling, { allowFullAccess }).map((id) => ({
        id,
        ...modeLabel(harness, id),
      }))
    }
    const resolved = await this.agentModeOf(agentId, caller.sessionId)
    const ceiling = startedCeiling(starter, harness, resolved?.mode ?? null, scope)
    return startableModes(harness, ceiling, { allowFullAccess }).map((id) => ({
      id,
      ...modeLabel(harness, id),
    }))
  }

  async loweredText(
    caller: Caller,
    agentId: AgentId,
    wanted: string,
    { starter, scope }: Standing,
  ): Promise<string> {
    const harness = harnessOf(agentId)
    if (!this.isRankedTarget(harness)) return ' That is narrower than asked.'
    const asked = modeRank(harness, wanted) ?? 1
    const reasons: string[] = []
    if (starter !== null && starter < asked) {
      reasons.push(
        callingPlugin(caller) === null
          ? 'your own mode allows no wider'
          : `the mode ${pastCeiling(caller, starter)}`,
      )
    }
    const inherits = scope === 'same-scope'
    if (!inherits) {
      if (asked === FULL_ACCESS_RANK) {
        reasons.push('full access is not inherited for this scope')
      }
      const resolved = await this.agentModeOf(agentId, caller.sessionId)
      if (resolved !== null && (modeRank(harness, resolved.mode) ?? 1) < asked) {
        const name = this.deps.agents().find((status) => status.id === agentId)?.name ?? agentId
        const label = modeLabel(harness, resolved.mode).name
        reasons.push(
          resolved.fromSettings
            ? `the user set ${name}'s new sessions to start in ${label} in Settings > Agents`
            : `${name} starts its sessions in ${label}, and the user set no mode for its new ` +
                'sessions in Settings > Agents',
        )
      }
    } else if (asked === FULL_ACCESS_RANK && !this.allowsFullAccess(agentId)) {
      const name = this.deps.agents().find((status) => status.id === agentId)?.name ?? agentId
      reasons.push(`${name} does not offer full access in this environment`)
    }
    return reasons.length === 0
      ? ' That is narrower than asked.'
      : ` That is narrower than asked: ${reasons.join(', and ')}.`
  }

  /**
   * Validates and normalizes the target mode. Ranked harnesses accept native mode IDs and cross-
   * harness aliases such as `"full-access"`; unranked harnesses with a native select mode option
   * (such as OpenCode `build`/`plan` or Cline `act`/`plan`) accept those native mode values too.
   */
  async resolveWantedMode(
    agentId: AgentId,
    value: string,
    { starter, scope }: Standing,
    caller: Caller,
  ): Promise<
    { kind: 'ranked'; mode: string } | { kind: 'unranked'; optionId: string; value: string }
  > {
    const harness = harnessOf(agentId)
    const agentStatus = this.deps.agents().find((status) => status.id === agentId)
    const name = agentStatus?.name ?? agentId
    if (!this.isRankedTarget(harness)) {
      const skipOfficialProbe =
        agentStatus?.officialDisabled === true || agentStatus?.signIn === 'required'
      const hasCached = this.deps.hasRawOptions
        ? this.deps.hasRawOptions(agentId)
        : this.deps.agentOptions(agentId) !== null
      if (!skipOfficialProbe && (!hasCached || (await this.deps.optionsStale?.(agentId)))) {
        await this.deps.readOptions(agentId).catch(() => {})
      }
      const unranked = unrankedModesOf(this.deps.agentOptions(agentId))
      if (!unranked) {
        throw new SessionToolError(
          'not_allowed',
          `The mode of ${name} cannot be chosen here. Leave mode out.`,
        )
      }
      const trimmed = value.trim()
      const lower = trimmed.toLowerCase()
      const matched =
        unranked.modes.find((m) => m.id === trimmed) ??
        unranked.modes.find((m) => m.id.toLowerCase() === lower || m.name.toLowerCase() === lower)
      if (!matched) {
        throw new SessionToolError(
          'not_allowed',
          `${name} has no mode ${value} that a session you start can have. ` +
            'list_agents gives the modes you can choose.',
        )
      }
      const ceiling = unrankedCeiling(starter, scope)
      if (!unrankedModeAllowed(matched.id, ceiling)) {
        throw new SessionToolError(
          'not_allowed',
          `${name} mode ${matched.id} ${pastCeiling(caller, ceiling)}. ` +
            'list_agents gives the modes you can choose.',
        )
      }
      return { kind: 'unranked', optionId: unranked.optionId, value: matched.id }
    }
    const normalized = normalizeModeAlias(harness, value)
    if (!startableModes(harness, FULL_ACCESS_RANK).includes(normalized)) {
      throw new SessionToolError(
        'not_allowed',
        `${name} has no mode ${value} that a session you start can have. ` +
          'list_agents gives the modes you can choose.',
      )
    }
    return { kind: 'ranked', mode: normalized }
  }

  checkAgent(agentId: AgentId): void {
    const agent = this.deps.agents().find((status) => status.id === agentId)
    const status = agent ? toolAgentStatus(agent) : null
    if (!agent || !status) {
      throw new SessionToolError(
        'not_found',
        `No agent ${agentId} can be started here. list_agents shows the ones that can.`,
      )
    }
    if (status === 'not_installed') {
      throw new SessionToolError(
        'not_allowed',
        `${agent.name} is not installed on this computer. list_agents shows the agents that can start.`,
      )
    }
  }

  startableAgent(value: string): AgentStatus | null {
    const usable = this.deps.agents().filter((status) => {
      const state = toolAgentStatus(status)
      return state !== null && state !== 'not_installed'
    })
    return (
      usable.find((status) => status.id === value) ??
      usable.find((status) => harnessOf(status.id) === value) ??
      null
    )
  }

  async wishedPick(
    agentId: AgentId,
    suggests: RoleSuggests,
    pick: StartPick,
  ): Promise<{ pick: StartPick; set: string[]; left: string[] }> {
    const wished: StartPick = { ...pick }
    const set: string[] = []
    const left: string[] = []
    if (suggests.model === undefined && suggests.effort === undefined) return { pick, set, left }
    const agentStatus = this.deps.agents().find((status) => status.id === agentId)
    const skipOfficialProbe =
      agentStatus?.officialDisabled === true || agentStatus?.signIn === 'required'
    const hasCached = this.deps.hasRawOptions
      ? this.deps.hasRawOptions(agentId)
      : this.deps.agentOptions(agentId) !== null
    if (!skipOfficialProbe && (!hasCached || (await this.deps.optionsStale?.(agentId)))) {
      await this.deps.readOptions(agentId).catch(() => {})
    }
    const offer = offered(this.deps.agentOptions(agentId))
    let chosen: OfferedModel | undefined
    if (pick.model === undefined && suggests.model !== undefined) {
      const wanted = suggests.model.toLowerCase()
      chosen = offer.models?.find((model) => {
        const bare = decodeProviderModelChoice(model.id)?.modelId
        const full = plainModelName(model.id)
        return (
          model.id === suggests.model ||
          bare === suggests.model ||
          [model.id, full, model.name, ...(bare ? [bare] : [])].some(
            (v) => v.toLowerCase() === wanted,
          )
        )
      })
      if (chosen) {
        wished.model = chosen.id
        set.push(`the model ${chosen.name}`)
      } else {
        left.push(`the model ${suggests.model}`)
      }
    }
    if (pick.effort === undefined && suggests.effort !== undefined) {
      const known = chosen?.efforts ?? offer.efforts
      const wanted = suggests.effort.toLowerCase()
      const match = known?.find((effort) => effort.toLowerCase() === wanted)
      if (known && !match) {
        left.push(`the effort ${suggests.effort}`)
      } else {
        wished.effort = match ?? suggests.effort
        set.push(`the effort ${wished.effort}`)
      }
    }
    return { pick: wished, set, left }
  }

  pickedOrCarried(
    agentId: AgentId,
    carried: Record<string, string | boolean>,
    pick: StartPick,
  ): Promise<Record<string, string | boolean>> {
    return pick.model === undefined && pick.effort === undefined && pick.serviceTier === undefined
      ? Promise.resolve(carried)
      : this.picked(agentId, carried, pick)
  }
}
