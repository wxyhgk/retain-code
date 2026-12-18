// The account's other computers beside the one the page opened on, each over a link of its own, so
// the sidebar lists them all as the desktop app's does. It answers `window.kettu.hosts` from the
// links: what main and the remote host do for a window, the page does for itself.

import { isOtherHostMethod, type HostSessionChange } from '@shared/host-sessions'
import type { HostEvent } from '@shared/agent-host'
import type { KettuApi } from '@shared/ipc'
import type { TerminalEvent } from '@shared/terminal-host'
import type { RemoteDesktopEvent } from '@shared/remote-desktop'
import { deviceId } from '@shared/remote/device'
import type { HostAttention } from '@shared/remote/host-admin'
import type { HostConnection, HostsStatus, HostStatus, RelayProblem } from '@shared/remote/hosts'
import type { HostLink, LinkError, LinkState } from '@shared/remote/link'
import { BACKGROUND_PACE_MS, parseHostRenamed } from '@shared/remote/protocol'
import { mediaRequest } from '../media'
import type { HostedHost } from './hosts'

/** How long a request waits for a computer whose first connection is under way. */
const FIRST_CONNECTION_MS = 15_000

export interface OtherHostsOptions {
  /** The relays are the account service's own, not the project's. */
  ownRelay?: boolean
  /** A link to the computer, not started; `missed` hears why a try did not reach it. */
  connect(host: HostedHost, missed: (problem: RelayProblem | null) => void): HostLink
  /** The computer the page opened on, as the list's own. */
  self(): HostsStatus['self']
  /** A welcome or a rename changed what is kept of the computer. */
  changed(host: HostedHost): void
  /** The computer turned this browser away: it removed it, or is another account's. */
  turnedAway(host: HostedHost, reason: 'removed' | 'other_account'): void
}

interface Entry {
  id: string
  host: HostedHost
  link: HostLink
  /** Whether a session is open, as the listeners heard it. */
  open: boolean
  problem: RelayProblem | null
  terminal: boolean
  online: HostConnection | null
  lastOnlineAt: number | null
}

const failure = (code: LinkError['code'], message: string): LinkError => ({
  name: 'PortRequestError',
  code,
  message,
})

export class OtherHosts {
  private readonly entries = new Map<string, Entry>()
  private readonly sessionListeners = new Set<(hostId: string, change: HostSessionChange) => void>()
  private readonly statusListeners = new Set<(status: HostsStatus) => void>()
  private readonly attentionListeners = new Set<
    (hostId: string, attention: HostAttention) => void
  >()
  private updating: Promise<void> = Promise.resolve()
  private otherAccount = 0

  constructor(private readonly options: OtherHostsOptions) {
    document.addEventListener('visibilitychange', () => {
      this.pace()
      if (document.visibilityState === 'visible') this.wake()
    })
    window.addEventListener('online', () => this.wake())
  }

  /** The computers to connect to from now on; `otherAccount` counts those folded away. */
  update(hosts: readonly HostedHost[], otherAccount: number): Promise<void> {
    this.updating = this.updating
      .then(async () => {
        const wanted = new Map<string, HostedHost>()
        for (const host of hosts) wanted.set(await deviceId(host.hostKey), host)
        for (const [id, entry] of [...this.entries]) if (!wanted.has(id)) this.drop(entry)
        for (const [id, host] of wanted) {
          const known = this.entries.get(id)
          if (known) known.host = host
          else this.add(id, host)
        }
        this.otherAccount = otherAccount
        this.notify()
      })
      .catch((error: unknown) => console.error('Could not connect to the other hosts', error))
    return this.updating
  }

  /** The link to the computer, or null for one not in the list. */
  linkOf(hostId: string): HostLink | null {
    return this.entries.get(hostId)?.link ?? null
  }

  nameOf(hostId: string): string | null {
    return this.entries.get(hostId)?.host.name ?? null
  }

  /** A computer that is connected now, or null. */
  connected(): HostedHost | null {
    for (const { link, host } of this.entries.values()) {
      if (link.state.kind === 'connected') return host
    }
    return null
  }

  onAttention(listener: (hostId: string, attention: HostAttention) => void): () => void {
    this.attentionListeners.add(listener)
    return () => this.attentionListeners.delete(listener)
  }

  /** What `window.kettu.hosts` answers here; the rest stays unsupported. */
  readonly api: Pick<
    KettuApi['hosts'],
    'status' | 'onChanged' | 'request' | 'onSession' | 'retry' | 'reconnect'
  > = {
    status: async () => {
      await this.updating
      return this.status()
    },
    onChanged: (listener) => {
      this.statusListeners.add(listener)
      return () => this.statusListeners.delete(listener)
    },
    request: (hostId, method, params) => this.request(hostId, method, params),
    onSession: (listener) => {
      const first = this.sessionListeners.size === 0
      this.sessionListeners.add(listener)
      // The links start before the app does, whose first listener hears of those already open.
      if (first) {
        for (const { id, open } of this.entries.values()) if (open) listener(id, { kind: 'open' })
      }
      return () => this.sessionListeners.delete(listener)
    },
    retry: async () => this.wake(),
    reconnect: async (id) => {
      this.entries.get(id)?.link.wake()
      return { ok: true }
    },
  }

  private status(): HostsStatus {
    return {
      self: this.options.self(),
      hosts: [...this.entries.values()].map(hostStatus),
      plainTextKey: false,
      keyFailed: false,
      ...(this.otherAccount > 0 ? { otherAccount: this.otherAccount } : {}),
    }
  }

  /** Tells the app the list again, as when the page's own computer changed its name. */
  notify(): void {
    const status = this.status()
    for (const listener of this.statusListeners) listener(status)
  }

  private async request(hostId: string, method: string, params: unknown): Promise<unknown> {
    if (!isOtherHostMethod(method)) {
      throw failure('unknown_method', `Unknown method "${String(method)}"`)
    }
    const entry = this.entries.get(hostId)
    if (!entry || !(await reachable(entry))) {
      throw failure('host_offline', 'The host is not connected')
    }
    return mediaRequest(entry.link, method, params) ?? entry.link.request(method, params)
  }

  private add(id: string, host: HostedHost): void {
    const missed = (problem: RelayProblem | null): void => {
      // A try that fails while connected compared another region.
      if (problem !== null && entry.link.state.kind === 'connected') return
      if (entry.problem === problem) return
      entry.problem = problem
      this.notify()
    }
    const entry: Entry = {
      id,
      host,
      link: this.options.connect(host, missed),
      open: false,
      problem: null,
      terminal: false,
      online: null,
      lastOnlineAt: host.lastOnlineAt ?? null,
    }
    this.entries.set(id, entry)
    const { link } = entry
    const event = (value: unknown): void =>
      this.emit(id, {
        kind: 'event',
        event: value as HostEvent | TerminalEvent | RemoteDesktopEvent,
      })
    link.onHostEvent(event)
    link.onTerminalEvent(event)
    link.onDeviceEvent(event)
    link.onRemoteDesktopEvent(event)
    link.onAdminEvent((value) => {
      if (value.type === 'attention') {
        for (const listener of this.attentionListeners) listener(id, value.attention)
      } else event(value)
    })
    link.onMessage((message) => this.message(entry, message))
    link.onState((state) => this.state(entry, state))
    link.setPace(pace())
    link.start()
  }

  private drop(entry: Entry): void {
    this.entries.delete(entry.id)
    entry.link.stop()
    this.close(entry)
  }

  private close(entry: Entry): void {
    if (!entry.open) return
    entry.open = false
    this.emit(entry.id, { kind: 'closed' })
  }

  private state(entry: Entry, state: LinkState): void {
    if (this.entries.get(entry.id) !== entry) return
    if (state.kind === 'connected') {
      const { host, features, terminal } = state.welcome
      entry.problem = null
      entry.terminal = terminal
      entry.lastOnlineAt = Date.now()
      entry.online = onlineThrough(entry.link, features, this.options.ownRelay === true)
      entry.host = {
        ...entry.host,
        name: host.name,
        deviceName: state.welcome.device.name,
        platform: host.platform,
        version: host.version,
        lastOnlineAt: entry.lastOnlineAt,
        relay: state.welcome.relay ?? entry.host.relay,
        account: state.welcome.account ?? null,
      }
      this.options.changed(entry.host)
      this.notify()
      // A session that was resumed goes on: nothing is read again.
      if (!entry.open) {
        entry.open = true
        this.emit(entry.id, { kind: 'open' })
      }
      return
    }
    // While the host keeps the session, nothing shows of the break.
    if (state.kind === 'reconnecting' && state.kept) return
    if (entry.online) entry.lastOnlineAt = Date.now()
    entry.online = null
    this.close(entry)
    this.notify()
    if (
      state.kind === 'stopped' &&
      (state.reason === 'removed' || state.reason === 'other_account')
    ) {
      this.options.turnedAway(entry.host, state.reason)
    }
  }

  private message(entry: Entry, message: Record<string, unknown>): void {
    if (message.type === 'resync') return this.emit(entry.id, { kind: 'resync' })
    if (message.type === 'terminals.restarted' && Array.isArray(message.ids)) {
      const ids = message.ids.filter((id): id is string => typeof id === 'string')
      return this.emit(entry.id, { kind: 'terminals-restarted', ids })
    }
    if (message.type === 'terminal' && typeof message.allowed === 'boolean') {
      entry.terminal = message.allowed
      return this.notify()
    }
    const name = parseHostRenamed(message)
    if (!name) return
    entry.host = { ...entry.host, name }
    this.options.changed(entry.host)
    this.notify()
  }

  private emit(hostId: string, change: HostSessionChange): void {
    for (const listener of this.sessionListeners) {
      try {
        listener(hostId, change)
      } catch (error) {
        console.error('A listener of the other hosts failed', error)
      }
    }
  }

  private wake(): void {
    for (const { link } of this.entries.values()) link.wake()
  }

  private pace(): void {
    for (const { link } of this.entries.values()) link.setPace(pace())
  }
}

const pace = (): number => (document.visibilityState === 'visible' ? 0 : BACKGROUND_PACE_MS)

const RELAY_ROUTE = 'relay '

function onlineThrough(link: HostLink, features: string[], own: boolean): HostConnection {
  const key = link.currentRoute?.key ?? ''
  const offers = features.length > 0 ? { features: [...features] } : {}
  return key.startsWith(RELAY_ROUTE)
    ? { state: 'online', relay: key.slice(RELAY_ROUTE.length), ...(own ? { own } : {}), ...offers }
    : { state: 'online', peer: true, ...offers }
}

function connectionOf({ link, online, terminal, problem }: Entry): HostConnection {
  const { state } = link
  if (state.kind === 'stopped') return { state: 'stopped', reason: state.reason }
  // A break the host keeps the session over does not show until a try to connect again fails.
  if (online?.state === 'online' && !problem)
    return terminal ? { ...online, terminal: true } : online
  return problem ? { state: 'offline', relay: problem } : { state: 'connecting' }
}

function hostStatus(entry: Entry): HostStatus {
  const { id, host, lastOnlineAt } = entry
  return {
    id,
    publicKey: btoa(String.fromCharCode(...host.hostKey)),
    name: host.name,
    platform: host.platform ?? 'linux',
    version: host.version ?? '',
    addresses: [],
    deviceName: host.deviceName,
    addedAt: 0,
    lastOnlineAt,
    removed: false,
    relay: host.relay,
    ...(host.account !== undefined ? { account: host.account } : {}),
    connection: connectionOf(entry),
  }
}

/** Whether a request may go: at once, or once a first connection under way opens. */
function reachable({ link, problem }: Entry): Promise<boolean> {
  const { state } = link
  if (state.kind === 'connected') return Promise.resolve(true)
  if (state.kind === 'reconnecting') return Promise.resolve(state.kept && !problem)
  if (state.kind === 'stopped' || problem) return Promise.resolve(false)
  return new Promise((resolve) => {
    let off: (() => void) | null = null
    const settle = (is: boolean): void => {
      clearTimeout(timer)
      off?.()
      resolve(is)
    }
    const timer = setTimeout(() => settle(false), FIRST_CONNECTION_MS)
    off = link.onState((now) => {
      if (now.kind !== 'connecting') settle(now.kind === 'connected')
    })
  })
}
