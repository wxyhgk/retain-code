// Who may have the computer `kettu serve` runs on, and the sign-in it keeps for them. The first
// account made on its service owns it; every other account, and every other service, is refused.

import { openForComputer } from '@shared/account-computer'
import type { AccountKeys } from '@shared/account-key'
import type { KeyPair } from '@shared/remote/noise'
import { Refused, type Accounts, type Caller } from '../account-server/accounts'
import { ACCOUNT_URL } from '../../backend/main/account/service'
import {
  openToken,
  readAccount,
  writeAccount,
  type StoredAccount,
} from '../../backend/main/account/store'
import { NO_SYSTEM_ENCRYPTION } from './key'

/** Where the daemon finds the service of its own program. */
export const LOOPBACK = '127.0.0.1'

/** Whether a kept sign-in is at this program's own service, on whatever port it was. */
const isOwn = (stored: StoredAccount, accounts: Accounts): boolean =>
  accounts.has(stored.profile.id) || URL.parse(stored.server ?? '')?.hostname === LOOPBACK

export interface JoinDeps {
  accounts: Accounts
  /** The daemon's `account.json`. */
  file: string
  keys: KeyPair
  /** Makes the computer a new sign-in of the caller's account, and resolves with its id. */
  signIn(caller: Caller, keys: AccountKeys): Promise<string>
  warn(message: string): void
}

/**
 * Signs this computer in to the caller's account with the account's keys, sealed to it, unless it
 * is already; resolves with the sign-in's id. One call at a time.
 */
export async function joinAccount(
  { accounts, file, keys, signIn, warn }: JoinDeps,
  caller: Caller,
  sealed: unknown,
): Promise<string> {
  if (caller.accountId !== accounts.owner()) {
    throw new Refused(403, 'not_owner', 'This computer is of the first account made here')
  }
  const accountKeys = await openForComputer(sealed, keys)
  if (!accountKeys) throw new Refused(400, 'invalid_request', 'Not keys for this computer')
  const stored = await readAccount(file, warn)
  if (stored && !isOwn(stored, accounts)) {
    throw new Refused(409, 'other_account', 'This computer is signed in to another service')
  }
  if (stored?.profile.id === caller.accountId && stored.keys) {
    const current = accounts.signInOf(await openToken(stored, NO_SYSTEM_ENCRYPTION))
    if (current) return current
  }
  return signIn(caller, accountKeys)
}

/**
 * Keeps this computer's sign-in when the service moved to another port, or here from a server of
 * its own; resolves with why not, for one at another service.
 */
export async function keepSignIn(
  file: string,
  accounts: Accounts,
  base: string,
  warn: (message: string) => void,
): Promise<string | null> {
  const stored = await readAccount(file, warn)
  if (!stored || stored.server === base) return null
  if (!isOwn(stored, accounts)) {
    return (
      `This computer is signed in to ${stored.server ?? ACCOUNT_URL} as ${stored.profile.email}; ` +
      'run kettu logout first, so it can be of an account here'
    )
  }
  await writeAccount(file, { ...stored, server: base })
  return null
}
