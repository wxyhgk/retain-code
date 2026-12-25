// What the host client is given: its keys and stores, the relay and its regions, and what it
// tells the rest of the process.

import type { DaemonDelegationMode } from '@shared/account-api'
import type { DelegateDaemonAnswer } from '@shared/host-control'
import type { PortChannel } from '@shared/port-channel'
import type { ReverseGrant, ReverseHost } from '@shared/remote/discovery'
import type { HostPairingState, SshAddress } from '@shared/remote/hosts'
import type { KeepaliveTimings } from '@shared/remote/keepalive'
import type { KeyPair } from '@shared/remote/noise'
import type { P2pFailureReason, PeerSystem } from '@shared/remote/p2p'
import type { Hello, WelcomeDaemonClientInfo } from '@shared/remote/protocol'
import type { RelayGroup, RelayRegion } from '@shared/remote/relay'
import type { RelayAttempt } from '@shared/remote/relay-device'
import type {
  RankedRegion,
  RelayPreference,
  RelayPreferMessage,
} from '@shared/remote/relay-regions'
import type { LogFn } from '../../agent-host/storage'
import type { Connect } from '../dial'
import type { HostStore } from '../hosts'
import type { SshProgram, SshRun, SshSetupReport } from '../ssh'
import type { NetworkInterfaceInfo } from 'node:os'
import type { WslProgram, WslPidListener, WslRun } from '../wsl'

/**
 * A relay region that a connection joined through says it drains; `leave` closes that connection,
 * whose session then reconnects through another region.
 */
export type RegionDrained = (url: string, leave: () => void) => void

/** The relay regions as this computer reaches hosts through them. */
export interface ClientRegions {
  /** A host's `relay.regions`. */
  hostRegions(hostId: string, value: unknown): Promise<void>
  /** The host's regions in the order to try them; null where those of `GET /v1` are used. */
  ranked(hostId: string): RankedRegion[] | null
  /** 数据面专用官方中继排序：优先非排空 `bulk` 节点，无健康 `bulk` 时回落常规节点并标记限速。 */
  rankedForData?(hostId: string): { regions: RankedRegion[]; fallbackRateLimited: boolean } | null
  /** 判断指定官方中继 origin 是否带有 `bulk: true` 大流量标记。 */
  regionBulk?(url: string): boolean
  /**
   * Active official regions from the verified signed list, sorted by measured device RTT
   * (including bare-IP pinned nodes with verified pins). Empty when no relay token is held.
   */
  activeRegions?(): RankedRegion[]
  /** What to tell a host of this computer's fastest regions; null before they are timed. */
  preferMessage(): RelayPreferMessage | null
  /** A relay's try ended, for the day's report. */
  dialed(url: string, outcome: RelayAttempt): void
  /** The relay a session went through says its region drains. */
  drained(url: string): void
  /** Records a connection drop or failure on an official relay region. */
  failed?(url: string): void
  /** Whether an official region is currently marked as draining. */
  isDrained?(url: string): boolean
  /** Whether an official region is currently cooling down after recent failures. */
  isCoolingDown?(url: string): boolean
  /** Authoritative group classification (`'official'`, `'community'`, or `'main'`) from the signed list. */
  regionGroup?(url: string): RelayGroup | 'main' | null
  /** Server-reported load penalty in ms for an official region, or 0. */
  regionPenalty?(url: string): number
  /**
   * Of the relays a welcome, a code or `GET /v1` named, those that may get the token in hand: all
   * with a relay token or where the main relay takes none, else the main relay alone.
   */
  allowed(urls: string[]): string[]
  /** Whether `url` is a verified official Kettu relay origin (domain or signed-list node). */
  isOfficialUrl?(url: string): boolean
  /** The id the signed list gives the region at `url`, or null. */
  regionId?(url: string): string | null
  /** The name the signed list gives the region at `url`, or null. */
  regionName?(url: string): string | null
  /** Localized name map for the region at `url` from the signed list, or null. */
  regionNames?(url: string): Record<string, string> | null
  /** Unified RTT for the official region at `url`, or null when unmeasured. */
  regionRtt?(url: string): number | null
  /** Current client-side relay preference. */
  getPreference?(): RelayPreference
  /** Updates the client-side relay preference; returns true when it changed. */
  setPreference?(next: RelayPreference): boolean
  /** Last measured device-to-own-relay RTT for `origin`, or null when unmeasured. */
  ownRtt?(origin: string): number | null
  /** Measures device-to-own-relay RTT for self-hosted relays without sending Kettu tokens. */
  measureOwnRelays?(relays: readonly RelayRegion[], all?: boolean): Promise<void>
  /** Forces a fresh RTT probe across all official regions and known own relays. */
  measureClientRelays?(ownRelays?: readonly RelayRegion[]): Promise<void>
  /** 所有可选官方中继区域，支持按当前使用中的节点集合优先排序。 */
  officialNodes?(inUseUrls?: ReadonlySet<string>): {
    id: string
    url: string
    name?: string
    names?: Record<string, string>
    group?: RelayGroup
    rtt: number | null
  }[]
}

/** The relay of the account sync goes by, where that is not this computer's account. */
export interface SyncRelayClient {
  url: string
  account: string
  /** The account's pairing key, null for an account without one. */
  key: Uint8Array | null
  token: string
}

/** The Kettu relay, as this computer reaches hosts through it. */
export interface RelayClient {
  /** The main relay's origin, tried for every host on the relay. */
  main: string
  /**
   * What this computer gives the relays now: its relay token, or its access token where they
   * take no other; null while it is signed in to no Kettu account.
   */
  token(): string | null
  /** Opens a socket to a relay, through the pin of a region at an IP address; `own` as below. */
  openSocket(url: string, pin?: string, own?: boolean): WebSocket
  /** The relay regions; without them, the relays of `GET /v1` in their order. */
  regions?: ClientRegions
  /** An official relay refused the active credential (4401); `token` is the credential refused. */
  unauthorized?(token: string): void
  /**
   * Reads JSON from a relay's URL, with the relay/access token as a bearer token when given and
   * optional certificate pin for verified IP-based regions; rejects when the relay cannot be
   * reached. Without it the account's hosts cannot be listed. `own` says the owner runs the relay,
   * which is then reached without a proxy.
   */
  fetchJson?(
    url: string,
    token?: string,
    pin?: string,
    own?: boolean,
  ): Promise<{ status: number; body: unknown }>
  /** Legacy single enabled self-hosted relay for host discovery. */
  ownRelay?(): { url: string; pin: string | null; key: string } | null
  /** All enabled self-hosted relays (each with its own isolated key) for multi-relay host discovery. */
  ownRelays?(): readonly {
    id?: string
    name?: string | null
    url: string
    pin: string | null
    key: string
  }[]
  /** The relay of the account sync goes by, while signed in to one of its own. */
  syncRelay?(): SyncRelayClient | null
}

export interface HostClientOptions {
  /** The desktop app's own key as a device, separate from its key as a host. */
  key: KeyPair
  hosts: HostStore
  /** Who says hello: kind `desktop` or `daemon`, the app's version and the system. */
  client: Hello['client']
  /** 是否在 hello 能力位里声明支持内置浏览器调用；缺省为 true，无头 daemon 设为 false。 */
  browser?: boolean
  /** Reads the releases an install over SSH or in WSL checks; the platform's when absent. */
  fetch?: typeof fetch
  /** This computer's name, which pairing suggests. */
  name(): string
  /**
   * The Kettu account this computer is signed in to, which its hellos name; null or absent for
   * none. Hosts of another account are folded away and not connected.
   */
  account?(): string | null
  /**
   * The pairing key of that account, null for an account without one: with it this computer adds
   * itself to the account's other hosts, each side proving it holds the key.
   */
  accountKey?(): Uint8Array | null
  /** How often the account's hosts are looked through for new ones, null for never. */
  accountPairMs?: number | null
  /** A port to main for a welcomed host's session; null when there is none yet, and asked again. */
  openMainPort?(hostId: string): Promise<PortChannel | null>
  /** 可选直连事件路由钩子：高频事件直发渲染窗口，主进程仅保留控制面和轻量元数据。 */
  dispatchToMain?(hostId: string, message: unknown, toMain: (msg: unknown) => void): void
  /** 远端主机连接关闭时通知直连事件路由器清理对应主机的节流器。 */
  hostPortClosed?(hostId: string): void
  /** The hosts or their connections changed. */
  changed(): void
  /** How a pairing goes, for the Add host that pasted its link. */
  pairing(pairId: number, state: HostPairingState): void
  /**
   * Letting a host this computer was just added to use it in turn: this computer's own host as
   * that host keeps it, null while it serves no devices through the relay, and adding that
   * host's device here, false when it could not be.
   */
  reverse?: { own(): ReverseHost | null; grant(grant: ReverseGrant): Promise<boolean> }
  /** 代签发、撤销与刷新 daemon 账号凭证的父进程桥接（仅桌面端客户端提供）。 */
  daemonAccount?: {
    delegate(
      info: WelcomeDaemonClientInfo,
      mode: DaemonDelegationMode,
    ): Promise<DelegateDaemonAnswer>
    revoke(refreshToken: string): void
    check(): void
  }
  log: LogFn
  connect?: Connect
  /** The relay; absent, hosts are reached directly alone. */
  relay?: RelayClient
  /** WebRTC peer-to-peer backend for direct NAT traversal; null/absent disables P2P. */
  peers?(): PeerSystem | null
  /** Reports anonymous aggregate P2P punch outcomes for the daily relay report. */
  punched?(opened: boolean, reason?: P2pFailureReason): void
  /** Initial client-side relay preference (`'auto'`, `'official:<id>'`, or `'own:<origin>'`). */
  relayPreference?: RelayPreference | string
  /** How long a try has to finish a handshake. */
  timeoutMs?: number
  /** The same through SSH. */
  sshTimeoutMs?: number
  /** The ssh to run; the system's by default. */
  ssh?: SshProgram
  /** The wsl.exe to run on Windows; `%SystemRoot%\System32\wsl.exe` by default. */
  wsl?: WslProgram
  /** How long a WSL bridge dial may wait for a finished handshake. */
  wslTimeoutMs?: number
  /** How long stopping a WSL keepalive waits for its child tree to exit before continuing. */
  wslKeepaliveStopTimeoutMs?: number
  /** Interval (ms) between WSL cold-start port probes while a newly started daemon boots. */
  wslProbeIntervalMs?: number
  /** Maximum additional WSL cold-start port probes before falling back to retry backoff. */
  wslColdStartProbes?: number
  /** Reports spawned/exited `wsl.exe` PIDs to Main for crash-orphan cleanup. */
  onWslPid?: WslPidListener
  /** Optional override for local-download + WSL-pipe install fallback. */
  relayWslInstall?: (params: {
    distro: string
    version: string
    system: SshSetupReport['system']
    noService?: boolean
    checksums?: string
    signal: AbortSignal
  }) => Promise<WslRun | null>
  /**
   * The script that installs the daemon's `version`; the release's own by default, which carries
   * the checksums of its packages as verified against the release key. Rejects when none could be.
   */
  installScript?: (version: string, signal: AbortSignal) => Promise<string>
  /** The hosts the user disconnected before this process restarted, which stay so. */
  disconnected?: readonly string[]
  /**
   * Optional override for the local-download + SSH-pipe fallback used when remote `install.sh`
   * cannot reach download sources directly.
   */
  relayInstall?: (params: {
    address: SshAddress
    version: string
    system: SshSetupReport['system']
    checksums?: string
    signal: AbortSignal
  }) => Promise<SshRun | null>
  retryDelay?: (failures: number) => number
  now?: () => number
  /** When a quiet host is pinged and given up, DEVICE_KEEPALIVE unless a test shortens it. */
  keepalive?: KeepaliveTimings
  /** How long a dropped resumable session stays held before closing; RESUME_MS unless a test shortens it. */
  resumeMs?: number
  /** A host's ranked relay regions changed: it said its regions, or this computer timed its own. */
  regionsChanged?(hostId: string): void
  /** How often the network interfaces are read for a change; null reads them never. */
  networkCheckMs?: number | null
  /** Optional network interface reader override, for deterministic tests. */
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>
  /** Delay before comparing alternate paths after a relay or address update. */
  compareAfterMs?: number
  /** Anti-flap cooldown (ms) before failing back to a recovered higher-priority relay tier; defaults to 60s. */
  failbackCooldownMs?: number
  /** Minimum interval (ms) between automatic background relay-discovery heals; null disables it. */
  autoHealMs?: number | null
  /** This computer's own host public key (base64), excluded during background relay auto-heal. */
  ownKey?(): Promise<string | null>
  /** Local ports owned by Kettu itself that browser forwards must never bind directly. */
  isForwardPortReserved?(port: number): boolean
  /** 客户端数据面零活跃流时的空闲回收超时（毫秒），默认 60 秒。 */
  dataLaneIdleMs?: number
  /** 数据面回落至非 `bulk` 官方中继时的保守发送速率上限（字节/秒）。 */
  dataLaneFallbackRateBytesPerSec?: number
  /** 数据面拨号时直连相对中继的优先等待窗口（毫秒），默认 250 ms。 */
  dataLaneDirectHeadStartMs?: number
}
