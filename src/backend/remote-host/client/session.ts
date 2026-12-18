// One connection to a host past its handshake: its welcome, then the host protocol around it.

import type { ChannelMessage } from '@shared/remote/channel'
import { normalizeDeviceName } from '@shared/remote/device'
import type { DeviceChannel } from '@shared/remote/device-channel'
import {
  DEVICE_KEEPALIVE,
  DEVICE_RELAY_KEEPALIVE,
  Keepalive,
  KEEPALIVE_VERSION,
  keepaliveMessage,
  type KeepaliveTimings,
  type Ping,
  type Pong,
} from '@shared/remote/keepalive'
import {
  type ClosingReason,
  type DirectAddress,
  parseAddresses,
  parseClosing,
  parseHostRenamed,
  parseWelcome,
  type Welcome,
} from '@shared/remote/protocol'
import { BYTES_FEATURE } from '@shared/remote/streams'
import type { LogFn } from '../../agent-host/storage'
import type { Via } from '../dial'
import type { RequestWire } from '../link-requests'
import { MAX_QUEUED } from './shared'

export type SessionEnd = { welcomed: boolean; reason: ClosingReason | null }

export interface SessionHandlers {
  welcomed(welcome: Welcome): void
  addresses(addresses: DirectAddress[]): void
  renamed(name: string): void
  hostRenamed(name: string): void
  /**
   * The host protocol's messages and stream bytes, and the channel's own the session does not
   * read itself; until a handler takes them they wait, as while a pairing is being added.
   */
  message?(message: ChannelMessage): void
  ended(end: SessionEnd): void
}

/** One connection to a host past its handshake: its welcome, then the host protocol around it. */
export class HostSession {
  welcome: Welcome | null = null
  private handlers: SessionHandlers = IGNORED
  private reason: ClosingReason | null = null
  private readonly waiting: ChannelMessage[] = []
  private over = false
  private timer: ReturnType<typeof setTimeout> | null = null
  /** From version 3, notices a host that stopped answering on an open connection. */
  private keepalive: Keepalive | null = null
  private waitingRequests = false
  private pingedAt: number | null = null
  private takenOver = false
  /** 尚未交接给 HostLink 前发出的内部控制 RPC（固定 id=0，不推进服务端 lastRequest）。 */
  private pendingPreCall: ((answer: { result: unknown } | { error: string }) => void) | null = null
  /** 交接给 HostLink 前已在本会话内消费掉的 outbox 消息数，供交接后精确对齐 ack 序号。 */
  private preConsumed = 0

  constructor(
    readonly channel: DeviceChannel,
    readonly via: Via,
    private readonly log: LogFn,
    private readonly timings: KeepaliveTimings = 'relay' in via
      ? DEVICE_RELAY_KEEPALIVE
      : DEVICE_KEEPALIVE,
    /** A ping's round trip on this connection. */
    private readonly rtt?: (ms: number) => void,
    /** Early non-destructive path compare callback for waiting relay requests. */
    private readonly earlyCompare?: () => void,
  ) {}

  get open(): boolean {
    return this.welcome !== null && !this.over
  }

  /** True while a keepalive ping is outstanding with no traffic heard since it was sent. */
  get pingPending(): boolean {
    return this.keepalive?.pingPending ?? false
  }

  /** Updates whether this session currently has requests waiting for an answer. */
  setWaiting(waiting: boolean): void {
    this.waitingRequests = waiting
    this.keepalive?.setWaiting(waiting)
  }

  /**
   * Reads the host's messages from here on, the ones already waiting first, so `handlers` are set
   * before any arrives. Without a welcome within `welcomeTimeoutMs` the connection ends; null
   * waits as long as the host's owner takes to decide on a pairing. A connection taken over from
   * aside skips what came on it before the welcome: the host's standby notice, or what the session
   * sent there before, which the host sends again after it.
   */
  start(handlers: SessionHandlers, welcomeTimeoutMs: number | null, takenOver = false): void {
    this.handlers = handlers
    this.takenOver = takenOver
    if (welcomeTimeoutMs !== null) {
      this.timer = setTimeout(() => {
        if (!this.welcome) this.channel.close()
      }, welcomeTimeoutMs)
    }
    this.channel.onMessage((value) => this.receive(value))
    this.channel.onBytes((stream, data) => {
      this.keepalive?.heard()
      this.pass({ kind: 'bytes', stream, data })
    })
    void this.channel.closed.then(() => this.end())
  }

  /** Hands the session to whoever takes it from here, as a link takes a pairing's. */
  handOver(handlers: SessionHandlers): void {
    this.handlers = handlers
    if (!handlers.message) return
    for (const message of this.waiting.splice(0)) handlers.message(message)
  }

  /** 读取并清零交接前消费掉的 outbox 消息计数，由 HostLink.adopt 同步给 ack 追踪器。 */
  consumePreCount(): number {
    const count = this.preConsumed
    this.preConsumed = 0
    return count
  }

  /**
   * 在会话尚未交接给 HostLink 时发起单次管理 RPC（使用 id=0，不影响后续 LinkRequests 的正整数 id）。
   * 仅串行调用，用于新加设备时的 `account.attach` 与满额回滚时的 `remote.removeDevice`。
   */
  callBeforeAdopt(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<{ result: unknown } | { error: string }> {
    if (!this.open || this.pendingPreCall) return Promise.resolve({ error: 'unavailable' })
    return new Promise((resolve) => {
      const finish = (answer: { result: unknown } | { error: string }): void => {
        if (this.pendingPreCall !== finish) return
        this.pendingPreCall = null
        clearTimeout(timer)
        resolve(answer)
      }
      const timer = setTimeout(() => finish({ error: 'timeout' }), timeoutMs)
      this.pendingPreCall = finish
      this.send({ type: 'request', id: 0, method, params })
    })
  }

  send(value: unknown): void {
    this.channel.send(value).catch((error: unknown) => {
      this.log('warn', `A message for a host could not be sent: ${(error as Error).message}`)
    })
  }

  /** What main's requests go on while this session is the link's. */
  wire(): RequestWire {
    const { channel } = this
    return {
      send: (value) => this.send(value),
      sendBytes: (stream, data) => channel.sendBytes(stream, data),
      buffered: () => channel.buffered(),
      drained: () => channel.drained(),
      bytes: this.welcome?.features.includes(BYTES_FEATURE) ?? false,
    }
  }

  close(): void {
    this.channel.close()
  }

  /** Pings now, as after the network changed, so a connection that went is noticed soon. */
  pingNow(): void {
    this.keepalive?.pingNow()
  }

  /**
   * Gives the connection up without ending it, as a move does with the one it leaves: nothing more
   * is read or handled here, and its end is not the session's.
   */
  release(): DeviceChannel {
    this.over = true
    if (this.timer) clearTimeout(this.timer)
    this.keepalive?.stop()
    this.waiting.length = 0
    this.handlers = IGNORED
    return this.channel
  }

  private receive(value: unknown): void {
    if (this.over) return
    if (this.keepalive) {
      this.keepalive.heard()
      const own = keepaliveMessage(value)
      if (own === 'ping') this.send({ type: 'pong' } satisfies Pong)
      if (own === 'pong' && this.pingedAt !== null) {
        this.rtt?.(Date.now() - this.pingedAt)
        this.pingedAt = null
      }
      if (own) return
    }
    const type = (value as { type?: unknown } | null)?.type
    if (type === 'closing') {
      this.reason = parseClosing(value)?.reason ?? null
      return
    }
    if (!this.welcome) {
      const welcome = parseWelcome(value)
      if (!welcome) {
        if (this.takenOver) return
        this.log('warn', 'A host answered the hello with something that is no welcome')
        return this.channel.close()
      }
      this.welcome = welcome
      if (this.timer) clearTimeout(this.timer)
      if (welcome.protocol >= KEEPALIVE_VERSION) {
        this.keepalive = new Keepalive({
          ...this.timings,
          ping: () => {
            this.pingedAt = Date.now()
            this.send({ type: 'ping' } satisfies Ping)
          },
          ...(this.earlyCompare ? { earlyCompare: () => this.earlyCompare?.() } : {}),
          // Ended now as if the network went, so the link reconnects and resumes the session: a
          // stopped host never finishes the close.
          silent: () => {
            this.log('warn', 'A host stopped answering; connecting again')
            this.channel.close()
            this.end()
          },
        })
        if (this.waitingRequests) this.keepalive.setWaiting(true)
      }
      return this.handlers.welcomed(welcome)
    }
    const fields = value as Record<string, unknown>
    if (type === 'addresses') this.handlers.addresses(parseAddresses(fields.addresses))
    else if (type === 'renamed') {
      const name = normalizeDeviceName(fields.name)
      if (name) this.handlers.renamed(name)
    } else if (type === 'host.renamed') {
      const name = parseHostRenamed(value)
      if (name) this.handlers.hostRenamed(name)
    }
    // The link counts these too, and keeps the session's own from main.
    this.pass({ kind: 'json', value })
  }

  private pass(message: ChannelMessage): void {
    if (this.over || !this.welcome) return
    // 拦截交接前内部 RPC（id=0）的响应并计入已消费 outbox 计数，其他消息保留给 HostLink。
    if (this.pendingPreCall && message.kind === 'json') {
      const value = message.value as {
        type?: unknown
        id?: unknown
        result?: unknown
        error?: unknown
      } | null
      if (value && value.id === 0 && (value.type === 'response' || value.type === 'error')) {
        this.preConsumed++
        const resolve = this.pendingPreCall
        if (value.type === 'response') resolve({ result: value.result })
        else {
          const code = (value.error as { code?: unknown } | undefined)?.code
          resolve({ error: typeof code === 'string' ? code : 'internal' })
        }
        return
      }
    }
    if (this.handlers.message) this.handlers.message(message)
    else if (this.waiting.length < MAX_QUEUED) this.waiting.push(message)
  }

  private end(): void {
    if (this.over) return
    this.over = true
    if (this.timer) clearTimeout(this.timer)
    this.keepalive?.stop()
    this.waiting.length = 0
    this.pendingPreCall?.({ error: 'closed' })
    this.handlers.ended({ welcomed: this.welcome !== null, reason: this.reason })
  }
}

export const IGNORED: SessionHandlers = {
  welcomed: () => {},
  addresses: () => {},
  renamed: () => {},
  hostRenamed: () => {},
  ended: () => {},
}
