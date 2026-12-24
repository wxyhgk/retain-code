// Waiting for background work: while agy or OMP waits on its commands or sub-agents before it
// carries on.

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { findToolEntryId, type MapperEffect } from '../../session-updates'
import { AgyBackgroundWait, agyTailReader } from '../agy-background-wait'
import { compactsAgy } from '../agy-compact'
import { steersAgy } from '../agy-steering'
import { OmpBackgroundWait } from '../omp-background-wait'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'
import { AgyStreamRetryWatcher } from '../agy-stream-retry'

export class AcpWaits {
  /** Detects when agy finished replying and is idle waiting on background work. */
  agyWait: AgyBackgroundWait | null = null
  /** Watches active agy prompts' acp-server logs for upstream stream timeout/retry events. */
  agyStreamRetry: AgyStreamRetryWatcher | null = null
  /** Detects when OMP finished replying and is held open waiting on async background jobs. */
  ompWait: OmpBackgroundWait | null = null

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'commands' | 'replies' | 'stores' | 'subagents'>,
  ) {}

  /** Notices when agy, on a version Kettu can steer, waits on its background work. */
  startAgy(version: string | null): void {
    this.agyWait?.stop()
    this.agyWait =
      this.core.agy && steersAgy(version)
        ? new AgyBackgroundWait({
            tailReader:
              this.deps.hooks.agyTailReader !== undefined
                ? this.deps.hooks.agyTailReader
                : agyTailReader(this.deps.hooks.home, (id) =>
                    this.parts.stores.agyAppDataDirOf(id),
                  ),
            hasActiveBackground: (sessionId) =>
              this.parts.commands.agyCommandsOf(sessionId)?.hasActiveBackground === true ||
              this.parts.subagents.hasRunning(sessionId),
            settleMs: this.deps.hooks.agyWaitSettleMs,
            fallbackMs: this.deps.hooks.agyWaitFallbackMs,
            retryDelaysMs: this.deps.hooks.agyWaitRetryDelaysMs,
            onWaitingChange: (sessionId, waiting, reason) => {
              const target = this.core.targets.get(sessionId)
              if (!target) return
              if (waiting) {
                this.parts.replies.flushAgySuggestionBoundary(sessionId, target, true)
                if (
                  this.parts.replies.takePendingCompact(sessionId) &&
                  compactsAgy(this.core.version)
                ) {
                  this.parts.replies.showCompaction(sessionId)
                }
              }
              const commands = this.parts.commands.agyCommandsOf(sessionId)
              if (commands) {
                const now = Date.now()
                const changed = waiting
                  ? commands.setWaiting(true, now)
                  : reason === 'activity'
                    ? commands.onWakeup(now) || commands.setWaiting(false, now)
                    : commands.setWaiting(false, now)
                if (waiting) this.parts.commands.bindBackgroundCommands(sessionId, commands)
                if (changed) this.parts.commands.showCommands(target, commands)
                this.parts.commands.syncAgyCommandReconciler(sessionId, commands)
              }
              target.apply({
                patches: [],
                effects: [{ kind: 'waitingBackground', waiting }],
              })
              const rootId = this.parts.subagents.agyRootOf(sessionId)
              if (this.parts.subagents.hasSwarmSnapshot(rootId)) {
                void this.parts.subagents.refreshSwarm(rootId)
              }
            },
          })
        : null
    if (this.agyWait) {
      const wait = this.agyWait
      void this.core.connection.closed.then(() => wait.stop())
    }
  }

  /** Notices when agy sends a stream that broke off to its model again. */
  startAgyStreamRetry(): void {
    this.agyStreamRetry?.stop()
    this.agyStreamRetry = this.core.agy
      ? new AgyStreamRetryWatcher({
          home: () => this.core.agyHomeDir(),
          platform: this.deps.hooks.platform,
          processOf: (sessionId) => this.parts.commands.sessionProcessRoot(sessionId),
          appDataDirOf: (sessionId) => this.parts.stores.agyAppDataDirOf(sessionId),
          isWaitingBackground: (sessionId) => this.agyWaiting(sessionId),
          hasConcurrentSession: (sessionId, pid) =>
            this.core.hasConcurrentAgySession(sessionId, pid),
          emit: (sessionId, effect) => this.core.deliverModelRetry(sessionId, effect),
          pollMs: this.deps.hooks.agyStreamRetryPollMs,
        })
      : null
    if (this.agyStreamRetry) {
      const retryWatcher = this.agyStreamRetry
      void this.core.connection.closed.then(() => retryWatcher.stop())
    }
  }

  /** Notices when OMP waits on its background jobs. */
  startOmp(): void {
    this.ompWait?.stop()
    this.ompWait = this.core.omp
      ? new OmpBackgroundWait({
          settleMs: this.deps.hooks.ompWaitSettleMs,
          onTasksChange: (sessionId, tasks, running) => {
            const target = this.core.targets.get(sessionId)
            if (!target) return
            const ctx = target.context()
            const resolved = tasks.map((task) => {
              if (!task.entryId) return task
              const entryId = findToolEntryId(ctx, task.id)
              return entryId && entryId !== task.entryId ? { ...task, entryId } : task
            })
            target.apply({
              patches: [],
              effects: [
                { kind: 'tasks', tasks: resolved },
                { kind: 'backgroundRunning', running, listed: false },
              ],
            })
          },
          onWaitingChange: (sessionId, waiting) => {
            const target = this.core.targets.get(sessionId)
            if (!target) return
            const effects: MapperEffect[] = []
            if (waiting) {
              const ctx = target.context()
              const tasks = (this.ompWait?.tasksOf(sessionId) ?? []).map((task) => {
                if (!task.entryId) return task
                const entryId = findToolEntryId(ctx, task.id)
                return entryId && entryId !== task.entryId ? { ...task, entryId } : task
              })
              effects.push(
                { kind: 'tasks', tasks },
                {
                  kind: 'backgroundRunning',
                  running: this.ompWait?.runningOf(sessionId) === true,
                  listed: false,
                },
              )
            }
            effects.push({ kind: 'waitingBackground', waiting })
            target.apply({ patches: [], effects })
          },
        })
      : null
    if (this.ompWait) {
      const wait = this.ompWait
      void this.core.connection.closed.then(() => wait.stop())
    }
  }

  /** Whether agy session `sessionId` waits on its background work. */
  agyWaiting(sessionId: string): boolean {
    return this.agyWait?.isWaiting(sessionId) === true
  }

  /** Notes a card that waits on the user, for either agent. */
  onCardStart(sessionId: string): void {
    this.agyWait?.onCardStart(sessionId)
    this.ompWait?.onCardStart(sessionId)
  }

  onCardEnd(sessionId: string): void {
    this.agyWait?.onCardEnd(sessionId)
    this.ompWait?.onCardEnd(sessionId)
  }

  onAgyCardStart(sessionId: string): void {
    this.agyWait?.onCardStart(sessionId)
  }

  onAgyCardEnd(sessionId: string): void {
    this.agyWait?.onCardEnd(sessionId)
  }

  onOmpCardStart(sessionId: string): void {
    this.ompWait?.onCardStart(sessionId)
  }

  onOmpCardEnd(sessionId: string): void {
    this.ompWait?.onCardEnd(sessionId)
  }

  onPromptStart(sessionId: string): void {
    this.agyWait?.onPromptStart(
      sessionId,
      this.core.targets.get(sessionId)?.context().thread.session.usage?.used ?? null,
    )
    this.agyStreamRetry?.onPromptStart(sessionId)
    this.ompWait?.onPromptStart(sessionId)
  }

  onPromptEnd(sessionId: string, aborted: boolean): void {
    this.agyWait?.onPromptEnd(sessionId)
    this.agyStreamRetry?.onPromptEnd(sessionId)
    this.ompWait?.onPromptEnd(sessionId, aborted)
  }

  agyGenerationOf(sessionId: string): number | undefined {
    return this.agyWait?.generationOf(sessionId)
  }

  ompGenerationOf(sessionId: string): number | undefined {
    return this.ompWait?.generationOf(sessionId)
  }

  onAgySteered(
    sessionId: string,
    beforeGeneration?: number,
    options?: { compact?: boolean },
  ): void {
    this.agyWait?.onSteered(sessionId, beforeGeneration, options)
  }

  /** Notes that agy's model answers, or was given a message, so no broken stream is waited on. */
  onStreamActivity(sessionId: string): void {
    this.agyStreamRetry?.onActivity(sessionId)
  }

  onOmpSteered(sessionId: string, beforeGeneration?: number): void {
    this.ompWait?.onSteered(sessionId, beforeGeneration)
  }

  onAgyWarning(sessionId: string): void {
    this.agyWait?.onWarning(sessionId)
  }

  onAgyUpdate(sessionId: string, update: SessionUpdate, replaying: boolean): void {
    this.agyWait?.onUpdate(sessionId, update, replaying)
  }

  onOmpUpdate(sessionId: string, update: SessionUpdate, replaying: boolean): void {
    this.ompWait?.onUpdate(sessionId, update, replaying)
  }

  /** Forgets a session Kettu let go of. */
  forget(sessionId: string): void {
    this.agyWait?.forget(sessionId)
    this.agyStreamRetry?.forget(sessionId)
    this.ompWait?.forget(sessionId)
  }

  close(): void {
    this.agyWait?.stop()
    this.agyStreamRetry?.stop()
    this.ompWait?.stop()
  }
}
