// Calls across hosts through main: the Bot bridge, the host bridge and its events, and the session
// dispatcher.

import type { BotRemoteAnswer, BotRemoteCall } from '@shared/bots'
import type { HostBridgeAnswer, HostBridgeCall, HostBridgeEvent } from '@shared/host-dispatch'
import { PRODUCT_NAME } from '@shared/product'
import os from 'node:os'
import { SessionDispatcher } from '../lifecycle/session-dispatcher'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'
import type { SyncedChanges } from '../sync-changes'
import {
  HOST_BRIDGE_DISCOVERY_TIMEOUT_MS,
  HOST_BRIDGE_DISPATCH_TIMEOUT_MS,
  HOST_BRIDGE_CALL_TIMEOUT_MS,
  LATE_REMOTE_DISPATCH_TTL_MS,
} from './timings'

export class HostRemote {
  private readonly botRemoteCalls = new Map<number, (answer: BotRemoteAnswer) => void>()

  /** Timed-out `dispatch_session` calls retained briefly so late remote replies can still adopt their session. */
  private readonly lateRemoteDispatches = new Map<
    number,
    { hostId: string; botId: string; requestId: string; expiresAt: number }
  >()
  private nextBotRemoteCall = 1

  /** What cloud sync covers and changed here; a quit has it told at once. */
  syncedChanges!: SyncedChanges
  private readonly hostBridgeCalls = new Map<number, (answer: HostBridgeAnswer) => void>()
  private nextHostBridgeCall = 1
  private dispatcherNeedsBridgeEvents = false
  private tasksNeedBridgeEvents = false
  private bridgeEventsNeeded = false
  /** 统一跨会话与跨主机调度内核。 */
  private _dispatcher!: SessionDispatcher

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'bots' | 'lightTasks' | 'plugins' | 'settings' | 'workflows'
    >,
  ) {}

  get dispatcher(): SessionDispatcher {
    return this._dispatcher
  }

  /** Builds `dispatcher`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._dispatcher = new SessionDispatcher({
      userDataPath: options.userDataPath,
      platform,
      hostId: () => os.hostname(),
      hostName: () => this.parts.settings.localHostName(),
      projects: () => this.core.projects.list(),
      projectsScanned: () => this.core.projects.listScanned(),
      agents: () => this.core.agents.statuses(),
      localWorkingSessions: () => this.core.sessions.countWorkingSessions(),
      agentOptions: (agentId) => this.parts.lightTasks.toolAgentOptions(agentId),
      roles: () => this.parts.plugins.roles.list(),
      bridge: (call) => this.hostBridgeCall(call),
      onEventsNeeded: (needed) => {
        this.dispatcherNeedsBridgeEvents = needed
        this.syncBridgeEventsNeeded()
      },
      sessionTitle: (sessionId) => this.core.sessions.title(sessionId) ?? 'Session',
      turnFromOutside: (sessionId) => this.core.sessions.turnOrigin(sessionId) === 'outside',
      recordDelegation: (params) => this.core.sessions.recordRemoteDelegation(params),
      deliverRemoteReport: (params) => this.core.sessions.deliverCrossHostReport(params),
      createLocalSession: (params) => this.core.sessions.create(params),
      log,
    })
  }

  /** Forwards a cross-computer Bot bridge call to main with a bounded timeout. */
  botRemoteCall(call: BotRemoteCall): Promise<BotRemoteAnswer> {
    const callId = this.nextBotRemoteCall++
    const timeoutMs =
      call.kind === 'list_targets' || call.kind === 'account_context'
        ? HOST_BRIDGE_DISCOVERY_TIMEOUT_MS
        : call.kind === 'dispatch_session' || call.kind === 'move_bot'
          ? HOST_BRIDGE_DISPATCH_TIMEOUT_MS
          : HOST_BRIDGE_CALL_TIMEOUT_MS
    return new Promise<BotRemoteAnswer>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.botRemoteCalls.delete(callId)) return
        if (call.kind === 'dispatch_session' && call.bot.requestId) {
          const now = Date.now()
          for (const [id, entry] of this.lateRemoteDispatches) {
            if (entry.expiresAt <= now) this.lateRemoteDispatches.delete(id)
          }
          this.lateRemoteDispatches.set(callId, {
            hostId: call.hostId,
            botId: call.bot.botId,
            requestId: call.bot.requestId,
            expiresAt: now + LATE_REMOTE_DISPATCH_TTL_MS,
          })
        }
        resolve({
          ok: false,
          code: 'timeout',
          message: `Remote Bot bridge timed out after ${timeoutMs} ms (${call.kind}).`,
        })
      }, timeoutMs)
      timer.unref?.()
      this.botRemoteCalls.set(callId, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
      this.options.send({ type: 'host:bot-remote-call', callId, call })
    })
  }

  /** `bot-remote-result`: delivers main's answer to a pending Bot bridge call. */
  botRemoteResult(callId: number, answer: BotRemoteAnswer): void {
    const resolve = this.botRemoteCalls.get(callId)
    if (!resolve) {
      const late = this.lateRemoteDispatches.get(callId)
      if (!late) return
      this.lateRemoteDispatches.delete(callId)
      if (answer.ok && answer.data && typeof answer.data === 'object') {
        void this.parts.bots.bots
          .onLateRemoteDispatchResult({
            hostId: late.hostId,
            botId: late.botId,
            requestId: late.requestId,
            data: answer.data as {
              sessionId?: unknown
              branch?: unknown
              worktree?: unknown
              baseBranch?: unknown
            },
          })
          .catch((error: unknown) => {
            this.core.diagnostics.log(
              'warn',
              `Could not adopt late remote Bot dispatch ${late.requestId}: ${String(error)}`,
            )
          })
      }
      return
    }
    this.botRemoteCalls.delete(callId)
    resolve(answer)
  }

  /** Forwards a cross-host bridge call to main with a bounded timeout. */
  hostBridgeCall(call: HostBridgeCall): Promise<HostBridgeAnswer> {
    if (this.options.hostBridge) {
      return this.options.hostBridge(call)
    }
    const callId = this.nextHostBridgeCall++
    const timeoutMs =
      call.kind === 'list_targets'
        ? HOST_BRIDGE_DISCOVERY_TIMEOUT_MS
        : call.kind === 'computer_call' ||
            call.kind === 'remote_desktop_agent_call' ||
            call.kind === 'control_tree'
          ? 95_000
          : HOST_BRIDGE_CALL_TIMEOUT_MS
    return new Promise<HostBridgeAnswer>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.hostBridgeCalls.delete(callId)) return
        resolve({
          ok: false,
          code: 'offline',
          message: `Remote host bridge timed out after ${timeoutMs} ms (${call.kind}).`,
          remoteCode: 'timeout',
        })
      }, timeoutMs)
      timer.unref?.()
      this.hostBridgeCalls.set(callId, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
      this.options.send({ type: 'host:bridge-call', callId, call })
    })
  }

  /** `host-bridge-result`: 接收主进程返回的通用跨机调用结果。 */
  hostBridgeResult(callId: number, answer: HostBridgeAnswer): void {
    const resolve = this.hostBridgeCalls.get(callId)
    if (!resolve) return
    this.hostBridgeCalls.delete(callId)
    resolve(answer)
  }

  /** 合并 SessionDispatcher 与 TaskEngine 的跨机事件监听需求，避免彼此关闭事件流。 */
  private syncBridgeEventsNeeded(): void {
    const needed = this.dispatcherNeedsBridgeEvents || this.tasksNeedBridgeEvents
    if (needed === this.bridgeEventsNeeded) return
    this.bridgeEventsNeeded = needed
    this.options.send({ type: 'host:bridge-events', needed })
  }

  /** `host:bridge-event`: 接收主进程转发的跨机主机上下线与远端会话事件。 */
  hostBridgeEvent(event: HostBridgeEvent): void {
    void this._dispatcher.onHostBridgeEvent(event)
    this.parts.workflows.tasks.onRemoteEvent(event)
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.botRemoteCalls.values()) {
      resolve({
        ok: false,
        code: 'offline',
        message: `${PRODUCT_NAME} stopped before the remote host answered.`,
      })
    }
    this.botRemoteCalls.clear()
    for (const resolve of this.hostBridgeCalls.values()) {
      resolve({
        ok: false,
        code: 'offline',
        message: `${PRODUCT_NAME} stopped before the remote host answered.`,
      })
    }
    this.hostBridgeCalls.clear()
  }

  /** Whether the tasks need the paired hosts' bridge events. */
  tasksNeedEvents(needed: boolean): void {
    this.tasksNeedBridgeEvents = needed
    this.syncBridgeEventsNeeded()
  }
}
