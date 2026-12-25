// The relay beside the user's own account service, which sync signs in to: the computers signed in
// there alone are found and reached through it, and those also on this computer's account go
// through it before the Kettu relays.

import { foldedHost, type KnownHost } from '@shared/remote/hosts'
import type { HostClientOptions, SyncRelayClient } from './options'
import type { ClientParts } from './parts'

type HostAccounts = Pick<KnownHost, 'account' | 'otherAccount'>

export class ClientSyncRelay {
  constructor(
    private readonly options: Pick<HostClientOptions, 'hosts' | 'relay'>,
    private readonly parts: Pick<ClientParts, 'account'>,
  ) {}

  /** The relay with a token for it, null while sync goes by this computer's account or none. */
  relay(): SyncRelayClient | null {
    const relay = this.options.relay
    const sync = relay?.syncRelay?.() ?? null
    return sync && sync.url !== relay?.main ? sync : null
  }

  isRelay(url: string): boolean {
    return this.relay()?.url === url
  }

  /** Whether the host is one of sync's account and not of this computer's. */
  owns(host: HostAccounts | null | undefined): boolean {
    const account = this.relay()?.account
    return (
      account !== undefined && host?.account === account && account !== this.parts.account.account()
    )
  }

  /** The same for a known host, by its id. */
  ownsId(hostId: string | undefined): boolean {
    return hostId !== undefined && this.owns(this.options.hosts.get(hostId))
  }

  /** The account a host is told of: the one of the two it is on. */
  accountFor(host: HostAccounts | null | undefined): string | null {
    return this.owns(host) ? this.relay()!.account : this.parts.account.account()
  }

  /** Whether a host is folded away: it is on neither account, or turned this computer away. */
  folded(host: HostAccounts): boolean {
    return foldedHost(host, this.accountFor(host))
  }

  /** The relay's origin when the host can be reached through it. */
  urlFor(hostId: string | undefined): string | null {
    const url = this.relay()?.url
    if (!url || hostId === undefined) return null
    const host = this.options.hosts.get(hostId)
    return host && (host.syncRelay === url || this.owns(host)) ? url : null
  }

  /**
   * Whether a host goes by the user's own relays before the Kettu ones: it is listed at sync's,
   * and the user picked no relay themselves.
   */
  prefersOwn(hostId: string | undefined): boolean {
    const picked = this.options.relay?.regions?.getPreference?.()
    return this.urlFor(hostId) !== null && (!picked || picked.kind === 'automatic')
  }
}
