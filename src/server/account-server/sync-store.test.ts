import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DESKTOP_CLIENT } from '@shared/account-api'
import { newAccountKey, sealAccountKey } from '@shared/account-key'
import { KettuCloudSyncBackend } from '../../backend/main/sync/cloud-backend'
import { Accounts, clientFields } from './accounts'
import { RelaySigner } from './relay'
import { RelayHub } from './relay-hub'
import { accountServer } from './server'
import { SyncStore } from './sync-store'
import type { WebClient } from './web'

describe('the sync items an account service without a relay keeps', () => {
  let folder: string
  let accounts: Accounts
  let sync: SyncStore
  let hub: RelayHub
  let server: Server
  let base: string

  const client = async (email: string): Promise<KettuCloudSyncBackend> => {
    const { accessToken } = await accounts.register({
      email,
      key: 'k'.repeat(43),
      sealedKey: await sealAccountKey(newAccountKey(), new Uint8Array(32), email),
      code: null,
      clientId: DESKTOP_CLIENT,
      client: clientFields(DESKTOP_CLIENT, {}),
    })
    return new KettuCloudSyncBackend({
      accountUrl: base,
      getAccessToken: () => Promise.resolve(accessToken),
    })
  }
  const item = { domain: 'settings', itemId: 'main', schemaVersion: 1 } as const
  const bytes = (...values: number[]): Uint8Array => new Uint8Array(values)

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'kettu-sync-'))
    const file = path.join(folder, 'accounts.db')
    accounts = new Accounts({ file, signUp: 'open' })
    sync = new SyncStore(file)
    const signer = await RelaySigner.load(folder)
    hub = new RelayHub({
      verify: (token) => signer.caller(token, Date.now()),
      alive: (familyId) => accounts.alive(familyId),
    })
    server = accountServer({
      accounts,
      signer,
      relay: { hub, sync },
      web: {} as never as WebClient,
      trustProxy: false,
      log: () => {},
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    hub.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    sync.close()
    accounts.close()
    await rm(folder, { recursive: true, force: true })
  })

  it('keeps an item, and refuses a write over a version the client has not seen', async () => {
    const a = await client('a@example.com')
    const first = await a.put({
      ...item,
      vaultGeneration: 1,
      ciphertext: bytes(1),
      ifNoneMatch: '*',
    })
    if (!first.ok) throw new Error(first.reason)
    const again = { ...item, vaultGeneration: 1, ciphertext: bytes(2) }
    expect(await a.put({ ...again, ifNoneMatch: '*' })).toMatchObject({ reason: 'etag_mismatch' })
    expect(await a.put({ ...again, ifMatch: first.etag })).toMatchObject({ ok: true, revision: 2 })
    expect(await a.put({ ...again, ifMatch: first.etag })).toMatchObject({
      reason: 'etag_mismatch',
    })
    expect(await a.get(item.domain, item.itemId)).toMatchObject({
      deleted: false,
      revision: 2,
      ciphertext: bytes(2),
    })
    expect(await a.status()).toMatchObject({ enabled: true, cursor: 2, usedBytes: 1, itemCount: 1 })
  })

  it('keeps the mark of a deleted item, for a client that asks what changed', async () => {
    const a = await client('a@example.com')
    await a.put({ ...item, vaultGeneration: 1, ciphertext: bytes(1) })
    expect(await a.delete({ ...item, vaultGeneration: 1 })).toMatchObject({ ok: true, revision: 2 })
    expect(await a.get(item.domain, item.itemId)).toMatchObject({ deleted: true, revision: 2 })
    expect((await a.list({ since: 0 })).items).toEqual([])
    const { items, nextCursor } = await a.list({ since: 1, includeDeleted: true })
    expect(items).toMatchObject([{ itemId: 'main', deleted: true, sizeBytes: 0 }])
    expect((await a.list({ since: nextCursor, includeDeleted: true })).items).toEqual([])
  })

  it('refuses a client that missed a reset', async () => {
    const a = await client('a@example.com')
    await a.put({ ...item, vaultGeneration: 1, ciphertext: bytes(1) })
    expect(await a.reset()).toEqual({ vaultGeneration: 2, usedBytes: 0 })
    expect(await a.put({ ...item, vaultGeneration: 1, ciphertext: bytes(1) })).toMatchObject({
      reason: 'vault_generation_mismatch',
      serverGeneration: 2,
    })
    expect(await a.get(item.domain, item.itemId)).toBeNull()
  })

  it('shows an account only its own items', async () => {
    const [a, b] = [await client('a@example.com'), await client('b@example.com')]
    await a.put({ ...item, vaultGeneration: 1, ciphertext: bytes(1) })
    expect(await b.get(item.domain, item.itemId)).toBeNull()
    expect((await b.list()).items).toEqual([])
    await b.reset()
    expect(await a.get(item.domain, item.itemId)).toMatchObject({ ciphertext: bytes(1) })
  })
})
