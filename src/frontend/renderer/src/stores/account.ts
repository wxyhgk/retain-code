import { create } from 'zustand'
import type { AccountStatus } from '@shared/account'
import type { AccountServerStatus } from '@shared/account-server'

/** Minimum gap between automatic account refreshes triggered by window focus. */
export const FOCUS_CHECK_COOLDOWN_MS = 10 * 60_000

interface AccountStore {
  /** What main has; null until the first read. */
  status: AccountStatus | null
  /** The account service in use; null until read, and where it cannot be changed. */
  server: AccountServerStatus | null
  /** What the open dialog signs in to a self-hosted service for; null while it is closed. */
  serverDialog: 'account' | 'sync' | null
  /** Timestamp when a browser sign-in flow completed in this window; cleared on sign-out. */
  signedInAt: number | null
}

export const useAccountStore = create<AccountStore>()(() => ({
  status: null,
  server: null,
  serverDialog: null,
  signedInAt: null,
}))

let lastCheckedAt = 0
let inFlightCheck: Promise<void> | null = null

function shouldRecordCheck(status: AccountStatus): boolean {
  return status.state !== 'signed-in' || !status.refreshProblem
}

async function take(
  call: () => Promise<AccountStatus>,
  what: string,
): Promise<AccountStatus | null> {
  try {
    const status = await call()
    const prev = useAccountStore.getState()
    const signedInAt =
      status.state === 'signed-in'
        ? prev.status?.state === 'signing-in'
          ? Date.now()
          : prev.signedInAt
        : null
    useAccountStore.setState({ status, signedInAt })
    return status
  } catch (error) {
    console.error(`Could not ${what}`, error)
    return null
  }
}

/**
 * Reads the status and follows main's changes, then reads the account from the service, at start,
 * on network recovery, and on window focus (throttled by {@link FOCUS_CHECK_COOLDOWN_MS}) so the
 * sidebar's row stays current without polling on every rapid window switch. Called once at
 * bootstrap.
 */
export async function initAccount(): Promise<void> {
  window.kettu.account.onChanged((status) => {
    const prevState = useAccountStore.getState()
    const prev = prevState.status
    const prevId = prev?.state === 'signed-in' ? prev.account.id : null
    const nextId = status.state === 'signed-in' ? status.account.id : null
    if (prevId !== nextId) lastCheckedAt = 0
    const signedInAt =
      status.state === 'signed-in'
        ? prev?.state === 'signing-in'
          ? Date.now()
          : prevState.signedInAt
        : null
    useAccountStore.setState({ status, signedInAt })
  })
  window.addEventListener('focus', () => {
    if (Date.now() - lastCheckedAt < FOCUS_CHECK_COOLDOWN_MS) return
    void checkAccount()
  })
  window.addEventListener('online', () => void checkAccount())
  await readServer()
  await take(() => window.kettu.account.status(), 'read the account')
  await checkAccount()
}

/** Reads the account from the service again, as when Settings › Account shows. */
export function checkAccount(): Promise<void> {
  if (inFlightCheck) return inFlightCheck
  inFlightCheck = (async () => {
    const status = await take(() => window.kettu.account.check(), 'check the account')
    if (status && shouldRecordCheck(status)) {
      lastCheckedAt = Date.now()
    } else {
      lastCheckedAt = 0
    }
  })().finally(() => {
    inFlightCheck = null
  })
  return inFlightCheck
}

async function readServer(): Promise<void> {
  try {
    const server = await window.kettu.account.server?.status()
    if (server) useAccountStore.setState({ server })
  } catch (error) {
    console.error('Could not read the account server', error)
  }
}

/** Opens the sign-in to a self-hosted service; the one in use fills in its address. */
export function openServerDialog(): void {
  useAccountStore.setState({ serverDialog: 'account' })
}

/** Opens the same sign-in for config sync alone, which leaves the computer's account as it is. */
export function openSyncServerDialog(): void {
  useAccountStore.setState({ serverDialog: 'sync' })
}

export function closeServerDialog(): void {
  useAccountStore.setState({ serverDialog: null })
  // A sign-in at another address leaves it for the next start.
  void readServer()
}

/** Signs in with a password at the user's own server; a page that has no such sign-in uses Kettu's. */
export async function signIn(): Promise<void> {
  if (window.kettu.account.server) return openServerDialog()
  return signInWithKettu()
}

/**
 * Signs in to Kettu's own account through the browser, for what only that one has, such as
 * publishing in its Marketplace. A computer that uses the user's server has no such sign-in.
 */
export async function signInWithKettu(): Promise<void> {
  const { server } = useAccountStore.getState()
  if (server?.own) return openServerDialog()
  lastCheckedAt = 0
  await take(() => window.kettu.account.signIn(), 'start signing in')
}

export async function cancelSignIn(): Promise<void> {
  await take(() => window.kettu.account.cancelSignIn(), 'cancel signing in')
}

export async function signOut(): Promise<void> {
  lastCheckedAt = 0
  await take(() => window.kettu.account.signOut(), 'sign out')
}
