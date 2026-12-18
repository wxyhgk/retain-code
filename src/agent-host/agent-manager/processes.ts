// An agent's processes and their stop: the process trees, the processes a stop did not end, and
// the host's quit.

import type { AgentProcess } from '@shared/host-control'
import type { AgentId } from '@shared/thread'
import type { AgentRun, ExitInfo, SpawnedAgent } from '../agent-process'
import { HostedRun, type HostedRunHooks } from '../hosted-run'
import { QUIT_REASON, type ToolOptions } from '../process-tree'
import type { AgentManagerDeps } from './deps'
import { describeExit } from './launch'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

// A stop waits this long at most for a hidden session's removal, well under the 6 s main gives
// the host to stop on quit; removing takes milliseconds unless the agent hangs.
const REMOVAL_WAIT_MS = 1_000

/** Waits for `promise`, which never rejects, for at most `ms`. */
function settledWithin(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  return Promise.race([
    promise,
    new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export class AgentProcesses {
  /** Processes their stop did not end, kept listed and reaped at quit until they exit. */
  readonly givenUp = new Map<AgentRun, Slot>()

  constructor(
    private readonly deps: Pick<AgentManagerDeps, 'diagnostics' | 'processes' | 'trees'>,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'antigravity'
      | 'autoUpdates'
      | 'externalConfig'
      | 'launch'
      | 'limits'
      | 'status'
      | 'updateChecks'
      | 'versions'
    >,
  ) {}

  /** How a run in the host records and stops the processes it spawns, as the agent's own. */
  hostedHooks(slot: Slot): HostedRunHooks {
    const { diagnostics } = this.deps
    const agentId = slot.id
    return {
      stderr: (text) => this.parts.launch.onStderr(slot, text),
      event: (event, detail) => diagnostics.event(agentId, event, detail),
      spawned: (child) => {
        if (child.pid !== null) {
          this.deps.trees?.launched({ pid: child.pid, startedAt: child.startedAt })
        }
        this.emitProcesses()
      },
      exited: (child, info, aborted) => {
        if (
          !slot.intentionalStop &&
          !aborted &&
          (info.code !== 0 || info.signal !== null || info.error !== undefined)
        ) {
          slot.lastChildExit = { at: Date.now(), info }
        }
        void this.reapTree(slot, child)
        this.givenUp.delete(child)
        this.emitProcesses()
      },
      stop: (child, tools) => this.stopChild(slot, child, tools),
    }
  }

  /** Stops a process a run in the host spawned as `stopProcess` stops an agent's own. */
  private async stopChild(slot: Slot, child: SpawnedAgent, tools: ToolOptions): Promise<void> {
    await this.noteTree(child)
    const info = await child.stop(tools)
    if (!child.hasExited) {
      const { diagnostics } = this.deps
      diagnostics.event(slot.id, 'stop failed', describeExit(info))
      diagnostics.log('warn', `A process ${slot.name} ran did not stop: ${describeExit(info)}`)
      this.givenUp.set(child, slot)
      this.emitProcesses()
    }
    await this.reapTree(slot, child)
  }

  /** The agent's process, or the processes its run in the host spawned. */
  processesOf(slot: Slot): AgentRun[] {
    const { launched } = slot
    if (!launched) return []
    return launched instanceof HostedRun ? launched.children : [launched]
  }

  async stop(agentId: AgentId): Promise<void> {
    const slot = this.core.slot(agentId)
    // An install runs for the whole harness, so only a quit stops it.
    if (this.core.stopped) {
      slot.h.installAbort?.abort(QUIT_REASON)
      if (slot.h.installing) await slot.h.installing.catch(() => {})
    }
    await this.stopProcess(slot)
  }

  /**
   * Stops the agent's process, after a start in progress settles. A quit does not wait for a
   * start that has launched its process, up to 30 s of `initialize`: it stops that process now.
   */
  async stopProcess(slot: Slot): Promise<void> {
    for (const timer of [slot.idleTimer, slot.progressTimer]) {
      if (timer) clearTimeout(timer)
    }
    slot.idleTimer = slot.progressTimer = null
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    if (slot.starting && !(this.core.stopped && slot.launched)) await slot.starting.catch(() => {})
    // The hidden session that read the options goes before the agent does. Only its removal is
    // waited for, not a `session/new` still unanswered, whose late answer is removed anyway.
    if (slot.optionsRemoval) await settledWithin(slot.optionsRemoval, REMOVAL_WAIT_MS)
    const launched = slot.launched
    if (!launched) return
    slot.intentionalStop = true
    slot.state = 'stopping'
    this.parts.status.emit(slot)
    slot.stopping = this.noteTree(launched)
      .then(() => launched.stop(this.tools()))
      .then((info) => {
        if (!launched.hasExited) this.letGo(slot, launched, info)
        return this.reapTree(slot, launched)
      })
    try {
      await slot.stopping
    } finally {
      slot.stopping = null
    }
  }

  /** Whether a process of the agent that its stop gave up still runs. */
  givenUpRuns(slot: Slot): boolean {
    return [...this.givenUp].some(([launched, owner]) => owner === slot && !launched.hasExited)
  }

  /**
   * Gives up a process its stop did not end, such as one whose `taskkill` failed: its stdin is
   * closed, so its runtime is never handed out again, and the next start runs a new process. It
   * stays listed for main until it exits, and its tree is stopped once more now and at quit.
   */
  letGo(slot: Slot, launched: AgentRun, info: ExitInfo): void {
    if (slot.launched !== launched) return
    const { diagnostics } = this.deps
    diagnostics.event(slot.id, 'stop failed', describeExit(info))
    diagnostics.log('warn', `${slot.name} did not stop: ${describeExit(info)}`)
    slot.runtime?.connection.close()
    slot.launched = null
    slot.runtime = null
    this.parts.externalConfig.clearOpenCodeRuntimeState(slot)
    this.parts.externalConfig.clearCodexRuntimeState(slot)
    this.parts.externalConfig.clearClaudeRuntimeState(slot)
    slot.proxyRestartPending = false
    slot.unhealthyRestartPending = false
    slot.optionsRefreshPending = false
    slot.agyOptionsRefreshPending = false
    this.givenUp.set(launched, slot)
    this.emitProcesses()
    void this.reapTree(slot, launched)
    // A start that failed reports itself.
    if (slot.starting) return
    slot.state = slot.h.detection?.state ?? 'available'
    slot.detail = null
    this.parts.status.emit(slot)
  }

  /** Only a quit is short of time, and only it gets the process tools' short limits. */
  tools(): ToolOptions {
    return { quitting: this.core.stopped }
  }

  private noteTree(launched: AgentRun): Promise<void> {
    const { trees } = this.deps
    if (!trees || launched.pid === null || launched.hasExited) return Promise.resolve()
    return trees.note({ pid: launched.pid, startedAt: launched.startedAt }, this.tools())
  }

  /** What the agent's process left behind once it exited: CLIs, servers, commands it ran. */
  reapTree(slot: Slot, launched: AgentRun): Promise<void> {
    const { trees } = this.deps
    if (!trees || launched.pid === null) return Promise.resolve()
    const root = { pid: launched.pid, startedAt: launched.startedAt }
    return trees.reap(root, slot.name, this.tools())
  }

  /**
   * Stops every agent in parallel, with the documented sequence, and every task and check, for a
   * quit. After `quitStopMs` it kills what still runs instead, so that the host still writes its
   * state before main kills it; what that misses stays in the process record for the next host.
   */
  async stopAll(): Promise<void> {
    this.core.stopped = true
    this.parts.antigravity.agyLogin.dispose()
    this.parts.updateChecks.updateChecksScheduled = false
    if (this.parts.updateChecks.updateTimer) clearTimeout(this.parts.updateChecks.updateTimer)
    this.parts.updateChecks.updateTimer = null
    if (this.parts.versions.registryTimer) clearTimeout(this.parts.versions.registryTimer)
    this.parts.versions.registryTimer = null
    if (this.parts.limits.limitsTimer) clearInterval(this.parts.limits.limitsTimer)
    this.parts.limits.limitsTimer = null
    this.parts.externalConfig.openCodeWatchEnabled = false
    for (const unwatch of this.parts.externalConfig.openCodeWatchers.values()) unwatch()
    this.parts.externalConfig.openCodeWatchers.clear()
    this.parts.antigravity.deferredLimitsHomes.clear()
    for (const slot of this.core.slots.values()) {
      this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
      slot.openCodeRestartPending = false
      slot.openCodeOptionsDirty = false
      slot.openCodeProbedFingerprint = null
      slot.codexRestartPending = false
      slot.codexOptionsDirty = false
      slot.codexProbedFingerprint = null
      slot.claudeRefreshPending = false
      slot.claudeRestartPending = false
      slot.claudeOptionsDirty = false
      slot.claudeProbedFingerprint = null
      if (slot.resetsRetry) clearTimeout(slot.resetsRetry)
      slot.resetsRetry = null
    }
    this.parts.updateChecks.updateAbort?.abort(QUIT_REASON)
    const slots = [...this.core.slots.values()]
    const harnesses = [...this.core.harnesses.values()]
    for (const h of harnesses) h.taskAbort?.abort(QUIT_REASON)
    const stops = Promise.all([
      this.parts.updateChecks.updateCheck,
      ...harnesses.map((h) => this.parts.autoUpdates.stopAutoUpdate(h, QUIT_REASON)),
      ...harnesses.map((h) => h.taskRun?.catch(() => {})),
      ...slots.map((slot) => this.stop(slot.id)),
      ...[...this.givenUp].map(([launched, slot]) => this.reapTree(slot, launched)),
    ]).then(() => true)
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), this.core.timings.quitStopMs)
    })
    const stopped = await Promise.race([stops, late])
    clearTimeout(timer)
    if (stopped) return
    const running = [...slots.map((slot) => [slot.launched, slot] as const), ...this.givenUp]
    await Promise.all(
      running.map(([launched, slot]) => {
        if (!launched || launched.hasExited) return
        this.deps.diagnostics.log(
          'warn',
          `${slot.name} had not stopped ${this.core.timings.quitStopMs / 1000} s into the quit; killing it`,
        )
        return launched.kill()
      }),
    )
  }

  emitProcesses(): void {
    this.deps.processes(this.processes())
  }

  processes(): AgentProcess[] {
    const running = new Map<AgentRun, Slot>()
    for (const slot of this.core.slots.values()) {
      for (const run of this.processesOf(slot)) running.set(run, slot)
    }
    for (const [run, slot] of this.givenUp) running.set(run, slot)
    return [...running].flatMap(([run, slot]) =>
      run.pid != null ? [{ agentId: slot.id, pid: run.pid, startedAt: run.startedAt }] : [],
    )
  }
}
