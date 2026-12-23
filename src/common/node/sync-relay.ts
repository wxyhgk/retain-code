// Lists this computer at the relay beside the account service sync is signed in to, when that is the
// user's own and not where the computer's account is: the web client that service serves knows no
// other account, so it shows and reaches the computer only there.

import type { AccountKeys } from '@shared/account-key'
import type { SyncRelayInit } from '@shared/host-control'
import { encodeRelayBytes, relayOrigin } from '@shared/remote/relay'
import { RelayToken, type Expiring } from './relay-token'

interface RelayAccount {
  signedIn(): { id: string } | null
  accountKeys(): AccountKeys | null
  currentToken(refused?: string | null): Promise<Expiring | null>
  relayToken(): Promise<Expiring>
}

export interface SyncRelayOptions {
  /** The account of sync's own, null while sync goes by the computer's. */
  sync(): { server: string | null; account: RelayAccount | null } | null
  /** Whether devices may reach this computer at all. */
  needed(): boolean
  send(relay: SyncRelayInit | null): void
}

export class SyncRelay {
  private readonly tokens: RelayToken
  /** Whose tokens `tokens` holds, so those of one account never go out under another. */
  private holder: string | null = null

  constructor(private readonly options: SyncRelayOptions) {
    this.tokens = new RelayToken({
      current: (refused) => this.account()?.currentToken(refused) ?? Promise.resolve(null),
      // A service that serves no relay tokens takes the access token in their place.
      exchange: () => this.account()?.relayToken() ?? Promise.resolve(null),
      signedIn: () => this.holder !== null && this.id() === this.holder,
      needed: () => options.needed(),
      send: (access, relay) => this.send(relay ?? access),
    })
  }

  /** The sign-in, or whether devices may reach this computer, changed. */
  update(): void {
    const id = this.id()
    if (id !== this.holder) {
      this.holder = null
      this.tokens.update()
      this.holder = id
    }
    this.tokens.update()
  }

  /** The system woke, or the network changed. */
  resume(): void {
    this.tokens.resume()
  }

  /** A relay refused `token`, which may be the computer's own account's. */
  unauthorized(token: string): void {
    this.tokens.unauthorized(token)
  }

  stop(): void {
    this.tokens.stop()
  }

  private account(): RelayAccount | null {
    return this.options.sync()?.account ?? null
  }

  private id(): string | null {
    const server = this.options.sync()?.server
    const id = this.account()?.signedIn()?.id
    return server && id ? `${server} ${id}` : null
  }

  private send(token: string | null): void {
    const url = relayOrigin(this.options.sync()?.server ?? '')
    const account = this.account()
    const id = account?.signedIn()?.id
    if (token === null || !url || !account || !id) return this.options.send(null)
    const keys = account.accountKeys()
    this.options.send({
      url,
      account: id,
      accountKey: keys && encodeRelayBytes(keys.pairing),
      token,
    })
  }
}
