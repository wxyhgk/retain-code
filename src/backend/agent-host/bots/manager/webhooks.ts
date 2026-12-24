// A Bot's webhook entries: created and changed, their calls checked, routed to work, and the
// results sent back.

import { grantLevelForTarget, minGrantLevel, scopeOfLevel } from '@shared/bot-grants'
import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  type BotRequest,
  type BotView,
  type BotWebhook,
  type BotWebhookDelivery,
  type BotWebhookInput,
  isBotPrivate,
  type BotGrantLevel,
  holdRaisedLevel,
  settleBotGrantHolds,
  upgradeBotGrantLevel,
  botWebhookCeiling,
  BOT_WEBHOOK_SESSION_KEY_CHARS,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import { PRODUCT_NAME } from '@shared/product'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import {
  checkWebhookAuth,
  newWebhookId,
  newWebhookSecret,
  signWebhookBody,
  type WebhookAnswer,
  type WebhookCall,
  webhookData,
  webhookPrompt,
  webhookFollowUp,
  relevelWebhookPrompt,
  webhookWorkTitle,
} from '../webhooks'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotWebhookCause } from '@shared/bot-webhook-answers'
import type { BotManagerDeps, BotWebhookDeps } from '../manager-deps'
import {
  ASKED_CHARS,
  WEBHOOK_SEEN_MS,
  WEBHOOK_ANSWER_MS,
  WEBHOOK_RESULT_CHARS,
  WEBHOOK_CALLBACK_RETRY_MS,
} from '../manager-timings'
import {
  webhookFields,
  withWebhookFields,
  type RoutedWebhookCall,
  webhookRefusal,
  headerToken,
  inTurn,
} from '../webhook-fields'
import { assertBotAgentUsable } from '../agent-checks'
import {
  webhookKeyOf,
  type WebhookSessions,
  type WebhookWaitingCall,
  neverStarted,
} from '../webhook-sessions'
import {
  outsideReason,
  setWorkError,
  webhookRemoved,
  workErrorCause,
  outsideWorkError,
} from '../outside-reasons'
import { isWebhookFault } from '../webhook-traffic'
import { cutText } from '@shared/whole-text'
import { takeOverForCall } from '../webhook-follow'
import { botDeliveryWaits } from '@shared/bot-delivery'
import { sameLocalDay } from '../chat-text'

export class BotWebhooks {
  private readonly retryCancels = new Set<() => void>()
  /** Kettu signatures of webhook calls already taken, until they could no longer be valid. */
  private readonly seenSignatures = new Map<string, number>()
  /** Webhook work being started, by delivery id, which the same call sent again waits for. */
  private readonly webhookStarts = new Map<string, Promise<unknown>>()

  /** Work whose session is being created, by request ID. */
  readonly launching = new Set<string>()

  /** Work whose session's latest state is being recorded, by request ID, with how often at once. */
  readonly recordingState = new Map<string, number>()

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'agents' | 'log' | 'platform' | 'sessions' | 'settings' | 'webhooks'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'archive'
      | 'deliveries'
      | 'deliveryActions'
      | 'dispatch'
      | 'editing'
      | 'handoffState'
      | 'inbound'
      | 'levels'
      | 'lifecycle'
      | 'mainSession'
      | 'onceGrants'
      | 'queue'
      | 'reconcile'
      | 'records'
      | 'rework'
      | 'runtime'
      | 'stops'
      | 'targetsUnit'
      | 'views'
      | 'waits'
      | 'webhookCalls'
      | 'webhookSessions'
      | 'webhookTraffic'
      | 'workLevels'
      | 'workMessages'
      | 'workState'
    >,
  ) {}

  /** Every webhook entry of this computer's Bots, which the connector routes here. */
  webhookIds(): string[] {
    if (!this.core.loaded) return []
    const ids: string[] = []
    for (const bot of this.core.bots.values()) {
      for (const hook of bot.webhooks ?? []) ids.push(hook.id)
    }
    return ids
  }

  /** Sends every Bot to the clients again, as when the account webhook addresses need changes. */
  async refreshViews(): Promise<void> {
    if (!this.core.loaded) return
    for (const bot of this.core.bots.values())
      await this.parts.views.emitBotChanged(bot, { refreshRole: true })
  }

  private webhookStore(): BotWebhookDeps {
    const store = this.deps.webhooks
    if (!store) throw new HostError('unavailable', 'This computer cannot keep webhook entries.')
    return store
  }

  /** What new addresses start with; requires either a Kettu account or a webhook-capable self-hosted relay. */
  private webhookBase(): string {
    const store = this.webhookStore()
    const base = store.baseUrl()
    if (!base) {
      if (store.unavailable?.() === 'own_relay_upgrade_required') {
        throw new HostError(
          'unavailable',
          'Your self-hosted relay does not enable webhooks. Upgrade kettu-relay to 0.2.0 or later with HTTPS domain mode (or KETTU_RELAY_WEBHOOKS=on).',
        )
      }
      throw new HostError(
        'unavailable',
        'Sign in to a Kettu account or enable a webhook-capable self-hosted relay to use webhook entries.',
      )
    }
    return base
  }

  private findWebhook(entryId: string): { bot: Bot; hook: BotWebhook } | null {
    for (const bot of this.core.bots.values()) {
      const hook = bot.webhooks?.find((item) => item.id === entryId)
      if (hook) return { bot, hook }
    }
    return null
  }

  private webhookOf(botId: string, webhookId: string): { bot: Bot; hook: BotWebhook } {
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const hook = bot.webhooks?.find((item) => item.id === webhookId)
    if (!hook) throw notFound(`Webhook entry ${webhookId} not found`)
    return { bot, hook }
  }

  /**
   * Saves the Bot with its entries changed, from what it holds now, and registers the new set.
   * `set` is the entry given fields and the level it was sent with, as earlier clients send one
   * between read and full: that entry then waits for the user.
   */
  private async changeWebhooks(
    botId: string,
    change: (hooks: BotWebhook[]) => BotWebhook[],
    set?: { id: string; level: BotGrantLevel },
  ): Promise<BotView> {
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    let saved: Bot | null = null
    await this.parts.records.writeBot(botId, async () => {
      const current = this.core.bots.get(botId)
      if (!current) throw notFound(`Bot ${botId} not found`)
      const webhooks = change(current.webhooks ?? [])
      const next: Bot = { ...current, updatedAt: this.core.now() }
      if (webhooks.length > 0) next.webhooks = webhooks
      else delete next.webhooks
      if (set) {
        const ref = { kind: 'webhook' as const, webhookId: set.id }
        const holds = holdRaisedLevel(current.grantHolds, ref, set.level)
        if (holds.length > 0) next.grantHolds = holds
      }
      const settled = settleBotGrantHolds(next)
      await this.core.storage.saveBotConfig(settled)
      this.core.bots.set(botId, settled)
      saved = settled
    })
    this.deps.webhooks?.changed()
    return this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? saved!)
  }

  forgetWebhookSecret(entryId: string): void {
    this.parts.webhookTraffic.forget(entryId)
    void this.deps.webhooks?.setSecret(entryId, null).catch((error: unknown) => {
      this.deps.log('warn', `Could not clear the secret of webhook ${entryId}: ${String(error)}`)
    })
  }

  /** Adds a webhook entry; its secret is kept before the entry is, and shown only now. */
  async createWebhook(
    botId: string,
    input: BotWebhookInput,
  ): Promise<{ bot: BotView; webhookId: string; url: string; secret: string }> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const base = this.webhookBase()
    const { maxLevel: level, ...fields } = webhookFields(input, null)
    this.assertWebhookAgent(fields)
    const id = newWebhookId()
    const secret = newWebhookSecret()
    await this.webhookStore().setSecret(id, secret)
    const now = this.core.now()
    const hook = withWebhookFields(
      { id, createdAt: now, secretAt: now },
      { ...fields, maxLevel: upgradeBotGrantLevel(level) },
    )
    const view = await this.changeWebhooks(botId, (hooks) => [...hooks, hook], { id, level })
    this.deps.log('info', `Webhook entry ${id} added to bot ${botId}`)
    return { bot: view, webhookId: id, url: `${base}${id}`, secret }
  }

  async updateWebhook(
    botId: string,
    webhookId: string,
    changes: Partial<BotWebhookInput>,
  ): Promise<BotView> {
    await this.parts.lifecycle.load()
    const { hook } = this.webhookOf(botId, webhookId)
    const { maxLevel: level, ...rest } = webhookFields(changes, hook)
    if (changes.start) this.assertWebhookAgent(rest)
    const fields = { ...rest, maxLevel: upgradeBotGrantLevel(level) }
    const view = await this.changeWebhooks(
      botId,
      (hooks) =>
        hooks.map((item) => (item.id === webhookId ? withWebhookFields(item, fields) : item)),
      { id: webhookId, level },
    )
    // Lowered means lowered: no work it opened earlier still goes further once this returns.
    await this.parts.webhookSessions.settingsChanged(botId)
    return view
  }

  /** Refuses an agent a webhook cannot use; another computer says so itself when it opens work. */
  private assertWebhookAgent(hook: {
    start?: BotWebhook['start'] | null
    project?: BotWebhook['project'] | null
  }): void {
    if (!hook.start?.agentId || (hook.project?.hostId ?? null) !== null) return
    assertBotAgentUsable(hook.start.agentId, this.deps.agents(), this.deps.settings())
  }

  /** Makes a new secret for an entry, which the old one stops signing for at once. */
  async rotateWebhookSecret(
    botId: string,
    webhookId: string,
  ): Promise<{ bot: BotView; url: string; secret: string }> {
    await this.parts.lifecycle.load()
    this.webhookOf(botId, webhookId)
    const base = this.webhookBase()
    const secret = newWebhookSecret()
    await this.webhookStore().setSecret(webhookId, secret)
    const now = this.core.now()
    const view = await this.changeWebhooks(botId, (hooks) =>
      hooks.map((item) => (item.id === webhookId ? { ...item, secretAt: now } : item)),
    )
    this.deps.log('info', `Webhook entry ${webhookId} got a new secret`)
    return { bot: view, url: `${base}${webhookId}`, secret }
  }

  async removeWebhook(botId: string, webhookId: string): Promise<BotView> {
    await this.parts.lifecycle.load()
    this.webhookOf(botId, webhookId)
    this.parts.webhookCalls.removeEntry(botId, webhookId)
    const view = await this.changeWebhooks(botId, (hooks) =>
      hooks.filter((item) => item.id !== webhookId),
    )
    await this.parts.webhookSessions.settingsChanged(botId)
    await this.parts.workLevels.lowerRunning()
    this.forgetWebhookSecret(webhookId)
    this.deps.log('info', `Webhook entry ${webhookId} removed from bot ${botId}`)
    return view
  }

  /** Lists a call first on its webhook's page, in place of what was listed of it before. */
  private recordDelivery(botId: string, delivery: BotWebhookDelivery): void {
    if (this.core.disposed || !this.core.bots.has(botId)) return
    this.parts.webhookCalls.record(botId, delivery)
    this.emitDeliveries(botId)
  }

  /** Notes on a call how its turn ended, before the work goes on with the next call of its key. */
  markCallResult(request: BotRequest): void {
    const { status, source, botId } = request
    if (source.kind !== 'webhook' || request.parentRequestId) return
    if (!BOT_TERMINAL_STATUSES.has(status)) return
    const result = status === 'delivered' ? 'done' : status === 'cancelled' ? 'stopped' : 'failed'
    if (!source.deliveryId || !source.webhookId) return
    this.parts.webhookCalls.amendStored(botId, source.webhookId, source.deliveryId, { result })
  }

  private emitDeliveries(botId: string): void {
    const bot = this.core.bots.get(botId)
    if (!bot) return
    void this.parts.views.emitBotChanged(bot).catch((error: unknown) => {
      this.deps.log('warn', `Could not show the webhook calls of bot ${botId}: ${String(error)}`)
    })
  }

  /**
   * Answers a call the connector forwarded: its signature checked with the entry's secret, then
   * one work session per call, or the one of its key. The answer comes within the connector's wait
   * even while the session still starts; a later failure goes to the callback address. Every call
   * to a known entry is listed on its page with the answer.
   */
  async handleWebhookCall(call: WebhookCall): Promise<WebhookAnswer> {
    await this.parts.lifecycle.load()
    const found = this.findWebhook(call.entryId)
    if (!found) return { status: 'rejected', reason: 'No webhook entry has this address.' }
    const { bot, hook } = found
    const at = call.receivedAt > 0 ? call.receivedAt : this.core.now()
    // The list keeps a cause it can say in the user's language, not the caller's English text.
    const record = (answer: WebhookAnswer, routed?: RoutedWebhookCall) => {
      // Removed meanwhile, with its calls.
      if (!this.findWebhook(hook.id)) return
      // Accepted for want of time, and then turned down after all.
      const late =
        answer.status === 'accepted' && routed !== undefined && routed.answer.status !== 'accepted'
      this.recordDelivery(bot.id, {
        id: call.deliveryId,
        webhookId: hook.id,
        at,
        status: answer.status,
        ...(routed?.cause ? { cause: routed.cause } : {}),
        ...(routed?.detail ? { reason: routed.detail } : {}),
        ...(routed?.outcome ? { outcome: routed.outcome } : {}),
        ...(routed?.requestId ? { requestId: routed.requestId } : {}),
      })
      if (routed?.cause) this.noteCallLost(bot, hook, routed.cause, routed.detail ?? routed.reason)
      if (late && !routed.requestId) {
        const ask = webhookKeyOf(call)
        const key = ask.kind === 'key' ? ask.key : null
        this.sendCallNotRun(bot, hook.id, call.deliveryId, routed.reason ?? '', key)
      }
      const dropped = this.parts.handoffState.unlistedDrops.get(call.deliveryId)
      if (dropped) void this.settleDroppedCalls(dropped, [call.deliveryId])
    }
    const answerNow = (answer: WebhookAnswer, routed?: RoutedWebhookCall): WebhookAnswer => {
      record(answer, routed)
      return answer
    }
    const refuse = (cause: BotWebhookCause, reason: string): WebhookAnswer =>
      answerNow({ status: 'rejected', reason }, { answer: { status: 'rejected', reason }, cause })
    const secret = this.deps.webhooks?.secret(hook.id) ?? null
    if (hook.authMode !== 'none' && !secret) {
      return refuse('no_secret', `This entry has no secret; make a new one in ${PRODUCT_NAME}.`)
    }
    const now = this.core.now()
    const auth = checkWebhookAuth(call, secret, now, {
      authMode: hook.authMode,
      authHeader: hook.authHeader,
    })
    if (!auth) {
      this.deps.log(
        'warn',
        `Webhook ${hook.id}: call ${call.deliveryId} failed ${hook.authMode} auth`,
      )
      return answerNow({ status: 'invalid_signature' })
    }
    if (!hook.enabled) return refuse('off', t('bot.webhook.notTaken'))
    if (bot.paused) {
      await this.parts.editing.recordPausedCall(bot, {
        source: 'webhook',
        title: hook.name,
        chatTitle: null,
        text: hook.instruction,
      })
      return refuse('paused', t('bot.webhook.notTaken'))
    }
    if (isBotPrivate(bot)) {
      return refuse('private', t('bot.webhook.notTaken'))
    }
    if (hook.project && this.webhookProjectLevel(bot, hook.project) === null) {
      return refuse('grant_gone', t('bot.webhook.notTaken'))
    }
    if (!this.parts.webhookTraffic.take(hook.id, hook.callsPerMinute, now)) {
      const answer = { status: 'rate_limited' as const }
      return answerNow(answer, { answer, cause: 'too_many' })
    }
    let signature: string | null = null
    if (auth.kind === 'kettu') {
      for (const [seen, until] of this.seenSignatures) {
        if (until <= now) this.seenSignatures.delete(seen)
      }
      signature = `${hook.id}\n${call.headers['x-kettu-signature']!.trim().toLowerCase()}`
      // The same signed call again is taken once; one turned down may come again.
      if (this.seenSignatures.has(signature)) {
        return answerNow(
          { status: 'accepted' },
          { answer: { status: 'accepted' }, outcome: 'repeat' },
        )
      }
      this.seenSignatures.set(signature, now + WEBHOOK_SEEN_MS)
    }
    this.deps.log('info', `Webhook ${hook.id}: call ${call.deliveryId} for bot ${bot.id}`)
    const outcome = this.routeWebhookCall(bot, hook, call, secret)
      .catch((error: unknown): RoutedWebhookCall => {
        const cause = webhookRefusal(error)
        const reason = outsideReason(error)
        const detail = this.ownReason(error)
        // Asks the caller to try again: 429 with `Retry-After`, where `rejected` would be final.
        const busy = error instanceof HostError && error.code === 'conflict'
        if (busy || cause === 'host_offline') {
          return { answer: { status: 'rate_limited' }, reason, ...(cause ? { cause } : {}) }
        }
        return {
          answer: { status: 'rejected', reason },
          reason,
          cause: cause ?? 'start_failed',
          ...(detail ? { detail } : {}),
        }
      })
      .then((routed) => {
        if (signature && routed.answer.status !== 'accepted') {
          this.seenSignatures.delete(signature)
        }
        return routed
      })
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<WebhookAnswer>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'accepted' }), WEBHOOK_ANSWER_MS)
      timer.unref?.()
    })
    let answer: WebhookAnswer
    try {
      answer = await Promise.race([outcome.then((routed) => routed.answer), deadline])
    } finally {
      clearTimeout(timer)
    }
    // The list shows what the caller got, with the work the call led to once that is known.
    void outcome.then((routed) => record(answer, routed))
    return answer
  }

  /** What Kettu's own list says of a failed call where its cause alone would not tell enough. */
  private ownReason(error: unknown): string | undefined {
    const cause = webhookRefusal(error)
    if (cause && cause !== 'host_outdated' && cause !== 'no_mode') return undefined
    return error instanceof Error ? error.message : undefined
  }

  /** Tells the owner that a webhook's calls are not worked on, once in a while for each reason. */
  private noteCallLost(bot: Bot, hook: BotWebhook, cause: BotWebhookCause, reason?: string): void {
    if (!isWebhookFault(cause) || !this.parts.webhookTraffic.tells(hook.id, cause, this.core.now()))
      return
    const title = t('bot.webhook.failedTitle', { name: hook.name })
    const body = t(`bot.webhook.lost.${cause}`, {
      bot: bot.name,
      project: hook.project?.name ?? '',
    })
    void (async () => {
      // The notice opens the Bot's chat, which one that only ever took calls has none of yet.
      if (!this.core.bots.get(bot.id)?.mainSessionId)
        await this.parts.mainSession.ensureMainSession(bot.id)
      const now = this.core.bots.get(bot.id)
      const said =
        (cause === 'start_failed' || cause === 'host_outdated' || cause === 'no_mode') && reason
      if (now) this.parts.waits.notifyBot(now, 'failed', title, said || body)
    })().catch((error: unknown) => {
      this.deps.log('warn', `Could not tell of a lost webhook call: ${String(error)}`)
    })
  }

  /** Tells a call's callback address that the call, once accepted, was not run. */
  private sendCallNotRun(
    bot: Bot,
    webhookId: string,
    deliveryId: string,
    error: string,
    key?: string | null,
  ): void {
    void this.sendWebhookResult(this.core.bots.get(bot.id) ?? bot, {
      id: null,
      source: { kind: 'webhook', webhookId, deliveryId, ...(key ? { webhookKey: key } : {}) },
      status: 'failed',
      summary: null,
      error,
      endedAt: this.core.now(),
    })
  }

  /**
   * Shows calls a work session took but never ran as such, once each, and tells their callback
   * address. A session names them for as long as it lasts, so one already settled is passed over.
   */
  async settleDroppedCalls(request: BotRequest, calls: readonly string[]): Promise<void> {
    const { webhookId } = request.source
    const error =
      'The session was changed since it opened, and its agent has no mode narrow enough.'
    for (const id of calls) {
      if (!webhookId) continue
      // Its answer may still be on its way; the list settles it once it is there.
      this.parts.handoffState.unlistedDrops.set(id, request)
      const listed = await this.parts.webhookCalls.stored(request.botId, webhookId, id)
      // Another update may have settled it while it was read.
      if (!listed || !this.parts.handoffState.unlistedDrops.delete(id) || listed.cause) continue
      await this.parts.webhookCalls.changeStored(request.botId, webhookId, id, (item) => {
        const next = { ...item, requestId: request.id, cause: 'no_mode' as const }
        delete next.outcome
        return next
      })
      this.emitDeliveries(request.botId)
      const bot = this.core.bots.get(request.botId)
      if (!bot) return
      if (
        request.source.deliveryId === id &&
        request.archivedAt === null &&
        !BOT_TERMINAL_STATUSES.has(request.status)
      ) {
        // The work was waiting for this very call, so it ends here and reports that itself.
        const before = request.status
        request.status = 'failed'
        setWorkError(request, error, 'no_mode')
        request.summary = null
        request.endedAt = this.core.now()
        request.updatedAt = request.endedAt
        await this.parts.workState.finishRequest(bot, request, before)
      } else {
        this.sendCallNotRun(bot, webhookId, id, error, request.source.webhookKey)
        const hook = bot.webhooks?.find((item) => item.id === webhookId)
        if (hook) this.noteCallLost(bot, hook, 'no_mode')
      }
    }
  }

  /**
   * A webhook as it is now, for use after anything was awaited; the answer that turns the call
   * down when it was removed, turned off or its Bot takes no calls any more.
   */
  private webhookNow(botId: string, webhookId: string): { bot: Bot; hook: BotWebhook } {
    const bot = this.core.bots.get(botId)
    const hook = bot?.webhooks?.find((item) => item.id === webhookId)
    if (!bot || !hook) throw webhookRemoved()
    if (!hook.enabled) {
      throw new HostError('restricted', `${hook.name} is off.`, { reason: 'off' })
    }
    if (bot.paused) {
      throw new HostError('restricted', t('bot.channel.reply.paused', { name: bot.name }), {
        reason: 'paused',
      })
    }
    if (isBotPrivate(bot)) {
      throw new HostError('restricted', t('bot.channel.reply.privateOnly', { name: bot.name }), {
        reason: 'private',
      })
    }
    return { bot, hook }
  }

  /** The level of a webhook's project in the Bot's grants, or null; one-time grants never count. */
  private webhookProjectLevel(
    bot: Bot,
    project: NonNullable<BotWebhook['project']>,
  ): BotGrantLevel | null {
    const known =
      project.hostId === null
        ? this.deps.platform
        : this.parts.targetsUnit.remoteTargetsCache.find((item) => item.hostId === project.hostId)
            ?.platform
    // A computer not seen yet is checked as each system would compare its paths.
    const platforms: Platform[] = known ? [known] : ['linux', 'darwin', 'win32']
    for (const platform of platforms) {
      for (const source of ['project', 'extra_folder'] as const) {
        const level = grantLevelForTarget(
          bot.grants,
          [],
          { hostId: project.hostId, path: project.path, source },
          platform,
        )
        if (level !== null) return level
      }
    }
    return null
  }

  /** How far a webhook's work may go right now; null when its project's grant is gone. */
  private webhookAllowedLevel(bot: Bot, hook: BotWebhook): BotGrantLevel | null {
    const ceiling = botWebhookCeiling(bot, hook)
    if (!hook.project) return ceiling
    const granted = this.webhookProjectLevel(bot, hook.project)
    return granted && minGrantLevel(granted, ceiling)
  }

  /**
   * When the last turn of a session at rest on this computer ended; undefined for any other. One
   * elsewhere may have taken a message although sending it failed.
   */
  private restedSince(request: BotRequest): number | null | undefined {
    if (request.targetHostId !== null || !request.sessionId) return undefined
    const state = this.deps.sessions.workState?.(request.sessionId)
    if (
      !state ||
      state.status === 'running' ||
      state.status === 'starting' ||
      state.status === 'awaiting_permission' ||
      state.permissionCount > 0 ||
      state.workPending ||
      (state.archivedAt ?? null) !== null
    ) {
      return undefined
    }
    return state.lastTurnEndedAt
  }

  /** What the webhook sessions need of this manager's work. */
  webhookSessionsHost(): ConstructorParameters<typeof WebhookSessions>[0] {
    return {
      now: () => this.core.now(),
      disposed: () => this.core.disposed,
      log: (level, message) => this.deps.log(level, message),
      bot: (botId) => this.core.bots.get(botId),
      request: (requestId) => this.core.requests.get(requestId),
      requestOfCall: (webhookId, deliveryId) =>
        [...this.core.requests.values()].find(
          (r) =>
            r.source.kind === 'webhook' &&
            r.source.webhookId === webhookId &&
            r.source.deliveryId === deliveryId &&
            !r.parentRequestId,
        ),
      allowedLevel: (bot, hook) => this.webhookAllowedLevel(bot, hook),
      settling: (request) => this.parts.inbound.isSettling(request),
      worktreeGone: (request) =>
        request.worktree &&
        request.inPlace !== true &&
        (request.delivery?.cleanedAt !== undefined ||
          request.delivery?.choice === 'discard' ||
          this.parts.deliveries.cleanedUndeliveredWorktrees.has(request.id) ||
          (request.targetHostId === null &&
            request.sessionId !== null &&
            this.deps.sessions.worktreeState?.(request.sessionId) === 'removed')),
      probe: (request) => this.parts.reconcile.readWorkStateProbe(request),
      requestOfKey: (webhookId, key) =>
        [...this.core.requests.values()]
          .filter(
            (r) =>
              r.source.kind === 'webhook' &&
              r.source.webhookId === webhookId &&
              r.source.webhookKey === key &&
              !r.parentRequestId,
          )
          .reduce<BotRequest | undefined>(
            (last, r) => (last && last.createdAt >= r.createdAt ? last : r),
            undefined,
          ),
      mustWait: (bot, request, level) =>
        !this.parts.queue.hasConcurrencySlot(bot) ||
        this.parts.queue.writerAhead({ ...request, level }) !== null,
      assertQuota: (bot, request) =>
        this.parts.queue.assertUnattendedPlanQuota(
          bot,
          request.agentId,
          request.model,
          request.source,
          false,
          undefined,
        ),
      open: (bot, hook, call, repeatId) => this.openWebhookWork(bot, hook, call, repeatId),
      follow: async (bot, hook, request, call, repeatId, level) => {
        const { status } = request
        const rearmed = this.parts.rework.reworkRearmTokens.get(request)
        const restedSince = this.restedSince(request)
        this.markCallResult(request)
        const from = this.parts.levels.buildWorkFrom(bot, request, level)
        const { key, deliveryId } = call
        const asked = cutText(hook.instruction.trim(), ASKED_CHARS)
        const undo = takeOverForCall(
          request,
          { key, deliveryId, asked, repeatId, level, now: this.core.now() },
          (to) => this.setWebhookWorkLevel(request, to),
        )
        // What the owner allowed "just this once" was for the call it was asked for.
        const settleOnce = request.sessionId ? this.parts.onceGrants.take(request.sessionId) : null
        try {
          const data = webhookFollowUp({ ...hook, maxLevel: level }, call.data)
          await this.parts.workMessages.sendToWorkSession(request.id, data, {
            from: { ...from, webhookCall: call.deliveryId },
          })
          settleOnce?.(false)
        } catch (error) {
          // The send put the work back as it was, and nothing else has touched it.
          const token = this.parts.rework.reworkRearmTokens.get(request)
          const asBefore = request.status === status && (token === undefined || token === rearmed)
          undo(asBefore)
          void this.parts.records.persistRequests().catch(() => {})
          const now = this.core.bots.get(bot.id)
          settleOnce?.(
            asBefore &&
              !BOT_TERMINAL_STATUSES.has(status) &&
              restedSince !== undefined &&
              this.restedSince(request) === restedSince &&
              !this.core.disposed &&
              !this.core.removing.has(bot.id) &&
              this.core.requests.get(request.id) === request &&
              now?.grants === bot.grants &&
              now.grantHolds === bot.grantHolds,
          )
          throw error
        }
      },
      lower: async (request, level) => {
        this.setWebhookWorkLevel(request, level)
        request.updatedAt = this.core.now()
        await this.parts.records.persistRequests()
        this.parts.views.emitRequest(request)
      },
      stop: async (request) => {
        const visited = new Set<string>()
        const stop = async (one: BotRequest): Promise<void> => {
          if (visited.has(one.id)) return
          for (const child of [...this.core.requests.values()]) {
            if (child.parentRequestId === one.id && !BOT_TERMINAL_STATUSES.has(child.status)) {
              await stop(child)
            }
          }
          await this.parts.stops.cancelRequestInternal(one.id, visited)
        }
        await stop(request)
      },
      retire: async (request) => {
        // A change waiting for the owner's decision stays where they find it.
        if (botDeliveryWaits(request.delivery)) return
        if (request.worktree && !request.delivery)
          await this.parts.deliveryActions.cleanUpUndelivered(request)
        await this.parts.archive.archiveRequest(request.id)
      },
      led: (bot, webhookId, call, { outcome, requestId, error }) => {
        const work = requestId ? this.core.requests.get(requestId) : undefined
        const hook = bot.webhooks?.find((item) => item.id === work?.source.webhookId)
        if (error !== undefined && work && hook) {
          void this.sendWebhookResult(bot, work)
          const cause = workErrorCause(work) === 'no_mode' ? 'no_mode' : 'start_failed'
          this.noteCallLost(bot, hook, cause, work.error ?? error)
        }
        const led = { ...(outcome ? { outcome } : {}), ...(requestId ? { requestId } : {}) }
        if (this.parts.webhookCalls.amendStored(bot.id, webhookId, call.deliveryId, led)) {
          this.emitDeliveries(bot.id)
        }
      },
      dropped: (bot, webhookId, call, status, cause, reason, error) => {
        this.deps.log('warn', `Webhook ${webhookId}: call ${call.deliveryId} was not worked on`)
        const detail = this.ownReason(error)
        const why = { cause, ...(detail ? { reason: detail } : {}) }
        const hook = bot.webhooks?.find((item) => item.id === webhookId)
        if (hook) this.noteCallLost(bot, hook, cause, detail ?? reason)
        if (this.parts.webhookCalls.amendStored(bot.id, webhookId, call.deliveryId, why)) {
          this.emitDeliveries(bot.id)
        }
        void this.sendWebhookResult(bot, {
          id: null,
          source: {
            kind: 'webhook',
            webhookId,
            webhookKey: call.key,
            deliveryId: call.deliveryId,
          },
          status,
          summary: null,
          error: reason,
          endedAt: this.core.now(),
        })
      },
      sameDay: sameLocalDay,
      changed: () => {
        if (this.core.disposed) return void this.parts.runtime.saveWaitingMessages()
        this.parts.runtime.saveRuntimeSoon()
        if (this.core.loaded) this.parts.waits.armWaitExpiry()
      },
      save: () => this.parts.runtime.saveRuntimeNow(),
    }
  }

  /** Resolves once no webhook session is being worked on; for tests. */
  webhookSessionsSettled(): Promise<void> {
    return this.parts.webhookSessions.settled()
  }

  /** Opens the work of a webhook call in the webhook's project, or in the Bot's own folder. */
  private async openWebhookWork(
    bot: Bot,
    hook: BotWebhook,
    call: Pick<WebhookWaitingCall, 'deliveryId' | 'title' | 'data' | 'key'>,
    dedupKey: string | null,
  ): Promise<BotRequest> {
    const role = (await this.parts.records.refreshRole(bot.id)).markdown.trim()
    ;({ bot, hook } = this.webhookNow(bot.id, hook.id))
    this.assertWebhookAgent(hook)
    const { agentId, model, effort } = hook.start ?? {}
    const maxLevel = this.webhookAllowedLevel(bot, hook) ?? 'read'
    return this.parts.dispatch.dispatch({
      botId: bot.id,
      ...(hook.project
        ? { targetHostId: hook.project.hostId, projectPath: hook.project.path }
        : { targetHostId: null, projectPath: '', workspace: true }),
      ...(agentId ? { agentId, model: model ?? null, effort: effort ?? null } : {}),
      title: call.title,
      prompt: webhookPrompt({
        bot,
        role,
        hook: { ...hook, maxLevel },
        data: call.data,
        keyed: call.key !== null,
      }),
      ...(dedupKey ? { dedupKey } : {}),
      source: {
        kind: 'webhook',
        webhookId: hook.id,
        webhookKey: call.key,
        deliveryId: call.deliveryId,
        channelTitle: hook.name,
        senderLabel: hook.name,
        asked: cutText(hook.instruction.trim(), ASKED_CHARS),
      },
    })
  }

  /** Hands a call to the session of its key, or puts it in line for it. */
  private async routeKeyedCall(
    bot: Bot,
    hook: BotWebhook,
    call: WebhookWaitingCall & { key: string },
  ): Promise<RoutedWebhookCall> {
    // Checked alike for every key, so the answer never tells whether one is in use.
    const { maxDaily } = bot.limits
    if (maxDaily !== null && this.parts.views.todayCount(bot.id, this.core.now()) >= maxDaily) {
      return { answer: { status: 'rate_limited' }, cause: 'daily_limit' }
    }
    const { error, ...led } = await this.parts.webhookSessions.accept(bot, hook, call)
    return error === undefined
      ? { answer: { status: 'accepted' }, ...led }
      : this.unstarted(bot, led)
  }

  /** What a call comes to whose work was opened but could not start. */
  private unstarted(
    bot: Bot,
    led: Pick<RoutedWebhookCall, 'outcome' | 'requestId'>,
  ): RoutedWebhookCall {
    const request = led.requestId ? this.core.requests.get(led.requestId) : undefined
    if (request) void this.sendWebhookResult(bot, request)
    const reason = (request && outsideWorkError(request)) ?? 'The work could not start.'
    const cause = request && workErrorCause(request) === 'no_mode' ? 'no_mode' : 'start_failed'
    const detail = request?.error
    return {
      answer: { status: 'rejected', reason },
      ...led,
      reason,
      cause,
      ...(detail ? { detail } : {}),
    }
  }

  setWebhookWorkLevel(request: BotRequest, level: BotGrantLevel): void {
    request.level = level
    request.scope = scopeOfLevel(level === 'full' ? 'commands' : level)
    if (request.extraFolder && level !== 'read') request.inPlace = true
    request.prompt = relevelWebhookPrompt(request.prompt, level)
  }

  private async routeWebhookCall(
    bot: Bot,
    hook: BotWebhook,
    call: WebhookCall,
    redactSecret: string | null,
  ): Promise<RoutedWebhookCall> {
    const ask = webhookKeyOf(call)
    if (ask.kind === 'bad') {
      const reason = `sessionKey must be 1 to ${BOT_WEBHOOK_SESSION_KEY_CHARS} printable ASCII characters without spaces.`
      return { answer: { status: 'rejected', reason }, cause: 'bad_key' }
    }
    // GitHub (and callers passing X-Kettu-Delivery) reuse the delivery id across retries.
    const repeatId =
      headerToken(call.headers['x-github-delivery']) ??
      headerToken(call.headers['x-kettu-delivery'])
    const key = ask.kind === 'key' ? ask.key : null
    const taken = {
      deliveryId: call.deliveryId,
      at: this.core.now(),
      title: webhookWorkTitle(hook.name, call),
      data: webhookData(call, key, { authHeader: hook.authHeader, redactSecret }),
      ...(ask.kind === 'key' && ask.reset ? { reset: true as const } : {}),
      repeatId,
    }
    if (key !== null) return this.routeKeyedCall(bot, hook, { ...taken, key })
    const dedupKey = repeatId ? `webhook:${hook.id}:${repeatId}` : null
    return inTurn(this.webhookStarts, dedupKey, async () => {
      const before = dedupKey
        ? [...this.core.requests.values()].find((r) => r.dedupKey === dedupKey && !neverStarted(r))
        : undefined
      if (before) {
        return { answer: { status: 'accepted' }, outcome: 'repeat', requestId: before.id }
      }
      const request = await this.openWebhookWork(bot, hook, { ...taken, key: null }, dedupKey)
      const led = { outcome: 'opened' as const, requestId: request.id }
      return request.status === 'failed'
        ? this.unstarted(bot, led)
        : { answer: { status: 'accepted' }, ...led }
    })
  }

  /**
   * Posts how the work of a call ended to the entry's callback address, signed like a call with
   * the entry's secret; a few tries, then the failure is only logged.
   */
  async sendWebhookResult(
    bot: Bot,
    request: Pick<
      BotRequest,
      'source' | 'summary' | 'status' | 'error' | 'errorCause' | 'endedAt'
    > & {
      id: string | null
    },
  ): Promise<void> {
    const src = request.source
    const call = { requestId: request.id, deliveryId: src.deliveryId ?? null }
    const store = this.deps.webhooks
    const hook = bot.webhooks?.find((item) => item.id === src.webhookId)
    if (!store || !hook?.callbackUrl) return
    const secret = store.secret(hook.id)
    if (!secret) return
    const result = request.summary === null ? null : cutText(request.summary, WEBHOOK_RESULT_CHARS)
    const body = Buffer.from(
      JSON.stringify({
        deliveryId: src.deliveryId ?? null,
        entryId: hook.id,
        key: src.webhookKey ?? null,
        status: request.status === 'delivered' ? 'done' : request.status,
        result,
        // A call that opened no work comes with words meant for its caller.
        error: request.id === null ? request.error : outsideWorkError(request),
        finishedAt: request.endedAt ?? this.core.now(),
      }),
      'utf8',
    )
    const target = URL.parse(hook.callbackUrl)?.host ?? 'the callback address'
    const waits = store.retryMs ?? WEBHOOK_CALLBACK_RETRY_MS
    for (let attempt = 0; ; attempt++) {
      if (this.core.disposed) return
      const timestamp = Math.floor(this.core.now() / 1000)
      let problem: string
      try {
        const res = await store.fetch(hook.callbackUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-kettu-timestamp': String(timestamp),
            'x-kettu-signature': signWebhookBody(secret, timestamp, body),
          },
          body: new Uint8Array(body),
          signal: AbortSignal.timeout(10_000),
        })
        if (res.ok) {
          if (this.parts.webhookCalls.markCallback(bot.id, hook.id, call, true)) {
            this.emitDeliveries(bot.id)
          }
          return
        }
        problem = `HTTP ${res.status}`
        // Only a server's failure or a busy one is worth another try.
        if (res.status < 500 && res.status !== 429) attempt = waits.length
      } catch (error) {
        problem = (error as Error).message
      }
      if (this.core.disposed) return
      if (attempt >= waits.length) {
        this.deps.log(
          'warn',
          `Webhook ${hook.id}: could not post the result to ${target}: ${problem}`,
        )
        if (this.parts.webhookCalls.markCallback(bot.id, hook.id, call, false)) {
          this.emitDeliveries(bot.id)
        }
        return
      }
      if (!(await this.sleepUntilDisposed(waits[attempt]!))) return
    }
  }

  private sleepUntilDisposed(ms: number): Promise<boolean> {
    if (this.core.disposed) return Promise.resolve(false)
    return new Promise((resolve) => {
      const done = (completed: boolean) => {
        this.retryCancels.delete(cancel)
        resolve(completed)
      }
      const timer = setTimeout(() => done(true), ms)
      timer.unref?.()
      const cancel = () => {
        clearTimeout(timer)
        done(false)
      }
      this.retryCancels.add(cancel)
    })
  }

  /** Stops the retries waiting to send a result again. */
  dispose(): void {
    for (const cancel of this.retryCancels) cancel()
    this.retryCancels.clear()
  }
}
