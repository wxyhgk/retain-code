// What a self-hosted account service does for the relay beside it: signs the short-lived tokens
// the relay checks on its own, and passes the relay's requests on, so both share one address.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import type { Caller } from './accounts'

/** How long a relay token is good for, well under the day the relay takes at most. */
export const RELAY_TOKEN_TTL_MS = 60 * 60_000
const TOKEN_CONTEXT = 'kettu-relay-token/1\n'
/** The file the relay reads the public key from, as `KETTU_RELAY_TOKEN_KEYS_FILE`. */
export const RELAY_KEYS_FILE = 'relay-keys.json'
const PRIVATE_KEY_FILE = 'relay-signing-key.pem'
const PROXY_TIMEOUT_MS = 60_000

/** Headers that concern one connection, which a proxy never passes on. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

export class RelaySigner {
  private constructor(
    private readonly key: KeyObject,
    private readonly keyId: string,
    readonly publicKeys: Record<string, string>,
  ) {}

  /**
   * The key kept in the data folder, made at the first start. Its public half, which the relay
   * reads, goes beside it or into a file of its own.
   */
  static async load(
    folder: string,
    keysFile = path.join(folder, RELAY_KEYS_FILE),
  ): Promise<RelaySigner> {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const file = path.join(folder, PRIVATE_KEY_FILE)
    const kept = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    let key: KeyObject
    if (kept) {
      key = createPrivateKey(kept)
    } else {
      key = generateKeyPairSync('ed25519').privateKey
      await writeFile(file, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    }
    const signer = RelaySigner.of(key)
    // The relay may run as another user, and the public key is no secret.
    const next = `${keysFile}.new`
    await writeFile(next, `${JSON.stringify(signer.publicKeys)}\n`, { mode: 0o644 })
    await rename(next, keysFile)
    return signer
  }

  static of(key: KeyObject): RelaySigner {
    const jwk = createPublicKey(key).export({ format: 'jwk' })
    const keyId = createHash('sha256').update(jwk.x!).digest('base64url').slice(0, 8)
    return new RelaySigner(key, keyId, { [keyId]: jwk.x! })
  }

  /** A relay token, `kr1.<payload>.<signature>`, for one of the account's sign-ins. */
  token(caller: Caller, now: number): { token: string; expiresAt: number } {
    const expiresAt = now + RELAY_TOKEN_TTL_MS
    const payload = Buffer.from(
      JSON.stringify({
        k: this.keyId,
        a: caller.accountId,
        f: caller.familyId,
        i: now,
        e: expiresAt,
      }),
    ).toString('base64url')
    const signature = sign(null, Buffer.from(`${TOKEN_CONTEXT}${payload}`), this.key)
    return { token: `kr1.${payload}.${signature.toString('base64url')}`, expiresAt }
  }

  /** The sign-in a relay token of this key is for; null for a token that is not valid now. */
  caller(
    token: string | undefined,
    now: number,
  ): { accountId: string; familyId: string; expiresAt: number } | null {
    const [, payload, signature] = /^kr1\.([\w-]{1,1024})\.([\w-]{86})$/.exec(token ?? '') ?? []
    if (!payload || !signature) return null
    const text = Buffer.from(`${TOKEN_CONTEXT}${payload}`)
    if (!verify(null, text, createPublicKey(this.key), Buffer.from(signature, 'base64url'))) {
      return null
    }
    const { a, f, e } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      a: string
      f: string
      e: number
    }
    return e > now ? { accountId: a, familyId: f, expiresAt: e } : null
  }
}

function passedOn(
  message: IncomingMessage,
  changed: Record<string, string>,
  address: string,
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(message.headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value
  }
  // The relay takes these from its proxies alone, and what a client wrote there is no proxy's word.
  headers['x-forwarded-for'] = address
  return { ...headers, ...changed }
}

/** Passes one request on to the relay and its answer back. */
export function proxyToRelay(
  relay: URL,
  target: string,
  incoming: IncomingMessage,
  response: ServerResponse,
  address: string,
  changed: Record<string, string> = {},
): void {
  const passed = request(
    new URL(target, relay),
    {
      method: incoming.method,
      headers: passedOn(incoming, changed, address),
      timeout: PROXY_TIMEOUT_MS,
    },
    (answer) => {
      const headers = Object.fromEntries(
        Object.entries(answer.headers).filter(([name]) => !HOP_BY_HOP.has(name)),
      )
      response.writeHead(answer.statusCode ?? 502, headers)
      answer.pipe(response)
      answer.on('error', () => response.destroy())
    },
  )
  passed.on('timeout', () => passed.destroy(new Error('timeout')))
  passed.on('error', () => {
    if (response.headersSent) return void response.destroy()
    response.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    response.end(JSON.stringify({ error: 'relay_unavailable' }))
  })
  response.on('close', () => passed.destroy())
  incoming.pipe(passed)
}

/** Passes a WebSocket on to the relay, byte for byte once it is open. */
export function tunnelToRelay(
  relay: URL,
  incoming: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  address: string,
): void {
  const passed = request(new URL(incoming.url ?? '/', relay), {
    method: 'GET',
    headers: passedOn(incoming, { connection: 'Upgrade', upgrade: 'websocket' }, address),
  })
  const fail = (): void => {
    passed.destroy()
    socket.destroy()
  }
  socket.on('error', fail)
  socket.on('close', () => passed.destroy())
  passed.on('error', fail)
  passed.on('response', (answer) => {
    // A refusal, such as a full relay's, goes back as it is.
    socket.write(
      `HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\nConnection: close\r\n\r\n`,
    )
    answer.resume()
    socket.end()
  })
  passed.on('upgrade', (answer, upstream, first) => {
    const lines = [`HTTP/1.1 101 Switching Protocols`]
    for (let i = 0; i < answer.rawHeaders.length; i += 2) {
      lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`)
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (first.length > 0) socket.write(first)
    if (head.length > 0) upstream.write(head)
    const end = (): void => {
      upstream.destroy()
      socket.destroy()
    }
    upstream.on('error', end)
    upstream.on('close', end)
    socket.on('close', end)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  passed.end()
}
