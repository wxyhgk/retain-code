// Cards that ask the user to allow a change a tool wants: a site, a device, a terminal or browser
// tab, a Marketplace publish, a setting, a Routine, an MCP server, an extension or a Bot. Each card
// is an entry in the thread and a wait here, which the user's answer, its time or the end of the
// turn settles; the first answer counts.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import type { BrowserOriginAnswer, BrowserOriginDecision } from '@shared/browser'
import type { ControlSurface, SurfaceAccessAnswer, SurfaceAccessDecision } from '@shared/control'
import type { ControlChange } from '@shared/control-tree'
import type { DeviceAccessAnswer, DeviceAccessDecision } from '@shared/device-agent'
import type { PublishVisibility, PublishListingText } from '@shared/market-publish'
import type {
  BotChangeEntry,
  BotChangeOutcome,
  ExtensionChangeEntry,
  ExtensionChangeOutcome,
  ExtensionInstallPreview,
  FromDevice,
  MarketPublishOutcome,
  McpChangeEntry,
  McpChangeOutcome,
  RoutineChangeOutcome,
  SettingChangeItem,
  SettingsChangeOutcome,
  SurfaceAccessBrowserUpload,
  ApprovedWorkflowNotice,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { BotAnswer, BotAsk } from '../bots/tools'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import type { ExtensionAnswer, ExtensionAsk } from '../marketplace/extension-tools'
import type { McpAnswer, McpAsk } from '../marketplace/mcp-tools'
import type { MarketAnswer, MarketAsk } from '../marketplace/publish-tools'
import type { RoutineAnswer, RoutineAsk } from '../routines/tools'
import type { SettingsAnswer, SettingsAsk } from '../settings/tools'
import type { SessionManagerDeps } from './deps'
import type { Live, OriginTarget, OriginRequest } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { BOT_ATTENTION } from './constants'
import { SessionEntryMap } from './entry-map'

export class SessionAsks {
  /** Each waiting new origin's session and entry, by `originKey`. */
  readonly originRequests = new Map<string, OriginRequest>()
  /** Each device card's answer, scoped by `(sessionId, entryId)`, which the waiting tool call takes. */
  readonly deviceWaits = new SessionEntryMap<(answer: DeviceAccessAnswer) => void>()
  readonly surfaceWaits = new SessionEntryMap<(answer: SurfaceAccessAnswer) => void>()
  /** Marketplace cards that wait for the user, scoped by `(sessionId, entryId)`. */
  readonly marketWaits = new SessionEntryMap<(answer: MarketAnswer) => void>()
  /** Cards whose Publish is setting the account's publisher name, which a second answer waits out. */
  readonly marketAnswering = new SessionEntryMap<true>()
  /** Settings cards that wait for the user, scoped by `(sessionId, entryId)`. */
  readonly settingsWaits = new SessionEntryMap<(answer: SettingsAnswer) => void>()
  /** Routine cards that wait for the user, scoped by `(sessionId, entryId)`. */
  readonly routineWaits = new SessionEntryMap<(answer: RoutineAnswer) => void>()
  /** MCP library cards that wait for the user, scoped by `(sessionId, entryId)`. */
  readonly mcpWaits = new SessionEntryMap<(answer: McpAnswer) => void>()
  /** Extension install/switch cards that wait for the user, scoped by `(sessionId, entryId)`. */
  readonly extensionWaits = new SessionEntryMap<(answer: ExtensionAnswer) => void>()
  /** Pending Bot create/update/delete confirmation cards, scoped by `(sessionId, entryId)`. */
  readonly botWaits = new SessionEntryMap<(answer: BotAnswer) => void>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'events'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'activity' | 'permissions' | 'requestCards'>,
  ) {}

  /**
   * An agent's page wants to open a new origin, which waits for the user in the session's thread
   * and marks the session as waiting, as a permission request does.
   */
  browserOriginAsked(sessionId: string, requestId: number, origin: string, owner?: string): void {
    this.parts.requestCards.browserOriginAsked(sessionId, requestId, origin, owner)
  }

  /**
   * The wait ended, so the thread's card takes the answer and the session waits no longer. It is
   * labelled with the device whose answer it is: the one that answered the card first, or the
   * desktop app whose own pane answered, `ownerDevice`.
   */
  browserOriginSettled(
    requestId: number,
    decision: BrowserOriginAnswer,
    owner?: string,
    ownerDevice?: FromDevice,
  ): void {
    this.parts.requestCards.browserOriginSettled(requestId, decision, owner, ownerDevice)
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
    return this.parts.requestCards.deviceAccessAsked(sessionId, deviceId, deviceName, waitMs)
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
    return this.parts.requestCards.surfaceAccessAsked(sessionId, target, ask, waitMs)
  }

  /** A window's or a device's answer to a terminal card; the first one counts. */
  answerSurfaceAccess(
    sessionId: string,
    entryId: string,
    decision: SurfaceAccessDecision,
    device?: FromDevice,
  ): void {
    this.parts.requestCards.answerSurfaceAccess(sessionId, entryId, decision, device)
  }

  /** Marks the cards that allowed the agent a terminal as taken back. */
  surfaceAccessRevoked(sessionId: string, targetId: string): void {
    this.parts.requestCards.surfaceAccessRevoked(sessionId, targetId)
  }

  /** Full access let the agent use a terminal the user opened without asking: the thread says so. */
  surfaceUsed(sessionId: string, surface: ControlSurface, name: string): void {
    this.parts.requestCards.surfaceUsed(sessionId, surface, name)
  }

  /** A window's or a device's answer to a device card; the first one counts. */
  answerDeviceAccess(
    sessionId: string,
    entryId: string,
    decision: DeviceAccessDecision,
    device?: FromDevice,
  ): void {
    this.parts.requestCards.answerDeviceAccess(sessionId, entryId, decision, device)
  }

  /** Marks the session's allow for a device as taken back on the cards that gave it. */
  deviceAccessRevoked(sessionId: string, deviceId: string): void {
    this.parts.requestCards.deviceAccessRevoked(sessionId, deviceId)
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
    return this.parts.requestCards.marketAsked(sessionId, ask, waitMs)
  }

  /**
   * A Marketplace action an agent did without asking, because its session had full access: a
   * record in the thread, already under way, that `marketSettled` completes. It waits for nobody,
   * so it neither marks the session as waiting nor raises attention.
   */
  marketRecorded(sessionId: string, ask: MarketAsk): string | null {
    return this.parts.requestCards.marketRecorded(sessionId, ask)
  }

  /**
   * A window's or a device's answer to a Marketplace card; the first one counts. Publish on a first
   * publish sets the publisher name before anything else, and a name the service refuses keeps the
   * card waiting with the reason.
   */
  answerMarket(
    sessionId: string,
    entryId: string,
    given: {
      decision: 'confirm' | 'later'
      visibility?: PublishVisibility
      notes?: string
      handle?: string
      listing?: PublishListingText
    },
    setPublisher: (handle: string) => Promise<void>,
    device?: FromDevice,
  ): Promise<void> {
    return this.parts.requestCards.answerMarket(sessionId, entryId, given, setPublisher, device)
  }

  /** What became of a card the user answered: published, unlisted or refused. */
  marketSettled(sessionId: string, entryId: string, outcome: MarketPublishOutcome): void {
    this.parts.requestCards.marketSettled(sessionId, entryId, outcome)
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
    return this.parts.requestCards.settingsAsked(sessionId, ask, waitMs)
  }

  /** A non-sensitive setting change made without asking: only the line it leaves, with its undo. */
  settingsRecorded(
    sessionId: string,
    items: SettingChangeItem[],
    control?: ControlChange,
  ): string | null {
    return this.parts.requestCards.settingsRecorded(sessionId, items, control)
  }

  /** A window's or a device's answer to a settings card; the first one counts. */
  answerSettings(
    sessionId: string,
    entryId: string,
    decision: 'change' | 'keep',
    device?: FromDevice,
  ): void {
    this.parts.requestCards.answerSettings(sessionId, entryId, decision, device)
  }

  /** What became of a change the user confirmed, or of one undone later. */
  settingsSettled(sessionId: string, entryId: string, outcome: SettingsChangeOutcome): void {
    this.parts.requestCards.settingsSettled(sessionId, entryId, outcome)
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
    return this.parts.requestCards.mcpAsked(sessionId, ask, waitMs)
  }

  /** An MCP library switch made without asking: only the line it leaves, with its undo. */
  mcpRecorded(
    sessionId: string,
    ask: McpAsk,
    restore: NonNullable<McpChangeEntry['restore']>,
  ): string | null {
    return this.parts.requestCards.mcpRecorded(sessionId, ask, restore)
  }

  /** A window's or a device's answer to an MCP library card; the first one counts. */
  answerMcp(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.parts.requestCards.answerMcp(sessionId, entryId, decision, device)
  }

  /** What became of an MCP library card the user approved, with what its switches did. */
  mcpSettled(
    sessionId: string,
    entryId: string,
    outcome: McpChangeOutcome,
    restore?: McpChangeEntry['restore'],
  ): void {
    this.parts.requestCards.mcpSettled(sessionId, entryId, outcome, restore)
  }

  /** A switch line's change, for its undo: what it did, once it was made and not undone. */
  mcpChange(sessionId: string, entryId: string): NonNullable<McpChangeEntry['restore']> {
    return this.parts.requestCards.mcpChange(sessionId, entryId)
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
    return this.parts.requestCards.extensionAsked(sessionId, ask, waitMs)
  }

  /** An extension install or switch applied directly without asking: inline receipt with Undo. */
  extensionRecorded(
    sessionId: string,
    ask: ExtensionAsk,
    outcome: ExtensionChangeOutcome,
    restore: NonNullable<ExtensionChangeEntry['restore']>,
  ): string | null {
    return this.parts.requestCards.extensionRecorded(sessionId, ask, outcome, restore)
  }

  /**
   * A workflow version an agent's tool call brought in and a Full access session approved without
   * the user: one line in the thread naming the version, with a link to the workflow's page.
   */
  workflowApproved(sessionId: string, workflow: ApprovedWorkflowNotice): string | null {
    return this.parts.requestCards.workflowApproved(sessionId, workflow)
  }

  /** A window's or device's answer to a pending extension card; the first one counts. */
  answerExtension(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.parts.requestCards.answerExtension(sessionId, entryId, decision, device)
  }

  /** Settles a confirmed extension card with its outcome, Undo snapshot, and optional updated preview. */
  extensionSettled(
    sessionId: string,
    entryId: string,
    outcome: ExtensionChangeOutcome,
    restore?: ExtensionChangeEntry['restore'],
    install?: ExtensionInstallPreview,
  ): void {
    this.parts.requestCards.extensionSettled(sessionId, entryId, outcome, restore, install)
  }

  /** Returns the Undo snapshot for a settled extension entry if it can still be undone. */
  extensionChange(
    sessionId: string,
    entryId: string,
  ): NonNullable<ExtensionChangeEntry['restore']> {
    return this.parts.requestCards.extensionChange(sessionId, entryId)
  }

  /** A settings line's change, for its undo: the rows it set, once it was made and not undone. */
  settingsChange(sessionId: string, entryId: string): SettingChangeItem[] {
    return this.parts.requestCards.settingsChange(sessionId, entryId)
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
    return this.parts.requestCards.routineAsked(sessionId, ask, waitMs)
  }

  /** A window's or a device's answer to a Routine card; the first one counts. */
  answerRoutine(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.parts.requestCards.answerRoutine(sessionId, entryId, decision, device)
  }

  /** Records an immediately-applied Routine action in the thread without a confirmation wait. */
  routineApplied(sessionId: string, ask: RoutineAsk, outcome: RoutineChangeOutcome): string | null {
    return this.parts.requestCards.routineApplied(sessionId, ask, outcome)
  }

  /** What became of a Routine card the user approved. */
  routineSettled(sessionId: string, entryId: string, outcome: RoutineChangeOutcome): void {
    this.parts.requestCards.routineSettled(sessionId, entryId, outcome)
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
      this.botWaits.set(sessionId, entry.id, (given) => {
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
    if (entry.outcome !== null || !this.botWaits.has(sessionId, entryId)) {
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

  settleBot(sessionId: string, entryId: string, answer: BotAnswer, device?: FromDevice): void {
    const resolve = this.botWaits.take(sessionId, entryId)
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
      this.parts.requestCards.settleDeviceAccess(live.id, entryId, 'timeout')
      return
    }
    if (requestId.startsWith('surface:')) {
      this.parts.requestCards.settleSurfaceAccess(live.id, entryId, 'timeout')
      return
    }
    // A publish card waits its own time past the turn; put off when the session closes, it is
    // kept as a draft, as by Not now.
    if (requestId.startsWith('market:')) {
      if (keepNonBlocking) live.lateCards.add(entryId)
      else this.parts.requestCards.settleMarket(live.id, entryId, { decision: 'ended' })
      return
    }
    // A settings card ends with its turn, changing nothing.
    if (requestId.startsWith('settings:')) {
      this.parts.requestCards.settleSettings(live.id, entryId, { decision: 'ended' })
      return
    }
    // So does a Routine card.
    if (requestId.startsWith('routine:')) {
      this.parts.requestCards.settleRoutine(live.id, entryId, { decision: 'ended' })
      return
    }
    // And an MCP library card.
    if (requestId.startsWith('mcp:')) {
      this.parts.requestCards.settleMcp(live.id, entryId, { decision: 'ended' })
      return
    }
    // And an extension install/switch card.
    if (requestId.startsWith('extension:')) {
      this.parts.requestCards.settleExtension(live.id, entryId, { decision: 'ended' })
      return
    }
    // A Bot confirmation card waits its own time past the turn; closing or stopping the
    // session settles it as ended.
    if (requestId.startsWith('bot:')) {
      const entry = live.thread.byId[entryId]
      const expired = entry?.kind === 'bot_change' && this.core.now() >= entry.expiresAt
      if (keepNonBlocking && this.botWaits.has(live.id, entryId) && !expired) {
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

  /** Answers every waiting call as ended, as the host stops. */
  shutdown(): void {
    for (const resolve of this.deviceWaits.takeAll()) resolve('timeout')
    for (const resolve of this.surfaceWaits.takeAll()) resolve('timeout')
    for (const resolve of this.marketWaits.takeAll()) resolve({ decision: 'ended' })
    this.marketAnswering.clear()
    for (const resolve of this.settingsWaits.takeAll()) resolve({ decision: 'ended' })
    for (const resolve of this.routineWaits.takeAll()) resolve({ decision: 'ended' })
    for (const resolve of this.mcpWaits.takeAll()) resolve({ decision: 'ended' })
    for (const resolve of this.extensionWaits.takeAll()) resolve({ decision: 'ended' })
    for (const resolve of this.botWaits.takeAll()) resolve({ decision: 'ended' })
  }
}
