// When an agent's process stops or restarts on its own: the idle stop, and the restarts a change
// holds until its sessions go idle.

import type { AgentId } from '@shared/thread'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import type { AgentRun } from '../system/agent-process'

export class AgentIdle {
  constructor(
    private readonly deps: Pick<AgentManagerDeps, 'diagnostics'>,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      'antigravity' | 'configWatch' | 'processes' | 'status' | 'usageLimits'
    >,
  ) {}

  /** Arms or clears the idle stop after the agent's live session count changed. */
  sessionsChanged(agentId: AgentId): void {
    const slot = this.core.slots.get(agentId)
    if (!slot) return
    this.parts.usageLimits.scheduleDeferredLimitsFlush(slot)
    const live = this.core.hooks.liveSessions(agentId)
    if (live === 0 && slot.openCodeRestartPending && !this.core.stopped) {
      this.parts.configWatch.scheduleOpenCodePendingFlush(slot)
      return
    }
    const busy = (this.core.hooks.busySessions ?? this.core.hooks.liveSessions)(agentId)
    if (busy === 0 && slot.proxyRestartPending && !this.core.stopped) {
      this.parts.configWatch.scheduleProxyPendingFlush(slot)
      return
    }
    if (busy === 0 && slot.codexRestartPending && !this.core.stopped) {
      this.parts.configWatch.scheduleCodexPendingFlush(slot)
      return
    }
    if (
      !this.core.stopped &&
      ((busy === 0 && slot.claudeRefreshPending) || (live === 0 && slot.claudeRestartPending))
    ) {
      this.parts.configWatch.scheduleClaudePendingFlush(slot)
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
    this.parts.usageLimits.scheduleDeferredLimitsFlush(slot, true, becameIdle)
    if (slot.def.id === 'antigravity' && agyBusy === 0 && !this.core.stopped) {
      this.parts.antigravity.flushPendingAntigravityOptions(slot)
    }
    if (busy === 0 && slot.proxyRestartPending && !this.core.stopped) {
      this.parts.configWatch.scheduleProxyPendingFlush(slot)
    }
    if (busy === 0 && slot.codexRestartPending && !this.core.stopped) {
      this.parts.configWatch.scheduleCodexPendingFlush(slot)
    }
    if (
      !this.core.stopped &&
      ((busy === 0 && slot.claudeRefreshPending) ||
        (this.core.hooks.liveSessions(agentId) === 0 && slot.claudeRestartPending))
    ) {
      this.parts.configWatch.scheduleClaudePendingFlush(slot)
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
   * Probes whether a running shared agent connection still responds to lightweight control-plane
   * checks; immediately terminates and detaches the process if the probe times out.
   */
  async probeUnresponsive(agentId: AgentId, reason: string): Promise<boolean> {
    const slot = this.core.slots.get(agentId)
    if (!slot || this.core.stopped || slot.intentionalStop || slot.stopping) return false
    const runtime = slot.runtime
    const launched = slot.launched
    if (!runtime || !launched || runtime.connection.isClosed) return false
    if (!runtime.connection.probeLiveness) return false
    if (slot.livenessCheck) return slot.livenessCheck
    const check = (async (): Promise<boolean> => {
      const alive = await runtime.connection.probeLiveness!().catch(() => true)
      if (alive || this.core.stopped || slot.launched !== launched || runtime.connection.isClosed) {
        return false
      }
      await this.terminateUnresponsive(slot, launched, reason)
      return true
    })().finally(() => {
      if (slot.livenessCheck === check) slot.livenessCheck = null
    })
    slot.livenessCheck = check
    return check
  }

  /**
   * Force-terminates a wedged or runtime-panicked agent process immediately without waiting for
   * active sessions to go idle. Closes the connection first to unblock pending RPCs and leaves
   * `intentionalStop` false so `onExit`/`letGo` notifies sessions via `agentExited`. During a start
   * it fails that start, which ends the process itself. Null when nothing was done.
   */
  terminateUnresponsive(slot: Slot, launched: AgentRun, reason: string): Promise<void> | null {
    if (
      this.core.stopped ||
      slot.intentionalStop ||
      slot.stopping ||
      slot.launched !== launched ||
      slot.terminatingLaunched === launched
    ) {
      return null
    }
    if (slot.starting) {
      if (!slot.failStart) return null
      this.deps.diagnostics.event(slot.id, 'unhealthy start', reason)
      slot.failStart(reason)
      return Promise.resolve()
    }
    slot.terminatingLaunched = launched
    slot.unresponsiveReason = reason
    for (const timer of [slot.idleTimer, slot.progressTimer]) {
      if (timer) clearTimeout(timer)
    }
    slot.idleTimer = slot.progressTimer = null
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    this.deps.diagnostics.event(slot.id, 'unhealthy terminate', reason)
    this.deps.diagnostics.log(
      'warn',
      `${slot.name} became unresponsive (${reason}); terminating process`,
    )
    const connection = slot.runtime?.connection ?? null
    slot.state = 'stopping'
    this.parts.status.emit(slot)
    const stopRun = this.parts.processes
      .noteTree(launched)
      .then(() => launched.stop(this.parts.processes.tools()))
      .then((info) => {
        if (!launched.hasExited) this.parts.processes.letGo(slot, launched, info)
        return this.parts.processes.reapTree(slot, launched)
      })
    slot.stopping = stopRun
    connection?.close()
    return stopRun.finally(() => {
      if (slot.stopping === stopRun) slot.stopping = null
      if (slot.terminatingLaunched === launched) slot.terminatingLaunched = null
    })
  }
}
