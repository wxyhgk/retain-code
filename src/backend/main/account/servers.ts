// Settings' side of a self-hosted account service: checks an address, signs in there with a
// password, and keeps the address for the next start when it is not the one in use.

import { AccountNetworkError, type AccountApi } from '@shared/account-api'
import { parsePasswordSignIn } from '@shared/account-password'
import type {
  AccountServerCheck,
  AccountServerStatus,
  PasswordSignInResult,
} from '@shared/account-server'
import type { Account } from './index'
import { parseAccountServer, readAccountServer, writeAccountServer } from './server'
import { ACCOUNT_URL } from './service'

export interface AccountServersDeps {
  /** The address this run uses. */
  current: string
  /** The environment names it. */
  fixed: boolean
  dataPath: string
  account: Pick<Account, 'signedIn' | 'signInWithPassword' | 'signInForNextStart' | 'signOut'>
  api(base: string): AccountApi
  /** Lets the account's other devices reach this computer. */
  letDevicesIn(): void
  restart(): void
}

export class AccountServers {
  constructor(private readonly deps: AccountServersDeps) {}

  async status(): Promise<AccountServerStatus> {
    const { current, fixed, dataPath } = this.deps
    const kept = fixed ? current : ((await readAccountServer(dataPath)) ?? ACCOUNT_URL)
    return {
      url: current,
      own: current !== ACCOUNT_URL,
      fixed,
      next: kept === current ? null : kept,
    }
  }

  async check(address: unknown): Promise<AccountServerCheck> {
    const url = this.target(address)
    if (!url) return { state: 'failed', reason: 'address' }
    try {
      const service = await this.deps.api(url).passwordService()
      return service
        ? { state: 'ok', url, signUp: service.signUp }
        : { state: 'failed', reason: 'no-server' }
    } catch (error) {
      const reason = error instanceof AccountNetworkError ? 'network' : 'no-server'
      return { state: 'failed', reason }
    }
  }

  async signIn(address: unknown, form: unknown, letIn: unknown): Promise<PasswordSignInResult> {
    const { account, current, dataPath } = this.deps
    const url = this.target(address)
    const parsed = parsePasswordSignIn(form)
    if (!url || !parsed) throw new Error('Not a sign-in with a password')
    if (url === ACCOUNT_URL) throw new Error('This service signs in through the browser')
    const here = url === current
    if (here) {
      const status = await account.signInWithPassword(parsed)
      if (status.state !== 'signed-in') {
        const failure = (status.state === 'signed-out' && status.failure) || 'service'
        return { state: 'failed', failure }
      }
    } else {
      const failure = await account.signInForNextStart(this.deps.api(url), parsed)
      if (failure) return { state: 'failed', failure }
    }
    if (letIn === true) this.deps.letDevicesIn()
    if (here) return { state: 'signed-in' }
    await writeAccountServer(dataPath, url)
    return { state: 'restart' }
  }

  /** Goes back to the project's own service with the next start, signed out of this one. */
  async useOfficial(): Promise<void> {
    if (this.deps.fixed) return
    if (this.deps.account.signedIn()) await this.deps.account.signOut()
    await writeAccountServer(this.deps.dataPath, null)
    this.deps.restart()
  }

  restart(): void {
    this.deps.restart()
  }

  /** The address to use, which the environment's own goes before. */
  private target(address: unknown): string | null {
    const url = parseAccountServer(address)
    return this.deps.fixed && url !== this.deps.current ? null : url
  }
}
