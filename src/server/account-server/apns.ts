// Apple's push service as a provider speaks to it: one HTTP/2 connection per environment, kept open
// between pushes, and the token signed with the developer's key that every request brings.
// https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns

import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connect, constants, type ClientHttp2Session } from 'node:http2'
import type { ApnsEnvironment } from '@shared/remote/push'

const ORIGINS: Record<ApnsEnvironment, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
}
const REQUEST_TIMEOUT_MS = 10_000
/** Apple takes a token for an hour, and a new one at most every 20 minutes. */
const TOKEN_TTL_MS = 40 * 60_000
const TOKEN_MIN_AGE_MS = 20 * 60_000
/** How often an open connection is checked, and how long one is kept with nothing to send. */
const PING_MS = 5 * 60_000
const IDLE_MS = 60 * 60_000
const MAX_ANSWER = 4096

const APPLE_ID = /^[A-Z0-9]{10}$/
const BUNDLE_ID = /^[A-Za-z0-9.-]{1,155}$/

export interface ApnsKey {
  key: KeyObject
  keyId: string
  teamId: string
  /** The app's bundle id, which the key's team owns. */
  topic: string
}

export interface ApnsRequest {
  token: string
  environment: ApnsEnvironment
  headers: Record<string, string>
  payload: string
}

/** Apple's answer: 200, or the status and the reason it gives. */
export interface ApnsAnswer {
  status: number
  reason: string | null
}

/** Reads the `.p8` key of the developer account; throws, naming what is wrong, for anything else. */
export async function readApnsKey(
  file: string,
  { keyId, teamId, topic }: Omit<ApnsKey, 'key'>,
): Promise<ApnsKey> {
  if (!APPLE_ID.test(keyId)) throw new Error('the key id is 10 capital letters and digits')
  if (!APPLE_ID.test(teamId)) throw new Error('the team id is 10 capital letters and digits')
  if (!BUNDLE_ID.test(topic)) throw new Error("the topic is the app's bundle id")
  const text = await readFile(file, 'utf8')
  let key: KeyObject
  try {
    key = createPrivateKey(text)
  } catch {
    // The reason may quote the file.
    throw new Error('the key file holds no private key')
  }
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('the key file holds no APNs key')
  }
  return { key, keyId, teamId, topic }
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

export class Apns {
  private readonly sessions = new Map<
    ApnsEnvironment,
    { session: ClientHttp2Session; used: number }
  >()
  private provider: { token: string; at: number } | null = null
  private readonly timer: NodeJS.Timeout
  private readonly now: () => number

  constructor(
    private readonly key: ApnsKey,
    private readonly options: {
      now?: () => number
      /** Where each environment is reached, for a run without Apple. */
      origins?: Record<ApnsEnvironment, string>
    } = {},
  ) {
    this.now = options.now ?? Date.now
    this.timer = setInterval(() => this.tend(), PING_MS)
    this.timer.unref()
  }

  get topic(): string {
    return this.key.topic
  }

  /** Posts one push; rejects when Apple cannot be reached or does not answer in time. */
  async send(request: ApnsRequest): Promise<ApnsAnswer> {
    const answer = await this.post(request)
    if (answer.reason === 'ExpiredProviderToken') this.renew()
    return answer
  }

  private post({ token, environment, headers, payload }: ApnsRequest): Promise<ApnsAnswer> {
    const session = this.session(environment)
    return new Promise((resolve, reject) => {
      const stream = session.request({
        ...headers,
        [constants.HTTP2_HEADER_METHOD]: 'POST',
        [constants.HTTP2_HEADER_PATH]: `/3/device/${token}`,
        authorization: `bearer ${this.providerToken()}`,
      })
      const timer = setTimeout(() => {
        // A connection the network dropped answers nothing at all, so the next push gets a new one.
        session.destroy()
        reject(new Error('Apple did not answer in time'))
      }, REQUEST_TIMEOUT_MS)
      let status = 0
      let text = ''
      stream.setEncoding('utf8')
      stream.on('response', (answer) => (status = Number(answer[constants.HTTP2_HEADER_STATUS])))
      stream.on('data', (chunk: string) => {
        if (text.length < MAX_ANSWER) text += chunk
      })
      stream.on('error', reject)
      stream.on('close', () => {
        clearTimeout(timer)
        if (status) resolve({ status, reason: status === 200 ? null : reasonOf(text) })
        else reject(new Error('Apple closed the connection'))
      })
      stream.end(payload)
    })
  }

  close(): void {
    clearInterval(this.timer)
    for (const { session } of this.sessions.values()) session.destroy()
    this.sessions.clear()
  }

  private session(environment: ApnsEnvironment): ClientHttp2Session {
    const open = this.sessions.get(environment)
    if (open && !open.session.closed && !open.session.destroyed) {
      open.used = this.now()
      return open.session
    }
    const session = connect((this.options.origins ?? ORIGINS)[environment])
    const drop = (): void => {
      if (this.sessions.get(environment)?.session === session) this.sessions.delete(environment)
    }
    // Each request on it fails by itself; without a listener the error would end the process.
    session.on('error', drop)
    session.on('goaway', drop)
    session.on('close', drop)
    this.sessions.set(environment, { session, used: this.now() })
    return session
  }

  private tend(): void {
    for (const { session, used } of this.sessions.values()) {
      if (this.now() - used > IDLE_MS) session.close()
      else if (!session.destroyed) session.ping((error) => error && session.destroy())
    }
  }

  private providerToken(): string {
    if (this.provider && this.now() - this.provider.at < TOKEN_TTL_MS) return this.provider.token
    const { key, keyId, teamId } = this.key
    const at = this.now()
    const claims = { iss: teamId, iat: Math.floor(at / 1000) }
    const text = `${encode({ alg: 'ES256', kid: keyId })}.${encode(claims)}`
    const signature = sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' })
    this.provider = { token: `${text}.${signature.toString('base64url')}`, at }
    return this.provider.token
  }

  private renew(): void {
    if (this.provider && this.now() - this.provider.at > TOKEN_MIN_AGE_MS) this.provider = null
  }
}

function reasonOf(text: string): string | null {
  try {
    const { reason } = JSON.parse(text) as { reason?: unknown }
    return typeof reason === 'string' ? reason.slice(0, 80) : null
  } catch {
    return null
  }
}
