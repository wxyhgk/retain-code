// The known hosts as the app sees them: their status, what is asked of each link, forgetting a
// host, the patch pace, and the actions of an SSH host's page.

import type { BrowserForward } from '@shared/browser'
import {
  type HostConnection,
  type HostStatus,
  type KnownHost,
  normalizeHostDisplayName,
  type SshAddress,
  type SshManageAction,
  type SshManageResult,
  type WslManageAction,
  type WslManageResult,
  type WslStartupMode,
} from '@shared/remote/hosts'
import { type DirectAddress, MAX_PACE_MS } from '@shared/remote/protocol'
import {
  parseSetupReport,
  runSsh,
  SETUP_TIMEOUT_MS,
  setupScript,
  type SshDevice,
  type SshRun,
  type SshSetupReport,
} from '../ssh'
import type { ClientCore } from './core'
import { HostLink } from './host-link'
import type { HostClientOptions } from './options'
import type { ClientParts } from './parts'
import type { HostSession } from './session'
import { failure, SshManaging } from './ssh-managing'
import {
  type WslRun,
  type WslSetupReport,
  runWsl,
  wslSetupScript,
  parseWslSetupReport,
  type WslKeepalive,
} from '../wsl'
import { wslManageFailure, WslManaging } from './wsl-managing'
import type { HostRouteInfo } from './data-lanes'

export class ClientHosts {
  /** The hosts an action of their page runs on, which stopping the client aborts. */
  private readonly managing = new Map<string, AbortController>()
  /** Desired patch pace (ms) requested from connected remote hosts; 0 for foreground streaming. */
  private paceMs = 0

  constructor(
    private readonly options: Pick<HostClientOptions, 'changed' | 'hosts'>,
    private readonly core: ClientCore,
    private readonly parts: Pick<ClientParts, 'accountHosts' | 'dataLanes'>,
  ) {}

  list(): HostStatus[] {
    return this.options.hosts.list().map((host) => this.status(host))
  }

  /** Current outbound patch pace (ms) requested from connected remote hosts. */
  pace(): number {
    return this.paceMs
  }

  /** Sets how often connected remote hosts may batch patches (0 for immediate streaming). */
  setPace(ms: number): void {
    if (!Number.isFinite(ms)) return
    const next = Math.min(MAX_PACE_MS, Math.max(0, Math.round(ms)))
    if (next === this.paceMs) return
    this.paceMs = next
    if (this.core.stopped) return
    for (const link of this.core.links.values()) link.syncPace()
  }

  /** A known host with its connection now, or null when it is not known. */
  statusOf(id: string): HostStatus | null {
    const host = this.options.hosts.get(id)
    return host ? this.status(host) : null
  }

  /** Runs the setup script on a machine: its run, and what it printed; null once aborted. */
  async sshSetup(
    address: SshAddress,
    device: SshDevice | null,
    signal: AbortSignal,
  ): Promise<{ run: SshRun; report: SshSetupReport } | null> {
    const run = await runSsh(this.core.ssh, address, setupScript(device), {
      timeoutMs: SETUP_TIMEOUT_MS,
      signal,
    })
    return run && { run, report: parseSetupReport(run.stdout) }
  }

  /**
   * Runs an action of the page of a host added over SSH; one at a time for each host. Reconnect
   * also tries any other known host at once, as a view waiting for it asks.
   */
  async manageSsh(id: string, action: SshManageAction): Promise<SshManageResult> {
    const host = this.options.hosts.get(id)
    if (!this.core.stopped && host && !host.ssh && action.kind === 'reconnect') {
      await this.reconnect(id)
      return { ok: true }
    }
    if (this.core.stopped || !host?.ssh) return failure('unknown_host')
    if (this.managing.has(id)) return failure('busy')
    const aborting = new AbortController()
    this.managing.set(id, aborting)
    try {
      return await new SshManaging(this.core.client, host, host.ssh, aborting.signal).run(action)
    } finally {
      if (this.managing.get(id) === aborting) this.managing.delete(id)
    }
  }

  /** Runs the setup script inside a local WSL distribution. */
  async wslSetup(
    distro: string,
    device: SshDevice | null,
    signal: AbortSignal,
  ): Promise<{ run: WslRun; report: WslSetupReport } | null> {
    const run = await runWsl(this.core.wsl, distro, wslSetupScript(device), {
      timeoutMs: SETUP_TIMEOUT_MS,
      signal,
    })
    return run && { run, report: parseWslSetupReport(run.stdout) }
  }

  /** Runs a management action on a local WSL 2 host; serialized per host. */
  async manageWsl(id: string, action: WslManageAction): Promise<WslManageResult> {
    const host = this.options.hosts.get(id)
    if (this.core.stopped || !host?.wsl) return wslManageFailure('unknown_host')
    if (action.kind === 'disconnect' || action.kind === 'startup') {
      return new WslManaging(this.core.client, host, host.wsl, new AbortController().signal).run(
        action,
      )
    }
    if (this.managing.has(id)) return wslManageFailure('busy')
    const aborting = new AbortController()
    this.managing.set(id, aborting)
    try {
      return await new WslManaging(this.core.client, host, host.wsl, aborting.signal).run(action)
    } finally {
      if (this.managing.get(id) === aborting) this.managing.delete(id)
    }
  }

  /**
   * Suspends auto-reconnect, cancels pending timers/dials, and drops active sessions and data
   * lanes for a local WSL 2 host while update or uninstall runs.
   */
  beginWslMaintenance(id: string): symbol | null {
    this.parts.dataLanes.dataLanes.closeHost(id)
    return this.core.links.get(id)?.beginWslMaintenance() ?? null
  }

  /** Ends WSL maintenance suspension started by `beginWslMaintenance`. */
  endWslMaintenance(id: string, token: symbol | null, options?: { resume?: boolean }): void {
    if (!token) return
    this.core.links.get(id)?.endWslMaintenance(token, options)
  }

  /** Explicitly wakes a local WSL 2 host and waits for its connection try to settle. */
  wakeWsl(id: string, options?: { forceRestartKeepalive?: boolean }): Promise<void> {
    return this.core.links.get(id)?.wakeWslNow(options) ?? Promise.resolve()
  }

  /** Explicitly disconnects a local WSL 2 host and releases its keepalive handle. */
  disconnectWsl(id: string): void {
    this.core.links.get(id)?.disconnectWslNow()
  }

  /** Stops Kettu's keepalive handle for a local WSL 2 host and waits for its child tree to exit. */
  stopWslKeepalive(id: string, timeoutMs?: number): Promise<void> {
    return this.core.links.get(id)?.stopWslKeepalive(timeoutMs) ?? Promise.resolve()
  }

  /** Updates the startup policy of a local WSL 2 host. */
  setWslStartup(id: string, startup: WslStartupMode): void {
    const host = this.options.hosts.get(id)
    if (!host?.wsl) return
    if (host.wsl.startup !== startup) {
      this.options.hosts.update(id, { wsl: { ...host.wsl, startup } })
      this.options.changed()
    }
    this.core.links.get(id)?.wslStartupChanged(startup)
  }

  /** The client stops: the actions of SSH hosts' pages are aborted. */
  stop(): void {
    for (const aborting of this.managing.values()) aborting.abort()
  }

  /** Tries a host not connected at once, as the user asked; settles once the try did. */
  reconnect(id: string): Promise<void> {
    return this.core.links.get(id)?.reconnectByUser() ?? Promise.resolve()
  }

  /** Disconnects from a host until the user reconnects it; it stays known and is told nothing. */
  disconnect(id: string): boolean {
    const link = this.core.links.get(id)
    if (!link?.disconnect()) return false
    this.parts.dataLanes.dataLanes.closeHost(id)
    return true
  }

  online(id: string): boolean {
    return this.core.links.get(id)?.connection.state === 'online'
  }

  /** Renames this computer on a host it is connected to; false when it is not. */
  rename(id: string, name: string): boolean {
    return this.core.links.get(id)?.rename(name) ?? false
  }

  /** Sets or clears a local display name for a known host; false when it is not known. */
  setDisplayName(id: string, displayName: string | null): boolean {
    const host = this.options.hosts.get(id)
    if (!host) return false
    const normalized = displayName === null ? null : normalizeHostDisplayName(displayName)
    const next = normalized && normalized !== host.name ? normalized : undefined
    if (next === host.displayName) return true
    if (!this.options.hosts.update(id, { displayName: next })) return false
    this.options.changed()
    return true
  }

  /** Forwards a direct renderer window RPC request to an active or resumable host link. */
  sendDirectRequest(
    hostId: string,
    message: { type: 'request'; id: number; method: string; params: unknown },
  ): boolean {
    if (this.core.stopped) return false
    return this.core.links.get(hostId)?.sendDirectRequest(message) ?? false
  }

  /** A port on this computer that reaches a dev server on a host; null when none can. */
  forward(
    id: string,
    sessionId: string,
    forward: BrowserForward,
    reservedPorts?: readonly number[],
  ): Promise<number | null> {
    return (
      this.core.links.get(id)?.forward(sessionId, forward, reservedPorts) ?? Promise.resolve(null)
    )
  }

  closeForwards(id: string, sessionId: string): void {
    this.core.links.get(id)?.closeForwards(sessionId)
  }

  setAddresses(id: string, addresses: DirectAddress[]): boolean {
    if (!this.options.hosts.update(id, { addresses })) return false
    this.options.changed()
    this.core.links.get(id)?.addressesChanged()
    return true
  }

  /** Returns live Control Lane route & feature metadata for a known host. */
  hostRouteInfo(hostId: string): HostRouteInfo {
    const link = this.core.links.get(hostId)
    return (
      link?.routeInfo() ?? {
        online: false,
        supportsDataLane: false,
        supportsP2p: false,
        onOfficialRelay: false,
        onBlockedRdRelay: false,
        routeKind: null,
      }
    )
  }

  /** Forgets a host here: its connection ends, and the host is told nothing. */
  async remove(id: string): Promise<boolean> {
    this.parts.dataLanes.closeDataLane(id)
    this.core.links.get(id)?.close()
    this.core.links.delete(id)
    this.parts.accountHosts.clearHealedRelays(id)
    const removed = await this.options.hosts.remove(id)
    if (removed) this.options.changed()
    return removed
  }

  /** The relay's token is gone: no host stays reached through the relay. */
  leaveRelay(): void {
    for (const host of this.options.hosts.list()) {
      const lane = this.parts.dataLanes.dataLane(host.id)
      if (lane && 'relay' in lane.via && !lane.via.own) {
        this.parts.dataLanes.closeDataLane(host.id)
      }
    }
    for (const link of this.core.links.values()) link.leaveRelay()
  }

  /** A pairing's welcomed session becomes its host's connection. */
  adopt(host: KnownHost, session: HostSession, wslKeepalive?: WslKeepalive | null): HostStatus {
    if (this.core.stopped) {
      session.close()
      wslKeepalive?.stop()
      return this.status(host)
    }
    const link = this.linkFor(host.id)
    link.adopt(session, wslKeepalive)
    this.options.changed()
    return this.status(this.options.hosts.get(host.id) ?? host)
  }

  linkFor(id: string): HostLink {
    let link = this.core.links.get(id)
    if (!link) {
      link = new HostLink(this.core.client, id)
      this.core.links.set(id, link)
    }
    return link
  }

  private status(host: KnownHost): HostStatus {
    const fallback: HostConnection = host.removed
      ? { state: 'stopped', reason: 'removed' }
      : { state: 'offline' }
    return { ...host, connection: this.core.links.get(host.id)?.timedConnection() ?? fallback }
  }
}
