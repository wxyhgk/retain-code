// Computer use: the agents using this computer's desktop apps, or a paired host's.

import {
  isComputerScreenToolName,
  type ComputerFrame,
  type ComputerHold,
  type RemoteComputerCallResult,
  type RemoteComputerHoldSnapshot,
} from '@shared/computer-use'
import type { ComputerControlAction } from '@shared/host-control'
import { PRODUCT_NAME } from '@shared/product'
import { ComputerDriver, probePermissions } from '../computer/driver'
import { ComputerToolsRouter } from '../computer/remote-router'
import { ComputerUse } from '../computer/service'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { fromDevice } from './helpers'

export class HostComputer {
  /** Agents using the desktop apps of this computer; null on a host without the driver. */
  private _computer!: ComputerUse | null
  /** Routes `computer_*` calls locally or across HostBridge when targeting a paired host. */
  private _computerRouter!: ComputerToolsRouter
  private localComputerHold: ComputerHold | null = null
  private remoteComputerHold: ComputerHold | null = null

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'remote' | 'settings'>,
  ) {}

  get computer(): ComputerUse | null {
    return this._computer
  }

  get computerRouter(): ComputerToolsRouter {
    return this._computerRouter
  }

  /** Builds `computer`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const computer = options.computer ?? null
    this._computer = computer
      ? new ComputerUse({
          platform,
          driver: new ComputerDriver({ path: computer.driverPath, log, platform }),
          self: { pids: [computer.selfPid, process.pid], ids: computer.selfIds },
          settings: () => this.core.settings.computerUse,
          allowAppsDirectly: (sessionId) =>
            this.core.sessions.surfaceAccessOf(sessionId).fullAccess ||
            this.core.sessions.relaxedSurfaceAccess(sessionId),
          turnRefusal: (sessionId) => this.core.sessions.computerRefusal(sessionId),
          sessionTitle: (sessionId) => this.core.sessions.title(sessionId) ?? 'Untitled',
          asked: (sessionId, requestId, app) =>
            this.core.sessions.computerAppAsked(sessionId, requestId, app),
          settled: (requestId, answer) => this.core.sessions.computerAppSettled(requestId, answer),
          allowAlways: (app) => options.send({ type: 'host:computer-app-allow', app }),
          using: (sessionId, view) => this.core.sessions.computerUsing(sessionId, view),
          permissions: () => probePermissions({ path: computer.driverPath, log, platform }),
          setupAsked: (sessionId, requestId, steps) =>
            this.core.sessions.computerSetupAsked(sessionId, requestId, steps),
          setupDone: (requestId, done) => this.core.sessions.computerSetupDone(requestId, done),
          setupSettled: (requestId, outcome) =>
            this.core.sessions.computerSetupSettled(requestId, outcome),
          stopped: (sessionId) => this.core.sessions.computerStopped(sessionId),
          handedBack: (sessionId, durationMs) =>
            this.core.sessions.controlHandedBack(sessionId, 'computer', durationMs),
          paused: (sessionId, app) => this.core.sessions.controlPaused(sessionId, 'computer', app),
          agent: (sessionId) => ({
            id: this.core.sessions.sessionAgent(sessionId) ?? '',
            name: this.core.sessions.agentName(sessionId),
          }),
          held: (hold) => {
            this.localComputerHold = hold
            options.send({
              type: 'host:computer-hold',
              hold: this.localComputerHold ?? this.remoteComputerHold,
            })
          },
          hostName: () => this.parts.settings.localHostName(),
          strictPermissions: () => this.core.settings.strictPermissions === true,
          log,
        })
      : null
  }

  /** Builds `computerRouter`. */
  buildRouter(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._computerRouter = new ComputerToolsRouter({
      local: this._computer,
      enabled: () => this.core.settings.computerUse.enabled,
      resolveHost: (hostRef) => this.parts.remote.dispatcher.resolveHost(hostRef),
      bridge: (call) => this.parts.remote.hostBridgeCall(call),
      localHostName: () => this.parts.settings.localHostName(),
      turnRefusal: (sessionId) => this.core.sessions.computerRefusal(sessionId),
      sessionTitle: (sessionId) => this.core.sessions.title(sessionId) ?? 'Untitled',
      agent: (sessionId) => ({
        id: this.core.sessions.sessionAgent(sessionId) ?? '',
        name: this.core.sessions.agentName(sessionId),
      }),
      using: (sessionId, view) => this.core.sessions.computerUsing(sessionId, view),
      stopped: (sessionId) => this.core.sessions.computerStopped(sessionId),
      held: (hold) => {
        this.remoteComputerHold = hold
        options.send({
          type: 'host:computer-hold',
          hold: this.localComputerHold ?? this.remoteComputerHold,
        })
      },
      log,
    })
  }

  /** The floating label's buttons and the stop shortcut, from main. */
  computerControl(sessionId: string, action: ComputerControlAction): void {
    this._computer?.control(sessionId, action)
    this._computerRouter.control(sessionId, action)
  }

  /** `host:computer-frame-request`: where the window the holding session uses is now. */
  computerFrame(requestId: number): void {
    const answer = (frame: ComputerFrame | null) =>
      this.options.send({ type: 'host:computer-frame', requestId, frame })
    if (!this._computer) return answer(null)
    this._computer.frame().then(answer, (error: unknown) => {
      this.core.diagnostics.log('info', `Computer use could not find its window: ${String(error)}`)
      answer(null)
    })
  }

  handlers(): HandlersOf<`computer.${string}`> {
    const { sessions } = this.core
    return {
      'computer.answerApp': ({ sessionId, entryId, decision }, { device }) => {
        const requestId = sessions.answerComputerApp(
          sessionId,
          entryId,
          decision,
          fromDevice(device),
        )
        if (!this._computer?.answer(requestId, decision)) {
          throw new HostError('not_found', t('session.waiting.app.gone'))
        }
      },
      'computer.stop': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        this._computer?.stop(sessionId)
        this._computerRouter.control(sessionId, 'stop')
      },
      'computer.takeOver': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        this._computer?.takeOver(sessionId)
        this._computerRouter.control(sessionId, 'take-over')
      },
      'computer.handBack': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        this._computer?.handBack(sessionId)
        this._computerRouter.control(sessionId, 'hand-back')
      },
      'computer.show': async ({ sessionId }, { device }) => {
        // The window comes forward on this computer, for someone in front of it.
        if (device) throw new HostError('forbidden', t('hostError.showHere'))
        await this._computer?.show(sessionId)
      },
      'computer.declineSetup': ({ sessionId, entryId }, { device }) => {
        const requestId = sessions.declineComputerSetup(sessionId, entryId, fromDevice(device))
        if (!this._computer?.declineSetup(requestId)) {
          throw new HostError('not_found', t('session.waiting.setup.gone'))
        }
      },
      'computer.remoteCall': async ({ caller, tool, input }, { device }) => {
        if (!device) {
          throw new HostError(
            'forbidden',
            'computer.remoteCall is only available to paired computers.',
          )
        }
        if (isComputerScreenToolName(tool)) {
          const answer = await this.parts.remote.hostBridgeCall({
            kind: 'remote_desktop_agent_call',
            deviceId: device.id,
            caller,
            tool,
            input,
          })
          if (!answer.ok) {
            return {
              content: [{ type: 'text' as const, text: answer.message }],
              structuredContent: {
                code: answer.code === 'conflict' ? 'busy' : 'unavailable',
                message: answer.message,
              },
              isError: true,
              hold: null,
            }
          }
          return answer.data as RemoteComputerCallResult
        }
        if (!this._computer) {
          const message = `Computer use is not available on “${this.parts.settings.localHostName()}”: it runs only in the ${PRODUCT_NAME} desktop app.`
          return {
            content: [{ type: 'text' as const, text: message }],
            structuredContent: { code: 'unavailable', message },
            isError: true,
            hold: null,
          }
        }
        return this._computer.callRemote(device.id, caller, tool, input)
      },
      'computer.remoteControl': async ({ sourceSessionId, action }, { device }) => {
        if (!device) {
          throw new HostError(
            'forbidden',
            'computer.remoteControl is only available to paired computers.',
          )
        }
        const windowHold = this._computer?.controlRemote(device.id, sourceSessionId, action) ?? null
        const screenAnswer = await this.parts.remote
          .hostBridgeCall({
            kind: 'remote_desktop_agent_control',
            deviceId: device.id,
            sourceSessionId,
            action,
          })
          .catch(() => null)
        const screenHold =
          screenAnswer?.ok && typeof screenAnswer.data === 'object' && screenAnswer.data !== null
            ? ((screenAnswer.data as { hold?: RemoteComputerHoldSnapshot | null }).hold ?? null)
            : null
        return { hold: windowHold ?? screenHold }
      },
    }
  }
}
