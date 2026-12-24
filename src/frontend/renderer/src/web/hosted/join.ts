// Adding the account's computers to this browser by the account's own key: both sides prove they
// hold it, so nobody compares a code and nobody approves. Only a password brings that key.

import type { KeyPair } from '@shared/remote/noise'
import type { Paired } from '@shared/remote/pair'
import type { Hello } from '@shared/remote/protocol'
import type { HostRelay } from '@shared/remote/relay'
import type { RelayProblem } from '@shared/remote/hosts'
import type { HostedAccount } from './account'
import { relayUrl } from './config'
import {
  listAccountHosts,
  pairDiscoveredHost,
  type DiscoveryPairFailure,
  type DiscoveryPairProgress,
  type DiscoveryPairSession,
  type HostedDiscoveredHost,
  type HostedDiscoveredHosts,
} from './discovery'
import { prioritizeRelays, relayDial, RelayMiss, type AccountHosts, type HostedHost } from './hosts'
import { HOSTED_FEATURES, type HostedRelay } from './relay-regions'

/** How long one computer has to answer before the next look at the list tries it again. */
const JOIN_TIMEOUT_MS = 25_000

const DISCOVERY_FAILURES: Record<RelayProblem, DiscoveryPairFailure> = {
  host_offline: 'host_offline',
  wrong_account: 'wrong_account',
  unreachable: 'unreachable',
  signed_out: 'signed_out',
}

/** What pairing with a listed computer takes from the page. */
export interface JoinContext {
  account: HostedAccount
  relays: HostedRelay
  client: Hello['client']
  device: NonNullable<Hello['device']>
}

/** The account's computers online now that `hosts` does not have yet. */
export function listHosts(
  { account, relays }: JoinContext,
  hosts: AccountHosts,
  signal?: AbortSignal,
): Promise<HostedDiscoveredHosts> {
  return listAccountHosts({
    main: relayUrl,
    token: () => relays.token(),
    allowed: (urls) => relays.allowed(urls),
    paired: hosts.hosts,
    accountId: account.accountId!,
    isSignedIn: () => account.status().state === 'signed-in',
    onUnauthorized: () => void account.check(),
    signal,
  })
}

const relayOf = (target: HostedDiscoveredHost): HostRelay => ({
  id: target.relayId,
  urls: target.relays,
})

/** Pairs with one listed computer, by the account's key when it has one, else by the code. */
export function pairListed(
  { account, relays, client, device }: JoinContext,
  key: KeyPair,
  target: HostedDiscoveredHost,
  progress: (state: DiscoveryPairProgress) => void,
  unattended = false,
): DiscoveryPairSession {
  return pairDiscoveredHost(
    {
      host: target,
      dial: (signal) =>
        relayDial(
          relayOf(target),
          () => relays.token(),
          () => {},
          prioritizeRelays(relays, target.relays),
          signal,
        )(),
      key,
      client,
      device,
      account: account.accountId,
      accountKey: account.pairingKey,
      unattended,
      features: HOSTED_FEATURES,
      dialFailure: (error) => {
        if (!(error instanceof RelayMiss)) return null
        if (error.problem === 'wrong_account') void account.check()
        return DISCOVERY_FAILURES[error.problem]
      },
    },
    progress,
  )
}

/** The computer as this browser keeps it, from its welcome. */
export function joinedHost(target: HostedDiscoveredHost, paired: Paired): HostedHost {
  return keptHost(target.hostKey, relayOf(target), paired)
}

export function keptHost(hostKey: Uint8Array, fallback: HostRelay, paired: Paired): HostedHost {
  const { welcome } = paired
  return {
    hostKey,
    relay: welcome.relay ?? fallback,
    name: welcome.host.name,
    deviceName: welcome.device.name,
    ...(welcome.account !== undefined ? { account: welcome.account } : {}),
  }
}

/** Adds the account's computers as they show up, for as long as the page is open. */
export class HostJoiner {
  /** Computers that said no, as one whose owner removed this browser: not asked again. */
  private readonly refused = new Set<string>()
  private running: Promise<void> | null = null

  constructor(
    private readonly context: JoinContext,
    private readonly key: KeyPair,
    private readonly hosts: () => AccountHosts,
    /** A computer was added, with its connection, which the callee closes or uses. */
    private readonly added: (host: HostedHost, paired: Paired) => void,
  ) {}

  /** Looks once; a look under way is shared. Never rejects. */
  look(): Promise<void> {
    this.running ??= this.run()
      .catch(() => undefined)
      .finally(() => (this.running = null))
    return this.running
  }

  private async run(): Promise<void> {
    if (!this.context.account.pairingKey) return
    const listed = await listHosts(this.context, this.hosts())
    if (listed.state !== 'ok') return
    const forgotten = new Set(this.hosts().forgotten)
    await Promise.all(
      listed.hosts
        .filter(({ relayId }) => !forgotten.has(relayId) && !this.refused.has(relayId))
        .map((target) => this.join(target)),
    )
  }

  private async join(target: HostedDiscoveredHost): Promise<void> {
    const session = pairListed(
      this.context,
      this.key,
      target,
      (state) => {
        if (state.state !== 'failed') return
        if (state.reason === 'rejected' || state.reason === 'void') {
          this.refused.add(target.relayId)
        }
      },
      true,
    )
    const timer = setTimeout(() => session.cancel(), JOIN_TIMEOUT_MS)
    const paired = await session.done.finally(() => clearTimeout(timer))
    if (!paired) return
    if (this.hosts().hosts.some((host) => host.relay.id === target.relayId)) {
      paired.opened.channel.close()
      return
    }
    this.added(joinedHost(target, paired), paired)
  }
}
