import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account } from '../account'
import { SyncAccount } from './own-account'

const SERVER = 'https://kettu.example.com'
const form = { email: 'me@example.com', password: 'correct horse battery' }

describe('SyncAccount', () => {
  let dir: string
  let kept: { server: string; email: string } | null
  let refuse: boolean
  let opened: { server: string; file: string }[]
  let changed: ReturnType<typeof vi.fn<() => void>>

  const load = (): Promise<SyncAccount> =>
    SyncAccount.load({
      dataPath: dir,
      changed,
      log: { warn: () => {} },
      load: async (server, file) => {
        opened.push({ server, file })
        return {
          signedIn: () => (kept?.server === server ? { id: 'a', email: kept.email } : null),
          signInWithPassword: async (given: typeof form) => {
            if (refuse) return { state: 'signed-out', reason: null, failure: 'password' }
            kept = { server, email: given.email }
            return { state: 'signed-in' }
          },
          signOut: async () => void (kept = null),
        } as unknown as Account
      },
    })

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-sync-account-'))
    kept = null
    refuse = false
    opened = []
    changed = vi.fn()
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('signs in beside the account of the computer and is there at the next start', async () => {
    const own = await load()
    expect(own.status()).toBeNull()
    expect(await own.signIn('kettu.example.com', form)).toBeNull()
    expect(own.status()).toEqual({ server: SERVER, email: form.email })
    // Never the file the computer's own account is kept in.
    expect(opened).toEqual([{ server: SERVER, file: join(dir, 'sync', 'account.json') }])
    expect((await load()).status()).toEqual({ server: SERVER, email: form.email })
  })

  it('keeps nothing of a refused sign-in', async () => {
    refuse = true
    const own = await load()
    expect(await own.signIn(SERVER, form)).toBe('password')
    expect(own.account).toBeNull()
    expect((await load()).status()).toBeNull()
  })

  it('stays with its server after the sign-in ended there, until told to leave', async () => {
    const own = await load()
    await own.signIn(SERVER, form)
    kept = null
    expect((await load()).status()).toEqual({ server: SERVER, email: null })
    await own.signOut()
    expect(own.status()).toBeNull()
    expect(await readdir(join(dir, 'sync'))).toEqual([])
  })

  it('sends no password to an address that is not one for it', async () => {
    const own = await load()
    for (const address of ['http://example.com', 'https://www.kettu.sh', 'https://a@b.c/x', null]) {
      await expect(own.signIn(address, form)).rejects.toThrow()
    }
    await expect(own.signIn(SERVER, { email: 1 })).rejects.toThrow()
    expect(opened).toEqual([])
  })
})
