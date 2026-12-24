// The devices and terminals the sessions' agents use through main, and the ones a user shares with
// a session.

import type { DeviceCall, DeviceCallAnswer } from '@shared/device-agent'
import { writeLog } from '@shared/log/process-log'
import type { PortErrorCode } from '@shared/port-rpc'
import { PRODUCT_NAME } from '@shared/product'
import { projectScriptCommandProblem } from '@shared/project-scripts'
import type { PortDevice } from '@shared/remote/device'
import {
  replyRunNotice,
  type TerminalCall,
  type TerminalCallAnswer,
  type TerminalCallErrorCode,
} from '@shared/terminal-agent'
import type { UserContent } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import { fromDevice } from './common'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

const REPLY_RUN_ERRORS: Record<TerminalCallErrorCode, PortErrorCode> = {
  not_found: 'not_found',
  restricted: 'restricted',
  not_allowed: 'terminal_not_allowed',
  stopped: 'busy',
  unavailable: 'unavailable',
  failed: 'conflict',
}

function sharedWith(shared: Map<string, string | null>, id: string, sessionId: string): boolean {
  const to = shared.get(id)
  return to !== undefined && (to === null || to === sessionId)
}

export class HostSurfaces {
  private readonly deviceCalls = new Map<number, (answer: DeviceCallAnswer) => void>()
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

  /**
   * The user's Run on a shell code block of a session's reply: a new terminal of the session's
   * agent runs it, the way the agent's own terminal tool does, and unless `notify` is false the
   * session is told which, queued while a turn runs. A subagent's reply runs for the session it
   * runs under, which has the terminals and takes prompts.
   */
  async runReplyCommand(
    params: { sessionId: string; command: string; notify: boolean },
    portId: string,
    device: PortDevice | null,
  ): Promise<{ terminalId: string; notified: boolean }> {
    const sessionId = this.core.sessions.browserSession(params.sessionId)
    const agentId = sessionId ? this.core.sessions.sessionAgent(sessionId) : null
    if (!sessionId || !agentId) throw new HostError('not_found', t('session.notFound'))
    const folder =
      this.core.sessions.sessionFolder(sessionId) ?? this.core.sessions.sessionProject(sessionId)
    if (!folder) throw new HostError('restricted', t('hostError.noFolder'))
    const answer = await this.terminalCall({
      kind: 'reply',
      sessionId,
      agentId,
      folder,
      command: params.command,
      fromDevice: device !== null,
    })
    if ('error' in answer) {
      throw new HostError(REPLY_RUN_ERRORS[answer.error.code], answer.error.message)
    }
    if (answer.result.kind !== 'terminal') throw new HostError('internal', 'No terminal opened')
    const terminalId = answer.result.terminal.id
    if (!params.notify) return { terminalId, notified: false }
    try {
      const text = replyRunNotice(terminalId, params.command)
      await this.core.sessions.queue(
        sessionId,
        [{ type: 'text', text }],
        portId,
        fromDevice(device),
      )
      return { terminalId, notified: true }
    } catch (error) {
      writeLog('warn', 'host', `A reply's run could not be told: ${(error as Error).message}`)
      return { terminalId, notified: false }
    }
  }

  /**
   * 在当前会话目录（含 worktree）的内置终端中一键执行项目已持久化的自定义脚本。
   * 仅从后端持久化记录读取命令并再次校验安全边界，拒绝未持久化或越界目录执行。
   */
  async runProjectScript(
    params: { sessionId: string; scriptId: string },
    device: PortDevice | null,
  ): Promise<{ terminalId: string }> {
    const sessionId = this.core.sessions.browserSession(params.sessionId)
    if (!sessionId) throw new HostError('not_found', t('session.notFound'))
    const folder =
      this.core.sessions.sessionFolder(sessionId) ?? this.core.sessions.sessionProject(sessionId)
    if (!folder) throw new HostError('restricted', t('hostError.noFolder'))
    const ownerPath = this.core.sessions.sessionProjectOwner(sessionId)
    const projectPath = this.core.sessions.sessionProject(sessionId)
    const project =
      (ownerPath ? this.core.projects.find(ownerPath) : undefined) ??
      (projectPath ? this.core.projects.find(projectPath) : undefined) ??
      (projectPath ? await this.core.projects.matchRepository(projectPath) : undefined)
    if (!project) {
      throw new HostError(
        'not_found',
        t('project.noProject', { path: ownerPath ?? projectPath ?? folder }),
      )
    }
    const script = project.scripts?.find((item) => item.id === params.scriptId)
    if (!script) {
      throw new HostError('not_found', `Project script "${params.scriptId}" was not found`)
    }
    const problem = projectScriptCommandProblem(script.command)
    if (problem !== null) {
      throw new HostError('invalid_params', `Project script cannot run (${problem})`)
    }
    const answer = await this.terminalCall({
      kind: 'script',
      sessionId,
      folder,
      command: script.command,
      name: script.name,
      fromDevice: device !== null,
    })
    if ('error' in answer) {
      throw new HostError(REPLY_RUN_ERRORS[answer.error.code], answer.error.message)
    }
    if (answer.result.kind !== 'terminal') throw new HostError('internal', 'No terminal opened')
    return { terminalId: answer.result.terminal.id }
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
  private async revokeTerminal(sessionId: string, terminalId: string): Promise<void> {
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
