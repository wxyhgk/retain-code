// Starting and stopping the client, and trying the hosts again when the network changes or the
// computer wakes.

import { networkInterfaces } from 'node:os'
import type { ClientCore } from './core'
import type { HostClientOptions } from './options'
import type { ClientParts } from './parts'

/** How often the network interfaces are read for a change, which compares the paths again. */
const NETWORK_CHECK_MS = 5_000

/** The addresses of this computer's interfaces, which change with the network it is on. */
function networkPrint(): string {
  try {
    return Object.entries(networkInterfaces())
      .flatMap(([name, entries]) =>
        (entries ?? [])
          .filter((entry) => !entry.internal)
          .map((entry) => `${name} ${entry.address}`),
      )
      .sort()
      .join('\n')
  } catch {
    return ''
  }
}

export class ClientLifecycle {
  private networkTimer: ReturnType<typeof setInterval> | null = null
  private network = ''

  constructor(
    private readonly options: Pick<HostClientOptions, 'hosts' | 'log' | 'networkCheckMs' | 'relay'>,
    private readonly core: ClientCore,
    private readonly parts: Pick<
      ClientParts,
      'account' | 'accountHosts' | 'dataLanes' | 'hosts' | 'ownRelays' | 'pairings'
    >,
  ) {}

  /** Starts a connection to each known host, and watches the network for a change. */
  start(): void {
    for (const host of this.options.hosts.list()) this.parts.hosts.linkFor(host.id).start()
    this.parts.account.startPairing()
    const ownRelays = this.parts.ownRelays.knownOwnRelays()
    if (ownRelays.length > 0) {
      void this.options.relay?.regions?.measureOwnRelays?.(ownRelays)
    }
    const every =
      this.options.networkCheckMs === undefined ? NETWORK_CHECK_MS : this.options.networkCheckMs
    if (every === null || this.networkTimer) return
    this.network = networkPrint()
    this.networkTimer = setInterval(() => {
      const network = networkPrint()
      if (network === this.network) return
      this.network = network
      this.options.log('info', 'The network changed; comparing the paths to hosts again')
      for (const link of this.core.links.values()) link.wake()
    }, every)
    this.networkTimer.unref?.()
  }

  /**
   * The computer woke, maybe on another network: the hosts not connected are tried now, and the
   * paths to those that are compared again.
   */
  resume(): void {
    this.network = networkPrint()
    for (const link of this.core.links.values()) link.wake()
    void this.parts.account.pairAccount()
  }

  /** Retries hosts that are not currently connected, e.g. after a fresh relay token arrives. */
  retryOffline(): void {
    for (const link of this.core.links.values()) link.retry()
    void this.parts.account.pairAccount()
  }

  async stop(): Promise<void> {
    this.core.stopped = true
    this.parts.accountHosts.stop()
    if (this.networkTimer) clearInterval(this.networkTimer)
    this.networkTimer = null
    this.parts.account.stop()
    this.parts.dataLanes.stop()
    this.parts.pairings.stop()
    this.parts.hosts.stop()
    for (const link of this.core.links.values()) link.close()
    this.core.links.clear()
    await this.options.hosts.flush()
  }
}
