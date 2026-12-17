// Settings changed elsewhere that running sessions have to take over.

import { isFullAccessMode } from '@shared/agents'
import { harnessOf, type AgentId, type ConfigOption } from '@shared/thread'
import { isValueOf } from '../agent-options'
import { HostError } from '../errors'
import { defaultMode, isRanked } from '../started-mode'
import type { SessionManagerDeps } from './deps'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

const PI_PERMISSION_MODES_CHANGED_REASON = 'pi permission modes changed'

export class SessionRefresh {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'mcp'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'models' | 'prepared' | 'release'>,
  ) {}

  /** The agent's configuration folder changed: its prepared sessions belong to the old one. */
  configChanged(agentId: AgentId): void {
    this.parts.models.clearModelsRefreshed(agentId)
    for (const live of [...this.core.live.values()]) {
      if (live.record.agentId === agentId && live.prepared)
        void this.parts.prepared.dropPrepared(live)
    }
  }

  /** The agent's start mode changed: its prepared sessions started in the old one. */
  startModeChanged(agentId: AgentId): void {
    this.configChanged(agentId)
  }

  /**
   * Pi's optional Kettu-managed permission modes toggled on or off: drop prepared Pi sessions and
   * recycle idle interactive Pi sessions so the next prompt starts with the updated setting.
   */
  piPermissionModesChanged(enabled: boolean): void {
    for (const live of [...this.core.live.values()]) {
      if (harnessOf(live.record.agentId) !== 'pi') continue
      if (live.prepared) {
        void this.parts.prepared.dropPrepared(live)
        continue
      }
      if (
        live.record.origin === 'routine' ||
        live.record.origin === 'task' ||
        live.record.origin === 'bot_work' ||
        live.routineScope !== null
      ) {
        continue
      }
      if (!enabled && live.thread.session.config.some((option) => option.category === 'mode')) {
        this.core.update(live, {
          config: live.thread.session.config.filter((option) => option.category !== 'mode'),
        })
      }
      if (live.saved && this.parts.release.holdReason(live) === null) {
        live.releaseAfterIdle = null
        this.parts.release.release(live, PI_PERMISSION_MODES_CHANGED_REASON)
      } else if (live.saved) {
        live.releaseAfterIdle = PI_PERMISSION_MODES_CHANGED_REASON
      }
    }
  }

  /**
   * Kettu's memory was turned on or off: every prepared session started with the old setting, and
   * an open session that takes it ahead of its prompts gets it with its next one.
   */
  memorySwitched(): void {
    for (const live of [...this.core.live.values()]) {
      if (live.prepared) void this.parts.prepared.dropPrepared(live)
      else if (live.record.memorySentTo !== undefined) {
        delete live.record.memorySentTo
        this.core.persist(live)
      }
    }
  }

  /**
   * The Marketplace's servers, their keys or its skills changed: the prepared sessions of each agent
   * for which `changed` holds started with the old ones. Open sessions keep theirs.
   */
  libraryChanged(changed: (agentId: AgentId) => boolean): void {
    const agentIds = new Set([...this.core.live.values()].map((live) => live.record.agentId))
    for (const agentId of agentIds) if (changed(agentId)) this.configChanged(agentId)
    this.libraryNotices()
  }

  /**
   * An attached session hears which of the library's servers were added or changed since its
   * agent attached, which reach it only when it attaches again.
   */
  private libraryNotices(): void {
    const print = this.deps.mcp?.libraryPrint
    if (!print) return
    for (const live of this.core.live.values()) {
      if (live.prepared || !live.libraryPrint || !live.connection) continue
      const before = live.libraryPrint
      const now = print(live.record)
      const changed = Object.keys(now).filter((name) => before[name] !== now[name])
      const shown = live.thread.session.mcpChanged ?? []
      if (changed.join('\0') !== shown.join('\0')) this.core.update(live, { mcpChanged: changed })
    }
  }

  /**
   * Use now: the session's agent lets go of it between turns, so its next attach, at the next
   * message or as the user types, has the library's servers as they are now. It does not attach
   * here, since a resumed Claude Code session only finishes attaching once a message is sent.
   */
  async applyLibrary(sessionId: string): Promise<void> {
    const live = this.core.live.get(sessionId)
    if (!live?.connection) return
    if (this.parts.release.holdReason(live) !== null) {
      throw new HostError('busy', 'The session is busy; use the servers once its turn ends')
    }
    this.core.update(live, { mcpChanged: [] })
    this.parts.release.release(live, 'library servers used now')
    await this.parts.release.releasing.get(live.id)
  }

  /**
   * Preserves the agent's non-full-access default mode value when caching options observed from a
   * session launched directly with `fullAccess: true`, so Full access never leaks into cached
   * defaults for later sessions.
   */
  defaultConfigForCache(
    agentId: AgentId,
    own: readonly ConfigOption[],
    cached: readonly ConfigOption[],
  ): ConfigOption[] {
    const harness = harnessOf(agentId)
    const fallback = isRanked(harness) ? defaultMode(harness) : null
    return own.map((option) => {
      if (option.category !== 'mode' || typeof option.value !== 'string') return option
      if (!isFullAccessMode(option.value)) return option
      const prev = cached.find((c) => c.id === option.id)?.value
      if (typeof prev === 'string' && !isFullAccessMode(prev) && isValueOf(option, prev)) {
        return { ...option, value: prev }
      }
      if (fallback !== null && isValueOf(option, fallback)) {
        return { ...option, value: fallback }
      }
      return option
    })
  }
}
