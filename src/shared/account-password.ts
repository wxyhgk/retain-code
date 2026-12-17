// Signing in to a self-hosted account service with an email address and a password, as every client
// does it: the key made from the password goes to the service, and the account's own key comes back
// sealed and is opened here.

import type { AccountApi, ClientInfo, TokenSet } from './account-api'
import {
  accountKeys,
  MAX_PASSWORD_CHARS,
  MIN_PASSWORD_CHARS,
  newAccountKey,
  normalizeEmail,
  openAccountKey,
  passwordKeys,
  sealAccountKey,
  type AccountKeys,
} from './account-key'

/** What the sign-in form gives. */
export interface PasswordSignIn {
  email: string
  password: string
  /** Set when it makes a new account; `code` is the service's sign-up code, if it asks for one. */
  signUp?: { code: string | null }
}

/** The sign-in form's fields, checked where they cross a process; null when they are not ones. */
export function parsePasswordSignIn(value: unknown): PasswordSignIn | null {
  if (typeof value !== 'object' || value === null) return null
  const { email, password, signUp } = value as Record<string, unknown>
  const name = normalizeEmail(email)
  if (!name || typeof password !== 'string') return null
  if (password.length === 0 || password.length > MAX_PASSWORD_CHARS) return null
  if (signUp === undefined) return { email: name, password }
  if (password.length < MIN_PASSWORD_CHARS) return null
  if (typeof signUp !== 'object' || signUp === null) return null
  const { code } = signUp as Record<string, unknown>
  if (code !== null && (typeof code !== 'string' || code.length > 256)) return null
  return { email: name, password, signUp: { code: code?.trim() || null } }
}

/** The service's copy of the account key does not open with the password it took. */
export class AccountKeyUnreadable extends Error {
  constructor() {
    super('The account key does not open with this password')
    this.name = 'AccountKeyUnreadable'
  }
}

/** Signs in, or makes the account first when the form says so. */
export async function signInWithPassword(
  api: AccountApi,
  clientId: string,
  info: ClientInfo,
  form: PasswordSignIn,
): Promise<{ tokens: TokenSet; keys: AccountKeys }> {
  const { signInKey, sealingKey } = await passwordKeys(form.email, form.password)
  if (form.signUp) {
    const accountKey = newAccountKey()
    const tokens = await api.signUp({
      email: form.email,
      signInKey,
      sealedKey: await sealAccountKey(accountKey, sealingKey, form.email),
      code: form.signUp.code,
      clientId,
      info,
    })
    return { tokens, keys: accountKeys(accountKey) }
  }
  const { tokens, sealedKey } = await api.signInWithKey({
    email: form.email,
    signInKey,
    clientId,
    info,
  })
  const accountKey = await openAccountKey(sealedKey, sealingKey, form.email)
  if (!accountKey) {
    await api.revoke(clientId, tokens.refreshToken).catch(() => undefined)
    throw new AccountKeyUnreadable()
  }
  return { tokens, keys: accountKeys(accountKey) }
}

/** Changes the password: the account key stays, sealed anew, so nothing synced is lost. */
export async function changePassword(
  api: AccountApi,
  accessToken: string,
  input: { email: string; password: string; newPassword: string },
): Promise<void> {
  const [old, next] = [
    await passwordKeys(input.email, input.password),
    await passwordKeys(input.email, input.newPassword),
  ]
  const sealed = await api.sealedKey(accessToken)
  const accountKey = await openAccountKey(sealed, old.sealingKey, input.email)
  // The service says the same of a wrong password, and counts it.
  const sealedKey = accountKey
    ? await sealAccountKey(accountKey, next.sealingKey, input.email)
    : sealed
  await api.changePassword(accessToken, {
    signInKey: old.signInKey,
    newSignInKey: accountKey ? next.signInKey : old.signInKey,
    sealedKey,
  })
  if (!accountKey) throw new AccountKeyUnreadable()
}
