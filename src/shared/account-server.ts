// The account service the desktop app signs in at: the project's own through the browser, or a
// self-hosted one with a password. Changing it takes a restart, as every process has its address.

import type { SignInFailure } from './account'
import type { SignUpState } from './account-api'

export interface AccountServerStatus {
  /** The address in use until the next start. */
  url: string
  /** A self-hosted service, which signs in with a password. */
  own: boolean
  /** The environment names it, so it cannot be changed here. */
  fixed: boolean
  /** The address the next start uses when it is another. */
  next: string | null
}

export type AccountServerCheck =
  | { state: 'ok'; url: string; signUp: SignUpState }
  /** `address`: not one to send a sign-in to; `no-server`: it answers, but is no such service. */
  | { state: 'failed'; reason: 'address' | 'network' | 'no-server' }

export type PasswordSignInResult =
  | { state: 'signed-in' }
  /** Kept for the next start, which uses the new address. */
  | { state: 'restart' }
  | { state: 'failed'; failure: SignInFailure }
