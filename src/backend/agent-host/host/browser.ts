// The browser calls of the sessions' agents, to main's page or a desktop app's, and the tabs and
// origins they use.

import {
  siteOf,
  type BrowserCallAnswer,
  type BrowserCallRequest,
  type BrowserOriginAnswer,
  type SessionBrowserTab,
} from '@shared/browser'
import { isControlOutcome, isControlStep, type ControlOutcome } from '@shared/control'
import { isExternalStarter } from '@shared/external-mcp'
import { MAIN_BROWSER_SOURCE, SessionBrowserTabs } from '../browser/browser-tabs'
import { BrowserTurns } from '../browser/browser-turns'
import {
  answerOf,
  BROWSER_GONE,
  browserTarget,
  DeviceBrowserCalls,
  type BrowserTarget,
  type BrowserRoute,
  shouldBindBrowserRoute,
  SessionBrowserRoutes,
  routeOfTarget,
} from '../browser/device-browser'
import { HostError } from '../errors'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { fromDevice, browserApp } from './helpers'
import { watchSyncedChanges } from '../sync-changes'
import { pluginOfCaller } from '@shared/plugin-caller'

export class HostBrowser {
  /** Browser calls awaiting main's answer, by the id the call was given. */
  private readonly browserCalls = new Map<number, (answer: BrowserCallAnswer) => void>()
  /** Browser calls sent to the desktop apps that sent their turns. */
  private _deviceBrowser!: DeviceBrowserCalls
  /** The running turns that use each session's page, whose end ends the page's agent state. */
  private readonly _browserTurns = new BrowserTurns()
  /** Sticky bound browser routes per page session, preventing cross-device hijack. */
  readonly browserRoutes = new SessionBrowserRoutes()
  /** Each session's open browser tabs reported by main or paired desktop apps. */
  private readonly _browserTabs = new SessionBrowserTabs()
  /** The site each session's page last showed, from its calls' answers, which an asked step names. */
  readonly browserSites = new Map<string, string>()
  /** In-flight `browser_ask_user` calls per page session, to detect idle-gap answers. */
  readonly browserAsksInFlight = new Map<string, number>()
  /** Pages whose ask was answered while no `browser_ask_user` waited, awaiting next ask or move-on. */
  readonly browserAskAnsweredPending = new Set<string>()

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'remote' | 'service'>,
  ) {}

  get deviceBrowser(): DeviceBrowserCalls {
    return this._deviceBrowser
  }

  get browserTurns(): BrowserTurns {
    return this._browserTurns
  }

  get browserTabs(): SessionBrowserTabs {
    return this._browserTabs
  }

  /** Builds `deviceBrowser`. */
  build(): void {
    this._deviceBrowser = new DeviceBrowserCalls({
      send: (portId, event) => this.core.hub.send([portId], event),
      servicePort: () => this.parts.service.artifactService.listeningPort,
    })
    this.parts.remote.syncedChanges = watchSyncedChanges(() =>
      this.options.send({ type: 'host:sync-local-changed' }),
    )
  }

  /**
   * Sends a browser call to the desktop app that sent the session's turn, or to main, and settles
   * with its answer, or a failure if the host stops. The caller's turn uses the page from now until
   * it ends; a step the agent asks the user for shows in the page's session's thread meanwhile.
   */
  async browserCall(
    request: BrowserCallRequest,
    caller = request.sessionId,
  ): Promise<BrowserCallAnswer> {
    const page = request.sessionId
    const target = this.resolveBrowserTarget(page)
    if (target.kind === 'gone') {
      return { error: { code: 'unavailable', message: BROWSER_GONE } }
    }
    const routeForCall = routeOfTarget(target, this.core.hub, this.options.hasMainBrowser === true)
    const left = this.browserTurns.used(caller, page, target)
    if (left) this.tellTurnEnded(page, left)
    const asking = request.tool === 'browser_ask_user'
    const consumingAnswered = asking && this.browserAskAnsweredPending.delete(page)
    const isPageAction =
      !asking && request.tool !== 'browser_targets' && request.tool !== 'browser_select_target'
    if (asking && !consumingAnswered) {
      const { step, reason } = request.args
      this.core.sessions.controlAsked(page, {
        surface: 'browser',
        step: isControlStep(step) ? step : 'other',
        target: this.browserSites.get(page) ?? null,
        reason: typeof reason === 'string' ? reason : '',
      })
    } else if (isPageAction) {
      this.browserAskAnsweredPending.delete(page)
    }
    const strictOrigins =
      !isExternalStarter(page) && this.core.sessions.surfaceAccessOf(page).fullAccess
        ? false
        : this.core.settings.strictPermissions === true ||
          isExternalStarter(page) ||
          this.core.sessions.requiresStrictBrowserOrigins(page)
    const enrichedRequest: BrowserCallRequest = { ...request, strictOrigins }
    if (asking) {
      this.browserAsksInFlight.set(page, (this.browserAsksInFlight.get(page) ?? 0) + 1)
    }
    let answer: BrowserCallAnswer
    try {
      answer =
        target.kind === 'device'
          ? await this.deviceBrowser.call(target.portId, enrichedRequest)
          : await this.mainBrowserCall(enrichedRequest)
    } finally {
      if (asking) {
        const leftAsks = (this.browserAsksInFlight.get(page) ?? 1) - 1
        if (leftAsks <= 0) this.browserAsksInFlight.delete(page)
        else this.browserAsksInFlight.set(page, leftAsks)
      }
    }
    if (routeForCall && shouldBindBrowserRoute(answer, request.tool)) {
      this.browserRoutes.bind(page, routeForCall)
    }
    if ('result' in answer) {
      const site = siteOf(answer.result.value.url)
      if (site) this.browserSites.set(page, site)
    }
    if (asking) {
      if ('result' in answer) {
        const outcome = answer.result.value.outcome
        this.core.sessions.controlAskSettled(page, isControlOutcome(outcome) ? outcome : 'ended')
      } else if (answer.error.code !== 'user_has_control') {
        // Only a wait that goes on keeps the card; anything else ended the step.
        this.core.sessions.controlAskSettled(page, 'ended')
      } else if (consumingAnswered) {
        // Fallback if the surface had no cached answer and entered `asks` anyway.
        const { step, reason } = request.args
        this.core.sessions.controlAsked(page, {
          surface: 'browser',
          step: isControlStep(step) ? step : 'other',
          target: this.browserSites.get(page) ?? null,
          reason: typeof reason === 'string' ? reason : '',
        })
      }
    } else if (isPageAction && 'result' in answer) {
      // Any other browser call that succeeded means the surface left `asks`, so clear stale cards.
      this.core.sessions.controlAskSettled(page, 'ended')
    }
    return answer
  }

  /** Sends a browser call to main, which drives the page of the host's own windows. */
  mainBrowserCall(request: BrowserCallRequest): Promise<BrowserCallAnswer> {
    // The tools' id travels to main unchanged, so its report of a site wait names the same call.
    const callId = request.callId
    return new Promise<BrowserCallAnswer>((resolve) => {
      this.browserCalls.set(callId, resolve)
      this.options.send({
        type: 'host:browser-call',
        callId,
        sessionId: request.sessionId,
        tool: request.tool,
        args: request.args,
        projectPath: request.projectPath,
        ...(request.allowTab ? { allowTab: request.allowTab } : {}),
        ...(request.allowTarget ? { allowTarget: request.allowTarget } : {}),
        ...(request.allowUpload ? { allowUpload: request.allowUpload } : {}),
        ...(request.isolated ? { isolated: true } : {}),
        ...(request.strictOrigins !== undefined ? { strictOrigins: request.strictOrigins } : {}),
      })
    })
  }

  /** A session's turn ended: the pages no running turn uses now are nobody's. */
  browserTurnEnded(sessionId: string): void {
    for (const { page, target } of this._browserTurns.turnEnded(sessionId)) {
      this.tellTurnEnded(page, target)
    }
  }

  private tellTurnEnded(page: string, target: Exclude<BrowserTarget, { kind: 'gone' }>): void {
    this.browserAskAnsweredPending.delete(page)
    if (target.kind === 'main')
      this.options.send({ type: 'host:browser-turn-ended', sessionId: page })
    else this.core.hub.send([target.portId], { type: 'browser.turnEnded', sessionId: page })
  }

  /** `host:browser-handed-back`: the user handed main's page back; the thread says for how long. */
  browserHandedBack(sessionId: string, durationMs: number): void {
    this.core.sessions.controlHandedBack(sessionId, 'browser', durationMs)
  }

  /** `host:browser-ask-answered` / `browser.askSettled`: the user answered via the surface with no waiter. */
  browserAskAnswered(sessionId: string, outcome: ControlOutcome): void {
    this.browserAskAnsweredPending.add(sessionId)
    this.core.sessions.controlAskSettled(sessionId, outcome)
  }

  /** `host:browser-bound`: main explicitly bound local browser targets for these sessions. */
  browserBound(sessionIds: readonly string[]): void {
    if (this.options.hasMainBrowser !== true) return
    for (const sessionId of sessionIds) {
      const page = this.core.sessions.browserSession(sessionId)
      if (!page) continue
      this.browserRoutes.bind(page, { kind: 'main' })
    }
  }

  /** `host:browser-tabs`: main reported the open browser tabs for one session. */
  browserTabsChanged(sessionId: string, tabs: SessionBrowserTab[]): void {
    this.reportBrowserTabs(MAIN_BROWSER_SOURCE, sessionId, tabs)
  }

  /** `host:browser-tabs-sync`: main replaced every session's reported tabs (e.g. restart/close). */
  browserTabsSynced(sessions: Record<string, SessionBrowserTab[]>): void {
    const filtered: Record<string, SessionBrowserTab[]> = {}
    for (const [sessionId, tabs] of Object.entries(sessions)) {
      if (tabs.length === 0) continue
      const page = this.core.sessions.browserSession(sessionId)
      if (!page) continue
      filtered[page] = tabs
      this.bindBrowserRouteFromSource(page, MAIN_BROWSER_SOURCE)
    }
    for (const { sessionId, tabs } of this._browserTabs.syncSource(
      MAIN_BROWSER_SOURCE,
      filtered,
      (id) => this.browserTabSource(id),
    )) {
      this.emitBrowserTabs(sessionId, tabs)
    }
  }

  resolveBrowserTarget(sessionId: string): BrowserTarget {
    const page = this.core.sessions.browserSession(sessionId) ?? sessionId
    return browserTarget(
      this.core.sessions.browserSender(page),
      this.core.hub,
      this.options.hasMainBrowser === true,
      this.browserRoutes.get(page),
    )
  }

  private bindBrowserRouteFromSource(page: string, source: string): void {
    let route: BrowserRoute | null = null
    if (source === MAIN_BROWSER_SOURCE) {
      if (this.options.hasMainBrowser === true) route = { kind: 'main' }
    } else {
      const device = this.core.hub.deviceOf(source)
      if (device?.browser) route = { kind: 'device', deviceId: device.id, portId: source }
    }
    if (!route) return
    this.browserRoutes.bindIfUnbound(
      page,
      route,
      this.core.hub,
      this.options.hasMainBrowser === true,
    )
  }

  browserTabSource(sessionId: string): string | null {
    const target = this.resolveBrowserTarget(sessionId)
    if (target.kind === 'main') return MAIN_BROWSER_SOURCE
    if (target.kind === 'device') return target.portId
    return null
  }

  reportBrowserTabs(source: string, sessionId: string, tabs: SessionBrowserTab[]): void {
    const page = this.core.sessions.browserSession(sessionId)
    if (tabs.length > 0 && !page) return
    const targetId = page ?? sessionId
    if (tabs.length > 0 && page) {
      this.bindBrowserRouteFromSource(page, source)
    }
    const next = this._browserTabs.report(source, targetId, tabs, (id) => this.browserTabSource(id))
    if (next !== null) this.emitBrowserTabs(targetId, next)
  }

  emitBrowserTabs(sessionId: string, tabs: SessionBrowserTab[]): void {
    const ports = this.core.sessions.audience(sessionId)
    if (ports.length > 0) this.core.hub.send(ports, { type: 'browser.tabs', sessionId, tabs })
  }

  /**
   * `host:browser-waiting`: the call waits on a new origin, so its own time limit grows to that
   * wait and the call fails `not_allowed` rather than timing out first.
   */
  browserWaiting(callId: number, waiting: boolean): void {
    this.parts.service.artifactService.browserWaiting(callId, waiting)
  }

  /** `host:browser-origin-ask`: main's page waits for a new origin, which the thread shows. */
  browserOriginAsked(requestId: number, sessionId: string, origin: string): void {
    // 外部 MCP 没有 Kettu 会话线程承载域名审批卡，立即拒绝未预授权的外部站点，避免卡死超时。
    // A plugin has none either, and the user agreed to `browser.control` when they installed it.
    const plugin = pluginOfCaller(sessionId) !== null
    if (plugin || isExternalStarter(sessionId)) {
      const decision = plugin ? 'session' : 'deny'
      this.options.send({ type: 'host:browser-origin-decide', sessionId, requestId, decision })
      return
    }
    this.core.sessions.browserOriginAsked(sessionId, requestId, origin)
  }

  /** `host:browser-origin-answer`: the wait ended, so the session's card takes the answer. */
  browserOriginSettled(requestId: number, decision: BrowserOriginAnswer): void {
    this.core.sessions.browserOriginSettled(requestId, decision)
  }

  /** `browser-result`: the answer to a call this host forwarded. */
  browserResult(callId: number, result: unknown, problem: unknown): void {
    const resolve = this.browserCalls.get(callId)
    if (!resolve) return
    this.browserCalls.delete(callId)
    resolve(answerOf(result, problem))
  }

  handlers(): HandlersOf<`browser.${string}` | `control.${string}`> {
    const { sessions } = this.core
    return {
      'browser.answer': ({ callId, answer }, ctx) => {
        browserApp(ctx)
        if (!this._deviceBrowser.answer(ctx.portId, callId, answer)) {
          throw new HostError('not_found', 'This port was sent no such browser call')
        }
      },
      'browser.waiting': ({ callId, waiting }, ctx) => {
        browserApp(ctx)
        if (this._deviceBrowser.owns(ctx.portId, callId)) {
          this.parts.service.artifactService.browserWaiting(callId, waiting)
        }
      },
      'browser.origin': ({ sessionId, requestId, origin }, ctx) => {
        browserApp(ctx)
        // Only the app the session's calls go to asks for its page.
        const page = sessions.browserSession(sessionId) ?? sessionId
        const target = this.browserTurns.targetOf(page) ?? this.resolveBrowserTarget(page)
        if (target.kind !== 'device' || target.portId !== ctx.portId) {
          throw new HostError('forbidden', 'This port does not drive the session’s browser')
        }
        sessions.browserOriginAsked(sessionId, requestId, origin, ctx.portId)
      },
      'browser.originSettled': ({ requestId, decision }, ctx) => {
        browserApp(ctx)
        sessions.browserOriginSettled(requestId, decision, ctx.portId, fromDevice(ctx.device))
      },
      'browser.handedBack': ({ sessionId, durationMs }, ctx) => {
        browserApp(ctx)
        const target = this._browserTurns.targetOf(sessionId)
        if (target?.kind !== 'device' || target.portId !== ctx.portId) {
          throw new HostError('forbidden', 'This port does not drive the session’s browser')
        }
        sessions.controlHandedBack(sessionId, 'browser', durationMs)
      },
      'browser.askSettled': ({ sessionId, outcome }, ctx) => {
        browserApp(ctx)
        const target = this._browserTurns.targetOf(sessionId)
        if (target?.kind !== 'device' || target.portId !== ctx.portId) {
          throw new HostError('forbidden', 'This port does not drive the session’s browser')
        }
        this.browserAskAnswered(sessionId, outcome)
      },
      'browser.tabs': ({ sessionId }) => {
        const page = sessions.browserSession(sessionId)
        return {
          tabs: page ? this._browserTabs.list(page, this.browserTabSource(page)) : [],
        }
      },
      'browser.reportTabs': ({ sessionId, tabs }, ctx) => {
        browserApp(ctx)
        this.reportBrowserTabs(ctx.portId, sessionId, tabs)
      },
      // 允许在普通会话与 Bot 工作会话中回应控制步骤交接，避免 bot_work 触发浏览器人工登录时被误拦。
      'control.answerAsk': ({ sessionId, entryId, outcome }, { device }) => {
        sessions.answerControlAsk(sessionId, entryId, outcome, fromDevice(device))
        if ((this.browserAsksInFlight.get(sessionId) ?? 0) === 0) {
          this.browserAskAnsweredPending.add(sessionId)
        }
        const page = sessions.browserSession(sessionId) ?? sessionId
        const target = this._browserTurns.targetOf(page) ?? this.resolveBrowserTarget(page)
        if (target.kind === 'main') {
          this.options.send({ type: 'host:browser-ask-answer', sessionId, outcome })
        } else if (target.kind === 'device') {
          this.core.hub.send([target.portId], { type: 'browser.askAnswered', sessionId, outcome })
        }
      },
      'browser.answerOrigin': ({ sessionId, entryId, decision }, { device }) => {
        const { owner, requestId } = sessions.answerOrigin(
          sessionId,
          entryId,
          decision,
          fromDevice(device),
        )
        if (owner === '') {
          this.options.send({ type: 'host:browser-origin-decide', sessionId, requestId, decision })
        } else {
          this.core.hub.send([owner], {
            type: 'browser.originDecided',
            sessionId,
            requestId,
            decision,
          })
        }
      },
      'browser.bind': ({ sessionId }, ctx) => {
        browserApp(ctx)
        const page = this.core.sessions.browserSession(sessionId)
        if (!page || !ctx.device?.browser) return
        this.browserRoutes.bind(page, {
          kind: 'device',
          deviceId: ctx.device.id,
          portId: ctx.portId,
        })
      },
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.browserCalls.values()) {
      resolve({
        error: { code: 'timeout', message: 'Main stopped before the browser answered.' },
      })
    }
    this.browserCalls.clear()
  }

  /** A session left its connection: its browser and the asks it had open go. */
  sessionDetached(sessionId: string): void {
    this.browserSites.delete(sessionId)
    this.browserAsksInFlight.delete(sessionId)
    this.browserAskAnsweredPending.delete(sessionId)
  }

  /** Whether a session has used a browser since it connected. */
  usesBrowser(sessionId: string): boolean {
    return this.browserSites.has(sessionId)
  }

  /** Forgets a session's browser. */
  forgetBrowser(sessionId: string): void {
    this.browserSites.delete(sessionId)
  }
}
