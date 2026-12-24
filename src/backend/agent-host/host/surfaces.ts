// The devices and terminals the sessions' agents use through main, and the ones a user shares with
// a session.

import type { DeviceCall, DeviceCallAnswer, DeviceLeaseHolder } from '@shared/device-agent'
import { PRODUCT_NAME } from '@shared/product'
import type { TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import type { UserContent } from '@shared/thread'
import { HostError } from '../errors'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { fromDevice, sharedWith } from './helpers'
import { pluginOfCaller } from '@shared/plugin-caller'
import { isExternalStarter } from '@shared/external-mcp'
import { isWorkingSessionStatus } from '@shared/bots'
import { hasActiveBackgroundWork } from '@shared/agent-host'

export class HostSurfaces {
  private readonly deviceCalls = new Map<number, (answer: DeviceCallAnswer) => void>()

  /** Set once the stored sessions are read; until then none counts as ended. */
  sessionsLoaded = false
  private readonly terminalCalls = new Map<number, (answer: TerminalCallAnswer) => void>()
  private nextTerminalCall = 1
  // Sessions whose running turn used a terminal, told to the terminal host when the turn ends.
  private readonly terminalTurns = new Set<string>()
  // Terminals the user referenced in a message, by id, with the session it went to; null for New
  // session's, whose terminals go to the session it creates. Each allows that session's agent.
  private readonly sharedTerminals = new Map<string, string | null>()
  // Browser tabs and devices the user referenced the same way.
  private readonly sharedTabs = new Map<string, string | null>()
  private readonly sharedDevices = new Map<string, string | null>()
  /** Sessions whose running turn acted on a device, which the device host hears the end of. */
  private readonly deviceTurns = new Set<string>()
  private nextDeviceCall = 1

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'service' | 'stores'>,
  ) {}

  /** Sends an agent's device call to its parent, which hands it to the device host. */
  deviceCall(call: DeviceCall): Promise<DeviceCallAnswer> {
    if (call.kind === 'action') this.deviceTurns.add(call.sessionId)
    const callId = this.nextDeviceCall++
    return new Promise<DeviceCallAnswer>((resolve) => {
      this.deviceCalls.set(callId, resolve)
      this.options.send({ type: 'host:device-call', callId, call })
    })
  }

  /** `host:device-handed-back`: the user handed a device back; the thread says for how long. */
  deviceHandedBack(sessionId: string, durationMs: number): void {
    this.core.sessions.controlHandedBack(sessionId, 'device', durationMs)
  }

  /** Inspects a session holding a device lease for diagnostics, takeover gating, and reconciliation. */
  inspectDeviceLeaseHolder(sessionId: string): DeviceLeaseHolder {
    const plugin = pluginOfCaller(sessionId) !== null
    if (plugin || isExternalStarter(sessionId)) {
      const connected = this.parts.service.artifactService.hasExternalSession(sessionId)
      return {
        sessionId,
        title: plugin ? this.core.sessions.sessionTitle(sessionId) : 'External MCP',
        status: connected ? 'external' : 'missing',
        running: connected,
        showing: false,
        ended: !connected,
      }
    }
    if (!this.core.sessions.has(sessionId)) {
      return {
        sessionId,
        title: null,
        status: 'missing',
        running: false,
        showing: false,
        ended: true,
      }
    }
    const summary = this.core.sessions.summary(sessionId)
    if (this.core.sessions.isSessionArchived(sessionId)) {
      return {
        sessionId,
        title: summary.title,
        status: 'archived',
        running: false,
        showing: false,
        ended: true,
      }
    }
    const running =
      this.core.sessions.hasOpenSessionWork(sessionId) ||
      isWorkingSessionStatus(summary.status) ||
      hasActiveBackgroundWork(summary) ||
      summary.workPending === true
    const showing = this.core.sessions.showing(sessionId).length > 0
    return {
      sessionId,
      title: summary.title,
      status: summary.status,
      running,
      showing,
      ended: false,
    }
  }

  /** Answers `host:reconcile-device-leases` with the subset of session IDs that are ended/orphaned. */
  reconcileDeviceLeases(requestId: number, sessionIds: readonly string[]): void {
    const endedSessionIds: string[] = []
    if (this.sessionsLoaded) {
      for (const sessionId of sessionIds) {
        if (this.inspectDeviceLeaseHolder(sessionId).ended) {
          endedSessionIds.push(sessionId)
        }
      }
    }
    this.options.send({ type: 'host:device-leases-reconciled', requestId, endedSessionIds })
  }

  /**
   * The terminals, browser tabs and devices a user's message references: the session's agent may
   * use them from now on, as the user shared them. A terminal of a session that exists gets the
   * allow at once, so its tab says so; the rest is given on the agent's first call, as New
   * session's terminals reach their session only later.
   */
  shareSurfaces(sessionId: string | null, content: readonly UserContent[]): void {
    for (const item of content) {
      if (item.type !== 'ref') continue
      if (item.ref.kind === 'page') this.sharedTabs.set(item.ref.tabId, sessionId)
      if (item.ref.kind === 'device') this.sharedDevices.set(item.ref.deviceId, sessionId)
      if (item.ref.kind !== 'terminal') continue
      const terminalId = item.ref.terminalId
      this.sharedTerminals.set(terminalId, sessionId)
      if (sessionId === null) continue
      const session = this.core.sessions.browserSession(sessionId) ?? sessionId
      void this.terminalCall({ kind: 'allow', sessionId: session, terminalId, allowed: true })
    }
  }

  /** Takes back the session's agent the use of a terminal the user opened, from the tab's menu. */
  async revokeTerminal(sessionId: string, terminalId: string): Promise<void> {
    this.sharedTerminals.delete(terminalId)
    const answer = await this.terminalCall({ kind: 'allow', sessionId, terminalId, allowed: false })
    if ('error' in answer) throw new HostError('not_found', answer.error.message)
    this.core.sessions.surfaceAccessRevoked(sessionId, terminalId)
  }

  /** Sends an agent's terminal call to its parent, which hands it to the terminal host. */
  terminalCall(call: TerminalCall): Promise<TerminalCallAnswer> {
    // Only these take the terminal for the turn; the terminal host frees it when the turn ends.
    if (call.kind === 'run' || call.kind === 'input' || call.kind === 'stop') {
      this.terminalTurns.add(call.sessionId)
    }
    const callId = this.nextTerminalCall++
    return new Promise<TerminalCallAnswer>((resolve) => {
      this.terminalCalls.set(callId, resolve)
      this.options.send({ type: 'host:terminal-call', callId, call })
    })
  }

  /**
   * Whether ending the session's terminals would take something: one that runs a command, waits for
   * a password, or that the user opened. A host that cannot tell counts as holding one.
   */
  async terminalsOpen(sessionId: string): Promise<boolean> {
    const answer = await this.terminalCall({ kind: 'list', sessionId })
    // Without a terminal host no terminal is open.
    if ('error' in answer) return answer.error.code !== 'unavailable'
    if (answer.result.kind !== 'list') return true
    return answer.result.terminals.some(
      (item) => item.exitCode === null && (item.busy || item.password || item.opener === 'user'),
    )
  }

  /** `terminal-result`: the terminal host's answer to a call this host forwarded. */
  terminalResult(callId: number, answer: TerminalCallAnswer): void {
    const resolve = this.terminalCalls.get(callId)
    if (!resolve) return
    this.terminalCalls.delete(callId)
    resolve(answer)
  }

  /** `host:terminal-handed-back`: the user handed a terminal back; the thread says for how long. */
  terminalHandedBack(sessionId: string, durationMs: number): void {
    this.core.sessions.controlHandedBack(sessionId, 'terminal', durationMs)
  }

  /** `device-result`: the device host's answer to a call this host forwarded. */
  deviceResult(callId: number, answer: DeviceCallAnswer): void {
    const resolve = this.deviceCalls.get(callId)
    if (!resolve) return
    this.deviceCalls.delete(callId)
    resolve(answer)
  }

  handlers(): HandlersOf<`devices.${string}` | `surfaces.${string}` | `terminals.${string}`> {
    const { sessions } = this.core
    return {
      'devices.answerAccess': ({ sessionId, entryId, decision }, { device }) => {
        sessions.answerDeviceAccess(sessionId, entryId, decision, fromDevice(device))
      },
      'surfaces.answerAccess': ({ sessionId, entryId, decision }, { device }) => {
        sessions.answerSurfaceAccess(sessionId, entryId, decision, fromDevice(device))
      },
      'terminals.revokeAccess': ({ sessionId, terminalId }) => {
        sessions.assertUserWritable(sessionId)
        return this.revokeTerminal(sessionId, terminalId)
      },
      'devices.revokeAccess': ({ sessionId, deviceId }) => {
        sessions.assertUserWritable(sessionId)
        this.parts.service.artifactService.revokeDevice(sessionId, deviceId)
        sessions.deviceAccessRevoked(sessionId, deviceId)
      },
      'devices.allowed': async () => {
        await this.parts.stores.deviceAccess.ready
        return { deviceIds: this.parts.stores.deviceAccess.list() }
      },
      'devices.forget': ({ deviceId }) => this.parts.stores.deviceAccess.remove(deviceId),
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.deviceCalls.values()) {
      resolve({
        error: {
          code: 'unavailable',
          message: `${PRODUCT_NAME} stopped before the device answered.`,
        },
      })
    }
    this.deviceCalls.clear()
    for (const resolve of this.terminalCalls.values()) {
      resolve({
        error: {
          code: 'unavailable',
          message: `${PRODUCT_NAME} stopped before the terminal answered.`,
        },
      })
    }
    this.terminalCalls.clear()
  }

  /** A session's turn ended: main hears which of its device and terminal turns closed. */
  turnEnded(sessionId: string): void {
    if (this.deviceTurns.delete(sessionId)) {
      this.options.send({ type: 'host:device-turn-ended', sessionId })
    }
    if (this.terminalTurns.delete(sessionId)) {
      this.options.send({ type: 'host:terminal-turn-ended', sessionId })
    }
  }

  /** Whether a user shared a browser tab with the session. */
  tabSharedWith(tabId: string, sessionId: string): boolean {
    return sharedWith(this.sharedTabs, tabId, sessionId)
  }

  /** Whether a user shared a device with the session. */
  deviceSharedWith(deviceId: string, sessionId: string): boolean {
    return sharedWith(this.sharedDevices, deviceId, sessionId)
  }

  /** Whether a user shared a terminal with the session. */
  terminalSharedWith(terminalId: string, sessionId: string): boolean {
    return sharedWith(this.sharedTerminals, terminalId, sessionId)
  }
}
