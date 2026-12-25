import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DESKTOP_CLIENT } from '@shared/account-api'
import { newAccountKey, sealAccountKey } from '@shared/account-key'
import path from 'node:path'
import { Accounts } from './accounts'
import { RelaySigner } from './relay'
import { RelayHub } from './relay-hub'
import { accountServer } from './server'
import type { WebClient } from './web'

const KEY = 'k'.repeat(43)

describe('the account service over HTTP', () => {
  let folder: string
  let accounts: Accounts
  let relay: Server
  let server: Server
  let base: string
  let seen: { url: string; headers: IncomingHttpHeaders }[]

  const listen = (one: Server) =>
    new Promise<number>((resolve) =>
      one.listen(0, '127.0.0.1', () => resolve((one.address() as AddressInfo).port)),
    )
  const post = (route: string, fields: Record<string, string>, headers = {}) =>
    fetch(base + route, { method: 'POST', body: new URLSearchParams(fields), headers })
  const register = async () => {
    const answer = await post('/api/v1/accounts', {
      client_id: DESKTOP_CLIENT,
      email: 'a@example.com',
      password: KEY,
      account_key: await sealAccountKey(newAccountKey(), new Uint8Array(32), 'a@example.com'),
    })
    return (await answer.json()) as { access_token: string; refresh_token: string }
  }
  const guess = (email: string, headers = {}) =>
    post(
      '/api/oauth/token',
      { grant_type: 'password', client_id: DESKTOP_CLIENT, username: email, password: 'x' },
      headers,
    )

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'kettu-accounts-'))
    accounts = new Accounts({ file: ':memory:', signUp: 'first' })
    seen = []
    relay = createServer((request, response) => {
      seen.push({ url: request.url!, headers: request.headers })
      response.end('{}')
    })
    server = accountServer({
      accounts,
      signer: await RelaySigner.load(folder),
      relay: new URL(`http://127.0.0.1:${await listen(relay)}`),
      web: {
        serve: (_request: unknown, response: { end(): void }) => response.end(),
      } as never as WebClient,
      trustProxy: false,
      log: () => {},
    })
    base = `http://127.0.0.1:${await listen(server)}`
  })
  afterEach(async () => {
    for (const one of [server, relay]) {
      one.closeAllConnections()
      await new Promise((resolve) => one.close(resolve))
    }
    accounts.close()
    await rm(folder, { recursive: true, force: true })
  })

  it('answers nothing of an account without its access token', async () => {
    const tokens = await register()
    for (const route of ['/api/v1/me', '/api/v1/me/key', '/api/v1/me/clients', '/api/v1/sync/x']) {
      expect((await fetch(base + route)).status).toBe(401)
      const refresh = { authorization: `Bearer ${tokens.refresh_token}` }
      expect((await fetch(base + route, { headers: refresh })).status).toBe(401)
    }
    expect(seen).toEqual([])
    const headers = { authorization: `Bearer ${tokens.access_token}` }
    expect((await fetch(`${base}/api/v1/me`, { headers })).status).toBe(200)
  })

  it("gives the relay a token of its own and never the account's", async () => {
    const { access_token } = await register()
    await fetch(`${base}/api/v1/sync/items`, {
      headers: { authorization: `Bearer ${access_token}` },
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('/v1/sync/items')
    expect(seen[0]!.headers.authorization).toMatch(/^Bearer kr1\./)
  })

  it('stops the guesses at an account, whatever address they claim to be from', async () => {
    await register()
    for (let i = 0; i < 10; i++) {
      const answer = await guess('a@example.com', { 'x-forwarded-for': `10.0.0.${i}` })
      expect(answer.status).toBe(400)
    }
    const stopped = await guess('A@example.com', { 'x-forwarded-for': '10.0.0.99' })
    expect(stopped.status).toBe(429)
  })

  it('takes a password from a form alone, so no page can send one as plain text', async () => {
    const answer = await fetch(`${base}/api/oauth/token`, {
      method: 'POST',
      body: 'grant_type=password',
    })
    expect(answer.status).toBe(415)
  })

  describe('with the relay for guests inside it', () => {
    let hub: RelayHub
    beforeEach(async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      const signer = await RelaySigner.load(folder)
      hub = new RelayHub({
        verify: (token) => signer.caller(token, Date.now()) ?? accounts.caller(token),
        alive: (familyId) => accounts.alive(familyId),
        features: ['webhooks'],
      })
      const { port } = relay.address() as AddressInfo
      server = accountServer({
        accounts,
        signer,
        relay: { hub, sync: new URL(`http://127.0.0.1:${port}`) },
        web: {} as never as WebClient,
        trustProxy: false,
        log: () => {},
      })
      base = `http://127.0.0.1:${await listen(server)}`
    })
    afterEach(() => hub.close())

    it('leaves the relay program the items and the webhooks alone', async () => {
      const { access_token } = await register()
      const headers = { authorization: `Bearer ${access_token}` }
      const info = (await (await fetch(`${base}/v1`)).json()) as { features: string[] }
      expect(info.features).toEqual(expect.arrayContaining(['guests', 'webhooks', 'sync']))
      expect((await fetch(`${base}/v1/hosts`)).status).toBe(401)
      expect((await fetch(`${base}/v1/hosts`, { headers })).status).toBe(200)
      expect(seen).toEqual([])

      expect((await fetch(`${base}/api/v1/sync/items`)).status).toBe(401)
      expect(seen).toEqual([])
      await fetch(`${base}/api/v1/sync/items`, { headers })
      await fetch(`${base}/v1/sync/items`, { headers: { authorization: 'Bearer kr1.a.b' } })
      await fetch(`${base}/hooks/entry`, { method: 'POST', body: '{}' })
      new WebSocket(`${base.replace('http', 'ws')}/v1/host?hostId=a`).onerror = () => {}
      await expect
        .poll(() => seen.map(({ url }) => url))
        .toEqual(['/v1/sync/items', '/v1/sync/items', '/hooks/entry', '/v1/host?hostId=a'])
      expect(seen[0]!.headers.authorization).toMatch(/^Bearer kr1\./)
    })
  })

  describe('with the computer it runs on', () => {
    const DEVICE = randomUUID()
    let joined: unknown[]
    beforeEach(async () => {
      joined = []
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      server = accountServer({
        accounts,
        signer: await RelaySigner.load(folder),
        relay: new URL('http://127.0.0.1:1'),
        computer: {
          key: 'its-key',
          deviceId: DEVICE,
          join: (_caller, sealed) => Promise.resolve(void joined.push(sealed)),
        },
        web: {} as never as WebClient,
        trustProxy: false,
        log: () => {},
      })
      base = `http://127.0.0.1:${await listen(server)}`
    })

    it('hands keys to it only for a signed-in client', async () => {
      const { access_token } = await register()
      const hand = (headers: Record<string, string>): Promise<Response> =>
        fetch(`${base}/api/v1/computer`, { method: 'POST', body: '{"keys":"sealed"}', headers })
      expect((await hand({})).status).toBe(401)
      expect(joined).toEqual([])
      expect((await hand({ authorization: `Bearer ${access_token}` })).status).toBe(200)
      expect(joined).toEqual(['sealed'])
    })

    it("makes no account for another site's page", async () => {
      const fields = { client_id: DESKTOP_CLIENT, email: 'a@example.com', password: KEY }
      const refused = await post('/api/v1/accounts', fields, { origin: 'http://evil.example' })
      expect(refused.status).toBe(403)
      expect(accounts.signUp()).toBe('open')
      // Its own page gets as far as the fields, which are not all here.
      expect((await post('/api/v1/accounts', fields, { origin: base })).status).toBe(400)
    })

    it('stays signed in when the password changes, as no other client does', async () => {
      const { access_token } = await register()
      const caller = accounts.caller(access_token)!
      const here = accounts.delegate(caller, { device_id: DEVICE })
      const other = accounts.delegate(caller, { device_id: randomUUID() })
      const changed = await post(
        '/api/v1/me/password',
        {
          password: KEY,
          new_password: 'n'.repeat(43),
          account_key: await sealAccountKey(newAccountKey(), new Uint8Array(32), 'a@example.com'),
        },
        { authorization: `Bearer ${access_token}` },
      )
      expect(changed.status).toBe(200)
      expect(accounts.alive(here.familyId)).toBe(true)
      expect(accounts.alive(other.familyId)).toBe(false)
    })
  })
})
