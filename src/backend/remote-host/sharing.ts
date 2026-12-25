// Sharing with guests, as the remote host runs it while it serves: the store of what is shared,
// the guests' connections, and the owner's calls about both.

import { hkdfSync, randomBytes } from 'node:crypto'
import type { PortChannel } from '@shared/port-channel'
import { PAIRING_VERSION } from '@shared/remote/pairing'
import type { KeyPair } from '@shared/remote/primitives'
import type { DirectAddress } from '@shared/remote/protocol'
import {
  guestPass,
  guestPassHash,
  localShareLink,
  relayShareLink,
  shareKey,
  type NewInvite,
  type PortGuest,
  type SharePayload,
} from '@shared/remote/share'
import type { ShareAnswer, ShareCall, ShareState } from '@shared/remote/share-control'
import type { Transport } from '@shared/remote/transport'
import type { LogFn } from '../agent-host/storage'
import { GuestDesk, type GuestDeskOptions } from './guests'
import { ShareStore } from './shares'

const SECRET_BYTES = 32

export interface SharingOptions {
  userDataPath: string
  staticKey: KeyPair
  /** The identity's private key, which the invitations' store key derives from. */
  privateKey: Uint8Array
  /** Where browsers on the same network reach this computer; none while it does not listen. */
  addresses(): DirectAddress[]
  /** A relay that takes guests and serves the web client, with this computer's id on it. */
  relay(): { id: string; origin: string } | null
  openAgentPort(guest: PortGuest): Promise<PortChannel | null>
  look: GuestDeskOptions['look']
  host: GuestDeskOptions['host']
  /** The folder what guests send is assembled in, which devices' uploads share. */
  uploads: string
  changed(): void
  log: LogFn
}

export class Sharing {
  private constructor(
    private readonly options: SharingOptions,
    private readonly shares: ShareStore,
    private readonly desk: GuestDesk,
  ) {}

  static async load(options: SharingOptions): Promise<Sharing> {
    const { userDataPath, privateKey, changed, log } = options
    const storeKey = new Uint8Array(
      hkdfSync('sha256', privateKey, new Uint8Array(0), 'kettu-share/store/1', 32),
    )
    const shares = await ShareStore.load(userDataPath, { storeKey, log, changed })
    const desk = new GuestDesk({ ...options, shares })
    return new Sharing(options, shares, desk)
  }

  get state(): ShareState {
    return {
      on: this.options.addresses().length > 0 || this.options.relay() !== null,
      shares: this.shares.list((guestId, shareId) => this.desk.online(guestId, shareId)),
    }
  }

  /** Whether anything is shared, which the direct port serves the guests' page for. */
  get active(): boolean {
    return !this.shares.empty
  }

  /** What a relay lets guests through by, hashed. */
  get passes(): string[] {
    return this.shares.passes
  }

  takes(message: Uint8Array): boolean {
    return this.desk.takes(message)
  }

  accept(transport: Transport, first: Uint8Array): void {
    this.desk.accept(transport, first)
  }

  async call(call: ShareCall): Promise<ShareAnswer> {
    let done = true
    switch (call.do) {
      case 'list':
        break
      case 'invite': {
        const invite = await this.invite(call)
        return { ...this.state, ...(invite ? { invite } : { problem: 'full' }) }
      }
      case 'rights':
        done = this.desk.setRights(call.shareId, call.guestId, call.rights)
        break
      case 'remove':
        done = this.desk.remove(call.shareId, call.guestId)
        break
      case 'stop':
        done = this.desk.stopShare(call.shareId)
        break
    }
    // The owner is told only once it would hold after a crash as well.
    if (call.do !== 'list') await this.shares.flush()
    return { ...this.state, ...(done ? {} : { problem: 'gone' }) }
  }

  /**
   * The host stops serving. When the owner turned remote access off, what was shared ends too, so
   * turning it on again another day lets nobody back in by itself.
   */
  async stop(forGood: boolean): Promise<void> {
    if (forGood) this.shares.stopAll()
    await Promise.all([this.desk.stop(forGood ? 'ended' : 'restart'), this.shares.flush()])
  }

  /** Ends everything shared, as when this computer gets a new identity. */
  async stopAll(): Promise<void> {
    for (const share of this.state.shares) this.desk.stopShare(share.id)
    await this.shares.flush()
  }

  private async invite({
    target,
    password,
    rights,
  }: Extract<ShareCall, { do: 'invite' }>): Promise<NewInvite | null> {
    const secret = new Uint8Array(randomBytes(SECRET_BYTES))
    const made = await this.shares.invite(target, rights, async (id) => ({
      key: await shareKey(password, id, secret),
      pass: guestPassHash(guestPass(id, secret)),
    }))
    if (!made) return null
    await this.shares.flush()
    const { inviteId, shareId, expiresAt } = made
    const host = {
      version: PAIRING_VERSION,
      hostKey: this.options.staticKey.publicKey,
      secret,
      addresses: [],
    }
    // The page reaches this computer by the address it was opened at, so a link names no other.
    const local = this.options.addresses().flatMap((address) => {
      return localShareLink(address, { inviteId, host }) ?? []
    })
    const relay = this.options.relay()
    const relayed: SharePayload | null = relay && {
      inviteId,
      host: { ...host, relay: { id: relay.id, urls: [relay.origin] } },
    }
    return {
      shareId,
      inviteId: Buffer.from(inviteId).toString('hex'),
      expiresAt,
      local,
      anywhere: relay && relayed ? relayShareLink(relay.origin, relayed) : null,
    }
  }
}
