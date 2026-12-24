// Cards for computer control: a step the user does themselves, the first use of an app, the setup
// and macOS file access. The computer use service's request ids are tied to their cards here, also
// to the copy a Bot's main conversation shows for its work session.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import type {
  ComputerApp,
  ComputerAppAnswer,
  ComputerAppDecision,
  ComputerSetupOutcome,
  ComputerSetupStep,
} from '@shared/computer-use'
import type { ControlOutcome, ControlStep, ControlSurface } from '@shared/control'
import {
  extractProtectedEpermFromTurn,
  type FileAccessCopiedFile,
  type FileAccessReopenFile,
} from '@shared/file-access'
import { PRODUCT_NAME } from '@shared/product'
import {
  turnFailedNoticeState,
  type ComputerAppEntry,
  type ComputerSetupEntry,
  type ComputerUseView,
  type ControlAskEntry,
  type ControlNoteEntry,
  type FileAccessEntry,
  type FromDevice,
  type FromSession,
  type StopReason,
  type ThreadEntry,
} from '@shared/thread'
import path from 'node:path'
import { agentEntryBefore } from '../artifacts/entries'
import { HostError, notFound } from '../errors'
import type { FileAccessAskInfo, FileAccessSettleInfo } from '../file-access/service'
import { t } from '../i18n'
import type { PositionedEntry } from '../threads/model'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { ANSWERS_KEPT } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

/** Marks Kettu's prompt after reopening with macOS Full Disk Access so it renders as a divider. */
function fileAccessReopenedFrom(): FromSession {
  return { sessionId: '', title: '', report: false, event: { kind: 'file_access_reopened' } }
}

/** Marks Kettu's follow-up prompt after a fallback file-access grant so it renders as a divider. */
function fileAccessAllowedFrom(label: string): FromSession {
  return { sessionId: '', title: '', report: false, event: { kind: 'file_access_allowed', label } }
}

/** A first use of an app that waits for the user, and the first answer a window or device gave. */
interface AppRequest {
  sessionId: string
  entryId: string
  answer: { decision: ComputerAppDecision; device: FromDevice | null } | null
  /** Linked card mirrored into a Bot's main conversation when escalated from `bot_work`. */
  mirrored?: { sessionId: string; entryId: string }
}

export class SessionComputerUse {
  /** Each first use of an app that waits, by the computer use service's request id. */
  private readonly appRequests = new Map<number, AppRequest>()
  /** Each setup that waits, by the computer use service's request id, with who said Not now. */
  private readonly setupRequests = new Map<
    number,
    {
      sessionId: string
      entryId: string
      declinedBy: FromDevice | null
      mirrored?: { sessionId: string; entryId: string }
    }
  >()
  /** Each blocking macOS file access request that waits, by its service request id. */
  private readonly fileAccessWaitMap = new Map<
    number,
    { sessionId: string; entryId: string; declinedBy: FromDevice | null }
  >()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'botWorkComputerAppRequested'
      | 'botWorkComputerRequestSettled'
      | 'botWorkComputerSetupRequested'
      | 'diagnostics'
      | 'events'
      | 'file'
      | 'fileAccess'
      | 'platform'
      | 'threads'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botAccess'
      | 'botSessions'
      | 'checkpoints'
      | 'permissions'
      | 'queue'
      | 'recovery'
      | 'release'
      | 'viewers'
      | 'worktrees'
    >,
  ) {}

  /**
   * The agent asked the user to do a step on the session's page: the thread shows it, waiting, and
   * the session waits as for a permission. A call made again for the same step adds nothing.
   */
  controlAsked(
    sessionId: string,
    step: { surface: ControlSurface; step: ControlStep; target: string | null; reason: string },
  ): void {
    const live = this.core.live.get(sessionId)
    if (!live || live.ask) return
    const entry: ControlAskEntry = {
      kind: 'control_ask',
      id: this.core.nextId(live),
      ...step,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.ask = { entryId: entry.id, answer: null }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.core.update(live, { status: 'awaiting_permission' })
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.core.titleOf(live),
      step.target === null
        ? t('attention.controlAsk.nowhere')
        : t(`attention.controlAsk.${step.step}`, { target: step.target }),
      { id: entry.id },
    )
  }

  /**
   * The step ended, with the outcome its call returned or with the turn: the card takes it, labelled
   * with the device that answered it first, if one did.
   */
  controlAskSettled(sessionId: string, outcome: ControlOutcome | 'ended'): void {
    const live = this.core.live.get(sessionId)
    const ask = live?.ask
    if (!live || !ask) return
    live.ask = null
    const device = outcome !== 'ended' && ask.answer?.outcome === outcome ? ask.answer.device : null
    if (outcome !== 'ended') {
      live.asksAnswered.set(ask.entryId, device)
      if (live.asksAnswered.size > ANSWERS_KEPT) {
        live.asksAnswered.delete(live.asksAnswered.keys().next().value!)
      }
    }
    if (live.thread.byId[ask.entryId]?.kind === 'control_ask') {
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: ask.entryId,
          changes: { outcome, ...(device ? { device } : {}) },
        },
      ])
    }
    this.parts.permissions.stopWaiting(live)
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
  }

  /**
   * A window's or a device's Done or Skip on a step's card. The first one counts, settles the card
   * at once, and goes to the page; a later one hears where the first was given.
   */
  answerControlAsk(
    sessionId: string,
    entryId: string,
    outcome: ControlOutcome,
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const ask = live?.ask
    const first = ask && ask.entryId === entryId ? ask.answer : null
    if (live && (first || live.asksAnswered.has(entryId))) {
      throw new HostError('not_found', t('session.waiting.step.answered'), {
        reason: ALREADY_ANSWERED,
        device: first ? first.device : (live.asksAnswered.get(entryId) ?? null),
      })
    }
    if (!ask || ask.entryId !== entryId) throw notFound(t('session.waiting.step.gone'))
    ask.answer = { outcome, device: device ?? null }
    this.controlAskSettled(sessionId, outcome)
  }

  /** The user handed a surface back after taking it over: the thread says for how long. */
  controlHandedBack(sessionId: string, surface: ControlSurface, durationMs: number): void {
    this.controlNote(sessionId, surface, { event: 'handed_back', durationMs })
  }

  /** The user's own click or key in the app the agent used took it over: the thread says so. */
  controlPaused(sessionId: string, surface: ControlSurface, app: string): void {
    this.controlNote(sessionId, surface, { event: 'paused', app })
  }

  controlNote(
    sessionId: string,
    surface: ControlSurface,
    note:
      | { event: 'handed_back'; durationMs: number }
      | { event: 'paused'; app: string }
      | { event: 'used'; name: string },
  ): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    const entry: ControlNoteEntry = {
      kind: 'control_note',
      id: this.core.nextId(live),
      surface,
      after: agentEntryBefore(live.thread),
      ...note,
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    this.core.touch(live.id)
  }

  /**
   * 判断当前会话回合是否允许使用 Computer use，返回 null 表示放行：
   * 允许本机窗口、已配对远程设备及跨会话/跨主机调度发起的回合，仅拦截无活跃回合或外部不可信渠道触发的隔离会话。
   */
  computerRefusal(sessionId: string): string | null {
    const live = this.core.live.get(sessionId)
    if (!live?.turn) return 'Computer use works only during a turn the user sent.'
    if (this.parts.botSessions.isExternalBotSession(sessionId)) {
      return 'Computer use is not allowed in sessions triggered by external untrusted channels.'
    }
    return null
  }

  /** The session took or released the computer, or moved to another app: its bar shows it. */
  computerUsing(sessionId: string, view: ComputerUseView | null): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    this.core.update(live, { computer: view })
  }

  /**
   * An agent wants to use an app for the first time in the session, which waits for the user in
   * its thread and marks the session as waiting, as a permission request does.
   */
  computerAppAsked(sessionId: string, requestId: number, app: ComputerApp): void {
    const live = this.core.live.get(sessionId)
    if (!live || this.appRequests.has(requestId)) return
    const entry: ComputerAppEntry = {
      kind: 'computer_app',
      id: this.core.nextId(live),
      requestId,
      appId: app.id,
      appName: app.name,
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    live.apps.set(requestId, entry.id)
    this.appRequests.set(requestId, { sessionId, entryId: entry.id, answer: null })
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.core.update(live, { status: 'awaiting_permission' })
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    if (
      live.record.origin === 'bot_work' &&
      live.record.bot &&
      this.deps.botWorkComputerAppRequested
    ) {
      this.deps.botWorkComputerAppRequested({
        workSessionId: live.id,
        workSessionTitle: this.core.titleOf(live),
        botId: live.record.bot.botId,
        requestId,
        app,
      })
      return
    }
    this.deps.events.attention(
      live.id,
      'permission',
      this.core.titleOf(live),
      t('attention.computerApp', { app: app.name }),
      { id: entry.id },
    )
  }

  /**
   * Mirrors a pending local `bot_work` Computer Use app approval card into the Bot's main
   * conversation so the user can approve/deny it directly and wake the work session.
   */
  async mirrorComputerAppToBotMain(
    mainSessionId: string,
    requestId: number,
    app: ComputerApp,
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null> {
    const waiting = this.appRequests.get(requestId)
    if (!waiting || waiting.mirrored || !this.core.records.has(mainSessionId)) return null
    const mainLive = await this.parts.release.revive(mainSessionId)
    if (this.appRequests.get(requestId) !== waiting || waiting.mirrored) return null
    const entry: ComputerAppEntry = {
      kind: 'computer_app',
      id: this.core.nextId(mainLive),
      requestId,
      appId: app.id,
      appName: app.name,
      decision: null,
      workSessionId,
      workSessionTitle,
      after: agentEntryBefore(mainLive.thread),
    }
    mainLive.apps.set(requestId, entry.id)
    waiting.mirrored = { sessionId: mainSessionId, entryId: entry.id }
    this.core.emit(mainLive, [{ op: 'entry.add', entry }])
    const status = mainLive.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(mainLive, { status: 'awaiting_permission' })
    }
    this.core.touch(mainLive.id)
    this.core.persist(mainLive)
    if (this.core.live.has(workSessionId)) this.core.touch(workSessionId)
    this.parts.activity.updateBadge()
    this.deps.events.attention(
      mainLive.id,
      'permission',
      this.core.titleOf(mainLive),
      t('attention.computerApp', { app: app.name }),
      { id: entry.id },
    )
    return entry.id
  }

  /** The wait ended, so the card takes the answer, labelled with the device that gave it. */
  computerAppSettled(requestId: number, decision: ComputerAppAnswer): void {
    const waiting = this.appRequests.get(requestId)
    if (!waiting) return
    this.appRequests.delete(requestId)
    const device =
      decision !== 'timeout' && waiting.answer?.decision === decision ? waiting.answer.device : null
    const settleOn = (targetSessionId: string, targetEntryId: string) => {
      const live = this.core.live.get(targetSessionId)
      if (!live) return
      live.apps.delete(requestId)
      if (decision !== 'timeout') {
        live.appsAnswered.set(targetEntryId, device)
        if (live.appsAnswered.size > ANSWERS_KEPT) {
          live.appsAnswered.delete(live.appsAnswered.keys().next().value!)
        }
      }
      const entry = live.thread.byId[targetEntryId]
      if (entry?.kind === 'computer_app') {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: targetEntryId,
            changes: { decision, ...(device ? { device } : {}) },
          },
        ])
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
    }
    settleOn(waiting.sessionId, waiting.entryId)
    if (waiting.mirrored) {
      settleOn(waiting.mirrored.sessionId, waiting.mirrored.entryId)
    }
    this.parts.activity.updateBadge()
    if (waiting.mirrored) {
      this.deps.botWorkComputerRequestSettled?.(waiting.sessionId, `computer_app:${requestId}`)
    }
  }

  /**
   * A window's or a device's answer to a first use of an app. The first one counts and goes to the
   * call that asked, whose wait then settles the card; a later one hears where the first was given.
   */
  answerComputerApp(
    sessionId: string,
    entryId: string,
    decision: ComputerAppDecision,
    device?: FromDevice,
  ): number {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const requestId = live && [...live.apps].find(([, id]) => id === entryId)?.[0]
    const waiting = requestId === undefined ? undefined : this.appRequests.get(requestId)
    const first = waiting?.answer
    if (live && (first || live.appsAnswered.has(entryId))) {
      throw new HostError('not_found', t('session.waiting.app.answered'), {
        reason: ALREADY_ANSWERED,
        device: first ? first.device : (live.appsAnswered.get(entryId) ?? null),
      })
    }
    if (!waiting || requestId === undefined) throw notFound(t('session.waiting.app.gone'))
    waiting.answer = { decision, device: device ?? null }
    return requestId
  }

  /**
   * An agent's call found computer use off or a permission missing: the setup waits in its thread
   * and marks the session as waiting, as a permission request does.
   */
  computerSetupAsked(sessionId: string, requestId: number, steps: ComputerSetupStep[]): void {
    const live = this.core.live.get(sessionId)
    if (!live || this.setupRequests.has(requestId)) return
    const entry: ComputerSetupEntry = {
      kind: 'computer_setup',
      id: this.core.nextId(live),
      requestId,
      steps,
      done: [],
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.setups.set(requestId, entry.id)
    this.setupRequests.set(requestId, { sessionId, entryId: entry.id, declinedBy: null })
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.core.update(live, { status: 'awaiting_permission' })
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    if (
      live.record.origin === 'bot_work' &&
      live.record.bot &&
      this.deps.botWorkComputerSetupRequested
    ) {
      this.deps.botWorkComputerSetupRequested({
        workSessionId: live.id,
        workSessionTitle: this.core.titleOf(live),
        botId: live.record.bot.botId,
        requestId,
        steps,
      })
      return
    }
    this.deps.events.attention(
      live.id,
      'permission',
      this.core.titleOf(live),
      t('attention.computerSetup'),
      { id: entry.id },
    )
  }

  /**
   * Mirrors a pending local `bot_work` Computer Use setup card into the Bot's main conversation
   * so the user can finish setup or decline directly without the work session timing out silently.
   */
  async mirrorComputerSetupToBotMain(
    mainSessionId: string,
    requestId: number,
    steps: ComputerSetupStep[],
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null> {
    const waiting = this.setupRequests.get(requestId)
    if (!waiting || waiting.mirrored || !this.core.records.has(mainSessionId)) return null
    const mainLive = await this.parts.release.revive(mainSessionId)
    if (this.setupRequests.get(requestId) !== waiting || waiting.mirrored) return null
    const sourceEntry = this.core.live.get(waiting.sessionId)?.thread.byId[waiting.entryId]
    const done = sourceEntry?.kind === 'computer_setup' ? [...sourceEntry.done] : []
    const entry: ComputerSetupEntry = {
      kind: 'computer_setup',
      id: this.core.nextId(mainLive),
      requestId,
      steps,
      done,
      outcome: null,
      workSessionId,
      workSessionTitle,
      after: agentEntryBefore(mainLive.thread),
    }
    mainLive.setups.set(requestId, entry.id)
    waiting.mirrored = { sessionId: mainSessionId, entryId: entry.id }
    this.core.emit(mainLive, [{ op: 'entry.add', entry }])
    const status = mainLive.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(mainLive, { status: 'awaiting_permission' })
    }
    this.core.touch(mainLive.id)
    this.core.persist(mainLive)
    if (this.core.live.has(workSessionId)) this.core.touch(workSessionId)
    this.parts.activity.updateBadge()
    this.deps.events.attention(
      mainLive.id,
      'permission',
      this.core.titleOf(mainLive),
      t('attention.computerSetup'),
      { id: entry.id },
    )
    return entry.id
  }

  /** Steps of a waiting setup were done: its card moves on to the next. */
  computerSetupDone(requestId: number, done: ComputerSetupStep[]): void {
    const waiting = this.setupRequests.get(requestId)
    if (!waiting) return
    const updateOn = (targetSessionId: string, targetEntryId: string) => {
      const live = this.core.live.get(targetSessionId)
      if (!live || live.thread.byId[targetEntryId]?.kind !== 'computer_setup') return
      this.core.emit(live, [{ op: 'entry.update', id: targetEntryId, changes: { done } }])
    }
    updateOn(waiting.sessionId, waiting.entryId)
    if (waiting.mirrored) {
      updateOn(waiting.mirrored.sessionId, waiting.mirrored.entryId)
    }
  }

  /** The setup ended: the card shows how, with the device that said Not now. */
  computerSetupSettled(requestId: number, outcome: ComputerSetupOutcome): void {
    const waiting = this.setupRequests.get(requestId)
    if (!waiting) return
    this.setupRequests.delete(requestId)
    const device = outcome === 'declined' ? waiting.declinedBy : null
    const settleOn = (targetSessionId: string, targetEntryId: string) => {
      const live = this.core.live.get(targetSessionId)
      if (!live) return
      live.setups.delete(requestId)
      const entry = live.thread.byId[targetEntryId]
      if (entry?.kind === 'computer_setup') {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id: targetEntryId,
            changes: { outcome, ...(device ? { device } : {}) },
          },
        ])
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
    }
    settleOn(waiting.sessionId, waiting.entryId)
    if (waiting.mirrored) {
      settleOn(waiting.mirrored.sessionId, waiting.mirrored.entryId)
    }
    this.parts.activity.updateBadge()
    if (waiting.mirrored) {
      this.deps.botWorkComputerRequestSettled?.(waiting.sessionId, `computer_setup:${requestId}`)
    }
  }

  /** Not now from a window or a device: the id of the setup the service is to end. */
  declineComputerSetup(sessionId: string, entryId: string, device?: FromDevice): number {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const requestId = live && [...live.setups].find(([, id]) => id === entryId)?.[0]
    const waiting = requestId === undefined ? undefined : this.setupRequests.get(requestId)
    if (!waiting || requestId === undefined) throw notFound(t('session.waiting.setup.gone'))
    waiting.declinedBy = device ?? null
    return requestId
  }

  /** Posts a blocking macOS file access request card and marks the session as waiting. */
  fileAccessAsked(sessionId: string, requestId: number, info: FileAccessAskInfo): string | null {
    const live = this.core.live.get(sessionId)
    if (!live || this.fileAccessWaitMap.has(requestId)) return null
    const entry: FileAccessEntry = {
      kind: 'file_access',
      id: this.core.nextId(live),
      source: 'tool',
      requestId,
      paths: info.paths,
      access: info.access,
      reason: info.reason,
      hasDirectory: info.hasDirectory,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.fileAccessRequests.set(requestId, entry.id)
    this.fileAccessWaitMap.set(requestId, { sessionId, entryId: entry.id, declinedBy: null })
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(live, { status: 'awaiting_permission' })
    }
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    const firstFile = info.paths[0] ? path.basename(info.paths[0]) : ''
    this.deps.events.attention(
      live.id,
      'permission',
      this.core.titleOf(live),
      firstFile ? t('attention.fileAccessFile', { file: firstFile }) : t('attention.fileAccess'),
      { id: entry.id },
    )
    return entry.id
  }

  /** Updates a blocking file access card once settled and resumes the session status. */
  fileAccessSettled(requestId: number, info: FileAccessSettleInfo): void {
    const waiting = this.fileAccessWaitMap.get(requestId)
    if (!waiting) return
    this.fileAccessWaitMap.delete(requestId)
    const live = this.core.live.get(waiting.sessionId)
    if (!live) return
    live.fileAccessRequests.delete(requestId)
    const device = info.outcome === 'declined' ? waiting.declinedBy : null
    const entry = live.thread.byId[waiting.entryId]
    if (entry?.kind === 'file_access') {
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: waiting.entryId,
          changes: {
            outcome: info.outcome,
            ...(info.copied && info.copied.length > 0 ? { copied: info.copied } : {}),
            ...(device ? { device } : {}),
          },
        },
      ])
    }
    this.parts.permissions.stopWaiting(live)
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
  }

  /** Not now on a waiting macOS file access card; returns the host request id to settle. */
  declineFileAccess(sessionId: string, entryId: string, device?: FromDevice): number {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const requestId = live && [...live.fileAccessRequests].find(([, id]) => id === entryId)?.[0]
    const waiting = requestId === undefined ? undefined : this.fileAccessWaitMap.get(requestId)
    if (!waiting || requestId === undefined) throw notFound(t('session.waiting.fileAccess.gone'))
    waiting.declinedBy = device ?? null
    return requestId
  }

  /** Resolves a live `file_access` entry (either blocking tool card or non-blocking fallback card). */
  findFileAccessEntry(
    sessionId: string,
    entryId: string,
  ): { entry: FileAccessEntry; requestId: number | null } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'file_access') return null
    const requestId =
      entry.source === 'tool'
        ? ([...live.fileAccessRequests].find(([, id]) => id === entryId)?.[0] ?? null)
        : null
    return { entry, requestId }
  }

  /** Dismisses a non-blocking turn-end file access fallback hint card. */
  dismissFileAccessFallback(sessionId: string, entryId: string): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'file_access' || entry.source !== 'fallback') return
    if (entry.dismissed) return
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { dismissed: true } }])
    this.core.persist(live)
  }

  /**
   * Permanently dismisses a recovered `turn_failed` notice entry, persisting `dismissed: true`
   * and broadcasting `entry.update` to all watching windows and paired devices. Rejects missing
   * entries, non-`turn_failed` notices, and trailing unrecovered failure cards.
   */
  async dismissNotice(sessionId: string, entryId: string): Promise<void> {
    const record = this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    if (live) {
      if (!(entryId in live.thread.byId) && this.parts.checkpoints.leftOut(live) > 0) {
        await this.parts.checkpoints.ensureWhole(live)
      }
      const current = this.core.live.get(sessionId)
      if (!current) return this.dismissNotice(sessionId, entryId)
      const existing = current.thread.byId[entryId]
      if (!existing) throw notFound(t('hostError.noticeNotFound'))
      const state = turnFailedNoticeState(current.thread, entryId)
      if (state === 'dismissed') return
      if (state !== 'recovered') {
        throw new HostError('conflict', t('hostError.noticeCannotDismiss'))
      }
      this.core.emit(current, [{ op: 'entry.update', id: entryId, changes: { dismissed: true } }])
      this.core.persist(current)
      if (!this.core.stopped && !current.closing) this.parts.checkpoints.checkpoint(current)
      return
    }

    if (!this.deps.threads) throw notFound(t('hostError.noticeNotFound'))
    const stored = await this.parts.checkpoints.readThread(record)
    if (this.core.live.has(sessionId)) return this.dismissNotice(sessionId, entryId)
    if (!stored) throw notFound(t('hostError.noticeNotFound'))
    const order: string[] = []
    const byId: Record<string, ThreadEntry> = {}
    let target: PositionedEntry | null = null
    for (const item of stored.entries) {
      order.push(item.entry.id)
      byId[item.entry.id] = item.entry
      if (item.entry.id === entryId) target = item
    }
    if (!target) throw notFound(t('hostError.noticeNotFound'))
    const state = turnFailedNoticeState({ order, byId }, entryId)
    if (state === 'dismissed') return
    if (state !== 'recovered' || target.entry.kind !== 'notice') {
      throw new HostError('conflict', t('hostError.noticeCannotDismiss'))
    }
    await this.deps.threads.write(record.id, {
      head: stored.head,
      entries: [{ pos: target.pos, entry: { ...target.entry, dismissed: true } }],
    })
    this.parts.viewers.patchDetached(sessionId, [
      { op: 'entry.update', id: entryId, changes: { dismissed: true } },
    ])
  }

  /**
   * Settles a fallback file access hint card after the user grants access and sends a Kettu
   * divider continuation prompt to the session, respecting the running-turn send default.
   */
  async completeFileAccessFallback(
    sessionId: string,
    entryId: string,
    options: {
      mode: 'fda' | 'copied'
      copied?: FileAccessCopiedFile[]
      runningSend?: 'queue' | 'steer'
      portId?: string
    },
  ): Promise<boolean> {
    this.core.recordOf(sessionId)
    const live = await this.parts.release.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'file_access' || entry.source !== 'fallback') return false
    if (entry.outcome !== null) return false

    const copied = options.copied && options.copied.length > 0 ? options.copied : undefined
    const outcome = options.mode === 'copied' ? 'copied' : 'granted'
    this.core.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          outcome,
          ...(copied ? { copied } : {}),
        },
      },
    ])
    this.core.persist(live)

    const primaryName =
      copied?.[0]?.name ?? (entry.paths[0] ? path.basename(entry.paths[0]) : 'file')
    const label =
      copied || entry.paths.length <= 1
        ? primaryName
        : `${primaryName} (+${entry.paths.length - 1})`
    const promptText =
      options.mode === 'copied' && copied?.[0]
        ? `Allowed reading ${primaryName}. Read the read-only copy at "${copied[0].copiedPath}" (edits do not affect the original) and continue the previous task.`
        : `Full Disk Access is now enabled for ${PRODUCT_NAME}. Retry accessing ${entry.paths.join(', ')} and continue the previous task.`

    const queued = await this.parts.queue.queue(
      sessionId,
      [{ type: 'text', text: promptText }],
      options.portId,
      undefined,
      undefined,
      { kettu: true, from: fileAccessAllowedFrom(label) },
    )
    if (queued.itemId !== null && options.runningSend === 'steer') {
      await this.parts.queue.steer(sessionId, queued.itemId).catch(() => {})
    }
    return true
  }

  /**
   * After Kettu reopens following a macOS Full Disk Access prompt, marks the waiting card settled
   * and posts the Kettu reopened divider so the agent picks up where it left off.
   */
  async reconcileFileAccessReopenOnStartup(
    reopen: FileAccessReopenFile | null,
    granted: boolean,
  ): Promise<string[]> {
    if (!reopen || reopen.items.length === 0 || !granted || this.core.stopped) return []
    const resumed: string[] = []
    for (const item of reopen.items) {
      const record = this.core.records.get(item.sessionId)
      if (!record || this.core.isArchived(record) || this.parts.worktrees.isProjectArchived(record))
        continue
      try {
        const live = await this.parts.release.revive(item.sessionId)
        const existing = live.thread.byId[item.entryId]
        if (existing?.kind === 'file_access') {
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: item.entryId,
              changes: { outcome: 'granted', reopened: true },
            },
          ])
        }
        this.parts.recovery.clearInterrupted(item.sessionId, { save: false, touch: false })
        this.core.persist(live)
        const pathList = item.paths.join(', ')
        const promptText = `${PRODUCT_NAME} reopened with Full Disk Access enabled. Retry accessing ${pathList} and continue the previous task.`
        await this.parts.queue.queue(
          item.sessionId,
          [{ type: 'text', text: promptText }],
          undefined,
          undefined,
          undefined,
          { kettu: true, from: fileAccessReopenedFrom() },
        )
        resumed.push(item.sessionId)
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `Could not resume file access session ${item.sessionId} after reopen: ${String(error)}`,
        )
      }
    }
    if (resumed.length > 0) {
      this.core.saveIndex()
      await this.deps.file.flush()
    }
    return resumed
  }

  /** Checks a finished turn for EPERM on protected macOS paths and appends a fallback hint card. */
  maybeAppendFileAccessFallback(live: Live, stopReason: StopReason | null): void {
    if (stopReason !== 'end_turn' || live.closing || this.core.stopped) return
    if (this.deps.platform !== 'darwin' || !this.deps.fileAccess?.isDesktopApp) return
    if (live.record.origin !== 'user') return
    if (this.parts.botAccess.waitingCountOf(live) > 0) return

    const entries = live.thread.order
      .map((id) => live.thread.byId[id])
      .filter((entry): entry is ThreadEntry => entry !== undefined)
    const detected = extractProtectedEpermFromTurn(entries, this.deps.fileAccess.homeDir)
    if (!detected) return

    const turnAnchor = agentEntryBefore(live.thread)
    const entryCount = live.thread.order.length
    void this.deps.fileAccess
      .probeFullDiskAccess()
      .then((status) => {
        if (status === 'granted') return
        if (this.core.stopped || live.closing || this.core.live.get(live.id) !== live) return
        if (live.turn !== null) return
        // Skip if new entries arrived while probing.
        if (live.thread.order.length !== entryCount) return
        const entry: FileAccessEntry = {
          kind: 'file_access',
          id: this.core.nextId(live),
          source: 'fallback',
          requestId: 0,
          paths: detected.paths,
          access: detected.access,
          reason: '',
          hasDirectory: detected.hasDirectory,
          outcome: null,
          after: turnAnchor,
        }
        this.core.emit(live, [{ op: 'entry.add', entry }])
        this.core.persist(live)
      })
      .catch(() => {})
  }

  /** The user pressed Stop using: the thread says the turn no longer uses the computer. */
  computerStopped(sessionId: string): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('notice.computerStopped.title'),
          description: t('notice.computerStopped.description'),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** Whether the session's app request also shows as a card in its Bot's main conversation. */
  isAppMirrored(sessionId: string, requestId: number): boolean {
    const request = this.appRequests.get(requestId)
    return request?.sessionId === sessionId && request.mirrored !== undefined
  }

  /** Whether the session's setup also shows as a card in its Bot's main conversation. */
  isSetupMirrored(sessionId: string, requestId: number): boolean {
    const request = this.setupRequests.get(requestId)
    return request?.sessionId === sessionId && request.mirrored !== undefined
  }

  /** Ends all the session waits for here, with its turn or the session itself. */
  endRequests(live: Live): void {
    // A step the agent asked for ends with its turn.
    if (live.ask) this.controlAskSettled(live.id, 'ended')
    // So does a first use of an app: the call that asked has no agent left to answer.
    for (const [requestId, entryId] of [...live.apps]) {
      live.apps.delete(requestId)
      this.appRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'computer_app' && entry.decision === null) {
        this.core.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision: 'timeout' } },
        ])
      }
    }
    // And a setup: its call has no agent left to go on for.
    for (const [requestId, entryId] of [...live.setups]) {
      live.setups.delete(requestId)
      this.setupRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'computer_setup' && entry.outcome === null) {
        this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome: 'timeout' } }])
      }
    }
    // And blocking macOS file access requests: stopping or ending the turn counts as declined.
    if (live.fileAccessRequests.size > 0) {
      this.deps.fileAccess?.stopped?.(live.id)
    }
    for (const [requestId, entryId] of [...live.fileAccessRequests]) {
      live.fileAccessRequests.delete(requestId)
      this.fileAccessWaitMap.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'file_access' && entry.source === 'tool' && entry.outcome === null) {
        this.core.emit(live, [
          { op: 'entry.update', id: entryId, changes: { outcome: 'declined' } },
        ])
      }
    }
  }
}
