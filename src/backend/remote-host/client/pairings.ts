// The pairings under way, by id: from a link, over SSH, with a listed host or unattended, and
// the reverse grant that lets a host just added use this computer in turn.

import { PRODUCT_NAME } from '@shared/product'
import { normalizeDeviceName } from '@shared/remote/device'
import {
  type PairGroup,
  parseReverseGrant,
  type ReverseGrant,
  type ReverseHost,
  reverseHostRelay,
} from '@shared/remote/discovery'
import type { HostPairingFailure, SshAddress, WslStartupMode } from '@shared/remote/hosts'
import type { PairingPayload } from '@shared/remote/pairing'
import type { ClientCore } from './core'
import { DiscoveryPairing } from './discovery-pairing'
import type { HostClientOptions } from './options'
import { Pairing } from './pairing'
import type { ClientParts } from './parts'
import type { AccountHost } from './shared'
import { SshAdding } from './ssh-adding'
import { WslAdding } from './wsl-adding'

/** How long a host that just added this computer has to take its own host in turn. */
const REVERSE_TIMEOUT_MS = 20_000

export class ClientPairings {
  private readonly pairings = new Map<number, Pairing | SshAdding | WslAdding | DiscoveryPairing>()
  private nextUnattended = -1

  constructor(
    private readonly options: Pick<
      HostClientOptions,
      'changed' | 'client' | 'hosts' | 'key' | 'log' | 'name' | 'reverse'
    >,
    private readonly core: ClientCore,
    private readonly parts: Pick<ClientParts, 'account' | 'hosts'>,
  ) {}

  pairUnattended(found: AccountHost): Promise<HostPairingFailure | null> {
    return new Promise((resolve) => {
      const pairing = new DiscoveryPairing(this.core.client, this.nextUnattended--, resolve)
      this.pairings.set(pairing.pairId, pairing)
      void pairing.reach(found, '', null).catch(() => {
        pairing.close()
        resolve('unreachable')
      })
    })
  }

  /**
   * Pairs with the host a link names; its progress goes to `options.pairing` under `pairId`.
   * When `expectedHostId` is given, rejects links belonging to any other host.
   */
  pair(pairId: number, payload: PairingPayload, model: string, expectedHostId?: string): void {
    if (this.core.stopped || this.pairings.has(pairId)) return
    const pairing = new Pairing(this.core.client, pairId)
    this.pairings.set(pairId, pairing)
    void pairing.run(payload, model, expectedHostId)
  }

  /**
   * Adds the machine at an SSH address; its progress goes to `options.pairing` under `pairId`.
   * Several run at once, each under its own id.
   */
  addSsh(pairId: number, address: SshAddress, model: string): void {
    if (this.core.stopped || this.pairings.has(pairId)) return
    const adding = new SshAdding(this.core.client, pairId)
    this.pairings.set(pairId, adding)
    void adding.run(address, model)
  }

  /** Adds or links a local WSL 2 distribution on Windows; progress goes to `options.pairing`. */
  addWsl(pairId: number, distro: string, startup: WslStartupMode, model: string): void {
    if (this.core.stopped || this.pairings.has(pairId)) return
    const adding = new WslAdding(this.core.client, pairId)
    this.pairings.set(pairId, adding)
    void adding.run(distro, startup, model)
  }

  /** The client stops: every pairing under way closes. */
  stop(): void {
    for (const pairing of [...this.pairings.values()]) pairing.close()
  }

  closePairing(pairId: number): void {
    this.pairings.get(pairId)?.close()
  }

  /**
   * Pairs with a host `discover` listed, in the batch `group` names if any; its progress goes to
   * `options.pairing` under `pairId`.
   */
  pairDiscovered(
    pairId: number,
    relayId: string,
    ownKey: string | null,
    model: string,
    group: PairGroup | null = null,
  ): void {
    if (this.core.stopped || this.pairings.has(pairId)) return
    const pairing = new DiscoveryPairing(this.core.client, pairId)
    this.pairings.set(pairId, pairing)
    void pairing.run(relayId, ownKey, model, group)
  }

  /**
   * Hands a host that just added this computer this computer's own host, and adds the device
   * that host answers with here.
   */
  async grantReverse(hostId: string): Promise<'added' | 'failed' | 'unsupported'> {
    const reverse = this.options.reverse
    const own = reverse?.own()
    const link = this.core.links.get(hostId)
    if (!reverse || !own || !link) return 'failed'
    const answer = await link.call('remote.addReverseHost', own, REVERSE_TIMEOUT_MS)
    if ('error' in answer) {
      this.options.log('warn', `A host did not take this computer as a host: ${answer.error}`)
      return 'failed'
    }
    if (answer.result === 'unsupported') return 'unsupported'
    const grant = parseReverseGrant(answer.result)
    if (!grant) {
      this.options.log('warn', 'A host answered remote.addReverseHost with no device')
      return 'failed'
    }
    return (await reverse.grant(grant)) ? 'added' : 'failed'
  }

  /**
   * Keeps the host of a computer this one just added as a host here, reached through the relay
   * it named, and connects to it: this computer's device as that host then adds it, or null when
   * it cannot be kept.
   */
  async addReverseHost(host: ReverseHost): Promise<ReverseGrant | null> {
    if (this.core.stopped) return null
    const name = normalizeDeviceName(this.options.name()) ?? PRODUCT_NAME
    const kept = await this.options.hosts.add({
      publicKey: host.publicKey,
      name: host.name,
      platform: host.platform,
      version: host.version,
      addresses: [],
      deviceName: name,
      relay: reverseHostRelay(host),
      ...(this.parts.account.account() !== null ? { account: this.parts.account.account() } : {}),
    })
    if (!kept) return null
    // A link that was there, as for a host removed and added back, tries again with what is kept.
    this.core.links.get(kept.id)?.close()
    this.core.links.delete(kept.id)
    this.parts.hosts.linkFor(kept.id).start()
    this.options.changed()
    return {
      deviceKey: Buffer.from(this.options.key.publicKey).toString('base64'),
      name,
      platform: this.options.client.platform,
    }
  }

  /** Whether this computer's user saw the same code as the host's; false ends the pairing. */
  matchPairing(pairId: number, match: boolean, reverse = false): void {
    const pairing = this.pairings.get(pairId)
    if (pairing instanceof DiscoveryPairing) pairing.match(match, reverse)
  }

  ended(pairing: { pairId: number }): void {
    this.pairings.delete(pairing.pairId)
  }
}
