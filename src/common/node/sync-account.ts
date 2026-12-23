// `sync/account.json` and `sync/server.json`: the self-hosted account config sync signs in to when
// it is not the account the computer is reached by. The desktop app keeps the computers paired
// through one account while its settings, keys and providers go to those of another.

import { join } from 'node:path'
import type { AccountStatus, SignInFailure } from '@shared/account'
import { ACCOUNT_URL, type ClientInfo } from '@shared/account-api'
import type { AccountKeys } from '@shared/account-key'
import { parsePasswordSignIn, type PasswordSignIn } from '@shared/account-password'
import type { ConfigSyncOwnAccount } from '@shared/config-sync'
import { encodeRelayBytes } from '@shared/remote/relay'
import { parseSyncJoin, type SyncJoin, type SyncJoinable } from '@shared/remote/sync-join'
import { parseAccountServer } from './account-address'
import { readJsonFile, writeFileAtomic } from './json-file'

const VERSION = 1

type KeyHolder = { accountKeys(): AccountKeys | null }

/**
 * The key this computer and the user's others recognize each other by, in base64url: the one of
 * the account they connect by, or else of the one sync goes by, as an account signed in to through
 * the browser has none. Null while signed out of the first, whose relay lists the computers.
 */
export function pairingKeyOf(account: KeyHolder | null, sync: KeyHolder | null): string | null {
  const keys = account && (account.accountKeys() ?? sync?.accountKeys())
  return keys ? encodeRelayBytes(keys.pairing) : null
}

/** What of an account this uses; each process brings its own. */
interface SignInAccount {
  signedIn(): { email: string } | null
  signInWithPassword(form: PasswordSignIn): Promise<AccountStatus>
  /** Takes a sign-in made for this computer; false when the service does not know it. */
  adopt(given: SyncJoin): Promise<boolean>
  signOut(): Promise<unknown>
}

export interface SyncAccountDeps<A extends SignInAccount> {
  dataPath: string
  /** Reads the sign-in kept in `file` for the service at `server`. */
  load(server: string, file: string, changed: () => void): Promise<A>
  /** The sign-in at the service changed, as when the service ended it. */
  changed(): void
  /** The keys of the account came or went, whoever signed it in or out. */
  keysChanged?(): void
  log: { warn(message: string): void }
}

export class SyncAccount<A extends SignInAccount> {
  private current: { server: string; account: A } | null = null
  /** The user signed sync out here, so no other computer is to sign it in again. */
  private left = false
  private joining = false

  private constructor(private readonly deps: SyncAccountDeps<A>) {}

  static async load<A extends SignInAccount>(deps: SyncAccountDeps<A>): Promise<SyncAccount<A>> {
    const own = new SyncAccount(deps)
    const read = await readJsonFile(own.serverFile)
    if (read.kind === 'missing') return own
    const kept =
      read.kind === 'ok' ? (read.value as { url?: unknown; left?: unknown } | null) : null
    if (kept?.left === true) {
      own.left = true
      return own
    }
    const server = parseAccountServer(kept?.url)
    if (server) own.current = { server, account: await own.open(server) }
    else deps.log.warn(`${own.serverFile} names no account server; syncing with this computer's`)
    return own
  }

  /** The account sync goes by in place of the computer's, signed in or not; null for none. */
  get account(): A | null {
    return this.current?.account ?? null
  }

  get server(): string | null {
    return this.current?.server ?? null
  }

  status(): ConfigSyncOwnAccount | null {
    const { current } = this
    return current && { server: current.server, email: current.account.signedIn()?.email ?? null }
  }

  /** Signs in and keeps the address; answers why not, or null once signed in. */
  async signIn(address: unknown, form: unknown): Promise<SignInFailure | null> {
    const server = parseAccountServer(address)
    const parsed = parsePasswordSignIn(form)
    if (!server || !parsed) throw new Error('Not a sign-in with a password')
    if (server === ACCOUNT_URL) throw new Error('This service signs in through the browser')
    if (this.account?.signedIn()) throw new Error('Sync is signed in already')
    const account = this.current?.server === server ? this.current.account : await this.open(server)
    const status = await account.signInWithPassword(parsed)
    if (status.state !== 'signed-in') {
      return (status.state === 'signed-out' && status.failure) || 'service'
    }
    await this.keep(server, account)
    return null
  }

  /** Whether another computer of the user's may sign sync in here. */
  joinable(): Pick<SyncJoinable, 'state' | 'server'> {
    const { current } = this
    if (!current) return { state: this.left ? 'left' : 'open', server: null }
    return { state: current.account.signedIn() ? 'signed-in' : 'ended', server: current.server }
  }

  /** Takes the sign-in another computer of the user's got for this one; false when it is no good. */
  async join(given: unknown): Promise<boolean> {
    const join = parseSyncJoin(given)
    const server = parseAccountServer(join?.server)
    if (!join || !server || server === ACCOUNT_URL) throw new Error('Not a sign-in for sync')
    const { state, server: ended } = this.joinable()
    if (this.joining || !(state === 'open' || (state === 'ended' && ended === server))) return false
    this.joining = true
    try {
      const account = this.current?.account ?? (await this.open(server))
      if (!(await account.adopt(join))) return false
      await this.keep(server, account)
      return true
    } finally {
      this.joining = false
    }
  }

  /**
   * Signs out and forgets the service, so sync goes by the computer's account again; that the user
   * did is kept.
   */
  async signOut(): Promise<void> {
    const { current } = this
    if (!current) return
    this.current = null
    this.left = true
    this.deps.keysChanged?.()
    await this.write({ left: true })
    await current.account.signOut()
  }

  private open(server: string): Promise<A> {
    return this.deps.load(server, join(this.deps.dataPath, 'sync', 'account.json'), () => {
      if (this.current?.server !== server) return
      this.deps.changed()
      this.deps.keysChanged?.()
    })
  }

  private async keep(server: string, account: A): Promise<void> {
    await this.write({ url: server })
    this.current = { server, account }
    this.left = false
    this.deps.keysChanged?.()
  }

  private write(kept: { url: string } | { left: true }): Promise<void> {
    const text = `${JSON.stringify({ version: VERSION, ...kept }, null, 2)}\n`
    return writeFileAtomic(this.serverFile, text)
  }

  private get serverFile(): string {
    return join(this.deps.dataPath, 'sync', 'server.json')
  }
}

export interface SyncJoinDeps {
  /** Config sync itself; null while it starts. */
  sync(): { inUse(): Promise<boolean>; useOwnAccount(): Promise<void> } | null
  /** How the account's page is to list this computer. */
  client(): Promise<ClientInfo>
  log: { info(message: string): void; warn(message: string): void }
}

/** Config sync's own account, for a paired desktop app that signs its user's computers in. */
export function syncJoinOf<A extends SignInAccount>(
  own: SyncAccount<A>,
  deps: SyncJoinDeps,
): { joinable(): Promise<SyncJoinable>; join(params: unknown): Promise<boolean> } {
  const joinable = async (): Promise<SyncJoinable> => {
    const sync = deps.sync()
    if (!sync) throw new Error('Cloud sync is starting')
    // Sync in use by the computer's account or a relay is not to be moved elsewhere.
    const elsewhere = !own.account && (await sync.inUse())
    return {
      ...own.joinable(),
      ...(elsewhere ? { state: 'other' as const } : {}),
      client: await deps.client(),
    }
  }
  return {
    joinable,
    join: async (params) => {
      const { state } = await joinable()
      if ((state !== 'open' && state !== 'ended') || !(await own.join(params))) return false
      deps.log.info(`A paired computer signed sync in at ${own.server}`)
      deps
        .sync()
        ?.useOwnAccount()
        .catch((error: unknown) => {
          deps.log.warn(`Could not switch the account of config sync: ${String(error)}`)
        })
      return true
    },
  }
}
