import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountStatus } from '@shared/account'
import type { SyncJoin } from '@shared/remote/sync-join'
import { SyncAccount, syncJoinOf } from './sync-account'

const SERVER = 'https://kettu.example.com'
const form = { email: 'me@example.com', password: 'correct horse battery' }

describe('SyncAccount', () => {
  let dir: string
  let kept: { server: string; email: string } | null
  let refuse: boolean
  let opened: { server: string; file: string }[]
  let changed: ReturnType<typeof vi.fn<() => void>>
  let keysChanged: ReturnType<typeof vi.fn<() => void>>

  const load = () =>
    SyncAccount.load({
      dataPath: dir,
      changed,
      keysChanged,
      log: { warn: () => {} },
      load: async (server, file) => {
        opened.push({ server, file })
        return {
          signedIn: () => (kept?.server === server ? { id: 'a', email: kept.email } : null),
          signInWithPassword: async (given: typeof form): Promise<AccountStatus> => {
            if (refuse) return { state: 'signed-out', reason: null, failure: 'password' }
            kept = { server, email: given.email }
            return { state: 'signed-in' } as AccountStatus
          },
          adopt: async (given: SyncJoin) => {
            if (refuse) return false
            kept = { server, email: given.account.email }
            return true
          },
          signOut: async () => void (kept = null),
        }
      },
    })

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-sync-account-'))
    kept = null
    refuse = false
    opened = []
    changed = vi.fn()
    keysChanged = vi.fn()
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

  it('says when the keys it holds come and go, once they are there or gone', async () => {
    const own = await load()
    const seen: (string | null)[] = []
    keysChanged.mockImplementation(() => void seen.push(own.server))
    await own.signIn(SERVER, form)
    await own.signOut()
    expect(seen).toEqual([SERVER, null])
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
    expect((await load()).status()).toBeNull()
  })

  describe('signed in by another computer', () => {
    const key = Buffer.alloc(32, 7).toString('base64url')
    const handed: SyncJoin = {
      server: SERVER,
      account: { id: 'acc_me', email: form.email, name: null, avatarUrl: null },
      subscription: 'active',
      refreshToken: 'made-up',
      keys: { pairing: key, sync: key },
    }

    it('takes the sign-in and keeps it', async () => {
      const own = await load()
      expect(own.joinable()).toEqual({ state: 'open', server: null })
      expect(await own.join(handed)).toBe(true)
      expect((await load()).joinable()).toEqual({ state: 'signed-in', server: SERVER })
    })

    it('keeps nothing the service does not know', async () => {
      refuse = true
      const own = await load()
      expect(await own.join(handed)).toBe(false)
      expect((await load()).joinable().state).toBe('open')
    })

    it('stays with the account it has, and out once its user signed out', async () => {
      const own = await load()
      await own.signIn(SERVER, form)
      expect(await own.join({ ...handed, server: 'https://other.example.com' })).toBe(false)
      kept = null
      expect(own.joinable().state).toBe('ended')
      expect(await own.join({ ...handed, server: 'https://other.example.com' })).toBe(false)
      expect(await own.join(handed)).toBe(true)
      await own.signOut()
      expect((await load()).joinable().state).toBe('left')
      expect(await own.join(handed)).toBe(false)
      expect(kept).toBeNull()
    })

    it('leaves a computer alone whose sync is in use some other way', async () => {
      const own = await load()
      const client = {
        kind: 'desktop' as const,
        name: 'PC',
        os: 'Windows',
        arch: 'x64',
        version: '1',
      }
      const started = vi.fn(async () => {})
      let used = true
      const join = syncJoinOf(own, {
        sync: () => ({ inUse: async () => used, useOwnAccount: started }),
        client: async () => client,
        log: { info: () => {}, warn: () => {} },
      })
      expect(await join.joinable()).toEqual({ state: 'other', server: null, client })
      expect(await join.join(handed)).toBe(false)
      expect(kept).toBeNull()
      used = false
      expect(await join.joinable()).toMatchObject({ state: 'open' })
      expect(await join.join(handed)).toBe(true)
      expect(started).toHaveBeenCalledOnce()
      // Its own account is in use now, which is no other way.
      used = true
      expect(await join.joinable()).toMatchObject({ state: 'signed-in', server: SERVER })
    })

    it('refuses what is no sign-in, or one for an address not to be used', async () => {
      const own = await load()
      for (const bad of [
        null,
        { ...handed, server: 'http://example.com' },
        { ...handed, server: 'https://www.kettu.sh' },
        { ...handed, keys: { pairing: key } },
        { ...handed, refreshToken: '' },
      ]) {
        await expect(own.join(bad)).rejects.toThrow()
      }
      expect(opened).toEqual([])
    })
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
