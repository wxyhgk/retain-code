import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HostStatus } from '@shared/remote/hosts'
import type { SyncJoinable } from '@shared/remote/sync-join'
import { SyncShare, type SyncShareDeps } from './share'

const SERVER = 'https://kettu.example.com'

describe('SyncShare', () => {
  let dir: string
  let hosts: HostStatus[]
  let states: Record<string, SyncJoinable['state'] | 'old'>
  let joined: string[]
  let revoked: string[]
  let takes: boolean
  let clock: number
  let closed: Set<string>

  const host = (id: string, over: Partial<HostStatus> = {}): HostStatus =>
    ({
      id,
      name: id,
      account: 'acc_me',
      removed: false,
      connection: { state: 'online' },
      ...over,
    }) as HostStatus

  const account: NonNullable<ReturnType<SyncShareDeps['own']>>['account'] = {
    signedIn: () => ({ id: 'own', email: 'me@example.com' }),
    accountKeys: () => ({ pairing: new Uint8Array(32), sync: new Uint8Array(32) }),
    delegateDaemon: async (info) => ({
      familyId: 'f',
      accessToken: 'a',
      refreshToken: `token for ${info.name}`,
      accessExpiresAt: 0,
      account: { id: 'own', email: 'me@example.com', name: null, avatarUrl: null },
      subscription: 'active',
    }),
    revokeDaemon: async (token) => void revoked.push(token),
  }

  const load = () =>
    SyncShare.load({
      file: join(dir, 'shared.json'),
      hosts: () => hosts,
      isOpen: (id) => !closed.has(id),
      accountId: () => 'acc_me',
      own: () => ({
        server: SERVER,
        account,
      }),
      call: async (id, method) => {
        if (closed.has(id)) throw { code: 'host_offline', message: 'Not connected' }
        const state = states[id] ?? 'open'
        if (state === 'old') throw { code: 'unknown_method', message: 'Unknown method' }
        if (method === 'sync.joinable') {
          const client = { kind: 'daemon', name: id, os: 'Linux', arch: 'x64', version: '1' }
          return { state, server: state === 'open' ? null : SERVER, client }
        }
        if (!takes) return false
        joined.push(id)
        states[id] = 'signed-in'
        return true
      },
      changed: () => {},
      now: () => ++clock,
      log: { info: () => {}, warn: () => {} },
    })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-sync-share-'))
    hosts = [host('a'), host('b')]
    states = {}
    joined = []
    revoked = []
    takes = true
    clock = 0
    closed = new Set()
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('hands nothing out until the user turns it on, then signs in those that connect', async () => {
    const share = await load()
    share.offer()
    await settle()
    expect(joined).toEqual([])
    await share.set(true)
    await settle()
    expect(joined).toEqual(['a', 'b'])
    hosts.push(host('c'))
    share.offer()
    await settle()
    expect(joined).toEqual(['a', 'b', 'c'])
    expect((await load()).status()).toEqual({ enabled: true, computers: ['a', 'b', 'c'] })
  })

  it('waits for the session of a computer that is online but not open yet', async () => {
    hosts = [host('a')]
    closed.add('a')
    const share = await load()
    await share.set(true)
    await settle()
    expect(joined).toEqual([])
    closed.clear()
    share.offer()
    await settle()
    share.stop()
    expect(joined).toEqual(['a'])
  })

  it('never hands the keys to a computer that is not of the account, or not there', async () => {
    hosts = [
      host('other', { account: 'acc_other' }),
      host('none', { account: null }),
      host('unknown', { account: undefined }),
      host('removed', { removed: true }),
      host('away', { connection: { state: 'connecting' } }),
    ]
    await (await load()).set(true)
    await settle()
    expect(joined).toEqual([])
  })

  it('leaves alone one its user signed out, one that syncs otherwise and an older one', async () => {
    states = { a: 'left', b: 'other', c: 'old' }
    hosts.push(host('c'))
    const share = await load()
    await share.set(true)
    await settle()
    expect(joined).toEqual([])
    expect(revoked).toEqual([])
  })

  it('signs one in again whose sign-in ended only once the user acts again', async () => {
    hosts = [host('a')]
    const share = await load()
    await share.set(true)
    await settle()
    states.a = 'ended'
    hosts = []
    share.offer()
    hosts = [host('a')]
    share.offer()
    await settle()
    expect(joined).toEqual(['a'])
    await share.renew()
    await settle()
    expect(joined).toEqual(['a', 'a'])
  })

  it('ends a sign-in that was not taken', async () => {
    takes = false
    hosts = [host('a')]
    const share = await load()
    await share.set(true)
    await settle()
    share.stop()
    expect(revoked).toEqual(['token for a'])
    expect(share.status().computers).toEqual([])
  })
})
