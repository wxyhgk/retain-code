// The desktop app as a device of other hosts: one connection to each known host, kept up with
// backoff, pairing with the host of a pasted link, and adding a machine over SSH. Each session's
// host protocol reaches main through a port of its own, with its binary values carried as byte
// streams. A host of version 2 keeps the session through a drop for a while: the link
// acknowledges what it receives, resumes with the welcome's token, keeps main's port, and sends
// again the requests the host did not read.
//
// The work is done by the parts in `client/`, one for each topic; this is what the rest of the
// process sees of them.

import type { DaemonDelegationMode } from '@shared/account-api'
import type { BrowserForward } from '@shared/browser'
import type { LaneTarget } from '@shared/remote/data-lane'
import type {
  DiscoveredHosts,
  PairGroup,
  ReverseGrant,
  ReverseHost,
} from '@shared/remote/discovery'
import type {
  ClientRelayNodes,
  HostRelayRoute,
  HostStatus,
  KnownHost,
  RelayProblem,
  SshAddress,
  SshManageAction,
  SshManageResult,
  WslStartupMode,
  WslManageAction,
  WslManageResult,
} from '@shared/remote/hosts'
import type { PairingPayload } from '@shared/remote/pairing'
import type { PathTimes } from '@shared/remote/paths'
import type { DirectAddress, Hello, Welcome } from '@shared/remote/protocol'
import type { HostRelay, RelayGroup, RelayRegion, RelayRoutingMode } from '@shared/remote/relay'
import type { RelayEndpoint } from '@shared/remote/relay-device'
import type { RankedRegion, RelayPreference } from '@shared/remote/relay-regions'
import type { MuxStream } from '@shared/remote/stream-mux'
import type { DaemonAttachOutcome } from './client/account'
import type { AccountHosts } from './client/account-hosts'
import type { HostClientOptions, RegionDrained } from './client/options'
import type { LiveHostRelayState } from './client/own-relays'
import type { HostSession } from './client/session'
import type { DiscoveredRelay } from './client/shared'
import type { ClientDataLane, OpenDataStreamOptions, OpenedDataStream } from './data-lane'
import type { Connect, RelayRoute } from './dial'
import type { SshDevice, SshProgram, SshRun, SshSetupReport } from './ssh'
import type { SyncRelayClient } from './client/options'
import { createClientParts, type ClientParts } from './client/parts'
import type { WslProgram, WslKeepalive, WslRun, WslSetupReport } from './wsl'
import type { ClientCore } from './client/core'
import type { HostRouteInfo } from './client/data-lanes'

export { dataLaneRelayPolicy, disallowsMainOfficialRelay } from './client/data-lanes'
export { FAILBACK_COOLDOWN_MS } from './client/host-link'
export {
  type ClientRegions,
  type HostClientOptions,
  type RegionDrained,
  type RelayClient,
} from './client/options'
export { networkPrint } from './client/lifecycle'
export { retryDelay } from './client/shared'

/** Each method is explained where a part implements it. */
export class HostClient {
  readonly connect: Connect
  readonly timeoutMs: number
  readonly sshTimeoutMs: number
  readonly wslTimeoutMs: number
  readonly wslKeepaliveStopTimeoutMs: number
  readonly wslProbeIntervalMs: number
  readonly wslColdStartProbes: number
  readonly ssh: SshProgram
  readonly wsl: WslProgram
  readonly installScript: (version: string, signal: AbortSignal) => Promise<string>
  readonly installPlan: (
    version: string,
    signal: AbortSignal,
    options?: { noService?: boolean },
  ) => Promise<{ script: string; checksums?: string }>
  readonly relayInstall: (params: {
    address: SshAddress
    version: string
    system: SshSetupReport['system']
    checksums?: string
    signal: AbortSignal
  }) => Promise<SshRun | null>
  readonly relayWslInstall: ClientCore['relayWslInstall']
  readonly retryDelay: (failures: number) => number
  private readonly parts: ClientParts

  constructor(readonly options: HostClientOptions) {
    const { core, parts } = createClientParts(this, options)
    this.parts = parts
    this.connect = core.connect
    this.timeoutMs = core.timeoutMs
    this.sshTimeoutMs = core.sshTimeoutMs
    this.wslTimeoutMs = core.wslTimeoutMs
    this.wslKeepaliveStopTimeoutMs = core.wslKeepaliveStopTimeoutMs
    this.wslProbeIntervalMs = core.wslProbeIntervalMs
    this.wslColdStartProbes = core.wslColdStartProbes
    this.ssh = core.ssh
    this.wsl = core.wsl
    this.installScript = core.installScript
    this.installPlan = core.installPlan
    this.relayInstall = core.relayInstall
    this.relayWslInstall = core.relayWslInstall
    this.retryDelay = core.retryDelay
  }

  getRelayPreference(): RelayPreference {
    return this.parts.routes.getRelayPreference()
  }

  setRelayPreference(next: RelayPreference | string): void {
    this.parts.routes.setRelayPreference(next)
  }

  setOwnRelayState(hostId: string, state: LiveHostRelayState | null): void {
    this.parts.ownRelays.setOwnRelayState(hostId, state)
  }

  setOwnRelay(
    hostId: string,
    own: { url: string; pin?: string; hostRtt: number | null } | null,
  ): void {
    this.parts.ownRelays.setOwnRelay(hostId, own)
  }

  ownRelayConnected(hostId: string, origin: string): boolean | undefined {
    return this.parts.ownRelays.ownRelayConnected(hostId, origin)
  }

  knownOwnRelays(): (RelayRegion & { id: string; name?: string })[] {
    return this.parts.ownRelays.knownOwnRelays()
  }

  cloudRelayGroup(url: string, hostId?: string): RelayGroup | 'main' {
    return this.parts.routes.cloudRelayGroup(url, hostId)
  }

  resolveEffectivePolicy(
    relay: HostRelay | undefined,
    hostId: string | undefined,
  ): { mode: RelayRoutingMode; order: string[]; hasHostPolicy: boolean } {
    return this.parts.ownRelays.resolveEffectivePolicy(relay, hostId)
  }

  relayTierFor(
    relay: HostRelay | undefined,
    hostId: string | undefined,
    url: string,
  ): number | null {
    return this.parts.routes.relayTierFor(relay, hostId, url)
  }

  clearHealedRelays(hostId: string): void {
    this.parts.accountHosts.clearHealedRelays(hostId)
  }

  setHostRelayRoute(id: string, route: HostRelayRoute): boolean {
    return this.parts.routes.setHostRelayRoute(id, route)
  }

  discoveryRelayEndpoints(
    discovered: readonly DiscoveredRelay[],
    token: string | null,
  ): RelayEndpoint[] {
    return this.parts.routes.discoveryRelayEndpoints(discovered, token)
  }

  preferredRelayUrl(relay: HostRelay | undefined, hostId: string): string | null {
    return this.parts.routes.preferredRelayUrl(relay, hostId)
  }

  relayRoute(
    relay: HostRelay | undefined,
    last: string | null,
    hostId?: string,
    drained?: RegionDrained,
    options?: {
      includeFastRegions?: boolean
      times?: PathTimes
      onUnreachable?: (url: string) => void
    },
  ): RelayRoute | RelayProblem | null {
    return this.parts.routes.relayRoute(relay, last, hostId, drained, options)
  }

  regionRoutes(
    relay: HostRelay | undefined,
    hostId: string,
    drained?: RegionDrained,
    times?: PathTimes,
  ): { url: string; rtt: number | null; penaltyMs: number; own: boolean; route: RelayRoute }[] {
    return this.parts.routes.regionRoutes(relay, hostId, drained, times)
  }

  relayNodes(): ClientRelayNodes {
    return this.parts.nodes.relayNodes()
  }

  measureRelays(): Promise<void> {
    return this.parts.nodes.measureRelays()
  }

  relayNodesChanged(): void {
    this.parts.nodes.relayNodesChanged()
  }

  relayRegions(hostId: string): RankedRegion[] | null {
    return this.parts.routes.relayRegions(hostId)
  }

  refreshOnlineRelayMetadata(): boolean {
    return this.parts.nodes.refreshOnlineRelayMetadata()
  }

  regionsChanged(prefer: boolean): void {
    this.parts.nodes.regionsChanged(prefer)
  }

  relayVia(
    id: string,
    token: string | null,
    relays: RelayEndpoint[],
    drained?: RegionDrained,
    onUnreachable?: (url: string) => void,
    dialOptions?: { mode?: RelayRoutingMode; isCoolingDown?: (url: string) => boolean },
  ): RelayRoute {
    return this.parts.routes.relayVia(id, token, relays, drained, onUnreachable, dialOptions)
  }

  isOwnRelay(relay: HostRelay): boolean {
    return this.parts.ownRelays.isOwnRelay(relay)
  }

  ownRelayUrl(url: string): boolean {
    return this.parts.ownRelays.ownRelayUrl(url)
  }

  start(): void {
    this.parts.lifecycle.start()
  }

  list(): HostStatus[] {
    return this.parts.hosts.list()
  }

  account(): string | null {
    return this.parts.account.account()
  }

  /** The account `host` is told of, and whether it is folded away as neither's. */
  accountFor(host: KnownHost): string | null {
    return this.parts.syncRelay.accountFor(host)
  }

  folded(host: KnownHost): boolean {
    return this.parts.syncRelay.folded(host)
  }

  syncRelay(): SyncRelayClient | null {
    return this.parts.syncRelay.relay()
  }

  accountChanged(): void {
    this.parts.account.accountChanged()
  }

  pairAccount(): Promise<void> {
    return this.parts.account.pairAccount()
  }

  needsDaemonAttach(welcome: Welcome): boolean {
    return this.parts.account.needsDaemonAttach(welcome)
  }

  attachDaemonOnSession(
    session: HostSession,
    welcome: Welcome,
    mode: DaemonDelegationMode,
  ): Promise<DaemonAttachOutcome> {
    return this.parts.account.attachDaemonOnSession(session, welcome, mode)
  }

  attachDaemonWith(
    call: (
      method: string,
      params: unknown,
      timeoutMs: number,
    ) => Promise<{ result: unknown } | { error: string }>,
    welcome: Welcome,
    mode: DaemonDelegationMode,
  ): Promise<DaemonAttachOutcome> {
    return this.parts.account.attachDaemonWith(call, welcome, mode)
  }

  pace(): number {
    return this.parts.hosts.pace()
  }

  setPace(ms: number): void {
    this.parts.hosts.setPace(ms)
  }

  hello(model?: string, host?: Pick<KnownHost, 'account'> | null): Hello {
    return this.parts.account.hello(model, host)
  }

  pair(pairId: number, payload: PairingPayload, model: string, expectedHostId?: string): void {
    this.parts.pairings.pair(pairId, payload, model, expectedHostId)
  }

  addSsh(pairId: number, address: SshAddress, model: string): void {
    this.parts.pairings.addSsh(pairId, address, model)
  }

  closePairing(pairId: number): void {
    this.parts.pairings.closePairing(pairId)
  }

  accountHosts(ownKey: string | null): Promise<AccountHosts> {
    return this.parts.accountHosts.accountHosts(ownKey)
  }

  maybeAutoHeal(options?: { force?: boolean }): void {
    this.parts.accountHosts.maybeAutoHeal(options)
  }

  ownRelaysChanged(): void {
    this.parts.accountHosts.ownRelaysChanged()
  }

  discover(ownKey: string | null): Promise<DiscoveredHosts> {
    return this.parts.accountHosts.discover(ownKey)
  }

  pairDiscovered(
    pairId: number,
    relayId: string,
    ownKey: string | null,
    model: string,
    group?: PairGroup | null,
  ): void {
    this.parts.pairings.pairDiscovered(pairId, relayId, ownKey, model, group)
  }

  grantReverse(hostId: string): Promise<'added' | 'failed' | 'unsupported'> {
    return this.parts.pairings.grantReverse(hostId)
  }

  addReverseHost(host: ReverseHost): Promise<ReverseGrant | null> {
    return this.parts.pairings.addReverseHost(host)
  }

  statusOf(id: string): HostStatus | null {
    return this.parts.hosts.statusOf(id)
  }

  matchPairing(pairId: number, match: boolean, reverse?: boolean): void {
    this.parts.pairings.matchPairing(pairId, match, reverse)
  }

  sshSetup(
    address: SshAddress,
    device: SshDevice | null,
    signal: AbortSignal,
  ): Promise<{ run: SshRun; report: SshSetupReport } | null> {
    return this.parts.hosts.sshSetup(address, device, signal)
  }

  manageSsh(id: string, action: SshManageAction): Promise<SshManageResult> {
    return this.parts.hosts.manageSsh(id, action)
  }

  reconnect(id: string): Promise<void> {
    return this.parts.hosts.reconnect(id)
  }

  online(id: string): boolean {
    return this.parts.hosts.online(id)
  }

  rename(id: string, name: string): boolean {
    return this.parts.hosts.rename(id, name)
  }

  setDisplayName(id: string, displayName: string | null): boolean {
    return this.parts.hosts.setDisplayName(id, displayName)
  }

  sendDirectRequest(
    hostId: string,
    message: { type: 'request'; id: number; method: string; params: unknown },
  ): boolean {
    return this.parts.hosts.sendDirectRequest(hostId, message)
  }

  forward(
    id: string,
    sessionId: string,
    forward: BrowserForward,
    reservedPorts?: readonly number[],
  ): Promise<number | null> {
    return this.parts.hosts.forward(id, sessionId, forward, reservedPorts)
  }

  closeForwards(id: string, sessionId: string): void {
    this.parts.hosts.closeForwards(id, sessionId)
  }

  setAddresses(id: string, addresses: DirectAddress[]): boolean {
    return this.parts.hosts.setAddresses(id, addresses)
  }

  openDataStream(
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options?: OpenDataStreamOptions,
  ): Promise<MuxStream> {
    return this.parts.dataLanes.openDataStream(hostId, target, meta, options)
  }

  openDataStreamWithLane(
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options?: OpenDataStreamOptions,
  ): Promise<OpenedDataStream> {
    return this.parts.dataLanes.openDataStreamWithLane(hostId, target, meta, options)
  }

  hostRouteInfo(hostId: string): HostRouteInfo {
    return this.parts.hosts.hostRouteInfo(hostId)
  }

  dataLane(hostId: string): ClientDataLane | null {
    return this.parts.dataLanes.dataLane(hostId)
  }

  dataLaneCount(hostId?: string): number {
    return this.parts.dataLanes.dataLaneCount(hostId)
  }

  closeDataLane(hostId: string): void {
    this.parts.dataLanes.closeDataLane(hostId)
  }

  remove(id: string): Promise<boolean> {
    return this.parts.hosts.remove(id)
  }

  leaveRelay(): void {
    this.parts.hosts.leaveRelay()
  }

  resume(): void {
    this.parts.lifecycle.resume()
  }

  retryOffline(): void {
    this.parts.lifecycle.retryOffline()
  }

  stop(): Promise<void> {
    return this.parts.lifecycle.stop()
  }

  adopt(host: KnownHost, session: HostSession, wslKeepalive?: WslKeepalive | null): HostStatus {
    return this.parts.hosts.adopt(host, session, wslKeepalive)
  }

  ended(pairing: { pairId: number }): void {
    this.parts.pairings.ended(pairing)
  }

  disconnect(id: string): boolean {
    return this.parts.hosts.disconnect(id)
  }

  setWslStartup(id: string, startup: WslStartupMode): void {
    this.parts.hosts.setWslStartup(id, startup)
  }

  stopWslKeepalive(id: string, timeoutMs?: number): Promise<void> {
    return this.parts.hosts.stopWslKeepalive(id, timeoutMs)
  }

  disconnectWsl(id: string): void {
    this.parts.hosts.disconnectWsl(id)
  }

  wakeWsl(id: string, options?: { forceRestartKeepalive?: boolean }): Promise<void> {
    return this.parts.hosts.wakeWsl(id, options)
  }

  endWslMaintenance(id: string, token: symbol | null, options?: { resume?: boolean }): void {
    this.parts.hosts.endWslMaintenance(id, token, options)
  }

  beginWslMaintenance(id: string): symbol | null {
    return this.parts.hosts.beginWslMaintenance(id)
  }

  manageWsl(id: string, action: WslManageAction): Promise<WslManageResult> {
    return this.parts.hosts.manageWsl(id, action)
  }

  wslSetup(
    distro: string,
    device: SshDevice | null,
    signal: AbortSignal,
  ): Promise<{ run: WslRun; report: WslSetupReport } | null> {
    return this.parts.hosts.wslSetup(distro, device, signal)
  }

  addWsl(pairId: number, distro: string, startup: WslStartupMode, model: string): void {
    this.parts.pairings.addWsl(pairId, distro, startup, model)
  }
}
