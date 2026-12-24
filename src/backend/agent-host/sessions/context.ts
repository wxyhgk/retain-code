// How full a session's context is: read from the agent's connection or its `/context` report, one
// read at a time for a session, again as a session in front changes, and once at a turn's end for
// any other.

import type { ContextBreakdown } from '@shared/agent-host'
import type { ContextEstimates } from '@shared/context'
import type { SessionView } from '@shared/thread'
import { parseContextReport } from '../acp/claude-reports'
import { agentError } from '../agents'
import type { SessionOptions } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { CONTEXT_REPORT, runReport } from '../turns/reports'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { workDir } from './worktree-records'
import { busyError } from './notices'
import { sameContextBreakdown } from './usage-values'
import { harnessOf } from '@shared/agents'
import { observeAgyAutoCompactUsage } from '../acp/agy-compact'

export class SessionContext {
  /** `/context` reports running, by session id. */
  readonly contextRuns = new Map<string, Promise<ContextBreakdown | null>>()
  private readonly contextEstimateRuns = new WeakMap<Live, Promise<ContextEstimates | null>>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents' | 'diagnostics' | 'mcp'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'attach' | 'compact' | 'release' | 'viewers'>,
  ) {}

  contextEstimates(sessionId: string): Promise<ContextEstimates | null> {
    const live = this.core.live.get(sessionId)
    const connection = live?.connection
    if (!live || !connection?.readContextEstimates || !this.contextCurrent(live)) {
      return Promise.resolve(null)
    }
    const running = this.contextEstimateRuns.get(live)
    if (running) return running
    const { acpSessionId } = live.record
    const read = connection
      .readContextEstimates(acpSessionId, workDir(live.record))
      .then((estimates) =>
        this.contextCurrent(live) &&
        live.connection === connection &&
        live.record.acpSessionId === acpSessionId
          ? estimates
          : null,
      )
      .catch((error: unknown) => {
        throw agentError(error)
      })
      .finally(() => this.contextEstimateRuns.delete(live))
    this.contextEstimateRuns.set(live, read)
    return read
  }

  /**
   * What fills the session's context, from the agent's connection when it reads it, else from the
   * agent's `/context` report. That runs in a fork, deleted afterwards, so the session's own thread
   * and history stay as they were. Null for an agent without either. A session whose turn runs is
   * read when its connection answers directly, and a report waits for the turn to end. A session
   * no turn runs in is read without attaching it: the fork starts from its transcript on disk, and
   * the agent's idle stop ends it again.
   */
  context(sessionId: string, force = false): Promise<ContextBreakdown | null> {
    const running = this.contextRuns.get(sessionId)
    if (running) return running
    const live = this.core.live.get(sessionId)
    const report = live?.thread.session.context
    if (
      live &&
      !force &&
      report?.breakdown &&
      !report.error &&
      !live.contextDirty &&
      this.core.now() - live.contextReadAt < this.core.timings.contextRefreshMs
    ) {
      return Promise.resolve(report.breakdown)
    }
    if (live) {
      if (live.contextTimer) clearTimeout(live.contextTimer)
      live.contextTimer = null
      live.contextDirty = false
      live.contextOwed = false
      live.contextReadAt = this.core.now()
    }
    const run = this.readContext(sessionId)
      .catch((error: unknown) => {
        if (live && this.contextCurrent(live)) {
          live.contextFailures++
          const previous = live.thread.session.context
          this.core.update(live, {
            context: {
              key: previous?.key ?? '',
              breakdown: previous?.breakdown ?? null,
              loading: false,
              error: error instanceof Error ? error.message : String(error),
            },
          })
        }
        throw error
      })
      .finally(() => {
        if (this.contextRuns.get(sessionId) === run) this.contextRuns.delete(sessionId)
        if (live && this.contextCurrent(live)) {
          const active = this.contextActive(live)
          const retry = live.contextFailures > 0 && live.contextFailures <= 3
          if (this.contextWanted(live) && (live.contextDirty || active || retry)) {
            const delay = live.contextDirty
              ? this.core.timings.contextDebounceMs
              : this.core.timings.contextRefreshMs * Math.min(8, 2 ** live.contextFailures)
            this.scheduleContext(live, delay)
          }
          this.parts.release.refreshRelease(live)
        }
      })
    this.contextRuns.set(sessionId, run)
    return run
  }

  isReading(sessionId: string): boolean {
    return this.contextRuns.has(sessionId)
  }

  /** The session's agent goes: no read is due any longer, and one under way counts for nothing. */
  dropReads(live: Live): void {
    if (live.contextTimer) clearTimeout(live.contextTimer)
    live.contextTimer = null
    this.contextRuns.delete(live.id)
  }

  private async readContext(sessionId: string): Promise<ContextBreakdown | null> {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.recordOf(sessionId)
    if (!this.deps.agents.hasContext(record.agentId) || record.origin === 'subagent') return null
    const status = live?.thread.session.status ?? 'closed'
    // A starting session has no query to read yet. A running one can be read when its connection
    // answers directly, as Claude Code's does; a report in a fork waits for the turn to end.
    if (status === 'starting') throw busyError(status)
    const revision = live?.contextRevision
    const usageVersionAtStart = live?.usageVersion
    if (live && this.contextCurrent(live)) {
      const previous = live.thread.session.context
      this.core.update(live, {
        context: {
          key: previous?.key ?? '',
          breakdown: previous?.breakdown ?? null,
          loading: true,
          error: previous?.error ?? null,
        },
      })
    }
    const runtime = await this.deps.agents.ensureReady(record.agentId)
    if (live && !this.contextCurrent(live)) return null
    const { connection } = runtime
    const running = status === 'running' || status === 'awaiting_permission'
    if (running && !connection.readContext) throw busyError(status)
    let breakdown: ContextBreakdown | null
    if (connection.readContext) {
      let options: SessionOptions | undefined
      try {
        // A query opened to read gets what an attach hands the agent, so that what Kettu adds,
        // its MCP servers above all, counts as the next turn sends it.
        options = await this.parts.attach.attachOptions(sessionId, record, runtime, { aside: true })
        breakdown = await connection.readContext(record.acpSessionId, workDir(record), options)
      } catch (error) {
        throw agentError(error)
      } finally {
        // Release only the ephemeral readContext lease; never disturb the live session's token.
        options?.providerLaunch?.bridgeLease?.release()
        if (!this.core.live.has(sessionId)) this.deps.mcp?.detached(sessionId)
      }
    } else {
      const agent = this.deps.agents.name(record.agentId)
      if (!runtime.init.capabilities.forkSession) {
        throw new HostError('agent_unavailable', t('session.cannotFork', { agent }))
      }
      const log = (message: string): void => this.deps.diagnostics.log('warn', message)
      let messages: string[]
      try {
        messages = await runReport(
          runtime,
          async () =>
            (
              await connection.forkSession(record.acpSessionId, workDir(record), {
                hidden: 'context',
                ...(record.branchLeafId !== undefined ? { branchLeafId: record.branchLeafId } : {}),
              })
            ).sessionId,
          CONTEXT_REPORT,
          log,
        )
      } catch (error) {
        throw agentError(error)
      }
      const now = this.core.now()
      breakdown =
        messages
          .map((text) => parseContextReport(text, now))
          .findLast((report) => report !== null) ?? null
      if (!breakdown) {
        log(`${agent}: /context gave no report Kettu can read`)
        throw new HostError(
          'agent_error',
          t('agent.unreadableReport', { agent, command: CONTEXT_REPORT.command }),
        )
      }
    }
    if (breakdown) {
      this.applyContextUsage(live, breakdown, revision, usageVersionAtStart)
    } else if (live && this.contextCurrent(live)) {
      const previous = live.thread.session.context
      this.core.update(live, {
        context: {
          key: previous?.key ?? '',
          breakdown: previous?.breakdown ?? null,
          loading: false,
          error: null,
        },
      })
    }
    return breakdown
  }

  /**
   * Keeps the session's usage in step with a breakdown: some connections report the context only
   * in the breakdown, and a running turn updates it before the agent's next usage event arrives.
   */
  private applyContextUsage(
    live: Live | undefined,
    breakdown: ContextBreakdown,
    revision?: number,
    usageVersionAtStart?: number,
  ): void {
    if (!live || breakdown.size <= 0 || !this.contextCurrent(live)) return
    live.contextFailures = 0
    if (revision !== undefined && live.contextRevision !== revision) {
      // Remember the pre-step snapshot without advancing contextUsageVersion so later un-flushed reads stay flagged stale.
      live.lastBreakdown = breakdown
      const current = live.thread.session.context
      if (current?.loading) this.core.update(live, { context: { ...current, loading: false } })
      return
    }
    const usage = live.thread.session.usage
    const previousBreakdown = live.lastBreakdown ?? live.thread.session.context?.breakdown ?? null
    const unchangedSnapshot =
      previousBreakdown !== null && sameContextBreakdown(previousBreakdown, breakdown)
    const staleAgainstAgentUsage = unchangedSnapshot && live.usageVersion > live.contextUsageVersion
    if (staleAgainstAgentUsage) {
      const current = live.thread.session.context
      if (current?.loading) this.core.update(live, { context: { ...current, loading: false } })
      return
    }
    live.contextUsageVersion = usageVersionAtStart ?? live.usageVersion
    live.lastBreakdown = breakdown
    const changes: Partial<SessionView> = {
      context: {
        key: `${breakdown.used}/${breakdown.size}`,
        breakdown,
        loading: false,
        error: null,
      },
    }
    // Never overwrite a newer agent usage event with an unchanged pre-step disk breakdown.
    const nextAutoCompact =
      breakdown.autoCompactWindow !== undefined
        ? breakdown.autoCompactWindow
        : usage?.autoCompactWindow !== undefined && usage.autoCompactWindow < breakdown.size
          ? usage.autoCompactWindow
          : undefined
    if (
      !usage ||
      usage.pending ||
      usage.used !== breakdown.used ||
      usage.size !== breakdown.size ||
      usage.autoCompactWindow !== nextAutoCompact
    ) {
      changes.usage = {
        used: breakdown.used,
        size: breakdown.size,
        ...(nextAutoCompact !== undefined ? { autoCompactWindow: nextAutoCompact } : {}),
        cost: usage?.cost ?? null,
        tokens: usage?.tokens ?? null,
        ...(usage?.cache ? { cache: usage.cache } : {}),
      }
    }
    this.core.update(live, changes)
    if (harnessOf(live.record.agentId) === 'antigravity' && live.proactiveCompact === null) {
      observeAgyAutoCompactUsage(live.agyAutoCompact, breakdown)
      if (live.agyAutoCompact.eligibleTurn !== null) {
        this.parts.compact.maybeStartProactiveAgyAutoCompact(live)
      }
    }
  }

  /**
   * Coalesces activity reads; a change during a read is followed by another read. Only a session a
   * port shows is read as it changes; any other is read once its turn ends (`owed`), and again
   * when a port shows it.
   */
  refreshContext(live: Live, delay = 0, owed = false): void {
    if (!this.contextCurrent(live) || !live.connection?.readContext) return
    live.contextDirty = true
    if (owed) live.contextOwed = true
    if (!this.contextWanted(live) || this.contextRuns.has(live.id)) return
    this.scheduleContext(live, delay)
  }

  private contextWanted(live: Live): boolean {
    return live.contextOwed || this.parts.viewers.inFront(live.id)
  }

  contextCurrent(live: Live): boolean {
    return (
      !this.core.stopped &&
      !live.closing &&
      this.core.live.get(live.id) === live &&
      live.record.origin !== 'subagent'
    )
  }

  private contextActive(live: Live): boolean {
    const status = live.thread.session.status
    return status === 'running' || status === 'awaiting_permission'
  }

  private scheduleContext(live: Live, delay: number): void {
    if (!this.contextCurrent(live) || !live.connection?.readContext) return
    const due = this.core.now() + delay
    if (live.contextTimer && live.contextDueAt <= due) return
    if (live.contextTimer) clearTimeout(live.contextTimer)
    live.contextDueAt = due
    live.contextTimer = setTimeout(() => {
      live.contextTimer = null
      if (!this.contextCurrent(live) || !live.connection?.readContext) return
      void this.context(live.id, true).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${live.id}: the context could not be read: ${(error as Error).message}`,
        )
      })
    }, delay)
    live.contextTimer.unref?.()
  }
}
