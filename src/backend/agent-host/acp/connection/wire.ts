// The client side of the connection: the handlers that answer the agent, the traffic it records,
// and the questions agy asks in cards.

import {
  type AnyMessage,
  client,
  type ClientConnection,
  type ClientRequestContext,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  methods,
  RequestError,
  type SessionNotification,
  type Stream,
} from '@agentclientprotocol/sdk/unstable'
import { askInCard, asksQuestions, describeAgyForm, OpenAsks } from '../agy-questions'
import { readHermesSessionModelState, SESSION_MODELS_META } from '../hermes-config'
import { checkedUpdate, inbound, PLAIN_UPDATE } from '../inbound'
import {
  GOOSE_SESSION_UPDATE,
  KNOWN_UPDATES,
  mapAuthStatus,
  mapReportedAuthStatus,
} from '../mapper'
import { requestUrlElicitation } from '../sign-in'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'
import { describeOmpForm } from '../omp-elicitation'
import { parseAcpRetryUpdate } from '../agy-stream-retry'
import { ROUTER_CAPABILITIES_NOTIFICATION } from '../agy-access'
import { UnsupportedQuestionError } from '../../connection'
import { askDroidInCard, describeDroidForm } from '../droid-questions'

/** The `sessionUpdate` of a `session/update` notification the SDK does not know, or null. */
function unknownVariant(message: AnyMessage): string | null {
  if (!('method' in message) || message.method !== 'session/update' || 'id' in message) return null
  const params = message.params as { update?: { sessionUpdate?: unknown } } | undefined
  const variant = params?.update?.sessionUpdate
  if (typeof variant !== 'string') return null
  return KNOWN_UPDATES.has(variant) ? null : variant
}

export class AcpWire {
  private readonly openAsks = new OpenAsks()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks' | 'transport'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<
      AcpParts,
      'agyModels' | 'auth' | 'hidden' | 'omp' | 'permissions' | 'turns' | 'updates' | 'waits'
    >,
  ) {}

  /**
   * 兼容部分 ACP 服务端（如 CodeBuddy 2.189+ 积分结算帧）发出的省略 `used`/`size` 的
   * `usage_update` 通知：在进入 ACP SDK Zod 校验前补 0 并打上省略标记，防止被 SDK 拒为 -32602，
   * 随后由 `mapSessionUpdate` 识别标记并保留已有上下文计数。
   */
  private normalizeIncomingMessage(message: AnyMessage): AnyMessage {
    if (!('method' in message) && 'result' in message) {
      const result = message.result
      if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
        const record = result as Record<string, unknown>
        const models = readHermesSessionModelState(record.models)
        if (models) {
          const meta =
            typeof record._meta === 'object' &&
            record._meta !== null &&
            !Array.isArray(record._meta)
              ? { ...(record._meta as Record<string, unknown>) }
              : {}
          if (!(SESSION_MODELS_META in meta)) {
            meta[SESSION_MODELS_META] = models
            return {
              ...message,
              result: {
                ...record,
                _meta: meta,
              },
            } as AnyMessage
          }
        }
      }
      return message
    }
    if (!('method' in message) || message.method !== methods.client.session.update) return message
    const params = message.params as {
      sessionId?: unknown
      update?: Record<string, unknown>
    } | null
    const update = params?.update
    if (!update || typeof update !== 'object' || update.sessionUpdate !== 'usage_update') {
      return message
    }
    const missingUsed = typeof update.used !== 'number'
    const missingSize = typeof update.size !== 'number'
    if (!missingUsed && !missingSize) return message
    const meta =
      typeof update._meta === 'object' && update._meta !== null
        ? { ...(update._meta as Record<string, unknown>) }
        : {}
    if (missingUsed) meta['sh.kettu/omittedUsed'] = true
    if (missingSize) meta['sh.kettu/omittedSize'] = true
    return {
      ...message,
      params: {
        ...params,
        update: {
          ...update,
          ...(missingUsed ? { used: 0 } : {}),
          ...(missingSize ? { size: 0 } : {}),
          _meta: meta,
        },
      },
    } as AnyMessage
  }

  /** Records traffic, and drops update variants the SDK's schema would reject noisily. */
  private tap(stream: Stream): Stream {
    const hooks = this.deps.hooks
    const readable = inbound(
      stream.readable,
      (message) => {
        hooks.traffic('in', message)
        const variant = unknownVariant(message)
        if (variant) {
          const params = (message as { params: { sessionId?: unknown; update?: unknown } }).params
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : null
          const retry = parseAcpRetryUpdate(params.update)
          if (retry && sessionId) {
            this.core.deliverModelRetry(sessionId, retry)
            return null
          }
          hooks.ignored(sessionId, `session update ${variant}`)
          return null
        }
        return this.normalizeIncomingMessage(message)
      },
      // Antigravity marks its warnings and suggestions by the chunk.
      () => !this.core.agy,
    )
    const writer = stream.writable.getWriter()
    const writable = new WritableStream<AnyMessage>({
      write: (message) => {
        hooks.traffic('out', message)
        if (
          this.parts.auth.signingIn() &&
          'method' in message &&
          message.method === methods.agent.authenticate
        ) {
          if ('id' in message) this.parts.auth.noteSignInRequest(String(message.id))
        }
        return writer.write(message)
      },
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    })
    return { readable, writable }
  }

  /** Builds the client that answers the agent, and connects it to the agent's stream. */
  connect(): ClientConnection {
    const hooks = this.deps.hooks
    const updated = ({ sessionId, update }: SessionNotification): void => {
      this.openAsks.ended(sessionId, update)
      this.parts.updates.deliver(sessionId, update)
    }
    const app = client({ name: 'Kettu' })
      .onNotification(PLAIN_UPDATE, checkedUpdate, (ctx) => updated(ctx.params))
      .onNotification(methods.client.session.update, (ctx) => updated(ctx.params))
      .onRequest(methods.client.session.requestPermission, (ctx) =>
        this.parts.permissions.requestPermission(ctx),
      )
      .onRequest(methods.client.elicitation.create, (ctx) => this.elicit(ctx))
      // The sign-in's own `authenticate` answers once it is done.
      .onNotification(methods.client.elicitation.complete, () => {})
      .onNotification(
        'auth/status_update',
        (params: unknown) => params,
        (ctx) => {
          const status = mapReportedAuthStatus(ctx.params)
          if (!status) hooks.ignored(null, 'auth/status_update with an unknown shape')
          else {
            hooks.authState?.(status.state)
            if (status.account) hooks.account(status.account)
          }
        },
      )
      .onNotification(
        '_auth/status_update',
        (params: unknown) => params,
        (ctx) => {
          const account = mapAuthStatus(ctx.params)
          if (account) hooks.account(account)
          else hooks.ignored(null, '_auth/status_update with an unknown shape')
        },
      )
      // Only its per-call usage is read; its status, context and voice updates are not shown.
      .onNotification(
        GOOSE_SESSION_UPDATE,
        (params: unknown) => params,
        (ctx) => this.parts.turns.countGooseCall(ctx.params),
      )
      .onNotification(
        ROUTER_CAPABILITIES_NOTIFICATION,
        (params: unknown) => params,
        (ctx) => this.parts.agyModels.applyRouterCapabilities(ctx.params),
      )
      .onNotification('*', (ctx) => {
        // `$/cancel_request` is handled by the SDK itself before it reaches here.
        if (!ctx.method.startsWith('$/')) hooks.ignored(null, `notification ${ctx.method}`)
      })
    return app.connect(this.tap(this.deps.transport.stream))
  }

  /** Answers `elicitation/create`: agy's and OMP's questions in cards, or a sign-in's page. */
  async elicit(
    ctx: ClientRequestContext<CreateElicitationRequest>,
  ): Promise<CreateElicitationResponse> {
    const hooks = this.deps.hooks
    const sessionId = (ctx.params as { sessionId?: unknown }).sessionId
    // agy's questions are shown in the question card, in the session they were asked in.
    const asked = typeof sessionId === 'string' ? this.core.targets.get(sessionId) : undefined
    if (
      this.core.agy &&
      asksQuestions(this.core.version) &&
      asked &&
      typeof sessionId === 'string'
    ) {
      this.parts.waits.onAgyCardStart(sessionId)
      try {
        const answer = await this.openAsks.run(ctx.params, ctx.signal, (signal) =>
          askInCard(ctx.params, asked, signal, this.core.version, (message) =>
            hooks.log('info', message, { sessionId }),
          ),
        )
        if (answer) return answer
      } catch (error) {
        if (error instanceof UnsupportedQuestionError) {
          throw RequestError.invalidParams(undefined, error.message)
        }
        throw error
      } finally {
        this.parts.waits.onAgyCardEnd(sessionId)
      }
      if (ctx.params.mode === 'form') {
        const info = describeAgyForm(ctx.params)
        const detail = `unrecognized agy form elicitation (toolCallId=${info.toolCallId ?? 'none'}, keys=${info.keys.join(',') || 'none'})`
        hooks.ignored(sessionId, detail)
        hooks.log('warn', detail, {
          sessionId,
          toolCallId: info.toolCallId,
          keys: info.keys,
        })
        // Returning an RPC error lets agy 1.5.28+ fall back to asking the question in chat
        // instead of silently marking all questions skipped via `{ action: 'decline' }`.
        if (info.toolCallId !== null) {
          throw RequestError.invalidParams(undefined, detail)
        }
        return { action: 'decline' }
      }
    }
    if (
      this.core.agy &&
      asksQuestions(this.core.version) &&
      !asked &&
      typeof sessionId === 'string' &&
      this.parts.hidden.collectors.has(sessionId) &&
      ctx.params.mode === 'form'
    ) {
      const detail =
        'Interactive question cards are unavailable in hidden sessions; ask in plain text instead.'
      hooks.log('info', `agy hidden session ${sessionId} form elicitation rejected`)
      throw RequestError.invalidParams(undefined, detail)
    }
    if (this.core.omp && asked && typeof sessionId === 'string') {
      let ompResponse: CreateElicitationResponse | null
      try {
        ompResponse = await this.parts.omp.handleOmpElicitation(
          sessionId,
          ctx.params,
          asked,
          ctx.signal,
        )
      } catch (error) {
        if (error instanceof UnsupportedQuestionError) {
          throw RequestError.invalidParams(undefined, error.message)
        }
        throw error
      }
      if (ompResponse) return ompResponse
      if (ctx.params.mode === 'form') {
        const info = describeOmpForm(ctx.params)
        const detail = `unrecognized omp form elicitation (keys=${info.keys.join(',') || 'none'})`
        hooks.ignored(sessionId, detail)
        hooks.log('warn', detail, { sessionId, keys: info.keys })
        // Returning an RPC error lets OMP surface the schema mismatch as a tool error instead
        // of falsely aborting the turn as "Ask tool was cancelled by the user".
        throw RequestError.invalidParams(undefined, detail)
      }
    }
    if (this.core.droid && asked && typeof sessionId === 'string') {
      let answer: CreateElicitationResponse | null
      try {
        answer = await this.openAsks.run(ctx.params, ctx.signal, (signal) =>
          askDroidInCard(ctx.params, {
            fallbackToolCallId: `droid-elicit-${++this.parts.omp.droidElicitationSeq}`,
            target: asked,
            signal,
            agentName: this.deps.hooks.name,
            log: (message) => hooks.log('info', message, { sessionId }),
          }),
        )
      } catch (error) {
        if (error instanceof UnsupportedQuestionError) {
          throw RequestError.invalidParams(undefined, error.message)
        }
        throw error
      }
      if (answer) return answer
      if (ctx.params.mode === 'form') {
        const info = describeDroidForm(ctx.params)
        const detail = `unrecognized droid form elicitation (toolCallId=${info.toolCallId ?? 'none'}, keys=${info.keys.join(',') || 'none'})`
        hooks.ignored(sessionId, detail)
        hooks.log('warn', detail, {
          sessionId,
          toolCallId: info.toolCallId,
          keys: info.keys,
        })
        return { action: 'decline' }
      }
    }
    // Otherwise only a sign-in's page is taken, on the client that asked for that sign-in.
    const page = requestUrlElicitation(ctx.params)
    const signIn = page ? this.parts.auth.signInFor(page.requestId) : undefined
    if (!page || !signIn) {
      hooks.ignored(
        typeof sessionId === 'string' ? sessionId : null,
        `elicitation/create (${String(ctx.params.mode)}) outside a sign-in`,
      )
      return { action: 'decline' }
    }
    if (signIn.signal.aborted) return { action: 'cancel' }
    signIn.openLink(page.url)
    return { action: 'accept' }
  }
}
