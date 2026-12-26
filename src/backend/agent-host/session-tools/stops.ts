// The stop_session tool: stopping a session, and what it started with it when asked.

import { PRODUCT_NAME } from '@shared/product'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Caller } from '../artifacts/tools'
import { type Args, cascadeArg, hostArg, id } from './args'
import { mapHostError, SessionToolError } from './errors'
import type { SessionToolParts } from './parts'
import type { SessionToolsDeps, ToolStopResult, ToolSessionStatus } from './types'
import { count, result, titleOf } from './text'
import { canStop, toolStatus, botReach } from './status'
import { withRemoteStops } from '../sessions/remote-cascade'
import type { RemoteStoppedSession } from '@shared/host-dispatch'

export class SessionStops {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'beginStop'
      | 'cancelStop'
      | 'dispatcher'
      | 'dropPendingReports'
      | 'finishStop'
      | 'info'
      | 'stop'
    >,
    private readonly parts: Pick<SessionToolParts, 'bots' | 'targets'>,
  ) {}

  async stop(caller: Caller, o: Args): Promise<CallToolResult> {
    const ownerId = this.parts.targets.ownerId(caller)
    const cascade = cascadeArg(o)
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    const botId = this.parts.bots.callerBot(caller)
    if (remoteHost && remoteHost.hostId) {
      let targetId = await this.parts.targets.resolveRemoteExternalTarget(
        caller,
        remoteHost,
        id(o, true)!,
        'stop',
      )
      if (botId) {
        const { session } = await this.parts.bots.inspectForBot(remoteHost, targetId, caller)
        targetId = session.id
        await this.parts.bots.guardBot(caller, botId, session, remoteHost, 'manage')
      }
      let outcome: ToolStopResult
      let stopId: string | undefined
      let updatedTitle = targetId
      let updatedStatus: ToolSessionStatus = 'ready'
      const stopTarget = async (
        sid: string,
      ): Promise<{ outcome: ToolStopResult; stopId: string | undefined }> => {
        const guardId = this.deps.beginStop?.({
          callerSessionId: ownerId,
          targetHostId: remoteHost.hostId,
          sessionId: sid,
          cascade,
        })
        try {
          const stopped = await this.deps.dispatcher!.stopRemoteSession(
            remoteHost.hostId!,
            sid,
            cascade,
            ownerId,
          )
          return { outcome: stopped, stopId: guardId }
        } catch (error) {
          if (guardId !== undefined) this.deps.cancelStop?.(guardId)
          throw error
        }
      }
      try {
        const res = await this.parts.targets.withRemoteNotFoundFallback(
          caller,
          remoteHost,
          targetId,
          stopTarget,
        )
        targetId = res.id
        updatedTitle = targetId
        outcome = res.value.outcome
        stopId = res.value.stopId
      } catch (error) {
        mapHostError(error)
      }
      const stoppedIds = [targetId, ...outcome.stoppedSessions.map((item) => item.id)]
      const work = await this.deps.finishStop?.({
        ...(stopId !== undefined ? { stopId } : {}),
        callerSessionId: ownerId,
        targetHostId: remoteHost.hostId,
        sessionIds: stoppedIds,
        cascade,
      })
      this.deps.dropPendingReports?.(ownerId, stoppedIds, remoteHost.hostId)
      const inspected = await this.deps
        .dispatcher!.inspectRemoteSession(remoteHost.hostId, targetId)
        .catch(() => null)
      if (inspected) {
        updatedTitle = inspected.summary.title ?? targetId
        updatedStatus = toolStatus(inspected.summary.status)
      }
      return this.formatStopResult(
        targetId,
        updatedTitle,
        updatedStatus,
        cascade,
        work ? withRemoteStops(outcome, work) : outcome,
        remoteHost.name,
      )
    }

    const session = this.parts.targets.localTarget(caller, id(o, true))
    this.parts.targets.ensureExternalOwnership(caller, session, 'stop')
    if (session.id === caller.sessionId) {
      throw new SessionToolError('not_allowed', 'You cannot stop your own session.')
    }
    if (!canStop(session, caller.sessionId, (sid) => this.deps.info(sid))) {
      throw new SessionToolError(
        'not_allowed',
        'You cannot stop an ancestor session or a Bot main conversation.',
      )
    }
    if (botId) await this.parts.bots.guardBot(caller, botId, session, null, 'manage')
    const stopId = this.deps.beginStop?.({
      callerSessionId: ownerId,
      targetHostId: null,
      sessionId: session.id,
      cascade,
    })
    let outcome: ToolStopResult
    try {
      outcome = botId
        ? await this.deps.stop(session.id, cascade, (item) =>
            this.remoteStopRefusal(caller, botId, item),
          )
        : await this.deps.stop(session.id, cascade)
    } catch (error) {
      if (stopId !== undefined) this.deps.cancelStop?.(stopId)
      throw error
    }
    const stoppedIds = [session.id, ...outcome.stoppedSessions.map((item) => item.id)]
    const work = await this.deps.finishStop?.({
      ...(stopId !== undefined ? { stopId } : {}),
      callerSessionId: ownerId,
      targetHostId: null,
      sessionIds: stoppedIds,
      cascade,
    })
    this.deps.dropPendingReports?.(ownerId, stoppedIds, null)
    const updated = this.deps.info(session.id) ?? session
    return this.formatStopResult(
      updated.id,
      titleOf(updated),
      toolStatus(updated.status),
      cascade,
      work ? withRemoteStops(outcome, work) : outcome,
    )
  }

  /**
   * Why a Bot may not stop a session on another computer along with the one that started it: it
   * needs the same access there as to stop it by itself, but a cascade never asks the user for it.
   */
  private async remoteStopRefusal(
    caller: Caller,
    botId: string,
    item: RemoteStoppedSession,
  ): Promise<string | null> {
    const host = await this.deps.dispatcher!.resolveHost(item.hostId)
    const { session } = await this.parts.bots.inspectForBot(host, item.id, caller)
    const reach = botReach(session, botId)
    if (reach === 'own') return null
    const level =
      reach === 'user' && this.parts.bots.isOwnerDirectBot(caller)
        ? this.parts.bots.botLevelFor(caller, session, host)
        : null
    return level === null || level === 'read'
      ? 'This Bot has no access to manage sessions in that project.'
      : null
  }

  private formatStopResult(
    id: string,
    title: string,
    status: ToolSessionStatus,
    cascade: boolean,
    outcome: ToolStopResult,
    hostName?: string,
  ): CallToolResult {
    const label = hostName ? `"${title}" (id: ${id} on "${hostName}")` : `"${title}" (id: ${id})`
    const remoteStopped = outcome.remoteStopped ?? []
    const remoteFailed = outcome.remoteFailed ?? []
    const summaryParts: string[] = []
    if (outcome.stoppedTurn) summaryParts.push('stopped its active turn')
    if (outcome.clearedQueue > 0) {
      summaryParts.push(`cleared ${count(outcome.clearedQueue, 'queued turn', 'queued turns')}`)
    }
    if (outcome.stoppedSubagents.length > 0) {
      summaryParts.push(
        `stopped ${count(outcome.stoppedSubagents.length, 'nested subagent', 'nested subagents')} ` +
          `(${outcome.stoppedSubagents.map((item) => `"${item.title}" [${item.id}]`).join(', ')})`,
      )
    }
    if (outcome.stoppedSessions.length > 0) {
      summaryParts.push(
        `stopped ${count(outcome.stoppedSessions.length, 'descendant session', 'descendant sessions')} ` +
          `(${outcome.stoppedSessions.map((item) => `"${item.title}" [${item.id}]`).join(', ')})`,
      )
    }
    if (outcome.stoppedTasks.length > 0) {
      summaryParts.push(
        `stopped ${count(outcome.stoppedTasks.length, 'background task', 'background tasks')} ` +
          `(${outcome.stoppedTasks.map((name) => `"${name}"`).join(', ')})`,
      )
    }
    if (remoteStopped.length > 0) {
      summaryParts.push(
        `stopped ${count(remoteStopped.length, 'session', 'sessions')} on other computers ` +
          `(${remoteStopped.map((item) => `"${item.title}" [${item.id} on "${item.hostName}"]`).join(', ')})`,
      )
    }
    const failed =
      remoteFailed.length > 0
        ? ` NOT stopped, and ${PRODUCT_NAME} will not try again: ${remoteFailed
            .map((item) => `"${item.title}" [${item.id} on "${item.hostName}"]: ${item.reason}`)
            .join('; ')}`
        : ''
    const message =
      outcome.alreadyIdle || summaryParts.length === 0
        ? `${label} was already idle (status: ${status}; cascade: ${cascade ? 'on' : 'off'}).`
        : `Stopped ${label} (status: ${status}; cascade: ${cascade ? 'on' : 'off'}): ${summaryParts.join('; ')}.`
    const elsewhere = ({ id, title, hostId, hostName }: RemoteStoppedSession) => ({
      id,
      title,
      host_id: hostId,
      host_name: hostName,
    })
    return result(`${message}${failed}`, {
      id,
      title,
      status,
      cascade,
      stopped_turn: outcome.stoppedTurn,
      cleared_queue: outcome.clearedQueue,
      stopped_subagents: outcome.stoppedSubagents,
      stopped_sessions: [...outcome.stoppedSessions, ...remoteStopped.map(elsewhere)],
      ...(remoteFailed.length > 0
        ? {
            failed_sessions: remoteFailed.map((item) => ({
              ...elsewhere(item),
              reason: item.reason,
            })),
          }
        : {}),
      stopped_tasks: outcome.stoppedTasks,
      already_idle: outcome.alreadyIdle,
    })
  }
}
