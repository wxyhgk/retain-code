// Data lanes: the connections of their own each host gets for bulk streams, dialed on demand.

import { portError } from '@shared/hosts-text'
import { PortRequestError } from '@shared/port-rpc'
import { isLocalHost } from '@shared/remote/address'
import { DATA_LANE_FEATURE, type LaneTarget } from '@shared/remote/data-lane'
import { type DeviceChannel, startDeviceChannel } from '@shared/remote/device-channel'
import { foldedHost } from '@shared/remote/hosts'
import { type P2pFailureReason, P2pPunchError } from '@shared/remote/p2p'
import {
  type ClosingReason,
  type Hello,
  parseClosing,
  parseWelcome,
  type Welcome,
} from '@shared/remote/protocol'
import type { MuxStream } from '@shared/remote/stream-mux'
import type { Transport } from '@shared/remote/transport'
import {
  type ClientDataLane,
  ClientDataLanePool,
  type DataLaneRelayPolicy,
  type DataLaneRouteKind,
  type DialDataLaneOptions,
  type DialedDataLane,
  type OpenDataStreamOptions,
  type OpenedDataStream,
  resolveDataLaneRelayPolicy,
  stricterRelayPolicy,
} from '../data-lane'
import { publicKeyBytes } from '../devices'
import { type Connect, dial, type RelayRoute, type Via } from '../dial'
import { SSH_LOOPBACK, SshForward } from '../ssh'
import type { ClientCore } from './core'
import type { HostClientOptions, RegionDrained } from './options'
import type { ClientParts } from './parts'
import { WELCOME_TIMEOUT_MS } from './shared'
import { REMOTE_DESKTOP_ID } from '@shared/remote-desktop'
import type { RelayGroup } from '@shared/remote/relay'
import { WslForward } from '../wsl'

/** 数据面拨号时直连地址相对中继的优先窗口（毫秒）：局域网直连直接胜出且不占用中继槽位。 */
const DATA_LANE_DIRECT_HEAD_START_MS = 250

/** 等待直连优先窗口：直连全部失败或窗口超时后立即放行中继拨号；取消信号中止时立即拒绝。 */
function waitHeadStart(
  ms: number,
  allDirectFailed: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      const error = new Error('Dialing is over')
      error.name = 'AbortError'
      return reject(error)
    }
    let done = false
    const cleanup = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const finish = (): void => {
      if (done) return
      done = true
      cleanup()
      resolve()
    }
    const onAbort = (): void => {
      if (done) return
      done = true
      cleanup()
      const error = new Error('Dialing is over')
      error.name = 'AbortError'
      reject(error)
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', onAbort, { once: true })
    void allDirectFailed.then(finish)
  })
}

/** 等待主机响应数据面 `hello` 的 `welcome` 帧；若收到 `closing`、超时或断连则以规范错误拒绝。 */
function waitDataLaneWelcome(
  channel: DeviceChannel,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Welcome> {
  return new Promise<Welcome>((resolve, reject) => {
    if (signal.aborted) {
      const error = new Error('Data lane dial aborted')
      error.name = 'AbortError'
      return reject(error)
    }
    let settled = false
    let closingReason: ClosingReason | null = null
    const cleanup = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const succeed = (welcome: Welcome): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(welcome)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onAbort = (): void => {
      const error = new Error('Data lane dial aborted')
      error.name = 'AbortError'
      fail(error)
    }
    const timer = setTimeout(() => {
      fail(
        new PortRequestError({
          code: 'timeout',
          message: 'Timed out waiting for data lane welcome',
        }),
      )
    }, timeoutMs)

    signal.addEventListener('abort', onAbort, { once: true })
    channel.onMessage((value) => {
      if (settled) return
      const closing = parseClosing(value)
      if (closing) {
        closingReason = closing.reason
        fail(
          new PortRequestError({
            code:
              closing.reason === 'removed' || closing.reason === 'other_account'
                ? 'forbidden'
                : 'unavailable',
            message: `Host closed data lane: ${closing.reason}`,
          }),
        )
        return
      }
      const welcome = parseWelcome(value)
      if (!welcome) {
        fail(
          new PortRequestError({
            code: 'unavailable',
            message: 'Host answered data lane hello with an invalid welcome',
          }),
        )
        return
      }
      succeed(welcome)
    })
    void channel.closed.then(() => {
      if (settled) return
      fail(
        new PortRequestError({
          code:
            closingReason === 'removed' || closingReason === 'other_account'
              ? 'forbidden'
              : 'host_offline',
          message: closingReason
            ? `Host closed data lane: ${closingReason}`
            : 'Data lane closed before welcome',
        }),
      )
    })
  })
}

/**
 * Returns the relay restriction policy for a Data Lane target.
 * `sh.kettu.remote-desktop` blocks `community-relay` and `main-relay` (`'no-community'`) while
 * allowing `lan-direct`, `direct`, `ssh`, `p2p`, `own-relay`, and paid `official-relay`.
 */
export function dataLaneRelayPolicy(target: LaneTarget): DataLaneRelayPolicy {
  if (target.kind === 'plugin' && target.pluginId === REMOTE_DESKTOP_ID) {
    return 'no-community'
  }
  return 'any'
}

/**
 * Returns true when a Data Lane target must never traverse the official primary fallback relay
 * (continuous video streaming targets such as `sh.kettu.remote-desktop`).
 */
export function disallowsMainOfficialRelay(target: LaneTarget): boolean {
  return dataLaneRelayPolicy(target) !== 'any'
}

/** Live Control Lane capability and route metadata for a known host. */
export interface HostRouteInfo {
  online: boolean
  supportsDataLane: boolean
  supportsP2p: boolean
  onOfficialRelay: boolean
  onBlockedRdRelay: boolean
  routeKind: DataLaneRouteKind | null
}

/** Classifies an established Control or Data Lane transport path into a `DataLaneRouteKind`. */
export function classifyRouteKind(
  via: Via,
  options: {
    ssh: boolean
    onCloudRelay: boolean
    cloudGroup: RelayGroup | 'main' | null
  },
): DataLaneRouteKind {
  if (options.ssh) return 'ssh'
  if ('peer' in via) return 'p2p'
  if ('relay' in via) {
    if (!options.onCloudRelay) return 'own-relay'
    if (options.cloudGroup === 'main') return 'main-relay'
    if (options.cloudGroup === 'community') return 'community-relay'
    return 'official-relay'
  }
  return isLocalHost(via.address.host) ? 'lan-direct' : 'direct'
}

export class ClientDataLanes {
  /** 各主机按需复用、支持排空切路与 60 秒空闲回收的独立数据面连接池。 */
  readonly dataLanes: ClientDataLanePool

  constructor(
    private readonly options: Pick<
      HostClientOptions,
      | 'dataLaneDirectHeadStartMs'
      | 'dataLaneFallbackRateBytesPerSec'
      | 'dataLaneIdleMs'
      | 'hosts'
      | 'keepalive'
      | 'key'
      | 'log'
      | 'now'
      | 'onWslPid'
      | 'peers'
      | 'relay'
    >,
    private readonly core: ClientCore,
    private readonly parts: Pick<ClientParts, 'account' | 'routes'>,
  ) {
    this.dataLanes = new ClientDataLanePool({
      dial: (hostId, signal, dialOptions) => this.dialDataLane(hostId, signal, dialOptions),
      log: this.options.log,
      idleMs: this.options.dataLaneIdleMs,
      keepalive: this.options.keepalive,
      fallbackRateBytesPerSec: this.options.dataLaneFallbackRateBytesPerSec,
      now: this.options.now,
    })
  }

  /**
   * 按需在目标主机上打开一条独立数据面（Data Lane）逻辑流：
   * - 首次调用时惰性建立独立 `role: 'data'` Noise_IK 连接，不与控制面共用连接；
   * - 选路严格优先 SSH / 直连地址，其次官方 `bulk` 中继节点，无 `bulk` 时回落常规中继并启用温和限速；
   * - 响应中继 `drain` 为新流自动切换健康节点，零活跃流 60 秒后自动断开释放槽位。
   */
  openDataStream(
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options?: OpenDataStreamOptions,
  ): Promise<MuxStream> {
    const targetPolicy = dataLaneRelayPolicy(target)
    const optionPolicy = resolveDataLaneRelayPolicy(options)
    const relayPolicy = stricterRelayPolicy(targetPolicy, optionPolicy)
    return this.dataLanes.openDataStream(hostId, target, meta, {
      ...options,
      relayPolicy,
    })
  }

  /** Opens a Data Lane logical stream and returns both the stream and its active lane metadata. */
  openDataStreamWithLane(
    hostId: string,
    target: LaneTarget,
    meta?: Record<string, unknown>,
    options?: OpenDataStreamOptions,
  ): Promise<OpenedDataStream> {
    const targetPolicy = dataLaneRelayPolicy(target)
    const optionPolicy = resolveDataLaneRelayPolicy(options)
    const relayPolicy = stricterRelayPolicy(targetPolicy, optionPolicy)
    return this.dataLanes.openDataStreamWithLane(hostId, target, meta, {
      ...options,
      relayPolicy,
    })
  }

  /** 返回指定主机当前活跃的客户端数据面连接（未建立或已排空时返回 null）。 */
  dataLane(hostId: string): ClientDataLane | null {
    return this.dataLanes.getActiveLane(hostId)
  }

  /** 返回当前存活的客户端数据面连接总数（可按主机 ID 过滤）。 */
  dataLaneCount(hostId?: string): number {
    return this.dataLanes.laneCount(hostId)
  }

  /** The client stops: every data lane closes. */
  stop(): void {
    this.dataLanes.closeAll()
  }

  /** 主动关闭指定主机的所有客户端数据面连接。 */
  closeDataLane(hostId: string): void {
    this.dataLanes.closeHost(hostId)
  }

  /** 判断官方中继 origin 是否属于 `bulk: true` 大流量节点。 */
  private isBulkOfficialRelay(url: string, hostId: string): boolean {
    const regions = this.options.relay?.regions
    if (!regions) return false
    if (regions.regionBulk?.(url)) return true
    if (regions.rankedForData?.(hostId)?.regions.some((r) => r.url === url && r.bulk === true)) {
      return true
    }
    if (regions.ranked(hostId)?.some((r) => r.url === url && r.bulk === true)) return true
    if (regions.activeRegions?.().some((r) => r.url === url && r.bulk === true)) return true
    return false
  }

  /**
   * 为指定主机拨号建立一条独立的 `role: 'data'` Noise_IK 连接并完成 welcome 验证。
   * 选路优先级：SSH > 直连地址（优先窗口） > 官方 `bulk` 中继 / 自建中继 > 常规官方中继（触发温和限速）。
   */
  private async dialDataLane(
    hostId: string,
    signal: AbortSignal,
    dialOptions?: DialDataLaneOptions,
  ): Promise<DialedDataLane> {
    if (this.core.stopped) {
      throw new PortRequestError({ code: 'unavailable', message: 'Host client is stopped' })
    }
    const host = this.options.hosts.get(hostId)
    if (!host || host.removed) {
      throw new PortRequestError({ code: 'not_found', message: `Host ${hostId} is not known` })
    }
    if (foldedHost(host, this.parts.account.account())) {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Host ${hostId} belongs to another account`,
      })
    }
    if (this.core.links.get(hostId)?.disconnected) {
      throw new PortRequestError({
        code: 'unavailable',
        message: `The user disconnected host ${hostId}`,
      })
    }
    const hostKey = publicKeyBytes(host.publicKey)
    if (!hostKey) {
      throw new PortRequestError({ code: 'invalid_params', message: 'Invalid host public key' })
    }

    let alreadyDrained = false
    const drainListeners = new Set<() => void>()
    const onRelayDrained: RegionDrained = () => {
      // 不立即强拆已有长流：仅标记该数据面进入排空态，后续新流立刻走健康节点。
      alreadyDrained = true
      for (const listener of [...drainListeners]) listener()
    }

    const relayPolicy = resolveDataLaneRelayPolicy(dialOptions)
    const hello: Hello = { ...this.parts.account.hello(), role: 'data' }
    const route = host.ssh ?? null
    const wslRoute = !route ? (host.wsl ?? null) : null
    const forward = route ? new SshForward(this.core.ssh, route) : null
    const wslForward = wslRoute
      ? new WslForward(this.core.wsl, wslRoute.distro, this.options.onWslPid)
      : null
    const rawRelay =
      route || wslRoute
        ? null
        : this.parts.routes.dataRelayRoute(host.relay, hostId, onRelayDrained, { relayPolicy })
    const addresses = route
      ? [{ host: SSH_LOOPBACK, port: route.port }]
      : wslRoute
        ? [{ host: SSH_LOOPBACK, port: wslRoute.port }]
        : host.addresses
    const link = this.core.links.get(hostId) ?? null
    const linkInfo = link?.routeInfo() ?? null
    const isRemoteDesktopOrdered = relayPolicy === 'no-community' || relayPolicy === 'no-official'
    const canTryP2p =
      !route &&
      !wslRoute &&
      isRemoteDesktopOrdered &&
      link !== null &&
      linkInfo !== null &&
      linkInfo.online &&
      linkInfo.supportsP2p &&
      (this.options.peers?.() ?? null) !== null

    const finishLane = async (channel: DeviceChannel, via: Via): Promise<DialedDataLane> => {
      const viaCloudRelay = 'relay' in via && !via.own
      const cloudGroup = viaCloudRelay ? this.parts.routes.cloudRelayGroup(via.relay, hostId) : null
      const viaMainRelay = cloudGroup === 'main'
      const viaCommunityRelay = cloudGroup === 'community'
      if (relayPolicy === 'no-official' && viaCloudRelay) {
        channel.close()
        throw new PortRequestError({
          ...portError('restricted', 'remoteDesktop.officialRelayRestricted'),
          data: { officialRelayRestricted: true, p2pReason: 'unsupported' },
        })
      }
      if (relayPolicy === 'no-community' && (viaCommunityRelay || viaMainRelay)) {
        channel.close()
        throw new PortRequestError({
          ...portError('restricted', 'remoteDesktop.officialRelayRestricted'),
          data: { officialRelayRestricted: true, p2pReason: 'unsupported' },
        })
      }
      if (relayPolicy === 'no-main' && viaMainRelay) {
        channel.close()
        throw new PortRequestError(portError('restricted', 'remoteDesktop.mainRelayRestricted'))
      }

      let welcome: Welcome
      try {
        welcome = await waitDataLaneWelcome(channel, WELCOME_TIMEOUT_MS, signal)
      } catch (error) {
        channel.close()
        throw error
      }

      if (!welcome.features.includes(DATA_LANE_FEATURE)) {
        channel.close()
        throw new PortRequestError({
          code: 'unavailable',
          message: `Host ${hostId} does not support data lanes`,
        })
      }

      const rateLimited =
        viaCloudRelay &&
        cloudGroup !== 'official' &&
        'relay' in via &&
        !this.isBulkOfficialRelay(via.relay, hostId)
      const routeKind = classifyRouteKind(via, {
        ssh: Boolean(route),
        onCloudRelay: viaCloudRelay,
        cloudGroup,
      })

      return {
        channel,
        via,
        viaOfficialRelay: viaCloudRelay,
        viaCommunityRelay,
        viaMainRelay,
        routeKind,
        welcome,
        rateLimited,
        alreadyDrained,
        onDrained: (listener) => {
          drainListeners.add(listener)
          return () => {
            drainListeners.delete(listener)
          }
        },
      }
    }

    const tryP2pDataLane = async (): Promise<DialedDataLane> => {
      if (!link || !canTryP2p) {
        throw new PortRequestError({
          ...portError('restricted', 'remoteDesktop.officialRelayRestricted'),
          data: {
            officialRelayRestricted: true,
            p2pReason: linkInfo?.online ? 'unsupported' : 'closed',
          },
        })
      }
      let transport: Transport
      try {
        ;({ transport } = await link.openP2pDataTransport(signal, {
          bypassBackoff: dialOptions?.bypassP2pBackoff,
        }))
      } catch (error) {
        if (signal.aborted) {
          const abortErr = new Error('Data lane dial aborted')
          abortErr.name = 'AbortError'
          throw abortErr
        }
        const p2pReason: P2pFailureReason =
          error instanceof P2pPunchError ? error.reason : 'ice_failed'
        const retryAfterMs = (error as { retryAfterMs?: number } | null)?.retryAfterMs
        throw new PortRequestError({
          ...portError('restricted', 'remoteDesktop.officialRelayRestricted'),
          data: {
            officialRelayRestricted: true,
            p2pReason,
            ...(typeof retryAfterMs === 'number' && retryAfterMs > 0 ? { retryAfterMs } : {}),
          },
        })
      }

      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => transport.close()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        timer = setTimeout(() => transport.close(), this.core.timeoutMs)
        const { opened } = await startDeviceChannel({
          transport,
          hostKey,
          key: this.options.key,
          hello: null,
        })
        const channel = await opened
        clearTimeout(timer)
        timer = undefined
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) {
          channel.close()
          const abortErr = new Error('Data lane dial aborted')
          abortErr.name = 'AbortError'
          throw abortErr
        }
        channel.send(hello).catch(() => channel.close())
        return await finishLane(channel, { peer: true })
      } catch (error) {
        if (timer) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        transport.close()
        if (error instanceof PortRequestError || (error as Error)?.name === 'AbortError') {
          throw error
        }
        throw new PortRequestError({
          ...portError('restricted', 'remoteDesktop.officialRelayRestricted'),
          data: { officialRelayRestricted: true, p2pReason: 'ice_failed' },
        })
      }
    }

    let connectFn: Connect = forward?.connect ?? wslForward?.connect ?? this.core.connect
    let relayFn: RelayRoute | null = typeof rawRelay === 'function' ? rawRelay : null

    // Remote Desktop strict staged order:
    // 1. Direct / SSH -> 2. P2P NAT Traversal -> 3. Allowed relays (own & official ONLY, in chain order).
    if (isRemoteDesktopOrdered && !route && !wslRoute) {
      // Stage 1: Direct LAN / WAN addresses first.
      if (addresses.length > 0) {
        const directTimeoutMs =
          canTryP2p || relayFn !== null ? Math.min(this.core.timeoutMs, 1_500) : this.core.timeoutMs
        const directResult = await dial({
          addresses,
          connect: connectFn,
          relay: null,
          start: (transport) =>
            startDeviceChannel({ transport, hostKey, key: this.options.key, hello: null }),
          hello,
          timeoutMs: directTimeoutMs,
          signal,
        })
        if (directResult.kind === 'aborted') {
          const error = new Error('Data lane dial aborted')
          error.name = 'AbortError'
          throw error
        }
        if (directResult.kind === 'dropped') {
          throw new PortRequestError({
            code: 'forbidden',
            message: `Host ${hostId} refused the data lane handshake`,
          })
        }
        if (directResult.kind === 'open') {
          return finishLane(directResult.channel, directResult.via)
        }
      }

      // Stage 2: WebRTC P2P NAT Traversal.
      let p2pError: unknown = null
      if (canTryP2p) {
        try {
          return await tryP2pDataLane()
        } catch (error) {
          if (signal.aborted || (error as Error)?.name === 'AbortError') throw error
          p2pError = error
        }
      }

      // Stage 3: Permitted relays (`own-relay` & `official-relay` ONLY) in effective chain order.
      if (relayFn) {
        const relayResult = await dial({
          addresses: [],
          connect: connectFn,
          relay: relayFn,
          start: (transport) =>
            startDeviceChannel({ transport, hostKey, key: this.options.key, hello: null }),
          hello,
          timeoutMs: this.core.timeoutMs,
          signal,
        })
        if (relayResult.kind === 'aborted') {
          const error = new Error('Data lane dial aborted')
          error.name = 'AbortError'
          throw error
        }
        if (relayResult.kind === 'dropped') {
          throw new PortRequestError({
            code: 'forbidden',
            message: `Host ${hostId} refused the data lane handshake`,
          })
        }
        if (relayResult.kind === 'open') {
          return finishLane(relayResult.channel, relayResult.via)
        }
        if (p2pError) throw p2pError
        const problem = relayResult.relay
        throw new PortRequestError({
          code: problem === 'wrong_account' ? 'forbidden' : 'host_offline',
          message: problem
            ? `Could not open data lane to host ${hostId}: ${problem}`
            : `Host ${hostId} is unreachable for data lane`,
        })
      }

      if (p2pError) throw p2pError
      if (rawRelay === 'official_relay_restricted') {
        return tryP2pDataLane()
      }
      if (rawRelay === 'main_relay_restricted') {
        throw new PortRequestError(portError('restricted', 'remoteDesktop.mainRelayRestricted'))
      }
      const problem = typeof rawRelay === 'string' ? rawRelay : undefined
      throw new PortRequestError({
        code: problem === 'wrong_account' ? 'forbidden' : 'host_offline',
        message: problem
          ? `Could not open data lane to host ${hostId}: ${problem}`
          : `Host ${hostId} is unreachable for data lane`,
      })
    }

    if (addresses.length === 0 && rawRelay === 'main_relay_restricted') {
      throw new PortRequestError(portError('restricted', 'remoteDesktop.mainRelayRestricted'))
    }
    if (addresses.length === 0 && rawRelay === 'official_relay_restricted') {
      return tryP2pDataLane()
    }

    const directTimeoutMs = route
      ? this.core.sshTimeoutMs
      : wslRoute
        ? this.core.wslTimeoutMs
        : this.core.timeoutMs

    // When both direct addresses and relays exist, give direct a short head start.
    if (!route && !wslRoute && addresses.length > 0 && relayFn) {
      const headStartMs = this.options.dataLaneDirectHeadStartMs ?? DATA_LANE_DIRECT_HEAD_START_MS
      let pendingDirect = addresses.length
      let resolveAllDirectFailed!: () => void
      const allDirectFailed = new Promise<void>((resolve) => {
        resolveAllDirectFailed = resolve
      })
      const baseConnect = connectFn
      connectFn = async (address, connectSignal) => {
        try {
          return await baseConnect(address, connectSignal)
        } catch (error) {
          pendingDirect--
          if (pendingDirect <= 0) resolveAllDirectFailed()
          throw error
        }
      }
      const baseRelay = relayFn
      relayFn = async (relaySignal) => {
        if (headStartMs > 0) {
          await waitHeadStart(headStartMs, allDirectFailed, relaySignal)
        }
        return baseRelay(relaySignal)
      }
    }

    const result = await dial({
      addresses,
      connect: connectFn,
      relay: relayFn,
      start: (transport) =>
        startDeviceChannel({ transport, hostKey, key: this.options.key, hello: null }),
      hello,
      timeoutMs: directTimeoutMs,
      signal,
    })

    if (result.kind === 'aborted') {
      const error = new Error('Data lane dial aborted')
      error.name = 'AbortError'
      throw error
    }
    if (result.kind === 'dropped') {
      throw new PortRequestError({
        code: 'forbidden',
        message: `Host ${hostId} refused the data lane handshake`,
      })
    }
    if (result.kind !== 'open') {
      if (rawRelay === 'main_relay_restricted') {
        throw new PortRequestError(portError('restricted', 'remoteDesktop.mainRelayRestricted'))
      }
      const problem = result.relay ?? (typeof rawRelay === 'string' ? rawRelay : undefined)
      throw new PortRequestError({
        code: problem === 'wrong_account' ? 'forbidden' : 'host_offline',
        message: problem
          ? `Could not open data lane to host ${hostId}: ${problem}`
          : `Host ${hostId} is unreachable for data lane`,
      })
    }

    return finishLane(result.channel, result.via)
  }
}
