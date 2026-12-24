// The install or update task each harness runs at most one of, with its output and cancel.

import type { AgentTask } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { HostError } from '../errors'
import { QUIT_REASON } from '../system/process-tree'
import type { AgentManagerDeps } from './deps'
import type { Harness } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { isDownloadError } from '../download-failure'

export class AgentTasks {
  constructor(
    private readonly deps: Pick<AgentManagerDeps, 'diagnostics'>,
    private readonly core: AgentCore,
    private readonly parts: Pick<AgentParts, 'status' | 'versions'>,
  ) {}

  /** Aborts every harness's task at quit, and gives what the quit waits for. */
  shutdown(): (Promise<void> | undefined)[] {
    const harnesses = [...this.core.harnesses.values()]
    for (const h of harnesses) h.taskAbort?.abort(QUIT_REASON)
    return harnesses.map((h) => h.taskRun?.catch(() => {}))
  }

  /** Runs an install or update as the harness's task, with its progress, failure and cancel. */
  async runTask(
    h: Harness,
    kind: AgentTask['kind'],
    command: string,
    work: (signal: AbortSignal, onOutput: (text: string) => void) => Promise<void>,
    failure: (message: string) => string,
    method: AgentTask['method'] = null,
  ): Promise<void> {
    // Nothing installs once the quit has begun, as though cancelled at once.
    if (this.core.stopped) return
    const abort = new AbortController()
    h.taskOutput.clear()
    h.task = { kind, state: 'running', command, method, error: null }
    h.taskAbort = abort
    this.parts.status.emit(this.core.home(h))
    const run = (async () => {
      try {
        await work(abort.signal, (text) => this.onTaskOutput(h, text))
        h.task = null
      } catch (error) {
        if (abort.signal.aborted) {
          h.task = null
          return
        }
        const message = failure((error as Error).message)
        this.deps.diagnostics.event(h.def.id, `${kind} failed`, message)
        const network = isDownloadError(error) ? { network: true } : {}
        h.task = { kind, state: 'failed', command, method, error: message, ...network }
        throw new HostError('agent_error', message, { agentId: h.def.id })
      } finally {
        h.taskAbort = null
        this.parts.status.emit(this.core.home(h))
      }
    })()
    h.taskRun = run
    try {
      await run
    } finally {
      if (h.taskRun === run) h.taskRun = null
    }
  }

  /**
   * Stops a running install or update, its process tree and its partial directory included, or
   * clears one that failed. Resolves once it has stopped.
   */
  async cancelTask(agentId: AgentId): Promise<void> {
    const { h } = this.core.slot(agentId)
    if (h.task?.state === 'failed') {
      h.task = null
      this.parts.status.emit(this.core.home(h))
      return
    }
    if (h.task?.state === 'running') {
      h.taskAbort?.abort()
      await h.taskRun?.catch(() => {})
      return
    }
    // A package harness's first-use install, whether a start or Install asked for it.
    if (h.installAbort) {
      h.installAbort.abort()
      await Promise.all([
        h.installing?.catch(() => {}),
        ...this.core.agentsOf(h).map((slot) => slot.starting?.catch(() => {})),
      ])
    }
  }

  /**
   * A failed task whose aim was reached some other way: the harness was installed meanwhile, such
   * as by a program picked in Settings, or the update it was for is no longer offered.
   */
  taskSettled(h: Harness): boolean {
    if (h.task?.kind === 'update') {
      return (
        h.detection?.state === 'available' &&
        this.parts.versions.updateOf(h) === null &&
        !this.parts.versions.cliUpdateVersion(h)
      )
    }
    const adapter = h.detection?.state === 'available' ? h.detection.adapter : null
    return h.detection?.state === 'available' && (!adapter || !!adapter.current)
  }

  private onTaskOutput(h: Harness, text: string): void {
    this.deps.diagnostics.stderr(h.def.id, text)
    h.taskOutput.push(text)
    const home = this.core.home(h)
    home.progressTimer ??= setTimeout(() => {
      home.progressTimer = null
      this.parts.status.emit(home)
    }, this.core.timings.progressMs)
  }
}
