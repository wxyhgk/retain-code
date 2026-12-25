// Pairing with a host the account's relays or an own relay listed, asked or unattended.

import { accountProof, provesAccount } from '@shared/account-key'
import { startDeviceChannel } from '@shared/remote/device-channel'
import {
  deviceDiscovery,
  DISCOVER_PROLOGUE,
  type PairGroup,
  type PairTranscript,
  REVERSE_HOST_FEATURE,
} from '@shared/remote/discovery'
import type { HostPairingFailure, HostPairingState } from '@shared/remote/hosts'
import type { ClosingReason, Welcome } from '@shared/remote/protocol'
import { type HostRelay, trustedRelay } from '@shared/remote/relay'
import type { HostClient } from '../client'
import type { SyncRelayClient } from './options'
import { dial } from '../dial'
import { keepHost } from './pairing'
import { HostSession } from './session'
import type { AccountHost } from './shared'

/** How long one such pairing may take, which waits for nobody. */
const UNATTENDED_PAIR_MS = 30_000

/** Why pairing with a host of the account ended, from the host's closing reason. */
function discoveryFailure(reason: ClosingReason | null): HostPairingFailure {
  switch (reason) {
    case 'rejected':
    case 'busy':
    case 'cooling_down':
    case 'update_client':
    case 'update_host':
    case 'other_account':
      return reason
    case 'remote_off':
    case 'stopping':
    case 'unavailable':
      return 'host_offline'
    default:
      return 'void'
  }
}

/**
 * Pairing with a host of the same Kettu account that the relay lists: the IK handshake with the
 * discovery prologue to the listed key, the code both screens show, and then both the host's
 * owner and this computer's user have to say yes.
 */
export class DiscoveryPairing {
  /** The account and key the host is met by when only sync's relay listed it. */
  private sync: SyncRelayClient | null = null
  private readonly aborting = new AbortController()
  private session: HostSession | null = null
  private code: string | null = null
  private transcript: PairTranscript | null = null
  private matched = false
  private done = false
  private reverse = false
  private timer: ReturnType<typeof setTimeout> | null = null

  /** `unattended`: hears how a pairing ended that the account's key alone makes, shown nowhere. */
  constructor(
    private readonly client: HostClient,
    readonly pairId: number,
    private readonly unattended: ((failure: HostPairingFailure | null) => void) | null = null,
  ) {
    if (unattended) this.timer = setTimeout(() => this.fail('unreachable'), UNATTENDED_PAIR_MS)
  }

  async run(
    relayId: string,
    ownKey: string | null,
    model: string,
    group: PairGroup | null,
  ): Promise<void> {
    this.say({ state: 'connecting' })
    // Listed again, so the key and relays are the relay's now and not a page's.
    const listed = await this.client.accountHosts(ownKey)
    if (this.done) return
    if (listed.state !== 'ok') {
      return this.fail(listed.state === 'signed_out' ? 'signed_out' : 'unreachable')
    }
    const found = listed.hosts.find((host) => host.relayId === relayId)
    if (!found) return this.fail('host_offline')
    return this.reach(found, model, group)
  }

  /** Pairs with a host just listed. */
  async reach(found: AccountHost, model: string, group: PairGroup | null): Promise<void> {
    const { options } = this.client
    const { relayId } = found
    const relayClient = options.relay
    if (!relayClient) return this.fail('unreachable')
    this.sync = found.sync ? this.client.syncRelay() : null
    if (found.sync && !this.sync) return this.fail('signed_out')
    const token = relayClient.token()
    const hasOwn = found.relays.some((entry) => entry.own === true)
    if (!token && !hasOwn) return this.fail('signed_out')
    const endpoints = this.client.discoveryRelayEndpoints(found.relays, token)
    if (endpoints.length === 0) return this.fail('unreachable')
    const relay = this.client.relayVia(relayId, token, endpoints)
    const result = await dial({
      addresses: [],
      connect: this.client.connect,
      relay,
      start: (transport) =>
        startDeviceChannel({
          transport,
          hostKey: new Uint8Array(Buffer.from(found.publicKey, 'base64')),
          key: options.key,
          prologue: DISCOVER_PROLOGUE,
          hello: null,
        }),
      timeoutMs: this.client.timeoutMs,
      signal: this.aborting.signal,
    })
    if (result.kind === 'aborted') return
    if (this.done) {
      if (result.kind === 'open') result.channel.close()
      return
    }
    // A host that drops the handshake no longer lets devices find it, or is not signed in.
    if (result.kind === 'dropped') return this.fail('host_offline')
    if (result.kind === 'unreachable') {
      const problem = result.relay
      if (problem === 'wrong_account' || problem === 'signed_out' || problem === 'host_offline') {
        return this.fail(problem)
      }
      return this.fail('unreachable')
    }
    const exchange = await deviceDiscovery(
      result.channel,
      group ?? undefined,
      this.unattended !== null,
    )
    if (this.done) return result.channel.close()
    if (!('code' in exchange)) return this.fail(discoveryFailure(exchange.closing))
    this.code = exchange.code
    this.transcript = exchange.transcript
    const session = new HostSession(exchange.channel, result.via, options.log, options.keepalive)
    this.session = session
    session.start(
      {
        welcomed: (welcome) => void this.added(session, found, welcome),
        addresses: () => {},
        renamed: () => {},
        hostRenamed: () => {},
        ended: ({ reason }) => this.fail(discoveryFailure(reason)),
      },
      null,
    )
    const accountKey = this.accountKey()
    const proof = accountKey && accountProof(accountKey, 'device', exchange.transcript)
    session.send({
      ...this.client.hello(model, this.sync),
      ...(proof ? { accountProof: proof } : {}),
      ...(this.unattended ? { unattended: true as const } : {}),
    })
    this.say({
      state: 'compare',
      code: exchange.code,
      matched: false,
      transcript: exchange.transcript,
    })
  }

  /**
   * This computer's user saw the same code on both screens, or not, which ends the pairing;
   * `reverse`: once added, the host is let use this computer too.
   */
  match(match: boolean, reverse = false): void {
    if (this.done) return
    if (!match) return this.fail('void')
    if (!this.session || this.code === null || this.transcript === null || this.matched) return
    this.matched = true
    this.reverse = reverse
    this.session.send({ type: 'pair-confirm' })
    this.say({ state: 'compare', code: this.code, matched: true, transcript: this.transcript })
  }

  /** Add host closed: a pairing the host has not added ends, and the host's request with it. */
  close(): void {
    if (this.done) return
    this.finish(null)
    this.aborting.abort()
    if (!this.session?.welcome) this.session?.close()
  }

  private accountKey(): Uint8Array | null {
    return (this.sync ? this.sync.key : this.client.options.accountKey?.()) ?? null
  }

  private finish(failure: HostPairingFailure | null): void {
    this.done = true
    if (this.timer) clearTimeout(this.timer)
    this.client.ended(this)
    this.unattended?.(failure)
  }

  private async added(session: HostSession, found: AccountHost, welcome: Welcome): Promise<void> {
    if (this.done) return
    // A host is kept only once this computer knows who welcomed it: by its user, who saw the same
    // code there, or by the host's proof. The relay alone could have listed a key of its own.
    const accountKey = this.accountKey()
    const vouched =
      accountKey !== null &&
      this.transcript !== null &&
      provesAccount(welcome.accountProof, accountKey, 'host', this.transcript)
    if (!this.matched && !vouched) return this.fail('void')
    const main = this.client.options.relay?.main
    const ownEntry = found.relays.find((entry) => entry.own === true && !entry.sync)
    const officialRelays = found.relays.filter((entry) => !entry.own)
    const domainUrls = officialRelays
      .filter((entry) => !entry.pin && (!main || trustedRelay(entry.url, main)))
      .map((entry) => entry.url)
    const fallbackUrls =
      domainUrls.length > 0 ? domainUrls : officialRelays.length > 0 && main ? [main] : []
    const fallbackRelay: HostRelay = {
      id: found.relayId,
      urls: fallbackUrls,
      ...(ownEntry
        ? {
            own: {
              url: ownEntry.url,
              ...(ownEntry.pin ? { pin: ownEntry.pin } : {}),
            },
          }
        : {}),
    }
    const kept = await keepHost(this.client, session, welcome, found.publicKey, {
      addresses: [],
      relay: fallbackRelay,
    })
    if (!kept) return this.fail('void')
    const sync = found.relays.find((entry) => entry.sync)
    if (sync) this.client.options.hosts.update(kept.status.id, { syncRelay: sync.url })
    if (this.done) return
    this.finish(null)
    const { status, updated } = kept
    const extra = updated ? { updated: true as const } : {}
    if (!this.reverse) return this.say({ state: 'added', host: status, ...extra })
    // The channel was verified by the codes, so the host takes this computer's own host on it.
    const reverse = welcome.features.includes(REVERSE_HOST_FEATURE)
      ? await this.client.grantReverse(status.id)
      : 'unsupported'
    this.say({ state: 'added', host: this.client.statusOf(status.id) ?? status, reverse, ...extra })
  }

  private fail(reason: HostPairingFailure): void {
    if (this.done) return
    this.finish(reason)
    this.aborting.abort()
    this.session?.close()
    this.say({ state: 'failed', reason })
  }

  private say(state: HostPairingState): void {
    if (this.unattended) return
    this.client.options.pairing(this.pairId, state)
  }
}
