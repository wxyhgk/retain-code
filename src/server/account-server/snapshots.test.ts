import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DESKTOP_CLIENT } from '@shared/account-api'
import { newAccountKey, sealAccountKey } from '@shared/account-key'
import {
  MAX_SNAPSHOT_BYTES,
  newSnapshotSecret,
  sealSnapshot,
  SNAPSHOT_API,
  SNAPSHOT_NOTE_HEADER,
  SNAPSHOTS_API,
} from '@shared/snapshot-link'
import { Accounts, clientFields } from './accounts'
import { RelaySigner } from './relay'
import { accountServer } from './server'
import { SnapshotStore } from './snapshots'
import type { WebClient } from './web'

const DAY = 24 * 60 * 60_000

describe('the snapshots an account service keeps', () => {
  let folder: string
  let file: string
  let accounts: Accounts
  let snapshots: SnapshotStore
  let server: Server
  let base: string
  let now: number
  let a: string
  let b: string
  let sealed: Uint8Array<ArrayBuffer>

  const register = async (email: string): Promise<string> => {
    const { accessToken } = await accounts.register({
      email,
      key: 'k'.repeat(43),
      sealedKey: await sealAccountKey(newAccountKey(), new Uint8Array(32), email),
      code: null,
      clientId: DESKTOP_CLIENT,
      client: clientFields(DESKTOP_CLIENT, {}),
    })
    return accessToken
  }
  const ask = (route: string, token: string | null, init: RequestInit = {}) =>
    fetch(base + route, {
      ...init,
      headers: { ...init.headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    })
  const put = (id: string, token: string | null, days = '7', body = sealed, note = 'bm90ZQ') =>
    ask(`${SNAPSHOTS_API}/${id}?days=${days}`, token, {
      method: 'PUT',
      body,
      headers: { [SNAPSHOT_NOTE_HEADER]: note },
    })
  const read = (id: string) => ask(SNAPSHOT_API + id, null)
  const listed = async (token: string): Promise<string[]> => {
    const answer = await ask(SNAPSHOTS_API, token)
    const { snapshots: all } = (await answer.json()) as { snapshots: { id: string }[] }
    return all.map(({ id }) => id)
  }
  const newId = (): string => newSnapshotSecret().id

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'kettu-snapshots-'))
    file = path.join(folder, 'accounts.db')
    now = Date.now()
    accounts = new Accounts({ file, signUp: 'open' })
    a = await register('a@example.com')
    b = await register('b@example.com')
    snapshots = new SnapshotStore(file, () => now, { count: 3, bytes: 20 * 1024 })
    server = accountServer({
      accounts,
      signer: await RelaySigner.load(folder),
      relay: new URL('http://127.0.0.1:9'),
      snapshots,
      web: {} as never as WebClient,
      trustProxy: false,
      log: () => {},
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const content = new Uint8Array(100)
    sealed = Uint8Array.from(await sealSnapshot(content, newSnapshotSecret(), null))
  })
  afterEach(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    snapshots.close()
    accounts.close()
    await rm(folder, { recursive: true, force: true })
  })

  it('says that it keeps snapshots, and gives one to whoever names its id', async () => {
    const server = (await (await ask('/api/v1/server', null)).json()) as { snapshots?: boolean }
    expect(server.snapshots).toBe(true)
    const id = newId()
    expect((await put(id, a)).status).toBe(200)
    const answer = await read(id)
    expect(answer.status).toBe(200)
    expect(new Uint8Array(await answer.arrayBuffer())).toEqual(new Uint8Array(sealed))
    expect((await read(newId())).status).toBe(404)
    expect((await read('..%2Fme')).status).toBe(404)
  })

  it('takes, lists and deletes only for the account they belong to', async () => {
    const id = newId()
    expect((await put(id, null)).status).toBe(401)
    expect((await ask(SNAPSHOTS_API, null)).status).toBe(401)
    expect((await put(id, a)).status).toBe(200)
    expect(await listed(a)).toEqual([id])
    expect(await listed(b)).toEqual([])
    // Neither another account nor its own may put something else behind a link that is out.
    expect((await put(id, b)).status).toBe(409)
    expect((await put(id, a)).status).toBe(409)
    const remove = (token: string | null) =>
      ask(`${SNAPSHOTS_API}/${id}`, token, { method: 'DELETE' })
    expect((await remove(null)).status).toBe(401)
    expect((await remove(b)).status).toBe(404)
    expect((await read(id)).status).toBe(200)
    expect((await remove(a)).status).toBe(200)
    expect((await read(id)).status).toBe(404)
  })

  it('ends one after its days, and keeps one without an end', async () => {
    const [short, long] = [newId(), newId()]
    await put(short, a, '1')
    await put(long, a, 'never')
    now += DAY - 1
    expect((await read(short)).status).toBe(200)
    now += 1
    expect((await read(short)).status).toBe(404)
    expect(await listed(a)).toEqual([long])
    now += 1000 * DAY
    expect((await read(long)).status).toBe(200)
  })

  it('refuses what is no snapshot, is too large or is one too many', async () => {
    expect((await put('short', a)).status).toBe(404)
    expect((await put(newId(), a, '9999')).status).toBe(400)
    expect((await put(newId(), a, '7', sealed, 'not base64!')).status).toBe(400)
    const plain = new TextEncoder().encode('<html>'.repeat(20))
    expect((await put(newId(), a, '7', plain)).status).toBe(400)
    const over = new Uint8Array(MAX_SNAPSHOT_BYTES + 1).fill(1)
    // The service may answer and hang up before the whole of it is sent.
    const answer = await put(newId(), a, '7', over).catch(() => null)
    expect(answer?.status ?? 413).toBe(413)

    const half = new Uint8Array(11 * 1024).fill(1)
    expect((await put(newId(), a, '7', half)).status).toBe(200)
    expect((await put(newId(), a, '7', half)).status).toBe(507)
    expect((await put(newId(), b, '7', half)).status).toBe(200)
    expect((await put(newId(), a)).status).toBe(200)
    expect((await put(newId(), a)).status).toBe(200)
    expect((await put(newId(), a)).status).toBe(507)
    expect(await listed(a)).toHaveLength(3)
    // Room is what is left once the older ones have ended.
    now += 8 * DAY
    expect((await put(newId(), a)).status).toBe(200)
  })

  it('goes with its account, and leaves the accounts as they were', async () => {
    const [mine, theirs] = [newId(), newId()]
    await put(mine, a)
    await put(theirs, b)
    accounts.remove('a@example.com')
    expect((await read(mine)).status).toBe(404)
    expect((await read(theirs)).status).toBe(200)
    // A service from before snapshots opens the same file as it did.
    const older = new Accounts({ file, signUp: 'closed' })
    expect(older.emails()).toEqual(['b@example.com'])
    expect(older.caller(b)?.email).toBe('b@example.com')
    older.close()
  })
})
