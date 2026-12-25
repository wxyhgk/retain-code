import { generateKeyPairSync, randomBytes, verify } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createServer as createHttp2Server, type Http2Server } from 'node:http2'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pushRequestHeaders, type GatewayPush } from '@shared/remote/push'
import { importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'
import { Apns, readApnsKey, type ApnsAnswer, type ApnsRequest } from './apns'
import { Refused } from './accounts'
import { sendJson } from './http'
import { PushGateway } from './push-gateway'

const URL = 'https://push.example.test'
const FAMILY = '0f0e0d0c-0000-4000-8000-000000000001'
const TOKEN = 'a1'.repeat(32)
const ALERT: GatewayPush = { type: 'alert', sealed: 'c2VhbGVk', collapse: 'tag', ttl: 600 }

describe('the push gateway', () => {
  let now: number
  let alive: boolean
  let answer: ApnsAnswer
  let sent: ApnsRequest[]
  let logs: string[]
  let gateway: PushGateway
  let server: Server
  let base: string

  beforeEach(async () => {
    now = Date.now()
    alive = true
    answer = { status: 200, reason: null }
    sent = []
    logs = []
    gateway = new PushGateway({
      url: URL,
      passKey: randomBytes(32),
      accounts: { alive: () => alive },
      apns: {
        topic: 'com.example.app',
        close: () => {},
        send: async (request) => (sent.push(request), answer),
      },
      log: (_level, message) => logs.push(message),
      now: () => now,
    })
    server = createServer((request, response) => {
      gateway.push(request).then(
        (body) => sendJson(response, 200, body),
        (error: unknown) => {
          const { status, code } = error as Refused
          sendJson(response, status, { error: code })
        },
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(() => new Promise((resolve) => server.close(resolve)))

  const post = async (
    push: GatewayPush = ALERT,
    {
      pass = gateway.gatewayFor({ familyId: FAMILY }).pass,
      origin = URL,
      time = now,
      body = '',
    } = {},
  ) => {
    const key = await importRelayKey(await newRelaySeed())
    const text = JSON.stringify({ time, token: TOKEN, environment: 'production', push })
    const id = await relayHostId(key.publicKey)
    const headers = await pushRequestHeaders(key, origin, id, text, pass)
    const response = await fetch(base, { method: 'POST', headers, body: body || text })
    return { status: response.status, error: ((await response.json()) as { error?: string }).error }
  }

  it('hands an alert to Apple for the app of the key', async () => {
    expect(await post()).toEqual({ status: 200, error: undefined })
    expect(sent).toHaveLength(1)
    const { headers, payload, token, environment } = sent[0]!
    expect({ token, environment }).toEqual({ token: TOKEN, environment: 'production' })
    expect(headers).toEqual({
      'apns-push-type': 'alert',
      'apns-topic': 'com.example.app',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(now / 1000) + 600),
      'apns-collapse-id': 'tag',
    })
    const content = JSON.parse(payload) as { sealed: string; aps: Record<string, unknown> }
    expect(content.sealed).toBe('c2VhbGVk')
    expect(content.aps['mutable-content']).toBe(1)
  })

  it('sends a silent push and each step of a Live Activity as Apple takes them', async () => {
    await post({ type: 'background', sealed: 'YQ' })
    await post({ type: 'liveactivity', event: 'start', sealed: 'Yg', attributes: 'Yw' })
    await post({ type: 'liveactivity', event: 'update', sealed: 'ZA', staleAfter: 90 })
    await post({ type: 'liveactivity', event: 'end', sealed: 'ZQ' })
    const at = Math.floor(now / 1000)
    const [silent, start, update, end] = sent.map(({ headers, payload }) => ({
      type: headers['apns-push-type'],
      topic: headers['apns-topic'],
      priority: headers['apns-priority'],
      ...(JSON.parse(payload) as { aps: Record<string, unknown> }),
    }))
    expect(silent).toMatchObject({ type: 'background', priority: '5', sealed: 'YQ' })
    expect(silent!.aps).toEqual({ 'content-available': 1 })
    expect(start).toMatchObject({
      type: 'liveactivity',
      topic: 'com.example.app.push-type.liveactivity',
      aps: {
        event: 'start',
        timestamp: at,
        'attributes-type': 'WaitingRequestsAttributes',
        attributes: { sealed: 'Yw' },
        'content-state': { sealed: 'Yg' },
      },
    })
    expect(update!.aps).toEqual({
      event: 'update',
      timestamp: at,
      'content-state': { sealed: 'ZA' },
      'stale-date': at + 90,
    })
    expect(end!.aps).toMatchObject({ event: 'end', 'dismissal-date': at })
  })

  it('takes nothing without a pass it gave to a sign-in that lasts', async () => {
    const { pass } = gateway.gatewayFor({ familyId: FAMILY })
    const other = pass.replace(FAMILY, FAMILY.replace('1', '2'))
    for (const wrong of [
      'kat_token',
      other,
      `${pass.slice(0, -1)}${pass.endsWith('A') ? 'B' : 'A'}`,
    ]) {
      expect(await post(ALERT, { pass: wrong })).toEqual({ status: 403, error: 'signed_out' })
    }
    alive = false
    expect(await post(ALERT, { pass })).toEqual({ status: 403, error: 'signed_out' })
    expect(sent).toEqual([])
  })

  it('takes only what a host signed just now for this gateway', async () => {
    const unauthorized = { status: 401, error: 'unauthorized' }
    expect(await post(ALERT, { origin: 'https://other.example' })).toEqual(unauthorized)
    expect(await post(ALERT, { time: now - 6 * 60_000 })).toEqual(unauthorized)
    const changed = JSON.stringify({
      time: now,
      token: 'b2'.repeat(32),
      environment: 'production',
      push: ALERT,
    })
    expect(await post(ALERT, { body: changed })).toEqual(unauthorized)
    expect(await post(ALERT, { body: '{}' })).toEqual({ status: 400, error: 'malformed' })
    expect(await post(ALERT, { body: 'x'.repeat(9000) })).toEqual({ status: 413, error: 'too_big' })
    expect(sent).toEqual([])
  })

  it('says when a token is gone, and when it is the key that Apple refuses', async () => {
    for (const reason of ['Unregistered', 'BadDeviceToken', 'DeviceTokenNotForTopic']) {
      answer = { status: reason === 'Unregistered' ? 410 : 400, reason }
      expect(await post()).toEqual({ status: 410, error: 'unregistered' })
    }
    expect(logs).toEqual([])
    answer = { status: 403, reason: 'InvalidProviderToken' }
    expect(await post()).toEqual({ status: 502, error: 'apns' })
    expect(logs.join()).toContain('InvalidProviderToken')
    expect(logs.join()).not.toContain(TOKEN)
  })
})

describe("Apple's push service", () => {
  let folder: string
  let apple: Http2Server
  let origin: string
  const seen: { path: string; authorization: string }[] = []
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const ids = { keyId: 'KEY1234567', teamId: 'TEAM123456', topic: 'com.example.app' }

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'kettu-apns-'))
    seen.length = 0
    apple = createHttp2Server((request, response) => {
      seen.push({ path: request.url, authorization: request.headers.authorization! })
      const gone = request.url.endsWith('ff')
      response.writeHead(gone ? 410 : 200)
      response.end(gone ? '{"reason":"Unregistered","timestamp":1}' : '')
    })
    await new Promise<void>((resolve) => apple.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(apple.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    await new Promise((resolve) => apple.close(resolve))
    await rm(folder, { recursive: true, force: true })
  })

  it("signs in with the developer's key and gives the reason of a refusal", async () => {
    const file = path.join(folder, 'key.p8')
    await writeFile(file, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const apns = new Apns(await readApnsKey(file, ids), {
      origins: { production: origin, sandbox: origin },
    })
    const push = (token: string) =>
      apns.send({ token, environment: 'sandbox', headers: {}, payload: '{}' })
    expect(await push('00')).toEqual({ status: 200, reason: null })
    expect(await push('ff')).toEqual({ status: 410, reason: 'Unregistered' })
    apns.close()
    expect(seen.map((one) => one.path)).toEqual(['/3/device/00', '/3/device/ff'])
    expect(seen[0]!.authorization).toBe(seen[1]!.authorization)
    const [header, claims, signature] = seen[0]!.authorization.replace('bearer ', '').split('.')
    const read = (part: string): unknown => JSON.parse(Buffer.from(part, 'base64url').toString())
    expect(read(header!)).toEqual({ alg: 'ES256', kid: ids.keyId })
    expect(read(claims!)).toMatchObject({ iss: ids.teamId })
    const key = { key: pair.publicKey, dsaEncoding: 'ieee-p1363' as const }
    const text = Buffer.from(`${header}.${claims}`)
    expect(verify('sha256', text, key, Buffer.from(signature!, 'base64url'))).toBe(true)
  })

  it('says what is wrong with a key, never what the file holds', async () => {
    const file = path.join(folder, 'key.p8')
    await writeFile(file, 'secret text')
    await expect(readApnsKey(file, ids)).rejects.toThrow(/^the key file holds no private key$/)
    await expect(readApnsKey(file, { ...ids, keyId: 'short' })).rejects.toThrow('key id')
  })
})
