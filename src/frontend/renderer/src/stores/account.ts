import { create } from 'zustand'
import type { AccountStatus } from '@shared/account'
import type { AccountServerStatus } from '@shared/account-server'

interface AccountStore {
  /** What main has; null until the first read. */
  status: AccountStatus | null
  /** The account service in use; null until read, and where it cannot be changed. */
  server: AccountServerStatus | null
  /** What the open dialog signs in to a self-hosted service for; null while it is closed. */
  serverDialog: 'account' | 'sync' | null
}

export const useAccountStore = create<AccountStore>()(() => ({
  status: null,
  server: null,
  serverDialog: null,
}))

async function take(call: () => Promise<AccountStatus>, what: string): Promise<void> {
  try {
    useAccountStore.setState({ status: await call() })
  } catch (error) {
    console.error(`Could not ${what}`, error)
  }
}

/**
 * Reads the status and follows main's changes, then reads the account from the service, at start
 * and whenever the window comes back, so the sidebar's row stays current without Settings open.
 * Called once at bootstrap.
 */
export async function initAccount(): Promise<void> {
  window.kettu.account.onChanged((status) => useAccountStore.setState({ status }))
  window.addEventListener('focus', () => void checkAccount())
  window.addEventListener('online', () => void checkAccount())
  await readServer()
  await take(() => window.kettu.account.status(), 'read the account')
  await checkAccount()
}

/** Reads the account from the service again, as when Settings › Account shows. */
export function checkAccount(): Promise<void> {
  return take(() => window.kettu.account.check(), 'check the account')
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

/** Signs in through the browser, or with a password where the service is a self-hosted one. */
export async function signIn(): Promise<void> {
  const { server } = useAccountStore.getState()
  if (server?.own) return openServerDialog()
  return take(() => window.kettu.account.signIn(), 'start signing in')
}

export function cancelSignIn(): Promise<void> {
  return take(() => window.kettu.account.cancelSignIn(), 'cancel signing in')
}

export function signOut(): Promise<void> {
  return take(() => window.kettu.account.signOut(), 'sign out')
}
