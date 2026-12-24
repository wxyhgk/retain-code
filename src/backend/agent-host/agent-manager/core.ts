// The state every part of the agent manager shares: the harnesses and their agents, the timings,
// whether the host is stopping, the session layer's hooks and the proxied fetch, with the lookups
// every part makes of an agent.

import { type AgentId, harnessOf } from '@shared/thread'
import { carriesAgents } from '../catalog'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import {
  AGENT_TIMINGS,
  type AgentManagerDeps,
  type AgentSessionHooks,
  type AgentTimings,
} from './deps'
import { Harness, Slot } from './slot'
import { registeredByDefault } from './program'
import { agentGone } from './errors'

export class AgentCore {
  /** By the harness's id, and by its agent's for one a plugin added. */
  readonly harnesses = new Map<AgentId, Harness>()
  readonly slots = new Map<AgentId, Slot>()
  readonly timings: AgentTimings
  stopped = false
  hooks: AgentSessionHooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  constructor(private readonly deps: Pick<AgentManagerDeps, 'catalog' | 'settings' | 'timings'>) {
    this.timings = { ...AGENT_TIMINGS, ...deps.timings }
    for (const def of deps.catalog) {
      const h = new Harness(def)
      this.harnesses.set(def.id, h)
      this.slots.set(def.id, new Slot(def.id, h, null))
    }
  }

  has(agentId: AgentId): boolean {
    const slot = this.slots.get(agentId)
    if (!slot) return false
    if (slot.added || slot.def.plugin) return true
    return registeredByDefault(slot.def.id, this.deps.settings().agents)
  }

  registeredSlot(agentId: AgentId): Slot {
    if (!this.has(agentId)) throw agentGone(agentId)
    return this.slot(agentId)
  }

  /** Whether the user turned the agent off: it keeps everything but never starts. */
  isDisabled(agentId: AgentId): boolean {
    return this.deps.settings().disabledAgents.includes(agentId)
  }

  /** Rejects with `agent_unavailable` while the agent is turned off. */
  assertEnabled(agentId: AgentId): void {
    if (!this.isDisabled(agentId)) return
    throw new HostError('agent_unavailable', t('agent.disabled', { agent: this.name(agentId) }), {
      agentId,
    })
  }

  /** The agent's name; a removed agent's sessions name its harness. */
  name(agentId: AgentId): string {
    return (
      this.slots.get(agentId)?.name ?? this.harnesses.get(harnessOf(agentId))?.def.name ?? agentId
    )
  }

  /** The agents of a harness, its default agent first. */
  agentsOf(h: Harness): Slot[] {
    return [...this.slots.values()].filter((slot) => slot.h === h)
  }

  slot(agentId: AgentId): Slot {
    const slot = this.slots.get(agentId)
    if (!slot) throw invalidParams(t('agent.unknown', { agent: agentId }))
    return slot
  }

  /** The harness's default agent, whose folder detection, installs and updates run with. */
  home(h: Harness): Slot {
    return this.slot(h.home)
  }

  /**
   * The agent's own folder, which Kettu sets in its harness's variable or flag: an added agent's,
   * or one a default agent was given before agents could be added; null at the harness's default.
   */
  chosenFolder(slot: Slot): string | null {
    if (!carriesAgents(slot.def)) return null
    if (slot.added) return slot.added.configDir
    if (!slot.def.configVariable) return null
    return this.deps.settings().agents[slot.def.id]?.configDir ?? null
  }

  /**
   * The home folder of an agent whose harness moves its folder with a flag, for its commands that
   * take none: its own folder; null for the user's home folder.
   */
  ownHome(slot: Slot): string | null {
    return slot.def.configFlag ? this.chosenFolder(slot) : null
  }
}
