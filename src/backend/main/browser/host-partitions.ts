// The partitions of the pages of other hosts' sessions: each host's pages live in a partition of
// their own, whose every request goes to the SOCKS5 proxy the remote host process keeps for that
// host on this computer's loopback, loopback addresses included. That proxy sends what is on the
// host's network to the host and the rest out from here, so a page reaches the addresses the
// host's agents do. Until its proxy is known a partition's requests go nowhere.

import { session as electronSession, type Session } from 'electron'
import { BROWSER_PARTITION } from '@shared/browser'

const PREFIX = 'persist:kettu-browser-host-'
const HOST_ID = /^[A-Za-z0-9_-]{1,64}$/
/** The discard port, which nothing listens on: a partition without its proxy fails closed. */
const NOWHERE = 'socks5://127.0.0.1:9'

function proxyConfig(rules: string): Electron.ProxyConfig {
  // `<-loopback>` takes back Chromium's own rule that loopback never goes through a proxy.
  return { mode: 'fixed_servers', proxyRules: rules, proxyBypassRules: '<-loopback>' }
}

export interface HostPartitionsDeps {
  /** The host whose session `sessionId` is, or null for this computer's. */
  hostOf(sessionId: string): string | null
  /** The port of the host's proxy, given how this computer's pages reach public addresses. */
  proxyPort(hostId: string, upstream: string): Promise<number | null>
  /** How this computer's own pages reach public addresses, as Chromium lists it. */
  upstream(): Promise<string>
  /** A host's partition was made, for what every page's session takes. */
  made(session: Session): void
  log(message: string): void
}

export class HostPartitions {
  private readonly sessions = new Map<string, Session>()
  /** Each partition's proxy as it is being set; a failed one is tried again on the next page. */
  private readonly proxies = new Map<string, Promise<void>>()

  constructor(private readonly deps: HostPartitionsDeps) {}

  /** The partition the pages of `sessionId` live in. */
  partitionOf(sessionId: string): string {
    const hostId = this.deps.hostOf(sessionId)
    return hostId !== null && HOST_ID.test(hostId) ? PREFIX + hostId : BROWSER_PARTITION
  }

  /** The partitions of other hosts made so far. */
  made(): Session[] {
    return [...this.sessions.values()]
  }

  /** The partition's session, made and given its policy on first use. */
  session(partition: string): Session {
    const known = this.sessions.get(partition)
    if (known) return known
    const session = electronSession.fromPartition(partition)
    if (partition === BROWSER_PARTITION) return session
    this.sessions.set(partition, session)
    void session.setProxy(proxyConfig(NOWHERE))
    this.deps.made(session)
    return session
  }

  /** Settles once the partition's requests go through its host's proxy, or as far as they can. */
  ready(partition: string): Promise<void> {
    if (!partition.startsWith(PREFIX)) return Promise.resolve()
    const known = this.proxies.get(partition)
    if (known) return known
    const applying = this.apply(partition)
    this.proxies.set(partition, applying)
    return applying
  }

  /** The remote host process started again, and its proxies with new ports. */
  restarted(): void {
    this.proxies.clear()
    for (const partition of this.sessions.keys()) void this.ready(partition)
  }

  /** How this computer's own pages reach public addresses changed. */
  upstreamChanged(): void {
    if (this.sessions.size > 0) this.restarted()
  }

  private async apply(partition: string): Promise<void> {
    const session = this.session(partition)
    const hostId = partition.slice(PREFIX.length)
    let port: number | null = null
    try {
      port = await this.deps.proxyPort(hostId, await this.deps.upstream())
    } catch (error) {
      this.deps.log(`No proxy for the pages of ${hostId}: ${(error as Error).message}`)
    }
    if (port === null) {
      this.proxies.delete(partition)
      await session.setProxy(proxyConfig(NOWHERE))
      return
    }
    await session.setProxy(proxyConfig(`socks5://127.0.0.1:${port}`))
    await session.closeAllConnections().catch(() => {})
  }
}
