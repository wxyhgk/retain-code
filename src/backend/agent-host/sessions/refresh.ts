// Settings changed elsewhere, such as an agent's start mode, memory or the library's servers: the
// prepared sessions that started with the old ones are dropped, and open ones are told or let their
// agent go once idle, so that the next attach takes the new ones.

import { harnessOf, type AgentId } from '@shared/thread'
import { HostError, invalidParams } from '../errors'
import type { SessionManagerDeps } from './deps'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import {
  PI_PERMISSION_MODES_CHANGED_REASON,
  TOOL_PLUGINS_CHANGED_REASON,
  RESTART_CHECK_MS,
} from './constants'
import type { Live, PendingRestart, ToolNames } from './live'
import { t } from '../i18n'
import { busyError, unknownSession } from './notices'
import { agentError } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import { type AgentConnection, AgentRequestError } from '../connection'
import { toolChange } from './tool-names'

export class SessionRefresh {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents' | 'diagnostics' | 'mcp'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'botSessions'
      | 'cancel'
      | 'compact'
      | 'connection'
      | 'effects'
      | 'models'
      | 'pluginMessages'
      | 'prepared'
      | 'promptPrefixes'
      | 'queue'
      | 'release'
      | 'removal'
      | 'switching'
      | 'worktrees'
    >,
  ) {}

  /** The agent's configuration folder changed: its prepared sessions belong to the old one. */
  configChanged(agentId: AgentId): void {
    this.parts.models.clearModelsRefreshed(agentId)
    this.deps.agents.refusedLightModels?.clear(agentId)
    this.parts.effects.invalidateCommandProbeCache(agentId)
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
    this.recyclePi(PI_PERMISSION_MODES_CHANGED_REASON, (live) => {
      if (enabled || !live.thread.session.config.some((option) => option.category === 'mode'))
        return
      this.core.update(live, {
        config: live.thread.session.config.filter((option) => option.category !== 'mode'),
      })
    })
  }

  /** Sends a message plugins changed again, as the user wrote it. */
  async sendOriginal(sessionId: string, entryId: string, portId?: string): Promise<void> {
    this.parts.botSessions.assertUserWritable(sessionId)
    await this.parts.pluginMessages.sendOriginal(sessionId, entryId, portId)
  }

  /** A Pi session shows its tools to plugins only when one looked at them as its process started. */
  toolPluginsChanged(watched: boolean): void {
    if (watched && !this.parts.promptPrefixes.toolPlugins)
      this.recyclePi(TOOL_PLUGINS_CHANGED_REASON)
    this.parts.promptPrefixes.toolPlugins = watched
  }

  private recyclePi(reason: string, first?: (live: Live) => void): void {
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
      first?.(live)
      if (live.saved && this.parts.release.holdReason(live) === null) {
        live.releaseAfterIdle = null
        this.parts.release.release(live, reason)
      } else if (live.saved) {
        live.releaseAfterIdle = reason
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
    const agentIds = new Set<AgentId>([
      ...[...this.core.live.values()].map((live) => live.record.agentId),
      ...[...this.core.commandProbeCache.values()].map((entry) => entry.agentId),
      ...(typeof this.deps.agents.ids === 'function' ? this.deps.agents.ids() : []),
    ])
    for (const agentId of agentIds) if (changed(agentId)) this.configChanged(agentId)
    this.libraryNotices()
  }

  /**
   * An attached session hears which of the library's servers were added or changed since its
   * agent attached, which reach it only when it attaches again.
   */
  private libraryNotices(): void {
    const mcp = this.deps.mcp
    for (const live of this.core.live.values()) this.updateRestartHint(live)
    if (!mcp?.libraryPrint) return
    for (const live of this.core.live.values()) {
      if (live.prepared || !live.libraryPrint || !live.connection) continue
      const before = live.libraryPrint
      const now = mcp.libraryPrint(live.record)
      const changed = Object.keys(now).filter((name) => before[name] !== now[name])
      const shown = live.thread.session.mcpChanged ?? []
      if (changed.join('\0') !== shown.join('\0')) this.core.update(live, { mcpChanged: changed })
    }
  }

  /** Offers a restart while the agent runs with other extensions than it would start with now. */
  private updateRestartHint(live: Live): void {
    const attached = live.extensionPrint
    if (live.prepared || live.record.origin === 'subagent' || !live.connection || !attached) return
    const now = this.deps.mcp?.extensionPrint?.(live.record)
    const shown =
      now !== undefined &&
      now !== attached &&
      now !== live.restartHintDismissed &&
      this.restartRefusal(live.record.agentId) === null
    if (shown !== (live.thread.session.restartHint === true)) {
      this.core.update(live, { restartHint: shown })
    }
  }

  clearRestartHint(live: Live): void {
    if (live.thread.session.restartHint) this.core.update(live, { restartHint: false })
  }

  /** The user goes on with the old extensions: this change is not mentioned again. */
  dismissRestartHint(sessionId: string): void {
    const live = this.core.live.get(sessionId)
    if (!live) return void this.core.recordOf(sessionId)
    live.restartHintDismissed = this.deps.mcp?.extensionPrint?.(live.record)
    this.clearRestartHint(live)
  }

  /** Why the agent's sessions cannot be restarted, as far as its running process tells. */
  private restartRefusal(agentId: AgentId): string | null {
    const caps = this.deps.agents.runtime(agentId)?.init.capabilities
    if (!caps || (caps.closeSession && (caps.resumeSession || caps.loadSession))) return null
    return t('session.restart.unsupported', { agent: this.deps.agents.name(agentId) })
  }

  /**
   * Ends the session's agent and opens the same session again, so it starts with the extensions
   * as they are now. Resolves once accepted; the view tells how it goes and a line in the thread
   * how it went. While something runs, `now` stops it and `afterTurn` waits for the turn's end.
   * From the turn's end until the agent is back, messages wait in the queue.
   */
  async restart(sessionId: string, when: 'now' | 'afterTurn'): Promise<void> {
    const record = this.core.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.restart.subagent'))
    }
    this.parts.worktrees.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: true })
    this.parts.switching.refuseIfClosing(sessionId)
    const { agentId } = record
    if (!this.deps.agents.has(agentId)) throw invalidParams(t('agent.unknown', { agent: agentId }))
    this.deps.agents.assertEnabled(agentId)
    const refusal = this.restartRefusal(agentId)
    if (refusal !== null) throw new HostError('restricted', refusal)
    const live = await this.parts.release.revive(sessionId)
    this.parts.switching.refuseIfClosing(sessionId)
    const { status, queuePaused } = live.thread.session
    if (!this.parts.switching.isLiveCurrent(sessionId, live)) throw busyError(status)
    let pending = live.restart
    if (pending) {
      if (pending.running || pending.now || when !== 'now') return
    } else {
      if (
        status === 'starting' ||
        !live.saved ||
        live.prepared ||
        live.opening ||
        live.first ||
        live.heldFirst ||
        this.parts.worktrees.waitsForWorktree(live) ||
        this.parts.switching.hasActiveTransition(live)
      ) {
        throw busyError(status)
      }
      pending = {
        running: false,
        now: false,
        unpause: false,
        sendNext: false,
        timer: setInterval(() => this.startRestart(live), RESTART_CHECK_MS),
        since: this.core.now(),
      }
      pending.timer?.unref?.()
      live.restart = pending
    }
    this.showRestart(live)
    if (when === 'now') {
      pending.now = true
      pending.since = this.core.now()
      if (live.turn || live.agentTurn || this.parts.compact.blockingWaitingCount(live) > 0) {
        pending.unpause = !queuePaused
        try {
          await this.parts.cancel.cancel(sessionId)
        } catch (error) {
          this.dropRestart(live, pending)
          throw error
        }
      }
    }
    this.restartSoon(live)
  }

  /** Takes back a restart that still waits; one under way goes on. */
  cancelRestart(sessionId: string): void {
    const live = this.core.live.get(sessionId)
    if (!live) return void this.core.recordOf(sessionId)
    if (live.restart && !live.restart.running) this.dropRestart(live, live.restart)
  }

  private showRestart(live: Live): void {
    const { restart } = live
    const state = restart ? (restart.running ? 'running' : 'waiting') : null
    if ((live.thread.session.restart ?? null) === state) return
    this.core.update(live, { restart: state })
    this.core.touch(live.id)
  }

  /** The restart is over or taken back: what waited for it goes on. */
  private dropRestart(live: Live, restart: PendingRestart): void {
    if (restart.timer) clearInterval(restart.timer)
    restart.timer = null
    if (live.restart !== restart) return
    live.restart = null
    if (this.core.live.get(live.id) !== live) return
    // What waited starts first: seen idle in between, a Bot's work would count as over.
    if (restart.sendNext && !live.turn) this.parts.queue.drainQueue(live, true)
    this.parts.switching.resumeDeferredDispatch(live)
    this.showRestart(live)
    this.parts.release.refreshRelease(live)
  }

  /** Whether a restart due sends waiting messages, so what the session does is not over. */
  goesOnAfterRestart(live: Live): boolean {
    const { restart } = live
    const { queue, queuePaused } = live.thread.session
    if (!restart || queue.length === 0) return false
    return !queuePaused || restart.unpause || restart.sendNext
  }

  /** Whether the session's next turn waits for a restart; a running turn takes messages as ever. */
  restartHoldsTurns(live: Live): boolean {
    return live.restart !== null && !live.turn
  }

  restartSoon(live: Live): void {
    if (live.restart && !live.restart.running) queueMicrotask(() => this.startRestart(live))
  }

  /** Starts a waiting restart once nothing runs that it would cut. */
  private startRestart(live: Live): void {
    const { restart } = live
    if (!restart || restart.running) return
    if (!this.parts.switching.isLiveCurrent(live.id, live)) return this.dropRestart(live, restart)
    // Its turn was stopped, but the agent goes on by itself or asks again: it ends with the agent.
    const overdue =
      restart.now && this.core.now() - restart.since > this.core.timings.cancelFallbackMs
    if (
      live.turn ||
      live.applyingPendingSwitch ||
      live.deliveringInterSession ||
      this.parts.switching.hasActiveTransition(live) ||
      this.parts.switching.isTeardownPending(live.id) ||
      (!overdue && (live.agentTurn || this.parts.compact.blockingWaitingCount(live) > 0))
    ) {
      return
    }
    restart.running = true
    if (restart.timer) clearInterval(restart.timer)
    restart.timer = null
    void this.runRestart(live, restart)
  }

  private async runRestart(live: Live, restart: PendingRestart): Promise<void> {
    const { agentId } = live.record
    const handoff = this.parts.switching.beginHandoff(live)
    const owned = (): boolean =>
      this.parts.switching.isHandoffOwned(live, handoff.token, handoff.generation)
    this.showRestart(live)
    try {
      const before = this.deps.mcp?.toolNames?.(live.id) ?? null
      await this.deps.agents.ensureReady(agentId)
      const refusal = this.restartRefusal(agentId)
      if (refusal !== null) throw new HostError('restricted', refusal)
      if (!owned()) return
      await this.endForRestart(live)
      if (!owned()) return
      // A session that has none of the agent's yet, or whose worktree is gone, gets it with its
      // next message.
      if (live.record.acpSessionId !== '' && live.record.worktree?.removed !== 'branch') {
        await this.parts.connection.connect(live, undefined, { recoverMissingHistory: false })
      }
      if (!owned()) return
      this.core.update(live, {
        status: live.connection ? 'ready' : 'closed',
        error: null,
        ...(restart.unpause ? { queuePaused: false } : {}),
      })
      this.addRestartLine(live, before)
      this.deps.diagnostics.event(agentId, 'session restarted', live.id)
    } catch (error) {
      if (!owned()) return
      this.deps.diagnostics.log(
        'warn',
        `Could not restart session ${live.id}: ${(error as Error).message}`,
      )
      // It stays closed, so the next message opens it as it does any other session.
      this.core.update(live, { status: live.connection ? 'ready' : 'closed', error: null })
      this.parts.queue.pauseQueue(live)
      restart.sendNext = false
      this.core.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.core.nextId(live),
            severity: 'warning',
            title: t('notice.restartFailed.title'),
            description: t('notice.restartFailed.description', {
              reason: agentError(error).message,
            }),
            after: agentEntryBefore(live.thread),
          },
        },
      ])
    } finally {
      if (live.handoff === handoff.token) live.handoff = null
      if (this.core.live.get(live.id) === live && live.saved) this.core.persist(live)
      this.dropRestart(live, restart)
    }
  }

  /** Ends the session's agent and its subagents; throws while the old process may still write. */
  private async endForRestart(live: Live): Promise<void> {
    const prev = live.detaching
    const tracked = (async () => {
      if (prev) await prev.catch(() => {})
      const children = this.core.descendants(live.id, 'subagent')
      if (children.length > 0) await this.parts.removal.closeAll(children, true).catch(() => {})
      await this.parts.switching.letGo(live, true)
    })()
    // An attach meanwhile waits for it.
    live.detaching = tracked
    try {
      await tracked
    } finally {
      if (live.detaching === tracked) live.detaching = null
    }
  }

  /** Closes the agent's session and waits until its process is gone, not only told to go. */
  async closeForRestart(
    live: Live,
    connection: AgentConnection,
    acpSessionId: string,
  ): Promise<void> {
    const exit = connection
      .closeSession(acpSessionId, { waitExit: true })
      .catch((error: unknown) => {
        // One the agent no longer has open is closed already.
        if (connection.isClosed) return
        if (error instanceof AgentRequestError && unknownSession(error)) return
        throw error
      })
    this.parts.release.exiting.set(live.id, exit)
    const over = (): void => {
      if (this.parts.release.exiting.get(live.id) === exit)
        this.parts.release.exiting.delete(live.id)
    }
    exit.then(over, over)
    await this.waitForExit(live)
  }

  /**
   * Waits for the process a restart ended, since two may not write one session. Throws after a
   * while, and the next try waits again.
   */
  async waitForExit(live: Live): Promise<void> {
    const exit = this.parts.release.exiting.get(live.id)
    if (!exit) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new HostError(
              'busy',
              t('session.restart.stillExiting', {
                agent: this.deps.agents.name(live.record.agentId),
              }),
            ),
          ),
        this.core.timings.restartExitMs,
      )
      timer.unref?.()
    })
    try {
      await Promise.race([exit, late])
    } finally {
      clearTimeout(timer)
    }
  }

  /** The line in the thread that says the session was restarted. */
  private addRestartLine(live: Live, before: ToolNames | null): void {
    const id = this.core.nextId(live)
    const description = toolChange(before, this.deps.mcp?.toolNames?.(live.id) ?? null)
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id,
          severity: 'info',
          title: t('notice.restarted.title'),
          ...(description ? { description } : {}),
          restarted: true,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    live.restartLine = description === null && before ? { id, before } : null
  }

  /** A server the restart added lists its tools once the agent uses it: the line takes them then. */
  fillRestartLine(live: Live): void {
    const line = live.restartLine
    if (!line) return
    const description = toolChange(line.before, this.deps.mcp?.toolNames?.(live.id) ?? null)
    if (description === null) return
    live.restartLine = null
    if (description === '' || live.thread.byId[line.id]?.kind !== 'notice') return
    this.core.emit(live, [{ op: 'entry.update', id: line.id, changes: { description } }])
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
    await this.parts.release.startRelease(live, 'library servers used now')
  }
}
