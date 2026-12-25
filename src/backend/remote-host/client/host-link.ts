// The connection to one known host, tried again with backoff until it is forgotten: its session,
// the paths it compares and moves to, and main's port for it.

import type { BrowserForward } from '@shared/browser'
import { Acknowledger } from '@shared/remote/acks'
import { addressKey } from '@shared/remote/address'
import type { ChannelMessage } from '@shared/remote/channel'
import { DATA_LANE_FEATURE } from '@shared/remote/data-lane'
import { type DeviceChannel, startDeviceChannel } from '@shared/remote/device-channel'
import {
  type HostConnection,
  type KnownHost,
  mergeHostAliases,
  type RelayProblem,
  type SshRoute,
  type WslPauseReason,
  type WslStartupMode,
  type WslRoute,
} from '@shared/remote/hosts'
import { isP2pMessage, P2P_DATA_FEATURE, P2P_FEATURE, parseP2p } from '@shared/remote/p2p'
import {
  CompareTimer,
  effectiveRtt,
  failurePenalty,
  MOVE_RATIO,
  type PathRef,
  PathTimes,
  PROBE_TIMEOUT_MS,
  rankPaths,
  shouldMove,
} from '@shared/remote/paths'
import {
  type DirectAddress,
  type Hello,
  type Pace,
  parseRelayMoved,
  RESUME_MS,
  RESUME_VERSION,
  STANDBY_FEATURE,
  type Welcome,
} from '@shared/remote/protocol'
import { hostOwnRelays } from '@shared/remote/relay'
import { parseRelayOwn, REGIONS_CHANNEL_FEATURE } from '@shared/remote/relay-regions'
import { AsideConnection } from '@shared/remote/standby'
import type { Transport } from '@shared/remote/transport'
import type { HostClient } from '../client'
import { ClientForwards } from '../client-forwards'
import { publicKeyBytes } from '../devices'
import { type Candidate, dial, pathKey, probe, type RelayRoute, type Via } from '../dial'
import { LinkRequests } from '../link-requests'
import { SSH_LOOPBACK, SshForward, type SshProblem, SETUP_TIMEOUT_MS } from '../ssh'
import { LinkDaemonAttach } from './link-daemon-attach'
import { LinkP2p } from './link-p2p'
import { HostSession, type SessionEnd, type SessionHandlers } from './session'
import { MAX_RETRY_MS, merged, WELCOME_TIMEOUT_MS, welcomeIdentity, sleep } from './shared'
import { MainPort } from '../client-main-port'
import {
  WslKeepalive,
  WslForward,
  type WslProblem,
  runWsl,
  startSystemdServiceScript,
} from '../wsl'
import { type HostRouteInfo, classifyRouteKind } from './data-lanes'

/** How long a standby has to answer the promotion with a welcome. */
const PROMOTE_TIMEOUT_MS = 5_000

/** How long after a welcome on the relay the direct addresses are tried. */
const COMPARE_AFTER_MS = 3_000

/** Anti-flap cooldown before failing back to a recovered higher-priority relay tier. */
export const FAILBACK_COOLDOWN_MS = 60_000

/** The most other relay regions a comparison tries. */
const MAX_REGION_CANDIDATES = 2

/** How long after a standby ended another is joined. */
const REJOIN_MS = 10_000

/** How often a host that turned this computer away as another account's is tried again. */
const TURNED_AWAY_MS = 10 * 60_000

/** The session's own messages, which main never hears. */
const OWN: ReadonlySet<unknown> = new Set([
  'addresses',
  'relay',
  'renamed',
  'host.renamed',
  'terminal',
  'relay.regions',
  'relay.own',
  'direct-session-learned',
])

/** How often at most a path's changing round trip sends the hosts' status again. */
const RTT_REPORT_MS = 5_000

/** The connection to one known host, tried again with backoff until it is forgotten. */
export class HostLink {
  connection: HostConnection = { state: 'connecting' }
  session: HostSession | null = null
  private trying: AbortController | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private failures = 0
  closed = false

  /** Main's port for the host's session, kept while the host keeps the session. */
  private readonly mainPort: MainPort
  /** Main's requests not answered yet, sent again when the host did not read them. */
  private readonly requests: LinkRequests
  /** The token of the last welcome, while the host keeps the session for this link to resume. */
  private resumeToken: string | null = null
  private keptTimer: ReturnType<typeof setTimeout> | null = null
  private keptUntil = 0
  /** A host reached over SSH was asked for its port since it was last online. */
  private askedPort = false
  private readonly acks = new Acknowledger((ack) => this.session?.send(ack))
  /** The host's dev servers that its agents opened in this computer's browser. */
  private readonly forwards: ClientForwards
  /** The streams this side opens, uploads and forwards alike, are odd and each above the last. */
  private streams = 1
  /** The relay that joined last, tried first next time. */
  private lastRelay: string | null = null
  /** Each path's round trips and failures, which moving to the fastest goes by. */
  private readonly times: PathTimes

  /** The round trip Settings last heard of, and when. */
  private reportedRtt: number | null = null

  private rttReportedAt = 0
  /** Timestamp of the last initial connect or route move, for 60s anti-flap failback. */
  private lastMoveAt = 0
  /** Scheduled anti-flap failback timer when running on a lower-priority relay tier. */
  private failbackTimer: ReturnType<typeof setTimeout> | null = null
  /** A connection that takes the session over, by a move or a promotion, until its welcome. */
  private taking: HostSession | null = null
  /** The connection a move left, until the host makes it the standby or it ends. */
  private aside: AsideConnection<Via> | null = null
  /** Whether the move asked the host to keep that connection as the standby. */
  private keepAside = false
  /** The relay connection kept beside a session on a path without one, once the host took it. */
  private standby: AsideConnection<Via> | null = null
  /** What the last welcome's host offers: resuming the session, and keeping a standby for it. */
  private resumable = false
  private standbys = false
  /** The last patch pace (ms) sent to the host on the current resumable session. */
  private sentPaceMs = 0
  private comparing: Promise<boolean> | null = null
  private joining = false
  private readonly compares = new CompareTimer(() => void this.compare())
  private joinTimer: ReturnType<typeof setTimeout> | null = null

  /** Active keepalive / non-systemd daemon supervisor for a local WSL 2 host. */
  private wslKeepalive: WslKeepalive | null = null

  /** Previously stopped keepalive instances that still have exiting child processes. */
  private readonly stoppingWslKeepalives = new Set<WslKeepalive>()

  /** Non-null when a local WSL 2 host is intentionally idle, manually disconnected, or tripped. */
  private wslPause: WslPauseReason | null = null

  /** The user disconnected the host: nothing but the user connects it again. */
  private paused = false

  /** Active maintenance tokens (update/uninstall); non-empty suspends auto-reconnect and keepalive respawn. */
  private readonly wslMaintenance = new Set<symbol>()
  /** Signing in a daemon that is signed in to no account, in the background. */
  private readonly daemonAttach = new LinkDaemonAttach(this)
  /** The P2P offers, the reusable peer connection and the punch backoff. */
  private readonly p2p: LinkP2p

  constructor(
    readonly client: HostClient,
    readonly id: string,
  ) {
    this.forwards = new ClientForwards({
      send: (message) => {
        if (!this.session?.open) return false
        this.session.send(message)
        return true
      },
      sendBytes: (stream, data) =>
        this.session?.open ? this.session.channel.sendBytes(stream, data) : null,
      nextStream: () => this.nextStream(),
      ...(client.options.isForwardPortReserved
        ? { isPortReserved: client.options.isForwardPortReserved }
        : {}),
      log: client.options.log,
    })
    this.mainPort = new MainPort({
      hostId: id,
      open: client.options.openMainPort,
      retryDelay: (failures) => client.retryDelay(failures),
      received: (data) => this.fromMain(data),
      log: client.options.log,
    })
    this.requests = new LinkRequests({
      toMain: (message) => this.toMain(message),
      nextStream: () => this.nextStream(),
      waitingChanged: (waiting) => this.session?.setWaiting(waiting),
      log: client.options.log,
    })
    this.times = new PathTimes(client.options.now)
    this.p2p = new LinkP2p(this)
  }

  private get host(): KnownHost | null {
    return this.client.options.hosts.get(this.id)
  }

  private get wslMaintaining(): boolean {
    return this.wslMaintenance.size > 0
  }

  private nextStream(): number {
    const stream = this.streams
    this.streams += 2
    return stream
  }

  start(): void {
    if (this.host?.removed) return this.set({ state: 'stopped', reason: 'removed' })
    if (this.folded()) {
      this.set({ state: 'stopped', reason: 'other_account' })
      // One that only turned this computer away may have signed back in since: asked quietly.
      if (!this.anotherAccount()) this.schedule(0)
      return
    }
    if (this.host?.wsl && this.host.wsl.startup !== 'on_launch') {
      this.wslPause = 'idle'
      this.set({ state: 'offline', wslPaused: 'idle' })
      return
    }
    void this.connect()
  }

  /** Whether the host is folded away as another account's, which the list leaves out. */
  private folded(): boolean {
    const host = this.host
    return host !== null && this.client.folded(host)
  }

  /** Whether the host's account, from its last welcome, is another than this computer's. */
  private anotherAccount(): boolean {
    const current = this.host && this.client.accountFor(this.host)
    const account = this.host?.account
    return current !== null && account !== undefined && account !== null && account !== current
  }

  /**
   * This computer signed in to another account, or out: a host of another account stops being
   * connected, and one of this account is tried again.
   */
  accountChanged(): void {
    if (this.closed || this.host?.removed || this.paused) return
    // 账号切换后重置存量 daemon 补登退避状态，以便新登录账号立即执行静默补登。
    this.daemonAttach.resetDaemonAttachBackoff()
    if (this.folded()) {
      if (this.stoppedFor('other_account')) return
      this.cancel()
      this.drop()
      this.lose()
      this.set({ state: 'stopped', reason: 'other_account' })
      if (!this.anotherAccount()) this.schedule(TURNED_AWAY_MS)
      return
    }
    if (!this.stoppedFor('other_account')) {
      const session = this.session
      if (session?.open && session.welcome && this.client.needsDaemonAttach(session.welcome)) {
        this.daemonAttach.scheduleDaemonAttach(session, session.welcome)
      }
      return
    }
    if (this.host?.wsl && (this.wslPause !== null || this.wslMaintaining)) return
    this.failures = 0
    this.set({ state: 'connecting' })
    void this.connect()
  }

  /**
   * The computer woke or its network changed: a host not connected is tried now, and the paths to
   * one that is are compared again, its connection pinged so one that went is noticed soon.
   */
  wake(): void {
    this.p2p.resetBackoff()
    if (this.host?.wsl && (this.wslPause !== null || this.wslMaintaining)) return
    const session = this.session
    if (this.closed || !session?.open) return this.retry()
    session.pingNow()
    this.compareSoon(0)
  }

  /** Tries now, as after the computer woke, unless the host said not to. */
  retry(): void {
    if (this.closed || this.session || this.trying || this.paused) return
    if (this.host?.wsl && (this.wslPause !== null || this.wslMaintaining)) return
    if (this.stoppedFor('removed', 'update_client', 'other_account')) return
    this.failures = 0
    this.cancel()
    void this.connect()
  }

  /**
   * Tries at once a host not connected, a try under way given up for a fresh one, and asks the
   * daemon of a host added over SSH for its port again: after its route changed, Kettu there was
   * updated, or the user asked. Settles once the try did.
   */
  async reconnectNow(): Promise<void> {
    this.askedPort = false
    if (this.host?.wsl) {
      return this.wakeWslNow()
    }
    if (this.closed || this.session || this.paused) return
    if (this.stoppedFor('removed', 'update_client', 'other_account')) return
    this.failures = 0
    this.cancel()
    await this.connect()
  }

  /** The user asked for the host again, which also ends their own disconnect. */
  async reconnectByUser(): Promise<void> {
    if (this.paused) {
      this.paused = false
      this.set({ state: 'connecting' })
    }
    await this.reconnectNow()
  }

  /** Whether the user disconnected the host and did not ask for it again. */
  get disconnected(): boolean {
    return this.paused || this.wslPause === 'disconnected'
  }

  /**
   * The user disconnects this computer from the host, which stays known: its session ends and it
   * is not tried again until they reconnect it. False for a host that is not connected to anyway.
   */
  disconnect(): boolean {
    const host = this.host
    if (this.closed || !host || host.removed || this.folded()) return false
    if (host.wsl) {
      this.disconnectWslNow()
      return true
    }
    this.paused = true
    this.cancel()
    this.drop()
    this.lose()
    this.set({ state: 'offline', disconnected: true })
    return true
  }

  /**
   * Suspends auto-reconnect, cancels pending timers/dials, and drops any live session for a local
   * WSL 2 host while update or uninstall runs.
   */
  beginWslMaintenance(): symbol {
    const token = Symbol('wsl-maintenance')
    this.wslMaintenance.add(token)
    this.cancel()
    this.drop()
    this.lose()
    if (this.host?.wsl && !this.stoppedFor('removed', 'update_client', 'other_account')) {
      this.set(
        this.wslPause !== null
          ? { state: 'offline', wslPaused: this.wslPause }
          : { state: 'offline' },
      )
    }
    return token
  }

  /**
   * Ends WSL maintenance suspension for `token`. When `resume` is true and no other maintenance
   * token remains active, resumes normal connection behavior while honoring any `wslPause`.
   */
  endWslMaintenance(token: symbol, options?: { resume?: boolean }): void {
    if (!this.wslMaintenance.delete(token)) return
    if (this.wslMaintaining || this.closed || !this.host?.wsl) return
    if (!options?.resume) return
    if (this.wslPause !== null) {
      this.set({ state: 'offline', wslPaused: this.wslPause })
      return
    }
    if (this.stoppedFor('removed', 'update_client', 'other_account')) return
    this.failures = 0
    this.askedPort = false
    this.set({ state: 'connecting' })
    void this.connect()
  }

  /** Explicitly wakes a local WSL 2 host, acquires its keepalive handle, and connects. */
  async wakeWslNow(options?: { forceRestartKeepalive?: boolean }): Promise<void> {
    if (this.closed || this.wslMaintaining) return
    const wsl = this.host?.wsl
    if (!wsl) return
    if (this.stoppedFor('removed', 'update_client', 'other_account')) return
    this.wslPause = null
    this.askedPort = false
    this.failures = 0
    this.cancel()
    if (options?.forceRestartKeepalive) {
      this.drop()
      this.lose()
      await this.stopWslKeepalive()
      if (this.closed || this.wslMaintaining || this.wslPause !== null) return
    }
    const currentWsl = this.host?.wsl
    if (!currentWsl) return
    this.ensureWslKeepalive(currentWsl).resetCircuit()
    if (this.session?.open) return
    this.set({ state: 'connecting' })
    await this.connect()
  }

  /** Explicitly disconnects a local WSL 2 host and releases Kettu's own keepalive handle. */
  disconnectWslNow(): void {
    if (this.closed || !this.host?.wsl) return
    this.wslPause = 'disconnected'
    this.cancel()
    this.drop()
    this.lose()
    this.detachWslKeepalive()
    this.set({ state: 'offline', wslPaused: 'disconnected' })
  }

  private detachWslKeepalive(): void {
    const keepalive = this.wslKeepalive
    this.wslKeepalive = null
    if (keepalive) this.trackStoppingWslKeepalive(keepalive)
  }

  private trackStoppingWslKeepalive(keepalive: WslKeepalive): void {
    keepalive.stop()
    if (!keepalive.hasLiveChildren) return
    this.stoppingWslKeepalives.add(keepalive)
    void keepalive.waitForLiveExits().finally(() => {
      this.stoppingWslKeepalives.delete(keepalive)
    })
  }

  /**
   * Releases Kettu's keepalive handle temporarily and waits for its child tree (and any
   * previously stopped keepalive children for this host) to exit, bounded by `timeoutMs`.
   */
  async stopWslKeepalive(timeoutMs: number = this.client.wslKeepaliveStopTimeoutMs): Promise<void> {
    this.detachWslKeepalive()
    if (this.stoppingWslKeepalives.size === 0) return
    const pending = [...this.stoppingWslKeepalives]
    await Promise.all(pending.map((item) => item.stopAndWait(timeoutMs)))
    for (const item of pending) {
      this.stoppingWslKeepalives.delete(item)
    }
  }

  /** Applies an updated WSL startup policy; wakes an idle host when switched to `on_launch`. */
  wslStartupChanged(startup: WslStartupMode): void {
    if (this.closed || !this.host?.wsl || this.wslMaintaining) return
    if (startup === 'on_launch' && this.wslPause === 'idle') {
      void this.wakeWslNow()
    }
  }

  private ensureWslKeepalive(route: WslRoute, adoptExisting?: WslKeepalive | null): WslKeepalive {
    if (adoptExisting && adoptExisting !== this.wslKeepalive) {
      if (this.wslKeepalive) this.trackStoppingWslKeepalive(this.wslKeepalive)
      this.wslKeepalive = adoptExisting
    }
    if (!this.wslKeepalive) {
      this.wslKeepalive = new WslKeepalive({
        program: this.client.wsl,
        distro: route.distro,
        managedRun: route.managedRun === true,
        onPid: this.client.options.onWslPid,
        onUnexpectedExit: (_code, tripped) => {
          if (this.closed || this.wslPause !== null || this.wslMaintaining) return
          if (tripped) {
            this.wslPause = 'stopped_externally'
            this.cancel()
            this.drop()
            this.lose()
            this.detachWslKeepalive()
            this.set({ state: 'offline', wslPaused: 'stopped_externally' })
            this.client.options.log(
              'warn',
              `WSL keepalive for ${route.distro} stopped externally ${3} times; pausing auto-wake`,
            )
            return
          }
          // Re-acquire keepalive if the distro restarted unexpectedly and we are still active.
          if (this.host?.wsl && !this.closed && this.wslPause === null && !this.wslMaintaining) {
            this.wslKeepalive?.ensure()
          }
        },
        now: this.client.options.now,
      })
    } else {
      this.wslKeepalive.setManagedRun(route.managedRun === true)
    }
    this.wslKeepalive.ensure()
    return this.wslKeepalive
  }

  /** Takes a pairing's welcomed session in place of the one it had, if any. */
  adopt(session: HostSession, wslKeepalive?: WslKeepalive | null): void {
    this.cancel()
    this.drop()
    this.wslPause = null
    this.paused = false
    if (this.host?.wsl) {
      this.ensureWslKeepalive(this.host.wsl, wslKeepalive)
    } else if (wslKeepalive) {
      wslKeepalive.stop()
    }
    this.lastRelay = 'relay' in session.via ? session.via.relay : null
    this.session = session
    const preConsumed = session.consumePreCount()
    // Welcomed first, so what came after the welcome counts on the new session.
    if (session.open) {
      this.welcomed(session, session.welcome!, false)
      if (session.welcome!.protocol >= RESUME_VERSION) {
        for (let i = 0; i < preConsumed; i++) this.acks.counted(0)
      }
    }
    session.handOver(this.handlersFor(session, false))
    if (!session.open) this.ended(session, { welcomed: true, reason: null })
  }

  /** The owner changed the addresses here: a host not reached is tried at them at once. */
  addressesChanged(): void {
    if (this.connection.state !== 'online') this.retry()
  }

  rename(name: string): boolean {
    if (!this.session?.open) return false
    this.session.send({ type: 'rename', name })
    return true
  }

  /** Sends the client's current outbound patch pace to this host when connected and supported. */
  syncPace(session: HostSession | null = this.session): void {
    if (!session?.open || !this.resumable) return
    const paceMs = this.client.pace()
    if (paceMs === this.sentPaceMs) return
    this.sentPaceMs = paceMs
    session.send({ type: 'pace', ms: paceMs } satisfies Pace)
  }

  /** A request of this computer's own on the host's session: its result, or why it failed. */
  async call(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<{ result: unknown } | { error: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<Record<string, unknown>>((resolve) => {
      timer = setTimeout(() => resolve({ type: 'error', error: { code: 'timeout' } }), timeoutMs)
    })
    const answer = await Promise.race([this.requests.call(method, params), late])
    clearTimeout(timer)
    if (answer.type === 'response') return { result: answer.result }
    const code = (answer.error as { code?: unknown } | undefined)?.code
    return { error: typeof code === 'string' ? code : 'internal' }
  }

  /**
   * Forwards a direct renderer window RPC request on this host's active or resumable session.
   * Returns false when the host has no open session.
   */
  sendDirectRequest(message: Record<string, unknown>): boolean {
    if (this.closed || (!this.session?.open && this.resumeToken === null)) return false
    this.requests.request(message)
    return true
  }

  /** A port on this computer that reaches `forward` on the host; null without its session. */
  forward(
    sessionId: string,
    forward: BrowserForward,
    reservedPorts?: readonly number[],
  ): Promise<number | null> {
    if (!this.mainPort.opened) return Promise.resolve(null)
    return this.forwards.listen(sessionId, forward, reservedPorts)
  }

  /** The session's page is gone, so its forwards go. */
  closeForwards(sessionId: string): void {
    this.forwards.close(sessionId)
  }

  /**
   * The Kettu relay may no longer be used, as after signing out or turning Kettu cloud off: a
   * session through it ends, as does a try that may be dialing it, and the host is tried again
   * without it.
   */
  leaveRelay(): void {
    if (this.closed) return
    // A relay of the host's owner takes no account, so a session through it goes on.
    const kettu = (via: Via): boolean =>
      'relay' in via && !(via.own !== undefined ? via.own : this.client.ownRelayUrl(via.relay))
    for (const kept of [this.aside, this.standby]) if (kept && kettu(kept.via)) kept.close()
    if (this.session && kettu(this.session.via)) return this.session.close()
    if (this.host?.relay && this.client.isOwnRelay(this.host.relay)) return
    if (this.trying) {
      this.cancel()
      this.retry()
    }
  }

  /** Forgotten, or the client stops: the connection ends and is not tried again. */
  close(): void {
    this.closed = true
    this.wslMaintenance.clear()
    this.cancel()
    this.compares.stop()
    if (this.joinTimer) clearTimeout(this.joinTimer)
    this.joinTimer = null
    this.clearFailbackTimer()
    this.daemonAttach.clearDaemonAttachTimer()
    if (this.wslKeepalive) {
      this.wslKeepalive.stop()
      this.wslKeepalive = null
    }
    this.stoppingWslKeepalives.clear()
    this.drop()
    this.lose()
  }

  private stoppedFor(...reasons: string[]): boolean {
    return this.connection.state === 'stopped' && reasons.includes(this.connection.reason)
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.trying?.abort()
    this.trying = null
  }

  /** Ends the session without its end counting as the host's. */
  private drop(): void {
    const session = this.session
    this.session = null
    this.taking = null
    this.acks.pause()
    this.requests.detach()
    session?.close()
    this.closeAsides()
  }

  private async connect(): Promise<void> {
    const host = this.host
    if (this.closed || this.session || this.trying || !host || host.removed || this.paused) return
    if (host.wsl && this.wslMaintaining) return
    if (host.wsl && this.wslPause !== null) {
      this.set({ state: 'offline', wslPaused: this.wslPause })
      return
    }
    if (this.anotherAccount()) return this.set({ state: 'stopped', reason: 'other_account' })
    const { options } = this.client
    const trying = (this.trying = new AbortController())
    const hostKey = publicKeyBytes(host.publicKey)!
    const resume = this.resumeToken
      ? { token: this.resumeToken, received: this.acks.received }
      : null
    const hello = { ...this.client.hello(undefined, host), ...(resume ? { resume } : {}) }
    const route = host.ssh ?? null
    const wslRoute = !route ? (host.wsl ?? null) : null
    if (wslRoute) {
      this.ensureWslKeepalive(wslRoute)
    }
    const forward = route ? new SshForward(this.client.ssh, route) : null
    const wslForward = wslRoute
      ? new WslForward(this.client.wsl, wslRoute.distro, this.client.options.onWslPid)
      : null
    const relay = route || wslRoute ? null : this.relayRoute(host)
    const result = await dial({
      addresses: route
        ? [{ host: SSH_LOOPBACK, port: route.port }]
        : wslRoute
          ? [{ host: SSH_LOOPBACK, port: wslRoute.port }]
          : host.addresses,
      connect: forward?.connect ?? wslForward?.connect ?? this.client.connect,
      relay: typeof relay === 'function' ? relay : null,
      start: (transport) =>
        startDeviceChannel({ transport, hostKey, key: options.key, hello: null }),
      hello,
      timeoutMs: route
        ? this.client.sshTimeoutMs
        : wslRoute
          ? this.client.wslTimeoutMs
          : this.client.timeoutMs,
      signal: trying.signal,
    })
    if (this.trying !== trying) {
      if (result.kind === 'open') result.channel.close()
      return
    }
    this.trying = null
    if (result.kind === 'aborted') return
    if (result.kind !== 'open') {
      if (route && this.mayAskPort(forward!.problem())) return this.askPort(route)
      if (wslRoute && this.mayAskWslPort(wslForward!.problem())) return this.askWslPort(wslRoute)
      const problem = result.kind === 'unreachable' ? result.relay : undefined
      return this.failed(problem ?? (typeof relay === 'string' ? relay : undefined))
    }
    if ('relay' in result.via) this.lastRelay = result.via.relay
    this.times.sample(pathKey(result.via), result.channel.handshakeMs)
    const session = this.newSession(result.channel, result.via)
    this.session = session
    session.start(this.handlersFor(session, resume !== null), WELCOME_TIMEOUT_MS)
  }

  /** A connection past its handshake, whose pings time its path. */
  private newSession(channel: DeviceChannel, via: Via): HostSession {
    const { options } = this.client
    const key = pathKey(via)
    const session: HostSession = new HostSession(
      channel,
      via,
      options.log,
      options.keepalive,
      (ms) => {
        // A ping far slower than before: another path may do better now.
        if (this.times.sample(key, ms) && this.session === session && !this.closed) {
          this.compares.slow()
        }
        if (this.session === session && !this.closed) this.timedPath(key)
      },
      () => {
        if (this.session === session && session.open && !this.closed) {
          void this.compareEarly(session)
        }
      },
    )
    return session
  }

  /** Server-reported load penalty in ms for an official relay URL, or 0 for own/unknown relays. */
  private relayPenalty(url: string): number {
    if (this.client.ownRelayUrl(url)) return 0
    const regions = this.client.options.relay?.regions
    const direct = regions?.regionPenalty?.(url)
    if (direct !== undefined) return direct
    return this.client.relayRegions(this.id)?.find((region) => region.url === url)?.penaltyMs ?? 0
  }

  private pathRefOf(via: Via): PathRef {
    if (!('relay' in via)) return { key: pathKey(via), relay: false }
    return { key: pathKey(via), relay: true, penaltyMs: this.relayPenalty(via.relay) }
  }

  /** Compares the paths after `delay`, once, however often it is asked meanwhile, the soonest. */
  private compareSoon(delay: number): void {
    if (!this.closed) this.compares.soon(delay)
  }

  /** One comparison at a time: one asked while another runs gets false. */
  private compare(failing = false, earlySession?: HostSession): Promise<boolean> {
    if (this.comparing) return Promise.resolve(false)
    const comparing = this.compareNow(failing, earlySession).finally(() => {
      this.comparing = null
    })
    this.comparing = comparing
    return comparing
  }

  /** Non-destructive background path compare triggered when a relay request ping goes unanswered. */
  private compareEarly(session: HostSession): Promise<boolean> {
    return this.compare(false, session)
  }

  /**
   * Tries the host's other paths, each to a finished handshake, and moves the session to the best
   * when it is clearly better by composite score. Respects manual relay preference while always
   * allowing direct LAN routes to win over relays.
   */
  private async compareNow(failing: boolean, earlySession?: HostSession): Promise<boolean> {
    const session = this.session
    const host = this.host
    if (this.closed || this.taking || !session?.open || !host || host.ssh || host.wsl) return false
    if (!this.resumable || this.resumeToken === null) return false
    const preferred = this.preferredRelayUrl(host)
    const suspect = failing || earlySession !== undefined
    const candidates = this.candidates(host, session.via, suspect)
    const standby = this.standby?.standby ? this.standby : null
    if (candidates.length === 0 && !standby) return false
    const { options } = this.client
    const hostKey = publicKeyBytes(host.publicKey)!
    this.compares.started()
    const probed = await probe(
      candidates,
      (transport) => startDeviceChannel({ transport, hostKey, key: options.key, hello: null }),
      PROBE_TIMEOUT_MS,
    )
    for (const { via, key, channel } of probed) {
      if (channel && via) this.times.sample(pathKey(via), channel.handshakeMs)
      else this.times.failed(key)
    }
    const opened = probed.flatMap(({ via, channel }) =>
      via && channel ? [{ ...this.pathRefOf(via), via, channel }] : [],
    )
    if (this.session !== session || !session.open || this.taking) {
      for (const { channel } of opened) channel.close()
      return false
    }
    const current = this.pathRefOf(session.via)
    const effectiveFailing = failing || (earlySession === session && session.pingPending)
    const effective = this.client.resolveEffectivePolicy(host.relay, this.id)
    const now = (this.client.options.now ?? Date.now)()
    const failbackCooldown = this.client.options.failbackCooldownMs ?? FAILBACK_COOLDOWN_MS
    const currentTier =
      'relay' in session.via && effective.mode === 'priority'
        ? this.client.relayTierFor(host.relay, this.id, session.via.relay)
        : null
    let move: PathRef | null = null
    let target: (typeof opened)[number] | null = null
    const kept: PathRef[] = standby ? [this.pathRefOf(standby.via)] : []
    if (!effectiveFailing && preferred !== null) {
      // Direct LAN always wins over relay; when already on direct or on the selected relay,
      // background comparisons never move to another relay node.
      const directOpened = opened.filter((path) => !path.relay)
      if (directOpened.length > 0) {
        const rankedDirect = rankPaths([current, ...directOpened], this.times)
        const bestDirect = rankedDirect[0]
        if (bestDirect && shouldMove(current, bestDirect, this.times, false)) {
          move = bestDirect
          target = directOpened.find((path) => path === bestDirect) ?? null
        }
      }
      if (!target && 'relay' in session.via && session.via.relay !== preferred) {
        // Switching to the manually chosen reachable relay bypasses MOVE_RATIO immediately.
        target = opened.find((path) => 'relay' in path.via && path.via.relay === preferred) ?? null
        move = target
      }
    } else if (!effectiveFailing && effective.mode === 'priority' && currentTier !== null) {
      // Direct LAN always wins over relay.
      const directOpened = opened.filter((path) => !path.relay)
      if (directOpened.length > 0) {
        const rankedDirect = rankPaths([current, ...directOpened], this.times)
        const bestDirect = rankedDirect[0]
        if (bestDirect && shouldMove(current, bestDirect, this.times, false)) {
          move = bestDirect
          target = directOpened.find((path) => path === bestDirect) ?? null
        }
      }
      // Anti-flap auto-failback: when on a lower-priority relay tier and >= 60s have elapsed
      // since the last move, seamlessly promote back to the highest-priority reachable tier.
      if (!target && currentTier > 0 && now - this.lastMoveAt >= failbackCooldown) {
        const higher = opened
          .flatMap((path) => {
            if (!('relay' in path.via)) return []
            const tier = this.client.relayTierFor(host.relay, this.id, path.via.relay)
            return tier !== null && tier < currentTier ? [{ path, tier }] : []
          })
          .sort((a, b) => a.tier - b.tier)
        if (higher.length > 0) {
          const bestTier = higher[0]!.tier
          const sameBestTier = higher
            .filter((item) => item.tier === bestTier)
            .map((item) => item.path)
          const bestInTier = rankPaths(sameBestTier, this.times)[0] ?? sameBestTier[0]!
          target = sameBestTier.find((path) => path === bestInTier) ?? sameBestTier[0]!
          move = target
        }
      }
      // Within the same tier, allow RTT-based improvement via MOVE_RATIO without downgrading tiers.
      if (!target) {
        const sameTier = opened.filter(
          (path) =>
            'relay' in path.via &&
            this.client.relayTierFor(host.relay, this.id, path.via.relay) === currentTier,
        )
        if (sameTier.length > 0) {
          const rankedSame = rankPaths([current, ...sameTier], this.times)
          const best = rankedSame[0]
          if (best && shouldMove(current, best, this.times, false)) {
            move = best
            target = sameTier.find((path) => path === best) ?? null
          }
        }
      }
    } else {
      const ranked = rankPaths([current, ...kept, ...opened], this.times)
      // Off a failing or unresponsive path, the best of the others will do.
      const best = effectiveFailing ? ranked.find((path) => path !== current) : ranked[0]
      move = best && shouldMove(current, best, this.times, effectiveFailing) ? best : null
      target = opened.find((path) => path === move) ?? null
    }
    for (const path of opened) if (path !== target) path.channel.close()
    if (target) {
      this.move(target.channel, target.via)
      return true
    }
    // The standby is the faster path: it takes the session over and the direct path goes.
    if (!move || !standby || move !== kept[0]) return false
    this.promote(standby)
    return true
  }

  /**
   * The paths to try beside `current`: the other direct addresses, the relay without a standby,
   * and from the relay the regions that may be clearly faster.
   */
  private candidates(host: KnownHost, current: Via, failing = false): Candidate[] {
    const list: Candidate[] = []
    for (const address of host.addresses) {
      if ('address' in current && addressKey(address) === addressKey(current.address)) continue
      list.push({
        key: pathKey({ address }),
        open: async (signal) => ({
          transport: await this.client.connect(address, signal),
          via: { address },
        }),
      })
    }
    if ('relay' in current) {
      return [...list, ...this.regionCandidates(host, current.relay, failing)]
    }
    if (!failing && this.preferredRelayUrl(host) !== null) return list
    const relay = this.standby ? null : this.relayRoute(host)
    if (typeof relay === 'function') {
      list.push({
        key: pathKey({ relay: this.lastRelay ?? this.client.options.relay?.main ?? '' }),
        open: async (signal) => {
          const joined = await relay(signal)
          return { transport: joined.transport, via: relayViaOf(joined) }
        },
      })
    }
    return list
  }

  /**
   * The host's other ranked regions for a session on the relay at `current`: when the current
   * relay is healthy, probes candidates whose estimated composite score may beat it; when the
   * current relay has recent failures, load penalty, jitter, or is suspect/failing, allows healthy
   * cross-region/overseas candidates to be probed regardless of raw RTT.
   */
  private regionCandidates(host: KnownHost, current: string, failing = false): Candidate[] {
    const preferred = this.preferredRelayUrl(host)
    const routes = this.client.regionRoutes(
      host.relay,
      this.id,
      (url, leave) => this.regionDrained(url, leave),
      this.times,
    )
    if (!failing && preferred !== null) {
      if (current === preferred) return []
      const chosen = routes.find((entry) => entry.url === preferred)
      if (!chosen) return []
      return [
        {
          key: pathKey({ relay: chosen.url }),
          open: async (signal) => {
            const joined = await chosen.route(signal)
            return { transport: joined.transport, via: relayViaOf(joined) }
          },
        },
      ]
    }
    const effective = this.client.resolveEffectivePolicy(host.relay, this.id)
    if (!failing && effective.mode === 'priority') {
      const currentTier = this.client.relayTierFor(host.relay, this.id, current)
      if (currentTier !== null) {
        const now = (this.client.options.now ?? Date.now)()
        const failbackCooldown = this.client.options.failbackCooldownMs ?? FAILBACK_COOLDOWN_MS
        const regions = this.client.options.relay?.regions
        const candidates: typeof routes = []
        if (currentTier > 0) {
          if (now - this.lastMoveAt >= failbackCooldown) {
            for (const entry of routes) {
              if (entry.url === current) continue
              const tier = this.client.relayTierFor(host.relay, this.id, entry.url)
              if (tier === null || tier >= currentTier) continue
              const key = pathKey({ relay: entry.url })
              if (this.times.isCoolingDown(key)) continue
              if (
                !entry.own &&
                (regions?.isCoolingDown?.(entry.url) || regions?.isDrained?.(entry.url))
              ) {
                continue
              }
              if (entry.own && this.client.ownRelayConnected(this.id, entry.url) === false) {
                continue
              }
              candidates.push(entry)
            }
          } else {
            this.scheduleFailbackCheck()
          }
        }
        if (candidates.length > 0) {
          return candidates.slice(0, MAX_REGION_CANDIDATES).map(({ url, route }) => ({
            key: pathKey({ relay: url }),
            open: async (signal) => {
              const joined = await route(signal)
              return { transport: joined.transport, via: relayViaOf(joined) }
            },
          }))
        }
        // Only probe same-tier relays for RTT optimization while healthy; never downgrade tiers.
        const sameTierRoutes = routes.filter(
          (entry) =>
            entry.url !== current &&
            this.client.relayTierFor(host.relay, this.id, entry.url) === currentTier,
        )
        const currentKey = pathKey({ relay: current })
        const currentPenalty = this.relayPenalty(current)
        const currentScore = this.times.score({
          key: currentKey,
          relay: true,
          penaltyMs: currentPenalty,
        })
        const currentDegraded =
          currentPenalty > 0 ||
          this.times.recentFailureCount(currentKey) > 0 ||
          this.times.jitterPenalty(currentKey) > 0 ||
          this.times.isCoolingDown(currentKey)
        return sameTierRoutes
          .filter(({ url, rtt, penaltyMs }) => {
            if (currentDegraded || rtt === null || currentScore === null) return true
            const candKey = pathKey({ relay: url })
            const candScore =
              effectiveRtt(rtt) +
              penaltyMs +
              this.times.jitterPenalty(candKey) +
              failurePenalty(this.times.recentFailureCount(candKey))
            return candScore <= currentScore * MOVE_RATIO
          })
          .slice(0, MAX_REGION_CANDIDATES)
          .map(({ url, route }) => ({
            key: pathKey({ relay: url }),
            open: async (signal) => {
              const joined = await route(signal)
              return { transport: joined.transport, via: relayViaOf(joined) }
            },
          }))
      }
    }
    const currentKey = pathKey({ relay: current })
    const currentPenalty = this.relayPenalty(current)
    const currentScore = this.times.score({
      key: currentKey,
      relay: true,
      penaltyMs: currentPenalty,
    })
    const currentDegraded =
      failing ||
      currentPenalty > 0 ||
      this.times.recentFailureCount(currentKey) > 0 ||
      this.times.jitterPenalty(currentKey) > 0 ||
      this.times.isCoolingDown(currentKey)
    return routes
      .filter(({ url, rtt, penaltyMs }) => {
        if (url === current) return false
        if (currentDegraded || rtt === null || currentScore === null) return true
        const candKey = pathKey({ relay: url })
        const candScore =
          effectiveRtt(rtt) +
          penaltyMs +
          this.times.jitterPenalty(candKey) +
          failurePenalty(this.times.recentFailureCount(candKey))
        return candScore <= currentScore * MOVE_RATIO
      })
      .slice(0, MAX_REGION_CANDIDATES)
      .map(({ url, route }) => ({
        key: pathKey({ relay: url }),
        open: async (signal) => {
          const joined = await route(signal)
          return { transport: joined.transport, via: relayViaOf(joined) }
        },
      }))
  }

  /** Target relay URL when a manual relay preference matches a route on `host`; null otherwise. */
  private preferredRelayUrl(host: KnownHost): string | null {
    return this.client.preferredRelayUrl(host.relay, this.id)
  }

  /** The client's manual relay preference changed: switch paths right away when applicable. */
  preferenceChanged(): void {
    if (this.closed) return
    const session = this.session
    if (session?.open) {
      if ('relay' in session.via) {
        this.compareSoon(0)
        return
      }
      // Keep the direct connection, but rotate any standby relay socket to the newly preferred node.
      const host = this.host
      const preferred = host ? this.preferredRelayUrl(host) : null
      if (
        this.standby &&
        preferred !== null &&
        'relay' in this.standby.via &&
        this.standby.via.relay !== preferred
      ) {
        this.standby.close()
        this.standby = null
        void this.joinStandby(session)
      }
      return
    }
    if (!this.trying && !this.stoppedFor('removed', 'update_client', 'other_account')) {
      this.retry()
    }
  }

  /** The route through the host's relay regions, best first, which leaves a draining one. */
  private relayRoute(host: KnownHost): RelayRoute | RelayProblem | null {
    return this.client.relayRoute(
      host.relay,
      this.lastRelay,
      this.id,
      (url, leave) => this.regionDrained(url, leave),
      {
        times: this.times,
        onUnreachable: (url) => this.times.failed(pathKey({ relay: url })),
      },
    )
  }

  /**
   * A region one of this link's connections goes through drains: the session moves off it to
   * another path, or reconnects to resume elsewhere when none opens; any other connection leaves.
   */
  private regionDrained(url: string, leave: () => void): void {
    const session = this.session
    if (!session?.open || !('relay' in session.via) || session.via.relay !== url || this.taking) {
      return leave()
    }
    this.times.failed(pathKey(session.via))
    void (async () => {
      // A comparison under way may move the session already; a failing one follows it.
      while (this.comparing) await this.comparing
      const moved = this.session === session && (await this.compare(true))
      if (!moved && this.session === session) leave()
    })()
  }

  /**
   * Re-evaluates relay metadata (`own`, `region`, `regionNames`) for an online relay session
   * after the signed region list updates or a host forwards `relay.regions`.
   */
  refreshConnectionMetadata(): boolean {
    if (this.closed || this.connection.state !== 'online' || !('relay' in this.connection)) {
      return false
    }
    const via =
      this.session?.open && 'relay' in this.session.via ? this.session.via : viaOf(this.connection)
    const next = this.online(via, this.connection.terminal === true, this.connection.features)
    if (sameHostConnection(this.connection, next)) return false
    this.connection = next
    return true
  }

  /**
   * The host's regions or this computer's legs to them changed: refreshes online relay metadata
   * and schedules a path comparison when the session is on a relay.
   */
  regionsChanged(notify = true): void {
    if (this.closed) return
    const updated = this.refreshConnectionMetadata()
    if (updated && notify) this.client.options.changed()
    const session = this.session
    if (session?.open && 'relay' in session.via) {
      this.compareSoon(this.client.options.compareAfterMs ?? COMPARE_AFTER_MS)
    }
  }

  /**
   * Moves the session to a connection past its handshake. From the hello on, the old connection
   * carries nothing of the session: the host sends again on the new one what came after what was
   * counted here, and says which requests it read. Leaving the relay, it is kept as the standby.
   */
  private move(channel: DeviceChannel, via: Via): void {
    const from = this.session
    const token = this.resumeToken
    if (!from?.open || token === null) return channel.close()
    const keep = this.standbys && 'relay' in from.via && !('relay' in via)
    this.forwards.dropConnections()
    this.acks.pause()
    this.requests.detach()
    this.aside?.close()
    this.aside = this.setAside(from.release(), from.via)
    this.keepAside = keep
    if ('relay' in via) this.lastRelay = via.relay
    const session = this.newSession(channel, via)
    this.session = session
    this.taking = session
    session.start(this.handlersFor(session, true), WELCOME_TIMEOUT_MS)
    session.send({
      ...this.client.hello(undefined, this.host),
      resume: { token, received: this.acks.received },
      ...(keep ? { standby: 'keep' as const } : {}),
    } satisfies Hello)
    this.client.options.log(
      'info',
      `Moving to host ${this.id} over ${'relay' in via ? 'the relay' : 'a direct address'}`,
    )
  }

  /**
   * Takes the session over on a connection kept aside: the standby, or the one a failed move left,
   * which the host may still have as the session's own. Nothing shows a drop meanwhile.
   */
  private promote(aside: AsideConnection<Via>): void {
    if (aside === this.aside) this.aside = null
    if (aside === this.standby) this.standby = null
    const from = this.session
    if (from && from !== this.taking) from.release().close()
    this.forwards.dropConnections()
    this.acks.pause()
    this.requests.detach()
    const session = this.newSession(aside.promote(this.acks.received), aside.via)
    this.session = session
    this.taking = session
    session.start(this.handlersFor(session, true), PROMOTE_TIMEOUT_MS, true)
    this.client.options.log('info', `Taking the session to host ${this.id} over on the standby`)
  }

  /** A connection aside of the session, whose pings time its path. */
  private setAside(channel: DeviceChannel, via: Via): AsideConnection<Via> {
    const key = pathKey(via)
    const { keepalive } = this.client.options
    const aside: AsideConnection<Via> = new AsideConnection(channel, via, {
      ...(keepalive ? { timings: keepalive } : {}),
      rtt: (ms) => this.times.sample(key, ms),
      standingBy: () => this.standingBy(aside),
      ended: () => {
        if (aside !== this.aside && aside !== this.standby) return
        if (aside === this.aside) this.aside = null
        if (aside === this.standby) this.standby = null
        // Joined again after a while, so a relay that keeps dropping it is not dialed in a loop.
        this.joinSoon()
      },
    })
    return aside
  }

  /** Joins a standby again later, for a session still on a path without one. */
  private joinSoon(): void {
    if (this.closed || this.joinTimer) return
    this.joinTimer = setTimeout(() => {
      this.joinTimer = null
      const session = this.session
      if (session?.open && !this.taking) void this.joinStandby(session)
    }, REJOIN_MS)
  }

  /** The host made `aside` the standby: once a move that left it is done, it is the link's. */
  private standingBy(aside: AsideConnection<Via>): void {
    if (aside !== this.aside || this.taking) return
    this.aside = null
    this.setStandby(aside)
  }

  private setStandby(aside: AsideConnection<Via>): void {
    const before = this.standby
    this.standby = aside
    if (before && before !== aside) before.close()
  }

  private closeAsides(): void {
    const { aside, standby } = this
    this.aside = null
    this.standby = null
    aside?.close()
    standby?.close()
  }

  /**
   * Opens a relay connection that the host keeps as the session's standby, for a session on a
   * path without a relay, so losing that path loses nothing.
   */
  private async joinStandby(session: HostSession): Promise<void> {
    const host = this.host
    const token = this.resumeToken
    if (this.joining || this.standby || this.aside || !this.standbys || token === null) return
    if (!host || host.ssh || host.wsl || 'relay' in session.via) return
    const relay = this.relayRoute(host)
    if (typeof relay !== 'function') return
    this.joining = true
    const { options } = this.client
    const hostKey = publicKeyBytes(host.publicKey)!
    const result = await dial({
      addresses: [],
      connect: this.client.connect,
      relay,
      start: (transport) =>
        startDeviceChannel({ transport, hostKey, key: options.key, hello: null }),
      hello: {
        ...this.client.hello(undefined, this.host),
        resume: { token, received: this.acks.received },
        standby: 'join',
      } satisfies Hello,
      timeoutMs: this.client.timeoutMs,
    })
    this.joining = false
    if (result.kind !== 'open') return
    if (this.closed || this.session !== session || !session.open || this.standby || this.aside) {
      return result.channel.close()
    }
    if ('relay' in result.via) this.lastRelay = result.via.relay
    this.times.sample(pathKey(result.via), result.channel.handshakeMs)
    this.standby = this.setAside(result.channel, result.via)
  }

  /**
   * Whether to ask the daemon for its port: once between two connections, when ssh got through
   * but the channel did not, as when the daemon started again on another port.
   */
  private mayAskPort(problem: SshProblem | null): boolean {
    return !this.askedPort && (problem === 'refused' || problem === null)
  }

  /** Runs the setup script for the port alone, and tries it at once when it changed. */
  private async askPort(route: SshRoute): Promise<void> {
    this.askedPort = true
    const trying = (this.trying = new AbortController())
    const setup = await this.client.sshSetup(route, null, trying.signal)
    if (this.trying !== trying) return
    this.trying = null
    const info = setup?.report.host
    const host = this.host
    if (host?.ssh && info && info.publicKey === host.publicKey && info.port !== host.ssh.port) {
      this.client.options.hosts.update(this.id, { ssh: { ...host.ssh, port: info.port } })
      return this.connect()
    }
    this.failed()
  }

  private mayAskWslPort(problem: WslProblem | null): boolean {
    return !this.askedPort && (problem === 'refused' || problem === null)
  }

  /**
   * Probes the WSL distro after a refused/missed dial: starts `kettu.service` if systemd is up
   * and the daemon hasn't booted yet, polls through the cold-start window when Kettu supervises
   * `kettu run` directly, updates the loopback port or `managedRun` mode if changed, and retries.
   */
  private async askWslPort(route: WslRoute): Promise<void> {
    this.askedPort = true
    const trying = (this.trying = new AbortController())
    let setup = await this.client.wslSetup(route.distro, null, trying.signal)
    if (this.trying !== trying) return
    if (setup && !setup.report.host && setup.report.version) {
      if (setup.report.systemd === true) {
        await runWsl(this.client.wsl, route.distro, startSystemdServiceScript(), {
          timeoutMs: SETUP_TIMEOUT_MS,
          signal: trying.signal,
        })
        if (this.trying !== trying) return
        const probes = this.failures === 0 ? Math.min(4, this.client.wslColdStartProbes) : 1
        for (let attempt = 0; attempt < probes && !setup?.report.host; attempt++) {
          if (attempt > 0) await sleep(this.client.wslProbeIntervalMs, trying.signal)
          if (this.trying !== trying) return
          setup = await this.client.wslSetup(route.distro, null, trying.signal)
          if (this.trying !== trying) return
        }
      } else if (setup.report.systemd === false || route.managedRun) {
        if (!this.wslMaintaining && this.wslPause === null) {
          this.ensureWslKeepalive({ ...route, managedRun: true })
        }
        const probes = this.failures === 0 ? this.client.wslColdStartProbes : 0
        for (let attempt = 0; attempt < probes && !setup?.report.host; attempt++) {
          await sleep(this.client.wslProbeIntervalMs, trying.signal)
          if (this.trying !== trying) return
          setup = await this.client.wslSetup(route.distro, null, trying.signal)
          if (this.trying !== trying) return
        }
      }
    }
    this.trying = null
    if (this.closed || this.wslMaintaining) return
    const info = setup?.report.host
    const host = this.host
    if (host?.wsl && info && info.publicKey === host.publicKey) {
      const nextManagedRun = setup?.report.systemd === false
      const changed =
        info.port !== host.wsl.port || (host.wsl.managedRun === true) !== nextManagedRun
      if (changed) {
        this.client.options.hosts.update(this.id, {
          wsl: {
            ...host.wsl,
            port: info.port,
            ...(nextManagedRun ? { managedRun: true } : { managedRun: undefined }),
          },
        })
      }
      return this.connect()
    }
    if (!info) this.askedPort = false
    this.failed()
  }

  /** `askedResume`: the session's hello named the last one, which the host may have kept. */
  private handlersFor(session: HostSession, askedResume: boolean): SessionHandlers {
    const mine = (): boolean => this.session === session
    return {
      welcomed: (welcome) => {
        if (mine()) this.welcomed(session, welcome, askedResume)
      },
      addresses: (addresses) => {
        if (mine()) this.addresses(addresses, session.via)
      },
      renamed: (name) => {
        if (!mine()) return
        this.client.options.hosts.update(this.id, { deviceName: name })
        this.client.options.changed()
      },
      hostRenamed: (name) => {
        if (!mine()) return
        const previous = this.host
        const aliases = mergeHostAliases(name, previous?.aliases, [
          previous?.name,
          previous?.displayName,
        ])
        this.client.options.hosts.update(this.id, {
          name,
          displayName: undefined,
          aliases,
        })
        this.client.options.changed()
      },
      message: (message) => {
        if (mine()) this.message(session, message)
      },
      ended: (end) => {
        if (!mine()) return
        this.session = null
        this.ended(session, end)
      },
    }
  }

  private welcomed(session: HostSession, welcome: Welcome, askedResume: boolean): void {
    const { hosts, now } = this.client.options
    const resumed = askedResume && this.resumeToken !== null && welcome.resumed !== undefined
    if (this.keptTimer) clearTimeout(this.keptTimer)
    this.keptTimer = null
    // A new session: main's port for the last one goes, and with it what was in flight.
    if (!resumed) this.lose()
    this.resumeToken = welcome.resume ?? null
    this.askedPort = false
    // A host added over SSH or local WSL is reached through it alone, whatever addresses it has.
    const previous = this.host
    const localTunnel = previous?.ssh !== undefined || previous?.wsl !== undefined
    const identity = welcomeIdentity(welcome, previous)
    const systemName = welcome.host.systemName ?? previous?.systemName
    const clearDisplayName =
      previous?.displayName !== undefined &&
      (welcome.host.name !== previous.name || welcome.host.name === previous.displayName)
    hosts.update(this.id, {
      name: welcome.host.name,
      ...(systemName !== undefined ? { systemName } : {}),
      ...(welcome.host.deviceId ? { deviceId: welcome.host.deviceId } : {}),
      ...(clearDisplayName ? { displayName: undefined } : {}),
      platform: welcome.host.platform,
      version: welcome.host.version,
      deviceName: welcome.device.name,
      addresses: localTunnel
        ? []
        : merged(session.via, welcome.addresses, previous?.addresses ?? []),
      // A host that no longer uses the relay says none, and is reached directly alone.
      relay: welcome.relay ?? ('relay' in session.via ? previous?.relay : undefined),
      lastOnlineAt: (now ?? Date.now)(),
      removed: false,
      account: identity.account,
      clientId: identity.clientId,
      aliases: identity.aliases,
      otherAccount: undefined,
    })
    // A host of another account than the one this computer is signed in to is folded.
    if (this.folded()) {
      this.client.options.log('info', `Host ${this.id} is another account's; leaving it`)
      this.drop()
      this.lose()
      return this.set({ state: 'stopped', reason: 'other_account' })
    }
    this.failures = 0
    this.client.clearHealedRelays(this.id)
    this.set(this.online(session.via, welcome.terminal, welcome.features))
    // The host read main's requests up to the one it names; the rest go again.
    this.requests.attach(session.wire(), resumed ? welcome.resumed!.request : 0)
    if (!resumed) this.mainPort.open()
    this.sendPreference()
    this.resumable = welcome.protocol >= RESUME_VERSION
    this.standbys = welcome.features.includes(STANDBY_FEATURE)
    if (!resumed) this.sentPaceMs = 0
    this.syncPace(session)
    const moved = this.taking === session
    if (moved) this.taking = null
    this.lastMoveAt = (now ?? Date.now)()
    this.clearFailbackTimer()
    if (moved) {
      this.client.options.log(
        'info',
        `Host ${this.id}'s session is on ${'relay' in session.via ? 'the relay' : 'a direct address'}`,
      )
    }
    this.settleAside(resumed)
    // A session on a path without a relay keeps one on standby; one on the relay tries the rest.
    if (!('relay' in session.via)) void this.joinStandby(session)
    else {
      if (this.host?.addresses.length) {
        this.compareSoon(this.client.options.compareAfterMs ?? COMPARE_AFTER_MS)
      }
      this.scheduleFailbackCheck()
    }
    // 对存量未登录且非纯自建中继的 daemon 执行后台静默补登，不阻塞也不踢掉既有连接。
    if (this.client.needsDaemonAttach(welcome)) {
      if (!resumed) this.daemonAttach.resetDaemonAttachBackoff()
      this.daemonAttach.scheduleDaemonAttach(session, welcome)
    }
  }

  private clearFailbackTimer(): void {
    if (this.failbackTimer) clearTimeout(this.failbackTimer)
    this.failbackTimer = null
  }

  /**
   * Schedules a background failback probe when running on a lower-priority relay tier in
   * `'priority'` mode, enforcing the 60s anti-flap cooldown since the last route transition.
   */
  private scheduleFailbackCheck(): void {
    if (this.closed) return
    const session = this.session
    const host = this.host
    if (!session?.open || !('relay' in session.via) || !host?.relay || host.ssh || host.wsl) {
      this.clearFailbackTimer()
      return
    }
    const effective = this.client.resolveEffectivePolicy(host.relay, this.id)
    if (effective.mode !== 'priority') {
      this.clearFailbackTimer()
      return
    }
    const currentTier = this.client.relayTierFor(host.relay, this.id, session.via.relay)
    if (currentTier === null || currentTier <= 0) {
      this.clearFailbackTimer()
      return
    }
    const now = (this.client.options.now ?? Date.now)()
    const cooldown = this.client.options.failbackCooldownMs ?? FAILBACK_COOLDOWN_MS
    const wait = Math.max(0, cooldown - (now - this.lastMoveAt))
    if (wait === 0) {
      this.clearFailbackTimer()
      this.compareSoon(0)
      return
    }
    if (this.failbackTimer) return
    this.failbackTimer = setTimeout(() => {
      this.failbackTimer = null
      if (!this.closed && this.session?.open && 'relay' in this.session.via) {
        this.compareSoon(0)
      }
    }, wait)
    this.failbackTimer.unref?.()
  }

  /** A welcome after a move: the connection it left becomes the standby once the host says so. */
  private settleAside(resumed: boolean): void {
    const aside = this.aside
    if (!aside) return
    if (!resumed || !this.keepAside) {
      this.aside = null
      aside.close()
      return
    }
    if (!aside.standby) return
    this.aside = null
    this.setStandby(aside)
  }

  /** Tells a host that hears of them this computer's fastest relay regions. */
  sendPreference(): void {
    const session = this.session
    if (!session?.open || !session.welcome!.features.includes(REGIONS_CHANNEL_FEATURE)) return
    const prefer = this.client.options.relay?.regions?.preferMessage()
    if (prefer) session.send(prefer)
  }

  /** A request from main goes now, or once the host is back; it is kept until answered. */
  private fromMain(data: unknown): void {
    const { type, id } = (data ?? {}) as { type?: unknown; id?: unknown }
    if (type === 'request' && typeof id === 'number' && Number.isSafeInteger(id)) {
      return this.requests.request(data as Record<string, unknown>)
    }
    if (this.session?.open) this.session.send(data)
  }

  private message(session: HostSession, message: ChannelMessage): void {
    if (session.welcome!.protocol >= RESUME_VERSION) {
      this.acks.counted(message.kind === 'bytes' ? message.data.length : 0)
    }
    if (message.kind === 'bytes') {
      if (this.forwards.bytes(message.stream, message.data)) return
      return this.requests.bytes(message.stream, message.data)
    }
    const value = message.value
    if (typeof value !== 'object' || value === null) return
    if (isP2pMessage(value)) {
      const signal = parseP2p(value)
      if (signal) this.p2p.signal(signal)
      return
    }
    const { type, allowed } = value as { type?: unknown; allowed?: unknown }
    // The host moves to another relay: reached through that one from now on.
    if (type === 'relay') {
      const moved = parseRelayMoved(value)
      if (moved === undefined || !this.host || this.host.ssh || this.host.wsl) return
      const main = this.client.options.relay?.main
      if (
        !moved ||
        (main && hostOwnRelays(moved, main).length === 0 && !moved.policy && !moved.groups)
      ) {
        this.client.setOwnRelayState(this.id, null)
      }
      this.client.options.hosts.update(this.id, { relay: moved ?? undefined })
      this.client.options.changed()
      this.scheduleFailbackCheck()
      this.client.options.log(
        'info',
        `Host ${this.id} moves to ${moved ? 'another relay' : 'no relay'}`,
      )
      return
    }
    if (type === 'relay.regions') {
      const regions = this.client.options.relay?.regions
      if (regions && session.welcome!.features.includes(REGIONS_CHANNEL_FEATURE)) {
        void regions.hostRegions(this.id, value).then(() => {
          if (this.closed) return
          const updated = this.client.refreshOnlineRelayMetadata()
          this.regionsChanged(false)
          if (updated) this.client.options.changed()
          this.client.options.regionsChanged?.(this.id)
        })
      }
      return
    }
    if (type === 'relay.own') {
      const main = this.client.options.relay?.main
      if (!main) return
      const parsed = parseRelayOwn(value, main)
      if (!parsed) return
      const owns =
        parsed.owns && parsed.owns.length > 0
          ? parsed.owns.map((entry) => ({
              ...(entry.id !== undefined ? { id: entry.id } : {}),
              ...(entry.name !== undefined ? { name: entry.name } : {}),
              url: entry.url,
              ...(entry.pin !== undefined ? { pin: entry.pin } : {}),
              hostRtt: entry.rtt,
              ...(entry.connected !== undefined ? { connected: entry.connected } : {}),
            }))
          : parsed.own
            ? [
                {
                  url: parsed.own.url,
                  ...(parsed.own.pin !== undefined ? { pin: parsed.own.pin } : {}),
                  hostRtt: parsed.own.rtt,
                },
              ]
            : []
      const hasState = owns.length > 0 || parsed.groups !== undefined || parsed.policy !== undefined
      this.client.setOwnRelayState(
        this.id,
        hasState
          ? {
              owns,
              ...(parsed.groups !== undefined ? { groups: parsed.groups } : {}),
              ...(parsed.policy !== undefined ? { policy: parsed.policy } : {}),
            }
          : null,
      )
      this.regionsChanged()
      this.scheduleFailbackCheck()
      this.client.options.regionsChanged?.(this.id)
      return
    }
    // The owner allowed devices the terminal, or stopped allowing it.
    if (type === 'terminal' && this.connection.state === 'online') {
      return this.set(this.online(session.via, allowed === true, session.welcome?.features))
    }
    if (OWN.has(type) || this.forwards.message(value)) return
    this.requests.received(value as Record<string, unknown>)
  }

  private toMain(message: unknown): void {
    const sendMain = (payload: unknown): void => this.mainPort.send(payload)
    const dispatch = this.client.options.dispatchToMain
    if (dispatch) dispatch(this.id, message, sendMain)
    else sendMain(message)
  }

  private addresses(addresses: DirectAddress[], answered: Via): void {
    const host = this.host
    if (!host || host.ssh || host.wsl) return
    this.client.options.hosts.update(this.id, {
      addresses: merged(answered, addresses, host.addresses),
    })
    this.client.options.changed()
    // The host may have joined a network this computer is on.
    if ('relay' in answered && addresses.length > 0) {
      this.compareSoon(this.client.options.compareAfterMs ?? COMPARE_AFTER_MS)
    }
  }

  private ended(session: HostSession, { welcomed, reason }: SessionEnd): void {
    this.forwards.dropConnections()
    if (this.closed || this.paused) return
    this.acks.pause()
    this.requests.detach()
    // A move or a promotion that failed before its welcome leaves the session the host kept.
    const taking = this.taking === session
    if (taking) this.taking = null
    if (this.host?.wsl && this.wslMaintaining) {
      if (welcomed || taking) this.lose()
      return
    }
    const { hosts } = this.client.options
    if (welcomed) hosts.online(this.id)
    if (reason === null) {
      this.times.failed(pathKey(session.via))
      if (
        'relay' in session.via &&
        !(session.via.own !== undefined
          ? session.via.own
          : this.client.ownRelayUrl(session.via.relay))
      ) {
        this.client.options.relay?.regions?.failed?.(session.via.relay)
      }
    }
    // A host that says why ends the session; one that just went keeps it for a while.
    const kept =
      (welcomed || taking) && reason === null && this.resumeToken !== null && this.resumable
    if (kept) {
      // Counted from the first drop, which a promotion or a move after it does not put off.
      if (!this.keptTimer) {
        const resumeMs = this.client.options.resumeMs ?? RESUME_MS
        this.keptUntil = Date.now() + resumeMs
        this.keptTimer = setTimeout(() => {
          this.keptTimer = null
          // A timer may fire a moment before `Date.now()` gets there, and nothing would try again.
          this.keptUntil = 0
          this.expireKept()
        }, resumeMs)
      }
      // The connection a move left, or the standby, takes the session over at once.
      const aside = this.aside?.open ? this.aside : this.standby?.standby ? this.standby : null
      if (aside) return this.promote(aside)
    } else if (welcomed || taking) {
      this.lose()
    }
    if (reason === 'removed') {
      hosts.update(this.id, { removed: true })
      return this.set({ state: 'stopped', reason: 'removed' })
    }
    if (reason === 'update_client') return this.set({ state: 'stopped', reason })
    if (reason === 'other_account') {
      const current = this.host && this.client.accountFor(this.host)
      if (current !== null) hosts.update(this.id, { otherAccount: current })
      this.lose()
      this.set({ state: 'stopped', reason })
      // It may sign back in to this computer's account; nothing else would say so.
      return this.schedule(TURNED_AWAY_MS)
    }
    if (reason === 'update_host') {
      this.set({ state: 'stopped', reason })
      return this.schedule(MAX_RETRY_MS)
    }
    if (this.host?.wsl && this.wslPause !== null) {
      return this.set({ state: 'offline', wslPaused: this.wslPause })
    }
    if (!welcomed && !taking) return this.failed()
    // Reconnecting in place: the host shows as offline only once a try fails.
    this.failures = 0
    this.set({ state: 'connecting' })
    this.schedule(this.client.retryDelay(1))
  }

  /** Returns live capability & route metadata for this host's Control Lane session. */
  routeInfo(): HostRouteInfo {
    const session = this.session
    const online = session?.open === true
    const features = online ? (session.welcome?.features ?? []) : []
    const onCloudRelay =
      online &&
      'relay' in session.via &&
      !(session.via.own !== undefined
        ? session.via.own
        : this.client.ownRelayUrl(session.via.relay))
    const cloudGroup =
      onCloudRelay && session && 'relay' in session.via
        ? this.client.cloudRelayGroup(session.via.relay, this.id)
        : null
    const onBlockedRdRelay = cloudGroup === 'community' || cloudGroup === 'main'
    const routeKind = online
      ? classifyRouteKind(session.via, {
          ssh: Boolean(this.host?.ssh),
          onCloudRelay,
          cloudGroup,
        })
      : null
    return {
      online,
      supportsDataLane: features.includes(DATA_LANE_FEATURE),
      supportsP2p: features.includes(P2P_DATA_FEATURE) || features.includes(P2P_FEATURE),
      onOfficialRelay: onCloudRelay,
      onBlockedRdRelay,
      routeKind,
    }
  }

  openP2pDataTransport(
    signal: AbortSignal,
    options?: { bypassBackoff?: boolean },
  ): Promise<{ transport: Transport; retryAfterMs?: number }> {
    return this.p2p.openP2pDataTransport(signal, options)
  }

  /** The host's session is gone, or no longer to be resumed: main's port for it closes. */
  private lose(): void {
    this.clearFailbackTimer()
    this.closeAsides()
    this.p2p.closeP2pOffers()
    if (this.keptTimer) clearTimeout(this.keptTimer)
    this.keptTimer = null
    this.resumeToken = null
    this.acks.reset()
    this.requests.lose()
    this.forwards.closeAll()
    this.mainPort.close()
    this.client.options.hostPortClosed?.(this.id)
  }

  /** Gives up the session the host kept once it would keep it no longer. */
  private expireKept(): void {
    if (this.resumeToken === null || this.session) return
    if (Date.now() < this.keptUntil) return
    const wasTrying = this.trying !== null
    this.lose()
    if (wasTrying) {
      // Drop the stale-resume dial so the host cannot resume a session whose state we discarded,
      // then reconnect fresh without a resume token.
      this.cancel()
      void this.connect()
    }
  }

  private failed(relay?: RelayProblem): void {
    this.failures++
    this.expireKept()
    // A host that needs an update keeps saying so, and waits the longest, between its tries.
    if (this.stoppedFor('update_host')) return this.schedule(MAX_RETRY_MS)
    if (this.stoppedFor('other_account')) return this.schedule(TURNED_AWAY_MS)
    if (this.host?.wsl && this.wslMaintaining) return
    if (this.host?.wsl && this.wslPause !== null) {
      return this.set({ state: 'offline', wslPaused: this.wslPause })
    }
    this.set(relay ? { state: 'offline', relay } : { state: 'offline' })
    if (
      !this.host?.ssh &&
      !this.host?.wsl &&
      !this.host?.removed &&
      (relay === 'host_offline' || relay === 'unreachable')
    ) {
      this.client.maybeAutoHeal()
    }
    this.schedule(this.client.retryDelay(this.failures))
  }

  private schedule(delay: number): void {
    if (this.closed || this.paused) return
    if (this.host?.wsl && this.wslMaintaining) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.connect()
    }, delay)
  }

  private set(connection: HostConnection): void {
    this.connection = connection
    this.client.options.changed()
  }

  /**
   * The path's round trip moved enough to tell Settings, at most every few seconds: the status
   * carries it, and nothing else would send the status again.
   */
  private timedPath(key: string): void {
    const rtt = this.times.rtt(key)
    if (rtt === null) return
    const now = Date.now()
    const before = this.reportedRtt
    const moved = before === null || Math.abs(rtt - before) >= Math.max(5, before * 0.2)
    if (!moved || now - this.rttReportedAt < RTT_REPORT_MS) return
    this.reportedRtt = rtt
    this.rttReportedAt = now
    this.client.options.changed()
  }

  /** The connection with what this side measured of its path: the round trip and the standby. */
  timedConnection(): HostConnection {
    const connection = this.connection
    if (connection.state !== 'online') return connection
    const rtt = this.times.rtt(pathKey(viaOf(connection)))
    const standby = this.standby?.via
    const standbyRelay = standby && 'relay' in standby ? standby.relay : null
    if (rtt === null && standbyRelay === null) return connection
    return {
      ...connection,
      ...(rtt !== null ? { rtt: Math.round(rtt) } : {}),
      ...(standbyRelay !== null ? { standbyRelay } : {}),
    }
  }

  /** Online through `via`, naming the relay's region when the signed list names it. */
  private online(via: Via, terminal: boolean, features?: readonly string[]): HostConnection {
    const allowed = {
      ...(terminal ? { terminal: true as const } : {}),
      ...(features && features.length > 0 ? { features: [...features] } : {}),
    }
    if ('peer' in via) return { state: 'online', peer: true, ...allowed }
    if (!('relay' in via)) return { state: 'online', address: via.address, ...allowed }
    const own = via.own !== undefined ? via.own : this.client.ownRelayUrl(via.relay)
    if (own) {
      return { state: 'online', relay: via.relay, own: true, ...allowed }
    }
    const region = this.client.options.relay?.regions?.regionName?.(via.relay) ?? null
    const regionNames = this.client.options.relay?.regions?.regionNames?.(via.relay) ?? null
    return {
      state: 'online',
      relay: via.relay,
      ...(region ? { region } : {}),
      ...(regionNames ? { regionNames } : {}),
      ...allowed,
    }
  }
}

function relayViaOf(joined: { relay: string; own?: boolean }): Via {
  return { relay: joined.relay, ...(joined.own !== undefined ? { own: joined.own } : {}) }
}

function viaOf(connection: Extract<HostConnection, { state: 'online' }>): Via {
  if ('peer' in connection) return { peer: true }
  return 'relay' in connection ? { relay: connection.relay } : { address: connection.address }
}

function sameStringRecord(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (a[key] !== b[key]) return false
  }
  return true
}

function sameStringList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameHostConnection(a: HostConnection, b: HostConnection): boolean {
  if (a.state !== 'online' || b.state !== 'online') return false
  if ('relay' in a && 'relay' in b) {
    return (
      a.relay === b.relay &&
      a.own === b.own &&
      a.region === b.region &&
      sameStringRecord(a.regionNames, b.regionNames) &&
      a.terminal === b.terminal &&
      sameStringList(a.features, b.features)
    )
  }
  return false
}
