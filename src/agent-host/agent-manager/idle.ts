// When an agent's process stops or restarts on its own: the idle stop, and the restarts a change
// holds until its sessions go idle.

import type { AgentId } from '@shared/thread'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

export class AgentIdle {
  constructor(
    private readonly deps: Pick<AgentManagerDeps, 'diagnostics'>,
    private readonly core: AgentCore,
    private readonly parts: Pick<AgentParts, 'antigravity' | 'externalConfig' | 'processes'>,
  ) {}

  /** Arms or clears the idle stop after the agent's live session count changed. */
  sessionsChanged(agentId: AgentId): void {
    const slot = this.core.slots.get(agentId)
    if (!slot) return
    this.parts.antigravity.scheduleDeferredLimitsFlush(slot)
    const live = this.core.hooks.liveSessions(agentId)
    if (live === 0 && slot.openCodeRestartPending && !this.core.stopped) {
      this.parts.externalConfig.scheduleOpenCodePendingFlush(slot)
      return
    }
    const busy = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(agentId)
    if (busy === 0 && slot.proxyRestartPending && !this.core.stopped) {
      this.scheduleProxyPendingFlush(slot)
      return
    }
    if (busy === 0 && slot.codexRestartPending && !this.core.stopped) {
      this.parts.externalConfig.scheduleCodexPendingFlush(slot)
      return
    }
    if (
      !this.core.stopped &&
      ((busy === 0 && slot.claudeRefreshPending) || (live === 0 && slot.claudeRestartPending))
    ) {
      this.parts.externalConfig.scheduleClaudePendingFlush(slot)
      return
    }
    if (live === 0 && slot.unhealthyRestartPending && !this.core.stopped) {
      this.scheduleUnhealthyPendingFlush(slot)
      return
    }
    if (slot.def.id === 'antigravity' && !this.core.stopped) {
      this.parts.antigravity.flushPendingAntigravityOptions(slot)
    }
    if (live > 0 || !slot.runtime) {
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer)
        slot.idleTimer = null
      }
      return
    }
    slot.idleTimer ??= setTimeout(() => {
      slot.idleTimer = null
      if (this.core.hooks.liveSessions(agentId) === 0 && !slot.signInAbort) {
        this.deps.diagnostics.event(agentId, 'idle stop')
        void this.parts.processes.stop(agentId)
      }
    }, this.core.timings.idleMs)
  }

  /**
   * Notifies the manager that a session of `agentId` changed its busy state (turn, approval, or
   * background work). Flushes any deferred Antigravity limits read once that account home is idle.
   */
  sessionActivityChanged(agentId: AgentId): void {
    const slot = this.core.slots.get(agentId)
    if (!slot) return
    const busy = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(agentId)
    const agyBusy =
      slot.def.id === 'antigravity'
        ? (
            this.core.hooks.activeTurnSessions ??
            this.core.hooks.busySessions ??
            this.core.hooks.liveSessions
          )(agentId)
        : busy
    const wasBusy = slot.agyWasBusy
    slot.agyWasBusy = agyBusy > 0
    const becameIdle = wasBusy && agyBusy === 0
    // When sessions become idle or pause into background wait, flush deferred reads and follow up
    // on expired or cooldown-eligible Antigravity limits.
    this.parts.antigravity.scheduleDeferredLimitsFlush(slot, true, becameIdle)
    if (slot.def.id === 'antigravity' && agyBusy === 0 && !this.core.stopped) {
      this.parts.antigravity.flushPendingAntigravityOptions(slot)
    }
    if (busy === 0 && slot.proxyRestartPending && !this.core.stopped) {
      this.scheduleProxyPendingFlush(slot)
    }
    if (busy === 0 && slot.codexRestartPending && !this.core.stopped) {
      this.parts.externalConfig.scheduleCodexPendingFlush(slot)
    }
    if (
      !this.core.stopped &&
      ((busy === 0 && slot.claudeRefreshPending) ||
        (this.core.hooks.liveSessions(agentId) === 0 && slot.claudeRestartPending))
    ) {
      this.parts.externalConfig.scheduleClaudePendingFlush(slot)
    }
    if (
      !this.core.stopped &&
      this.core.hooks.liveSessions(agentId) === 0 &&
      slot.unhealthyRestartPending
    ) {
      this.scheduleUnhealthyPendingFlush(slot)
    }
  }

  /**
   * Immediately recycles an unhealthy agent runtime when no sessions remain attached, or queues
   * an immediate recycle once the runtime becomes idle (instead of keeping it alive for `idleMs`).
   */
  async recycleUnhealthy(agentId: AgentId, reason = 'unhealthy subprocess'): Promise<void> {
    const slot = this.core.slots.get(agentId)
    if (!slot || !slot.runtime || this.core.stopped) return
    const live = this.core.hooks.liveSessions(agentId)
    const busy = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(agentId)
    if (live === 0 && busy === 0) {
      slot.unhealthyRestartPending = false
      this.deps.diagnostics.event(agentId, 'unhealthy recycle', reason)
      await this.parts.processes.stopProcess(slot)
      return
    }
    if (!slot.runtime.init.capabilities.closeSession) {
      slot.unhealthyRestartPending = true
    }
  }

  scheduleUnhealthyPendingFlush(slot: Slot): void {
    if (slot.unhealthyIdleFlush || this.core.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.unhealthyIdleFlush = (async () => {
      try {
        if (this.core.stopped || !slot.unhealthyRestartPending) return
        if (this.core.hooks.liveSessions(slot.id) > 0) return
        if ((this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(slot.id) > 0) return
        slot.unhealthyRestartPending = false
        if (slot.runtime) {
          this.deps.diagnostics.event(slot.id, 'unhealthy recycle', 'idle after poisoned state')
          await this.parts.processes.stopProcess(slot)
        }
      } finally {
        slot.unhealthyIdleFlush = null
      }
    })()
  }

  /**
   * Applies a proxy change for `slot` without interrupting running turns: drops prepared sessions,
   * releases idle sessions and stops an idle process now, or defers process recycling until all
   * busy turns finish.
   */
  async reconcileProxyRuntime(slot: Slot): Promise<void> {
    if (this.core.hooks.liveSessions(slot.id) > 0) {
      await this.core.hooks.accountChanged(slot.id)
    }
    if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
      await this.core.hooks.dropPrepared(slot.id)
    }
    if (!slot.runtime) {
      slot.proxyRestartPending = false
      return
    }
    if (this.core.hooks.liveSessions(slot.id) === 0) {
      slot.proxyRestartPending = false
      await this.parts.processes.stopProcess(slot)
      return
    }
    slot.proxyRestartPending = true
  }

  private scheduleProxyPendingFlush(slot: Slot): void {
    if (slot.proxyIdleFlush || this.core.stopped) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.proxyIdleFlush = (async () => {
      try {
        if (this.core.stopped || !slot.proxyRestartPending) return
        if ((this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(slot.id) > 0) return
        if (this.core.hooks.liveSessions(slot.id) > 0) {
          await this.core.hooks.accountChanged(slot.id)
        }
        if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
          await this.core.hooks.dropPrepared(slot.id)
        }
        if (this.core.hooks.liveSessions(slot.id) > 0) return
        slot.proxyRestartPending = false
        if (slot.runtime) await this.parts.processes.stopProcess(slot)
      } finally {
        slot.proxyIdleFlush = null
      }
    })()
  }
}
