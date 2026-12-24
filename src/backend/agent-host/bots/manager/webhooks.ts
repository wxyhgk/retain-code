// A Bot's webhook entries: created and changed, their calls checked, routed to work, and the
// results sent back.

import { grantLevelForTarget } from '@shared/bot-grants'
import {
  type Bot,
  BOT_MAX_WEBHOOKS,
  BOT_TERMINAL_STATUSES,
  BOT_WEBHOOK_DELIVERIES_KEPT,
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_NAME_CHARS,
  type BotRequest,
  type BotView,
  type BotWebhook,
  type BotWebhookCause,
  type BotWebhookDelivery,
  type BotWebhookInput,
  cleanBotWebhookAuthHeader,
  cleanBotWebhookUrl,
  isBotGrantLevel,
  isBotPrivate,
  isBotWebhookAuthMode,
  parseBotChannelProject,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import { PRODUCT_NAME } from '@shared/product'
import { HostError, invalidParams, notFound } from '../../errors'
import { t } from '../../i18n'
import type { BotRuntimeState } from '../storage'
import {
  checkWebhookAuth,
  newWebhookId,
  newWebhookSecret,
  signWebhookBody,
  type WebhookAnswer,
  type WebhookCall,
  webhookData,
  webhookPrompt,
} from '../webhooks'
import type { BotCore } from './core'
import type { BotManagerDeps, BotWebhookDeps } from './deps'
import { ASKED_CHARS, byKey, isQueueFull } from './helpers'
import type { BotParts } from './parts'
import { WatchedMap } from './watched'

/** A webhook call is answered by then, before the connector's 10 seconds run out. */
const WEBHOOK_ANSWER_MS = 7_000

/** How long a Kettu signature is remembered, so the same signed call opens no second session. */
const WEBHOOK_SEEN_MS = 10 * 60_000

/** Waits before each further try of a callback; there are as many tries as waits plus one. */
const WEBHOOK_CALLBACK_RETRY_MS = [2_000, 10_000]

/** The most of a final reply a callback carries. */
const WEBHOOK_RESULT_CHARS = 100_000

/** A header's value as one short token, or null for none. */
function headerToken(value: string | undefined): string | null {
  const text = value?.trim() ?? ''
  return text.length > 0 && text.length <= 200 ? text : null
}

function queryToken(query: string | undefined, name: string): string | null {
  if (!query) return null
  return headerToken(new URLSearchParams(query).get(name) ?? undefined)
}

/** What a webhook call came to: the answer for the caller and the work it led to. */
interface RoutedWebhookCall {
  answer: WebhookAnswer
  outcome?: BotWebhookDelivery['outcome']
  requestId?: string
  /** Why the call was turned down, kept in the list in place of the answer's text. */
  cause?: BotWebhookCause
}

/** A webhook entry's fields with `input` applied over `current`, checked. */
function webhookFields(input: Partial<BotWebhookInput>, current: BotWebhook | null): WebhookFields {
  const name = input.name !== undefined ? input.name.trim() : (current?.name ?? '')
  if (!name || name.length > BOT_WEBHOOK_NAME_CHARS) {
    throw invalidParams(`A webhook name must be 1 to ${BOT_WEBHOOK_NAME_CHARS} characters.`)
  }
  const instruction =
    input.instruction !== undefined ? input.instruction.trim() : (current?.instruction ?? '')
  if (!instruction || instruction.length > BOT_WEBHOOK_INSTRUCTION_CHARS) {
    throw invalidParams(
      `What to do when it fires must be 1 to ${BOT_WEBHOOK_INSTRUCTION_CHARS} characters.`,
    )
  }
  const maxLevel = input.maxLevel ?? current?.maxLevel ?? 'read'
  if (!isBotGrantLevel(maxLevel)) {
    throw invalidParams('Webhook maxLevel must be read, write, commands or full.')
  }
  let callbackUrl = current?.callbackUrl ?? null
  if (input.callbackUrl !== undefined) {
    const text = input.callbackUrl?.trim() ?? ''
    callbackUrl = text ? cleanBotWebhookUrl(text) : null
    if (text && !callbackUrl) {
      throw invalidParams('The callback address must be an http or https URL without a password.')
    }
  }
  let project = current?.project ?? null
  if (input.project !== undefined) {
    project = input.project === null ? null : parseBotChannelProject(input.project)
    if (input.project !== null && !project) throw invalidParams('The project is not valid.')
  }
  const authMode = input.authMode ?? current?.authMode ?? 'signature'
  if (!isBotWebhookAuthMode(authMode)) {
    throw invalidParams('Webhook authMode must be signature, token or none.')
  }
  let authHeader = current?.authHeader ?? null
  if (input.authHeader !== undefined) {
    const text = input.authHeader?.trim() ?? ''
    authHeader = text ? cleanBotWebhookAuthHeader(text) : null
    if (text && !authHeader) {
      throw invalidParams(
        'The custom auth header name may only contain letters, digits and hyphens.',
      )
    }
  }
  const enabled = input.enabled ?? current?.enabled ?? true
  return { name, instruction, maxLevel, callbackUrl, enabled, authMode, authHeader, project }
}

type WebhookFields = Pick<
  BotWebhook,
  'name' | 'instruction' | 'maxLevel' | 'callbackUrl' | 'enabled' | 'authMode'
> & { project: BotWebhook['project'] | null; authHeader: string | null }

/** An entry with checked fields put over it; a null project goes back to the Bot's own folder. */
function withWebhookFields(
  hook: Pick<BotWebhook, 'id' | 'createdAt' | 'secretAt'> & Partial<BotWebhook>,
  fields: WebhookFields,
): BotWebhook {
  const { project, authHeader, ...rest } = fields
  const next: BotWebhook = { ...hook, ...rest }
  if (project) next.project = project
  else delete next.project
  if (authHeader) next.authHeader = authHeader
  else delete next.authHeader
  return next
}

export class BotWebhooks {
  /** The latest calls of each Bot's webhook entries, the newest first. */
  private readonly webhookDeliveries = new WatchedMap<string, BotWebhookDelivery[]>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )
  private readonly retryCancels = new Set<() => void>()
  /** Kettu signatures of webhook calls already taken, until they could no longer be valid. */
  private readonly seenSignatures = new Map<string, number>()
  /** Webhook work being started, by entry and key, which a call with the same key waits for. */
  private readonly webhookStarts = new Map<string, Promise<void>>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'platform' | 'webhooks'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'dispatch'
      | 'editing'
      | 'lifecycle'
      | 'records'
      | 'runtime'
      | 'targets'
      | 'views'
      | 'workMessages'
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

  /** Saves the Bot with its entries changed, from what it holds now, and registers the new set. */
  private async changeWebhooks(
    botId: string,
    change: (hooks: BotWebhook[]) => BotWebhook[],
  ): Promise<BotView> {
    const current = this.core.bots.get(botId)
    if (!current) throw notFound(`Bot ${botId} not found`)
    const webhooks = change(current.webhooks ?? [])
    const next: Bot = { ...current, updatedAt: this.core.now() }
    if (webhooks.length > 0) next.webhooks = webhooks
    else delete next.webhooks
    await this.parts.records.writeBot(botId, () => this.core.storage.saveBotConfig(next))
    this.core.bots.set(botId, next)
    this.deps.webhooks?.changed()
    return this.parts.views.emitBotChanged(next)
  }

  forgetWebhookSecret(entryId: string): void {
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
    if ((bot.webhooks?.length ?? 0) >= BOT_MAX_WEBHOOKS) {
      throw invalidParams(`A Bot may have at most ${BOT_MAX_WEBHOOKS} webhook entries.`)
    }
    const fields = webhookFields(input, null)
    const id = newWebhookId()
    const secret = newWebhookSecret()
    await this.webhookStore().setSecret(id, secret)
    const now = this.core.now()
    const hook = withWebhookFields({ id, createdAt: now, secretAt: now }, fields)
    const view = await this.changeWebhooks(botId, (hooks) => [...hooks, hook])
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
    const fields = webhookFields(changes, hook)
    return this.changeWebhooks(botId, (hooks) =>
      hooks.map((item) => (item.id === webhookId ? withWebhookFields(item, fields) : item)),
    )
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
    this.changeDeliveries(botId, (list) => list.filter((item) => item.webhookId !== webhookId))
    const view = await this.changeWebhooks(botId, (hooks) =>
      hooks.filter((item) => item.id !== webhookId),
    )
    this.forgetWebhookSecret(webhookId)
    this.deps.log('info', `Webhook entry ${webhookId} removed from bot ${botId}`)
    return view
  }

  /** Changes a Bot's list of webhook calls; an empty list is dropped. */
  private changeDeliveries(
    botId: string,
    change: (list: BotWebhookDelivery[]) => BotWebhookDelivery[],
  ): boolean {
    const current = this.webhookDeliveries.get(botId) ?? []
    const next = change(current)
    if (next === current) return false
    if (next.length > 0) this.webhookDeliveries.set(botId, next)
    else this.webhookDeliveries.delete(botId)
    return true
  }

  /** Puts a call first in its entry's list, which keeps the latest few, and shows it. */
  private recordDelivery(botId: string, delivery: BotWebhookDelivery): void {
    if (this.core.disposed || !this.core.bots.has(botId)) return
    this.changeDeliveries(botId, (list) => {
      let kept = 0
      const rest = list.filter(
        (item) =>
          item.webhookId !== delivery.webhookId ||
          (item.id !== delivery.id && ++kept < BOT_WEBHOOK_DELIVERIES_KEPT),
      )
      return [delivery, ...rest]
    })
    this.emitDeliveries(botId)
  }

  /** Notes whether the result of the work a call started reached its callback address. */
  private markDeliveryCallback(botId: string, requestId: string, sent: boolean): void {
    const changed = this.changeDeliveries(botId, (list) => {
      const at = list.findIndex((item) => item.requestId === requestId && item.outcome === 'opened')
      if (at === -1) return list
      const next = [...list]
      next[at] = { ...next[at]!, callback: sent ? 'sent' : 'failed' }
      return next
    })
    if (changed) this.emitDeliveries(botId)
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
   * one work session per call, or the open one of a call with the same key. The answer comes
   * within the connector's wait even while the session still starts; a later failure goes to
   * the callback address. Every call to a known entry is listed on its page with the answer.
   */
  async handleWebhookCall(call: WebhookCall): Promise<WebhookAnswer> {
    await this.parts.lifecycle.load()
    const found = this.findWebhook(call.entryId)
    if (!found) return { status: 'rejected', reason: 'No webhook entry has this address.' }
    const { bot, hook } = found
    const at = call.receivedAt > 0 ? call.receivedAt : this.core.now()
    // The list keeps a cause it can say in the user's language, not the caller's English text.
    const record = (answer: WebhookAnswer, routed?: RoutedWebhookCall) =>
      this.recordDelivery(bot.id, {
        id: call.deliveryId,
        webhookId: hook.id,
        at,
        status: answer.status,
        ...(answer.status === 'rejected' && routed?.cause ? { cause: routed.cause } : {}),
        ...(routed?.outcome ? { outcome: routed.outcome } : {}),
        ...(routed?.requestId ? { requestId: routed.requestId } : {}),
      })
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
    if (!hook.enabled) return refuse('off', `${hook.name} is off.`)
    if (bot.paused) {
      await this.parts.editing.recordPausedCall(bot, {
        source: 'webhook',
        title: hook.name,
        chatTitle: null,
        text: hook.instruction,
      })
      return refuse('paused', t('bot.channel.reply.paused', { name: bot.name }))
    }
    if (isBotPrivate(bot)) {
      return refuse('private', t('bot.channel.reply.privateOnly', { name: bot.name }))
    }
    if (hook.project && !this.webhookProjectGranted(bot, hook.project)) {
      return refuse('grant_gone', `${bot.name} no longer has a grant for ${hook.project.name}.`)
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
        if (isQueueFull(error)) {
          return { answer: { status: 'rejected', reason: error.message }, cause: 'queue_full' }
        }
        if (error instanceof HostError && error.code === 'conflict') {
          return { answer: { status: 'rate_limited' } }
        }
        return {
          answer: { status: 'rejected', reason: (error as Error).message },
          cause: 'start_failed',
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

  /** Whether a webhook's project is still in the Bot's grants; one-time grants never count. */
  private webhookProjectGranted(bot: Bot, project: NonNullable<BotWebhook['project']>): boolean {
    const known =
      project.hostId === null
        ? this.deps.platform
        : this.parts.targets.knownTargets().find((item) => item.hostId === project.hostId)?.platform
    // A computer not seen yet is checked as each system would compare its paths.
    const platforms: Platform[] = known ? [known] : ['linux', 'darwin', 'win32']
    return platforms.some((platform) =>
      (['project', 'extra_folder'] as const).some(
        (source) =>
          grantLevelForTarget(
            bot.grants,
            [],
            { hostId: project.hostId, path: project.path, source },
            platform,
          ) !== null,
      ),
    )
  }

  /** The open work of an entry that a call with this key joins. */
  private openWebhookWork(botId: string, webhookId: string, key: string): BotRequest | undefined {
    return [...this.core.requests.values()].find(
      (r) =>
        r.botId === botId &&
        r.source.kind === 'webhook' &&
        r.source.webhookId === webhookId &&
        r.source.webhookKey === key &&
        !r.parentRequestId &&
        r.archivedAt === null &&
        !BOT_TERMINAL_STATUSES.has(r.status),
    )
  }

  private async routeWebhookCall(
    bot: Bot,
    hook: BotWebhook,
    call: WebhookCall,
    redactSecret: string | null,
  ): Promise<RoutedWebhookCall> {
    const key = headerToken(call.headers['x-kettu-key']) ?? queryToken(call.query, 'kettu_key')
    const deliveryKey =
      headerToken(call.headers['x-github-delivery']) ??
      headerToken(call.headers['x-kettu-delivery'])
    // GitHub (and callers passing X-Kettu-Delivery) reuse the delivery id across retries.
    const dedupKey = deliveryKey ? `webhook:${hook.id}:${deliveryKey}` : null
    const delivered = dedupKey
      ? [...this.core.requests.values()].find(
          (r) => r.dedupKey === dedupKey && r.status === 'delivered',
        )
      : undefined
    if (delivered) {
      return { answer: { status: 'accepted' }, outcome: 'repeat', requestId: delivered.id }
    }
    const slot = key ? `${hook.id}\n${key}` : null
    const starting = slot ? this.webhookStarts.get(slot) : undefined
    if (starting) await starting
    const open = key ? this.openWebhookWork(bot.id, hook.id, key) : undefined
    if (open) {
      await this.joinWebhookWork(open, hook, call, key, redactSecret)
      return { answer: { status: 'accepted' }, outcome: 'joined', requestId: open.id }
    }
    const started = this.parts.dispatch.dispatch({
      botId: bot.id,
      ...(hook.project
        ? { targetHostId: hook.project.hostId, projectPath: hook.project.path }
        : { targetHostId: null, projectPath: '', workspace: true }),
      title: hook.name,
      prompt: webhookPrompt({
        bot,
        role: (await this.parts.records.refreshRole(bot.id)).markdown.trim(),
        hook,
        call,
        key,
        redactSecret,
      }),
      ...(dedupKey ? { dedupKey } : {}),
      source: {
        kind: 'webhook',
        webhookId: hook.id,
        webhookKey: key,
        deliveryId: call.deliveryId,
        channelTitle: hook.name,
        senderLabel: hook.name,
        asked: hook.instruction.trim().slice(0, ASKED_CHARS),
      },
    })
    if (slot) {
      const settled = started.then(
        () => undefined,
        () => undefined,
      )
      this.webhookStarts.set(slot, settled)
      void settled.then(() => {
        if (this.webhookStarts.get(slot) === settled) this.webhookStarts.delete(slot)
      })
    }
    const request = await started
    if (request.status === 'failed') {
      void this.sendWebhookResult(bot, request)
      return {
        answer: { status: 'rejected', reason: request.error ?? 'The work could not start.' },
        outcome: 'opened',
        requestId: request.id,
        cause: 'start_failed',
      }
    }
    return { answer: { status: 'accepted' }, outcome: 'opened', requestId: request.id }
  }

  /** Hands a call with the same key to the open work as data, or adds it to work yet to start. */
  private async joinWebhookWork(
    request: BotRequest,
    hook: BotWebhook,
    call: WebhookCall,
    key: string | null,
    redactSecret: string | null,
  ): Promise<void> {
    const data = `Another call to this webhook entry arrived.\n\n${webhookData(call, key, { authHeader: hook.authHeader, redactSecret })}`
    if (request.sessionId) {
      await this.parts.workMessages.sendToWorkSession(request.id, data)
      return
    }
    request.prompt = `${request.prompt}\n\n${data}`
    request.updatedAt = this.core.now()
    await this.parts.records.persistRequests()
  }

  /**
   * Posts how the work of a call ended to the entry's callback address, signed like a call with
   * the entry's secret; a few tries, then the failure is only logged.
   */
  async sendWebhookResult(bot: Bot, request: BotRequest): Promise<void> {
    const src = request.source
    const store = this.deps.webhooks
    const hook = bot.webhooks?.find((item) => item.id === src.webhookId)
    if (!store || !hook?.callbackUrl) return
    const secret = store.secret(hook.id)
    if (!secret) return
    const result = request.summary?.slice(0, WEBHOOK_RESULT_CHARS) ?? null
    const body = Buffer.from(
      JSON.stringify({
        deliveryId: src.deliveryId ?? null,
        entryId: hook.id,
        key: src.webhookKey ?? null,
        status: request.status === 'delivered' ? 'done' : request.status,
        result,
        error: request.error,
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
          this.markDeliveryCallback(bot.id, request.id, true)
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
        this.markDeliveryCallback(bot.id, request.id, false)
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

  /** Takes back the calls the runtime file kept, of the entries the Bots still have. */
  restoreRuntime(runtime: BotRuntimeState): void {
    this.webhookDeliveries.clear()
    for (const [botId, deliveries] of Object.entries(runtime.webhookDeliveries)) {
      const hooks = new Set((this.core.bots.get(botId)?.webhooks ?? []).map((hook) => hook.id))
      const kept = deliveries.filter((delivery) => hooks.has(delivery.webhookId))
      if (kept.length > 0) this.webhookDeliveries.set(botId, kept)
    }
  }

  /** The calls the runtime file keeps. */
  runtimeState(): Pick<BotRuntimeState, 'webhookDeliveries'> {
    return { webhookDeliveries: byKey(this.webhookDeliveries, (items) => [...items]) }
  }

  /** Stops the retries waiting to send a result again. */
  dispose(): void {
    for (const cancel of this.retryCancels) cancel()
    this.retryCancels.clear()
  }

  /** The latest calls of a Bot's webhook entries, the newest first. */
  deliveriesOf(botId: string): BotWebhookDelivery[] {
    return this.webhookDeliveries.get(botId) ?? []
  }

  forgetDeliveries(botId: string): void {
    this.webhookDeliveries.delete(botId)
  }
}
