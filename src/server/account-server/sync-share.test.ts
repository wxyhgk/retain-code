import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountApi, clientInfo, DAEMON_CLIENT, DESKTOP_CLIENT } from '@shared/account-api'
import type { HostStatus } from '@shared/remote/hosts'
import { Account } from '../../backend/main/account'
import { SyncShare } from '../../backend/main/sync/share'
import { SyncAccount, syncJoinOf } from '../../common/node/sync-account'
import { Accounts } from './accounts'
import { RelaySigner } from './relay'
import { accountServer } from './server'
import type { WebClient } from './web'

const log = { debug() {}, info() {}, warn() {}, error() {} }

describe('signing sync in on another computer, at the account service itself', () => {
  let folder: string
  let accounts: Accounts
  let server: Server
  let base: string
  let opened: Account[]

  /** The account sync has of its own on one computer, read anew as at each start of the app. */
  const syncOn = (name: string, client: string) =>
    SyncAccount.load({
      dataPath: path.join(folder, name),
      load: async (at, file, changed) => {
        const account = await Account.load({
          client,
          file,
          api: new AccountApi(at, (url, init) => fetch(url, init)),
          cipher: {
            available: async () => false,
            encrypt: async (text) => Buffer.from(text),
            decrypt: async (bytes) => ({ result: bytes.toString(), shouldReEncrypt: false }),
            plainText: () => true,
          },
          clientInfo: async () => infoOf(name),
          locale: () => 'en',
          openBrowser: async () => {},
          bringToFront: () => {},
          avatar: async () => null,
          failureText: () => 'Failed',
          cloud: () => true,
          changed,
          log,
        })
        opened.push(account)
        return account
      },
      changed: () => {},
      log,
    })
  const infoOf = (name: string) =>
    clientInfo({ kind: 'desktop', name, os: 'Test', arch: 'x64', version: '1.0.0' })

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'kettu-sync-share-'))
    accounts = new Accounts({ file: ':memory:', signUp: 'first' })
    opened = []
    server = accountServer({
      accounts,
      signer: await RelaySigner.load(folder),
      relay: new URL('http://127.0.0.1:9'),
      web: {} as WebClient,
      trustProxy: false,
      log: () => {},
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    for (const account of opened) account.stop()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    accounts.close()
    await rm(folder, { recursive: true, force: true })
  })

  it.each([
    ['desktop app', DESKTOP_CLIENT],
    ['daemon', DAEMON_CLIENT],
  ])('keeps a %s signed in, also after it starts again', async (_name, client) => {
    const mac = await syncOn('mac', DESKTOP_CLIENT)
    const form = {
      email: 'me@example.com',
      password: 'made up for this test',
      signUp: { code: null },
    }
    expect(await mac.signIn(base, form)).toBeNull()

    const other = await syncOn('other', client)
    const join = syncJoinOf(other, {
      sync: () => ({ inUse: async () => false, useOwnAccount: async () => {} }),
      client: async () => infoOf('other'),
      log,
    })
    const host = { id: 'other', name: 'other', account: 'acc', connection: { state: 'online' } }
    const share = await SyncShare.load({
      file: path.join(folder, 'mac', 'sync', 'shared.json'),
      hosts: () => [host as HostStatus],
      isOpen: () => true,
      accountId: () => 'acc',
      own: () => ({ server: mac.server!, account: mac.account! }),
      call: async (_id, method, params) =>
        method === 'sync.joinable' ? join.joinable() : join.join(params),
      changed: () => {},
      log,
    })
    await share.set(true)
    await vi.waitFor(() => expect(share.status().computers).toEqual(['other']))
    share.stop()

    expect(other.status()).toEqual({ server: base, email: form.email })
    expect(other.account!.accountKeys()).toEqual(mac.account!.accountKeys())
    // A start has the kept sign-in alone, which it renews with the service.
    const again = await syncOn('other', client)
    expect((await again.account!.currentToken())?.token).toBeTruthy()
    await again.signOut()
    expect(mac.account!.signedIn()).not.toBeNull()
  })
})
