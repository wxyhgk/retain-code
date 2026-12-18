// Cards that ask the user to allow a change a tool wants: a site, a device, a terminal or browser
// tab, a Marketplace publish, a setting, a Routine, an MCP server, an extension or a Bot. Each card
// is an entry in the thread and a wait here, which the user's answer, its time or the end of the
// turn settles; the first answer counts.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import type { BotChangeAction } from '@shared/bots'
import { originLabel, type BrowserOriginAnswer, type BrowserOriginDecision } from '@shared/browser'
import type { ControlSurface, SurfaceAccessAnswer, SurfaceAccessDecision } from '@shared/control'
import type { ControlChange } from '@shared/control-tree'
import type { DeviceAccessAnswer, DeviceAccessDecision } from '@shared/device-agent'
import type { PublishVisibility } from '@shared/market-publish'
import {
  threadEntries,
  type BotChangeEntry,
  type BotChangeOutcome,
  type BrowserOriginEntry,
  type DeviceAccessEntry,
  type ExtensionChangeEntry,
  type ExtensionChangeOutcome,
  type ExtensionInstallPreview,
  type FromDevice,
  type MarketPublishEntry,
  type MarketPublishOutcome,
  type McpChangeEntry,
  type McpChangeOutcome,
  type RoutineAction,
  type RoutineChangeEntry,
  type RoutineChangeOutcome,
  type SettingChangeItem,
  type SettingsChangeEntry,
  type SettingsChangeOutcome,
  type SurfaceAccessBrowserUpload,
  type SurfaceAccessEntry,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { BotAnswer, BotAsk } from '../bots/tools'
import { HostError, invalidParams, notFound } from '../errors'
import { listOf, t, type HostKey } from '../i18n'
import type { ExtensionAnswer, ExtensionAsk } from '../marketplace/extension-tools'
import type { McpAnswer, McpAsk } from '../marketplace/mcp-tools'
import type { MarketAnswer, MarketAsk } from '../marketplace/publish-tools'
import type { RoutineAnswer, RoutineAsk } from '../routines/tools'
import type { SettingsAnswer, SettingsAsk } from '../settings/tools'
import type { SessionManagerDeps } from './deps'
import type { Live, OriginTarget } from './live'
import { ANSWERS_KEPT } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

/**
 * A new origin's request by who asks it, `owner` being '' for main and a device's port for a
 * desktop app's page, since each numbers its own requests.
 */
function originKey(owner: string, requestId: number): string {
  return `${owner}:${requestId}`
}

/** What a Routine card's notification says the agent wants, by the card's action. */
const ROUTINE_ATTENTION = {
  create: 'attention.routineCreate',
  update: 'attention.routineUpdate',
  delete: 'attention.routineDelete',
  run: 'attention.routineRun',
} as const satisfies Record<RoutineAction, HostKey>

const BOT_ATTENTION: Record<BotChangeAction, HostKey> = {
  create: 'attention.botCreate',
  update: 'attention.botUpdate',
  delete: 'attention.botDelete',
  role_edit: 'attention.botRoleEdit',
}

/** A new origin that waits for the user, and the first answer a window or device gave it. */
interface OriginRequest {
  sessionId: string
  entryId: string
  owner: string
  requestId: number
  answer: { decision: BrowserOriginDecision; device: FromDevice | null } | null
}

export class SessionAsks {
  /** Each waiting new origin's session and entry, by `originKey`. */
  private readonly originRequests = new Map<string, OriginRequest>()
  /** Each device card's answer, by its entry id, which the waiting tool call takes. */
  private readonly deviceWaits = new Map<string, (answer: DeviceAccessAnswer) => void>()
  private readonly surfaceWaits = new Map<string, (answer: SurfaceAccessAnswer) => void>()
  /** Marketplace cards that wait for the user, by entry id. */
  private readonly marketWaits = new Map<string, (answer: MarketAnswer) => void>()
  /** Cards whose Publish is setting the account's publisher name, which a second answer waits out. */
  private readonly marketAnswering = new Set<string>()
  /** Settings cards that wait for the user, by entry id. */
  private readonly settingsWaits = new Map<string, (answer: SettingsAnswer) => void>()
  /** Routine cards that wait for the user, by entry id. */
  private readonly routineWaits = new Map<string, (answer: RoutineAnswer) => void>()
  /** MCP library cards that wait for the user, by entry id. */
  private readonly mcpWaits = new Map<string, (answer: McpAnswer) => void>()
  /** Extension install/switch cards that wait for the user, by entry id. */
  private readonly extensionWaits = new Map<string, (answer: ExtensionAnswer) => void>()
  /** Pending Bot create/update/delete confirmation cards, indexed by entry id. */
  private readonly botWaits = new Map<string, (answer: BotAnswer) => void>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'events' | 'routine'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'activity' | 'botAccess' | 'computer' | 'permissions'
    >,
  ) {}

  /**
   * An agent's page wants to open a new origin, which waits for the user in the session's thread
   * and marks the session as waiting, as a permission request does.
   */
  browserOriginAsked(sessionId: string, requestId: number, origin: string, owner = ''): void {
    const live = this.core.live.get(sessionId)
    const key = originKey(owner, requestId)
    if (!live || this.originRequests.has(key)) return
    const entry: BrowserOriginEntry = {
      kind: 'browser_origin',
      id: this.core.nextId(live),
      requestId,
      origin,
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(key, entry.id)
    this.originRequests.set(key, { sessionId, entryId: entry.id, owner, requestId, answer: null })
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
      t('attention.browserOrigin', { site: originLabel(origin) }),
      { id: entry.id },
    )
  }

  /**
   * The wait ended, so the thread's card takes the answer and the session waits no longer. It is
   * labelled with the device whose answer it is: the one that answered the card first, or the
   * desktop app whose own pane answered, `ownerDevice`.
   */
  browserOriginSettled(
    requestId: number,
    decision: BrowserOriginAnswer,
    owner = '',
    ownerDevice?: FromDevice,
  ): void {
    const key = originKey(owner, requestId)
    const waiting = this.originRequests.get(key)
    if (!waiting) return
    this.originRequests.delete(key)
    const live = this.core.live.get(waiting.sessionId)
    if (!live) return
    live.origins.delete(key)
    const device =
      decision === 'timeout'
        ? null
        : waiting.answer?.decision === decision
          ? waiting.answer.device
          : (ownerDevice ?? null)
    if (decision !== 'timeout') {
      live.originsAnswered.set(waiting.entryId, device)
      if (live.originsAnswered.size > ANSWERS_KEPT) {
        live.originsAnswered.delete(live.originsAnswered.keys().next().value!)
      }
    }
    const entry = live.thread.byId[waiting.entryId]
    if (entry?.kind === 'browser_origin') {
      this.core.emit(live, [
        {
          op: 'entry.update',
          id: waiting.entryId,
          changes: { decision, ...(device ? { device } : {}) },
        },
      ])
    }
    this.parts.permissions.stopWaiting(live)
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
  }

  /** A desktop app's page asked its origins; with its port gone no answer can come. */
  portClosed(portId: string): void {
    const prefix = `${portId}:`
    for (const key of [...this.originRequests.keys()]) {
      if (key.startsWith(prefix)) {
        this.browserOriginSettled(Number(key.slice(prefix.length)), 'timeout', portId)
      }
    }
  }

  /**
   * An agent wants a mobile device for the first time in this session: a card in the thread that
   * waits for the user, as a new site does, and settles with their answer or `timeout`.
   */
  deviceAccessAsked(
    sessionId: string,
    deviceId: string,
    deviceName: string,
    waitMs: number,
  ): Promise<DeviceAccessAnswer> {
    const live = this.core.live.get(sessionId)
    if (!live) return Promise.resolve('timeout')
    const entry: DeviceAccessEntry = {
      kind: 'device_access',
      id: this.core.nextId(live),
      deviceId,
      deviceName,
      decision: null,
      expiresAt: Date.now() + waitMs,
      after: agentEntryBefore(live.thread),
    }
    const key = `device:${entry.id}`
    live.origins.set(key, entry.id)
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
      t('attention.deviceAccess', { device: deviceName }),
      { id: entry.id },
    )
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settleDeviceAccess(sessionId, entry.id, 'timeout'),
        waitMs,
      )
      this.deviceWaits.set(entry.id, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
    })
  }

  /**
   * An agent wants a terminal the user opened in its session: a card in the thread that waits for
   * the user, as a device's first use does, and settles with their answer or `timeout`.
   */
  surfaceAccessAsked(
    sessionId: string,
    target: { surface: 'terminal' | 'browser'; id: string; name: string },
    ask: {
      readOnly: boolean
      rename?: string
      passwords?: boolean
      browserTarget?: boolean
      browserUpload?: SurfaceAccessBrowserUpload
    },
    waitMs: number,
  ): Promise<SurfaceAccessAnswer> {
    const live = this.core.live.get(sessionId)
    if (!live) return Promise.resolve('timeout')
    const entry: SurfaceAccessEntry = {
      kind: 'surface_access',
      id: this.core.nextId(live),
      surface: target.surface,
      targetId: target.id,
      targetName: target.name,
      ...(ask.readOnly ? { readOnly: true as const } : {}),
      ...(ask.passwords ? { passwords: true as const } : {}),
      ...(ask.rename !== undefined ? { rename: ask.rename } : {}),
      ...(ask.browserTarget ? { browserTarget: true as const } : {}),
      ...(ask.browserUpload ? { browserUpload: ask.browserUpload } : {}),
      decision: null,
      expiresAt: Date.now() + waitMs,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`surface:${entry.id}`, entry.id)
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
      target.surface === 'browser'
        ? ask.browserUpload
          ? t('attention.browserUploadAccess', {
              site: target.name,
              count: ask.browserUpload.files.length,
            })
          : ask.browserTarget
            ? t('attention.browserTargetAccess', { target: target.name })
            : t('attention.tabAccess', { tab: target.name })
        : ask.rename !== undefined
          ? t('attention.terminalRename', { terminal: target.name, name: ask.rename })
          : t('attention.terminalAccess', { terminal: target.name }),
      { id: entry.id },
    )
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settleSurfaceAccess(sessionId, entry.id, 'timeout'),
        waitMs,
      )
      this.surfaceWaits.set(entry.id, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
    })
  }

  /** A window's or a device's answer to a terminal card; the first one counts. */
  answerSurfaceAccess(
    sessionId: string,
    entryId: string,
    decision: SurfaceAccessDecision,
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'surface_access')
      throw notFound(t('session.waiting.terminal.gone'))
    if (entry.decision !== null || !this.surfaceWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.terminal.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleSurfaceAccess(sessionId, entryId, decision, device)
  }

  /** Marks the cards that allowed the agent a terminal as taken back. */
  surfaceAccessRevoked(sessionId: string, targetId: string): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    if (!live) return
    const patches = threadEntries(live.thread)
      .filter(
        (entry) =>
          entry.kind === 'surface_access' &&
          entry.targetId === targetId &&
          entry.decision === 'allow' &&
          !entry.revoked,
      )
      .map((entry) => ({
        op: 'entry.update' as const,
        id: entry.id,
        changes: { revoked: true as const },
      }))
    if (patches.length > 0) this.core.emit(live, patches)
  }

  /** Full access let the agent use a terminal the user opened without asking: the thread says so. */
  surfaceUsed(sessionId: string, surface: ControlSurface, name: string): void {
    this.parts.computer.controlNote(sessionId, surface, { event: 'used', name })
  }

  private settleSurfaceAccess(
    sessionId: string,
    entryId: string,
    decision: SurfaceAccessAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.surfaceWaits.get(entryId)
    this.surfaceWaits.delete(entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`surface:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'surface_access' && entry.decision === null) {
        this.core.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision, ...(device ? { device } : {}) } },
        ])
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(decision)
  }

  /** A window's or a device's answer to a device card; the first one counts. */
  answerDeviceAccess(
    sessionId: string,
    entryId: string,
    decision: DeviceAccessDecision,
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'device_access') throw notFound(t('session.waiting.device.gone'))
    if (entry.decision !== null || !this.deviceWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.device.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleDeviceAccess(sessionId, entryId, decision, device)
  }

  /** Marks the session's allow for a device as taken back on the cards that gave it. */
  deviceAccessRevoked(sessionId: string, deviceId: string): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    if (!live) return
    const patches = threadEntries(live.thread)
      .filter(
        (entry) =>
          entry.kind === 'device_access' &&
          entry.deviceId === deviceId &&
          entry.decision === 'session' &&
          !entry.revoked,
      )
      .map((entry) => ({
        op: 'entry.update' as const,
        id: entry.id,
        changes: { revoked: true as const },
      }))
    if (patches.length > 0) this.core.emit(live, patches)
  }

  private settleDeviceAccess(
    sessionId: string,
    entryId: string,
    decision: DeviceAccessAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.deviceWaits.get(entryId)
    this.deviceWaits.delete(entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`device:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'device_access' && entry.decision === null) {
        this.core.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision, ...(device ? { device } : {}) } },
        ])
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(decision)
  }

  /**
   * An agent wants to publish to the Kettu Marketplace, or to unlist a listing: a card in the
   * thread that waits for the user as a device's first use does, and settles with their answer,
   * `expired` after `waitMs`, or `ended` when the session closes. The turn's end leaves it waiting.
   */
  marketAsked(
    sessionId: string,
    ask: MarketAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<MarketAnswer> } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: MarketPublishEntry = {
      kind: 'market_publish',
      id: this.core.nextId(live),
      ...ask,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`market:${entry.id}`, entry.id)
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
      t(ask.action === 'unlist' ? 'attention.marketUnlist' : 'attention.marketPublish', {
        name: ask.item.name,
      }),
      { id: entry.id },
    )
    const answer = new Promise<MarketAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleMarket(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.marketWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /**
   * A window's or a device's answer to a Marketplace card; the first one counts. Publish on a first
   * publish sets the publisher name before anything else, and a name the service refuses keeps the
   * card waiting with the reason.
   */
  async answerMarket(
    sessionId: string,
    entryId: string,
    given: {
      decision: 'confirm' | 'later'
      visibility?: PublishVisibility
      notes?: string
      handle?: string
    },
    setPublisher: (handle: string) => Promise<void>,
    device?: FromDevice,
  ): Promise<void> {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'market_publish') throw notFound(t('session.waiting.market.gone'))
    const answered = (): HostError =>
      new HostError('not_found', t('session.waiting.market.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    if (
      entry.outcome !== null ||
      !this.marketWaits.has(entryId) ||
      this.marketAnswering.has(entryId)
    )
      throw answered()
    if (given.decision === 'confirm' && entry.action === 'publish' && entry.publisher) {
      if (!given.handle) throw invalidParams(t('session.publisherName'))
      this.marketAnswering.add(entryId)
      try {
        await setPublisher(given.handle)
      } finally {
        this.marketAnswering.delete(entryId)
      }
      if (!this.marketWaits.has(entryId)) throw answered()
    }
    const notes = given.notes === undefined ? entry.notes : given.notes.trim() || null
    this.settleMarket(
      sessionId,
      entryId,
      given.decision === 'later'
        ? { decision: 'later' }
        : { decision: 'confirm', visibility: given.visibility ?? null, notes },
      device,
    )
  }

  /** What became of a card the user answered: published, unlisted or refused. */
  marketSettled(sessionId: string, entryId: string, outcome: MarketPublishOutcome): void {
    const live = this.core.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'market_publish') return
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  private settleMarket(
    sessionId: string,
    entryId: string,
    answer: MarketAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.marketWaits.get(entryId)
    this.marketWaits.delete(entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`market:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'market_publish' && entry.outcome === null) {
        const outcome: MarketPublishOutcome =
          answer.decision === 'confirm'
            ? {
                kind:
                  entry.action === 'unlist'
                    ? 'unlisting'
                    : entry.action === 'delete'
                      ? 'deleting'
                      : 'publishing',
              }
            : { kind: answer.decision }
        const changes = {
          outcome,
          ...(answer.decision === 'confirm' ? { notes: answer.notes } : {}),
          ...(answer.decision === 'confirm' && answer.visibility
            ? { visibility: answer.visibility }
            : {}),
          ...(device ? { device } : {}),
        }
        this.core.emit(live, [{ op: 'entry.update', id: entryId, changes }])
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to change Kettu's settings: a card in the thread that waits for the user as a
   * permission request does, and settles with their answer, `expired` after `waitMs`, or `ended`
   * with the turn.
   */
  settingsAsked(
    sessionId: string,
    ask: SettingsAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<SettingsAnswer> } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: SettingsChangeEntry = {
      kind: 'settings_change',
      id: this.core.nextId(live),
      items: ask.items,
      ...(ask.control ? { control: ask.control } : {}),
      asked: true,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`settings:${entry.id}`, entry.id)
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
      ask.control
        ? t(`attention.controlTree.${ask.control.kind}`, { path: ask.control.path })
        : ask.items.some((item) => item.secret === 'read')
          ? t('attention.secretRead')
          : t('attention.settingsChange', { count: ask.items.length }),
      { id: entry.id },
    )
    const answer = new Promise<SettingsAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSettings(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.settingsWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** A non-sensitive setting change made without asking: only the line it leaves, with its undo. */
  settingsRecorded(
    sessionId: string,
    items: SettingChangeItem[],
    control?: ControlChange,
  ): string | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: SettingsChangeEntry = {
      kind: 'settings_change',
      id: this.core.nextId(live),
      items,
      ...(control ? { control } : {}),
      asked: false,
      expiresAt: null,
      outcome: { kind: 'changed' },
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  /** A window's or a device's answer to a settings card; the first one counts. */
  answerSettings(
    sessionId: string,
    entryId: string,
    decision: 'change' | 'keep',
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'settings_change')
      throw notFound(t('session.waiting.settings.gone'))
    if (entry.outcome !== null || !this.settingsWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.settings.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleSettings(sessionId, entryId, { decision }, device)
  }

  /** What became of a change the user confirmed, or of one undone later. */
  settingsSettled(sessionId: string, entryId: string, outcome: SettingsChangeOutcome): void {
    const live = this.core.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'settings_change') return
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  /**
   * An agent wants to add an MCP server to the library or turn library servers on or off: a card
   * in the thread that waits for the user as a permission request does, in every mode, and settles
   * with their answer, `expired` after `waitMs`, or `ended` with the turn.
   */
  mcpAsked(
    sessionId: string,
    ask: McpAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<McpAnswer> } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: McpChangeEntry = {
      kind: 'mcp_change',
      id: this.core.nextId(live),
      ...ask,
      restore: null,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`mcp:${entry.id}`, entry.id)
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.core.update(live, { status: 'awaiting_permission' })
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    const titles = [...new Set(ask.items.map((item) => item.title))]
    const body = ask.server
      ? t('attention.mcpAdd', { name: ask.server.title })
      : t(ask.items.every((item) => item.to) ? 'attention.mcpOn' : 'attention.mcpOff', {
          name: listOf(titles),
        })
    if (live.record.origin === 'routine' && !live.routineTurnEnded) {
      this.deps.routine?.current?.waiting(live.id, true, body)
    } else {
      this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
        id: entry.id,
      })
    }
    const answer = new Promise<McpAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleMcp(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.mcpWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** An MCP library switch made without asking: only the line it leaves, with its undo. */
  mcpRecorded(
    sessionId: string,
    ask: McpAsk,
    restore: NonNullable<McpChangeEntry['restore']>,
  ): string | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: McpChangeEntry = {
      kind: 'mcp_change',
      id: this.core.nextId(live),
      ...ask,
      restore: restore.length > 0 ? restore : null,
      expiresAt: 0,
      outcome: { kind: 'done' },
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  /** A window's or a device's answer to an MCP library card; the first one counts. */
  answerMcp(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'mcp_change') throw notFound(t('session.waiting.mcpChange.gone'))
    if (entry.outcome !== null || !this.mcpWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.mcpChange.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleMcp(sessionId, entryId, { decision }, device)
  }

  /** What became of an MCP library card the user approved, with what its switches did. */
  mcpSettled(
    sessionId: string,
    entryId: string,
    outcome: McpChangeOutcome,
    restore?: McpChangeEntry['restore'],
  ): void {
    const live = this.core.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'mcp_change') return
    this.core.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: { outcome, ...(restore !== undefined ? { restore } : {}) },
      },
    ])
  }

  /** A switch line's change, for its undo: what it did, once it was made and not undone. */
  mcpChange(sessionId: string, entryId: string): NonNullable<McpChangeEntry['restore']> {
    this.core.recordOf(sessionId)
    const entry = this.core.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'mcp_change') throw notFound(t('session.waiting.mcpChange.noChange'))
    if (
      entry.action !== 'switch' ||
      entry.restore === null ||
      entry.outcome?.kind !== 'done' ||
      entry.outcome.undone ||
      entry.outcome.stale
    ) {
      throw new HostError('conflict', t('session.waiting.mcpChange.noUndo'))
    }
    return entry.restore
  }

  private settleMcp(
    sessionId: string,
    entryId: string,
    answer: McpAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.mcpWaits.get(entryId)
    this.mcpWaits.delete(entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`mcp:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'mcp_change' && entry.outcome === null) {
        // Confirm is settled by what doing it gives; the card holds until then.
        if (answer.decision !== 'confirm') {
          const outcome: McpChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.parts.permissions.stopWaiting(live)
      if (live.record.origin === 'routine' && this.parts.botAccess.waitingCountOf(live) === 0) {
        this.deps.routine?.current?.waiting(live.id, false)
      }
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to install or switch a Marketplace extension (plugin, skill, or theme): adds a
   * confirmation card to the thread that waits for the user and settles on answer, expiry, or turn end.
   */
  extensionAsked(
    sessionId: string,
    ask: ExtensionAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<ExtensionAnswer> } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: ExtensionChangeEntry = {
      kind: 'extension_change',
      id: this.core.nextId(live),
      ...ask,
      restore: null,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`extension:${entry.id}`, entry.id)
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(live, { status: 'awaiting_permission' })
    }
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    const titles = [...new Set(ask.items.map((item) => item.title))]
    const body = ask.install
      ? t('attention.extensionInstall', { name: ask.install.title })
      : t('attention.extensionSwitch', { name: listOf(titles) })
    if (live.record.origin === 'routine' && !live.routineTurnEnded) {
      this.deps.routine?.current?.waiting(live.id, true, body)
    } else {
      this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
        id: entry.id,
      })
    }
    const answer = new Promise<ExtensionAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleExtension(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.extensionWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** An extension install or switch applied directly without asking: inline receipt with Undo. */
  extensionRecorded(
    sessionId: string,
    ask: ExtensionAsk,
    outcome: ExtensionChangeOutcome,
    restore: NonNullable<ExtensionChangeEntry['restore']>,
  ): string | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: ExtensionChangeEntry = {
      kind: 'extension_change',
      id: this.core.nextId(live),
      ...ask,
      restore: restore.length > 0 ? restore : null,
      expiresAt: 0,
      outcome,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  /** A window's or device's answer to a pending extension card; the first one counts. */
  answerExtension(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'extension_change') {
      throw notFound(t('session.waiting.extensionChange.gone'))
    }
    if (entry.outcome !== null || !this.extensionWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.extensionChange.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleExtension(sessionId, entryId, { decision }, device)
  }

  /** Settles a confirmed extension card with its outcome, Undo snapshot, and optional updated preview. */
  extensionSettled(
    sessionId: string,
    entryId: string,
    outcome: ExtensionChangeOutcome,
    restore?: ExtensionChangeEntry['restore'],
    install?: ExtensionInstallPreview,
  ): void {
    const live = this.core.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'extension_change') return
    this.core.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          outcome,
          ...(restore !== undefined ? { restore } : {}),
          ...(install !== undefined ? { install } : {}),
        },
      },
    ])
  }

  /** Returns the Undo snapshot for a settled extension entry if it can still be undone. */
  extensionChange(
    sessionId: string,
    entryId: string,
  ): NonNullable<ExtensionChangeEntry['restore']> {
    this.core.recordOf(sessionId)
    const entry = this.core.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'extension_change') {
      throw notFound(t('session.waiting.extensionChange.noChange'))
    }
    if (
      entry.restore === null ||
      entry.outcome?.kind !== 'done' ||
      entry.outcome.undone ||
      entry.outcome.stale
    ) {
      throw new HostError('conflict', t('session.waiting.extensionChange.noUndo'))
    }
    return entry.restore
  }

  private settleExtension(
    sessionId: string,
    entryId: string,
    answer: ExtensionAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.extensionWaits.get(entryId)
    this.extensionWaits.delete(entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`extension:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'extension_change' && entry.outcome === null) {
        if (answer.decision !== 'confirm') {
          const outcome: ExtensionChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.parts.permissions.stopWaiting(live)
      if (live.record.origin === 'routine' && this.parts.botAccess.waitingCountOf(live) === 0) {
        this.deps.routine?.current?.waiting(live.id, false)
      }
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(answer)
  }

  /** A settings line's change, for its undo: the rows it set, once it was made and not undone. */
  settingsChange(sessionId: string, entryId: string): SettingChangeItem[] {
    this.core.recordOf(sessionId)
    const entry = this.core.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'settings_change') throw notFound(t('session.waiting.settings.noChange'))
    if (
      entry.control ||
      entry.outcome?.kind !== 'changed' ||
      entry.outcome.undone ||
      entry.outcome.stale
    ) {
      throw new HostError('conflict', t('session.waiting.settings.noUndo'))
    }
    return entry.items
  }

  private settleSettings(
    sessionId: string,
    entryId: string,
    answer: SettingsAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.settingsWaits.get(entryId)
    this.settingsWaits.delete(entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`settings:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'settings_change' && entry.outcome === null) {
        // Change is settled by what applying it gives; the card holds until then.
        if (answer.decision !== 'change') {
          const outcome: SettingsChangeOutcome = {
            kind: answer.decision === 'keep' ? 'declined' : answer.decision,
          }
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to create, change, delete or run a Routine: a card in the thread that waits for
   * the user as a permission request does, in every mode, and settles with their answer,
   * `expired` after `waitMs`, or `ended` with the turn. A Routine's own run waits for it too.
   */
  routineAsked(
    sessionId: string,
    ask: RoutineAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<RoutineAnswer> } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: RoutineChangeEntry = {
      kind: 'routine_change',
      id: this.core.nextId(live),
      ...ask,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`routine:${entry.id}`, entry.id)
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.core.update(live, { status: 'awaiting_permission' })
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    const body = t(ROUTINE_ATTENTION[ask.action], { name: ask.routine.name })
    if (live.record.origin === 'routine' && !live.routineTurnEnded) {
      this.deps.routine?.current?.waiting(live.id, true, body)
    } else {
      this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
        id: entry.id,
      })
    }
    const answer = new Promise<RoutineAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleRoutine(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.routineWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** A window's or a device's answer to a Routine card; the first one counts. */
  answerRoutine(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'routine_change') throw notFound(t('session.waiting.routine.gone'))
    if (entry.outcome !== null || !this.routineWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.routine.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleRoutine(sessionId, entryId, { decision }, device)
  }

  /** Records an immediately-applied Routine action in the thread without a confirmation wait. */
  routineApplied(sessionId: string, ask: RoutineAsk, outcome: RoutineChangeOutcome): string | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: RoutineChangeEntry = {
      kind: 'routine_change',
      id: this.core.nextId(live),
      ...ask,
      expiresAt: this.core.now(),
      outcome,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    this.core.touch(live.id)
    if (live.saved) this.core.persist(live)
    return entry.id
  }

  /** What became of a Routine card the user approved. */
  routineSettled(sessionId: string, entryId: string, outcome: RoutineChangeOutcome): void {
    const live = this.core.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'routine_change') return
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  private settleRoutine(
    sessionId: string,
    entryId: string,
    answer: RoutineAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.routineWaits.get(entryId)
    this.routineWaits.delete(entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`routine:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'routine_change' && entry.outcome === null) {
        // Confirm is settled by what doing it gives; the card holds until then.
        if (answer.decision !== 'confirm') {
          const outcome: RoutineChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.parts.permissions.stopWaiting(live)
      if (live.record.origin === 'routine' && this.parts.botAccess.waitingCountOf(live) === 0) {
        this.deps.routine?.current?.waiting(live.id, false)
      }
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(answer)
  }

  /** Prompts a mandatory confirmation card for Bot create/update/delete/role edits in all modes. */
  botAsked(
    sessionId: string,
    ask: BotAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotAnswer> } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: BotChangeEntry = {
      kind: 'bot_change',
      id: this.core.nextId(live),
      ...ask,
      expiresAt: this.core.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`bot:${entry.id}`, entry.id)
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(live, { status: 'awaiting_permission' })
    }
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    const body = t(BOT_ATTENTION[ask.action], { name: ask.bot.name })
    this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
      id: entry.id,
    })
    const answer = new Promise<BotAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleBot(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.botWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** Handles a user's confirm/decline decision on a Bot confirmation card. */
  answerBotChange(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    keepSessions?: boolean,
    device?: FromDevice,
    createdBotId?: string,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'bot_change') throw notFound(t('session.waiting.bot.gone'))
    if (entry.outcome !== null || !this.botWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.bot.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleBot(
      sessionId,
      entryId,
      decision === 'confirm'
        ? {
            decision: 'confirm',
            keepSessions,
            ...(createdBotId ? { createdBotId } : {}),
          }
        : { decision: 'decline' },
      device,
    )
  }

  /** Records an immediately-applied Bot self-update receipt line in the conversation thread (no confirmation wait). */
  botChangeApplied(sessionId: string, ask: BotAsk, outcome: BotChangeOutcome): string | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: BotChangeEntry = {
      kind: 'bot_change',
      id: this.core.nextId(live),
      ...ask,
      expiresAt: this.core.now(),
      outcome,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    this.core.touch(live.id)
    if (live.saved) this.core.persist(live)
    return entry.id
  }

  /** Records the settled outcome on a Bot confirmation card entry. */
  botSettled(sessionId: string, entryId: string, outcome: BotChangeOutcome): void {
    const live = this.core.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'bot_change') return
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  private settleBot(
    sessionId: string,
    entryId: string,
    answer: BotAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.botWaits.get(entryId)
    this.botWaits.delete(entryId)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`bot:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'bot_change' && entry.outcome === null) {
        if (answer.decision !== 'confirm') {
          const outcome: BotChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * A window's or a device's answer to a new origin's card. The first one counts and goes to the
   * page that asked, whose wait then settles the card; a later one hears where the first was given.
   */
  answerOrigin(
    sessionId: string,
    entryId: string,
    decision: BrowserOriginDecision,
    device?: FromDevice,
  ): OriginTarget {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const key = live && [...live.origins].find(([, id]) => id === entryId)?.[0]
    const waiting = key === undefined ? undefined : this.originRequests.get(key)
    const first = waiting?.answer
    if (live && (first || live.originsAnswered.has(entryId))) {
      throw new HostError('not_found', t('session.waiting.origin.answered'), {
        reason: ALREADY_ANSWERED,
        device: first ? first.device : (live.originsAnswered.get(entryId) ?? null),
      })
    }
    if (!waiting) throw notFound(t('session.waiting.origin.gone'))
    waiting.answer = { decision, device: device ?? null }
    return { owner: waiting.owner, requestId: waiting.requestId }
  }

  /**
   * Ends a card of this part with its turn or its session. `keepNonBlocking` says only the turn
   * ended, which a publish or Bot card may outlive. One without a prefix of its own is a new
   * origin's, so this comes after the other parts' cards.
   */
  endCard(live: Live, requestId: string, entryId: string, keepNonBlocking: boolean): void {
    if (requestId.startsWith('device:')) {
      this.settleDeviceAccess(live.id, entryId, 'timeout')
      return
    }
    if (requestId.startsWith('surface:')) {
      this.settleSurfaceAccess(live.id, entryId, 'timeout')
      return
    }
    // A publish card waits its own time past the turn; put off when the session closes, it is
    // kept as a draft, as by Not now.
    if (requestId.startsWith('market:')) {
      if (keepNonBlocking) live.lateCards.add(entryId)
      else this.settleMarket(live.id, entryId, { decision: 'ended' })
      return
    }
    // A settings card ends with its turn, changing nothing.
    if (requestId.startsWith('settings:')) {
      this.settleSettings(live.id, entryId, { decision: 'ended' })
      return
    }
    // So does a Routine card.
    if (requestId.startsWith('routine:')) {
      this.settleRoutine(live.id, entryId, { decision: 'ended' })
      return
    }
    // And an MCP library card.
    if (requestId.startsWith('mcp:')) {
      this.settleMcp(live.id, entryId, { decision: 'ended' })
      return
    }
    // And an extension install/switch card.
    if (requestId.startsWith('extension:')) {
      this.settleExtension(live.id, entryId, { decision: 'ended' })
      return
    }
    // A Bot confirmation card waits its own time past the turn; closing or stopping the
    // session settles it as ended.
    if (requestId.startsWith('bot:')) {
      const entry = live.thread.byId[entryId]
      const expired = entry?.kind === 'bot_change' && this.core.now() >= entry.expiresAt
      if (keepNonBlocking && this.botWaits.has(entryId) && !expired) {
        live.lateCards.add(entryId)
      } else {
        this.settleBot(live.id, entryId, { decision: expired ? 'expired' : 'ended' })
      }
      return
    }
    // A new origin still waiting dies with the session's page: its card says it went unanswered.
    live.origins.delete(requestId)
    this.originRequests.delete(requestId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind === 'browser_origin' && entry.decision === null) {
      this.core.emit(live, [{ op: 'entry.update', id: entryId, changes: { decision: 'timeout' } }])
    }
  }
}
