// `sync/account.json` and `sync/server.json`: the self-hosted account config sync signs in to when
// it is not the account the computer is reached by. The desktop app keeps the computers paired
// through one account while its settings, keys and providers go to those of another.

import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { SignInFailure } from '@shared/account'
import { parsePasswordSignIn } from '@shared/account-password'
import type { ConfigSyncOwnAccount } from '@shared/config-sync'
import { readJsonFile, writeFileAtomic } from '../../../common/node/json-file'
import type { Account } from '../account'
import { parseAccountServer } from '../account/server'
import { ACCOUNT_URL } from '../account/service'

const VERSION = 1

export interface SyncAccountDeps {
  dataPath: string
  /** Reads the sign-in kept in `file` for the service at `server`. */
  load(server: string, file: string, changed: () => void): Promise<Account>
  /** The sign-in at the service changed, as when the service ended it. */
  changed(): void
  log: { warn(message: string): void }
}

export class SyncAccount {
  private current: { server: string; account: Account } | null = null

  private constructor(private readonly deps: SyncAccountDeps) {}

  static async load(deps: SyncAccountDeps): Promise<SyncAccount> {
    const own = new SyncAccount(deps)
    const read = await readJsonFile(own.serverFile)
    if (read.kind === 'missing') return own
    const server =
      read.kind === 'ok' ? parseAccountServer((read.value as { url?: unknown } | null)?.url) : null
    if (server) own.current = { server, account: await own.open(server) }
    else deps.log.warn(`${own.serverFile} names no account server; syncing with this computer's`)
    return own
  }

  /** The account sync goes by in place of the computer's, signed in or not; null for none. */
  get account(): Account | null {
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
    await writeFileAtomic(
      this.serverFile,
      `${JSON.stringify({ version: VERSION, url: server }, null, 2)}\n`,
    )
    this.current = { server, account }
    return null
  }

  /** Signs out and forgets the service, so sync goes by the computer's account again. */
  async signOut(): Promise<void> {
    const { current } = this
    if (!current) return
    this.current = null
    await rm(this.serverFile, { force: true })
    await current.account.signOut()
  }

  private open(server: string): Promise<Account> {
    return this.deps.load(server, join(this.deps.dataPath, 'sync', 'account.json'), () => {
      if (this.current?.server === server) this.deps.changed()
    })
  }

  private get serverFile(): string {
    return join(this.deps.dataPath, 'sync', 'server.json')
  }
}
