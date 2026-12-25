// The push gateway of an app signed by its own developer: takes what the hosts of
// `@shared/remote/push` post and hands it to Apple with that developer's key. It sees the APNs
// token, the size and the time of a push, never its content, which is sealed to the device.
//
// A device gets a pass with its access token and gives it to each of its hosts. The pass is good
// while the device's sign-in lasts and for nothing but this.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import path from 'node:path'
import {
  HOST_KEY_HEADER,
  MAX_ALERT_TTL_S,
  MAX_CLOCK_SKEW_MS,
  MAX_PUSH_BODY,
  parsePushRequest,
  pushRequestText,
  SIGNATURE_HEADER,
  type GatewayPush,
  type PushGateway as GatewayAddress,
  type PushRefusal,
} from '@shared/remote/push'
import { decodeRelayBytes, relayHostId, verifyRelaySignature } from '@shared/remote/relay'
import { Refused, type Accounts, type Caller } from './accounts'
import type { Apns, ApnsAnswer } from './apns'
import { bearer, readBytes } from './http'
import { AttemptLimit } from './limits'

const PASS_KEY_FILE = 'push-pass-key'
const PASS = /^kpp_([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/
/** Apple's most for a push. */
const MAX_PAYLOAD = 4096
/** The most pushes of one sign-in's pass in ten minutes, well over what its hosts merge theirs to. */
const MAX_PUSHES = 1200
const PUSH_WINDOW_MS = 10 * 60_000
/** How long Apple keeps a push that ends an activity for a phone it cannot reach. */
const END_TTL_S = 4 * 60 * 60

/** The app's own names: its Live Activity's type and the texts it shows until a push is opened. */
const ACTIVITY_TYPE = 'WaitingRequestsAttributes'
const ALERT = { 'title-loc-key': 'push.fallback.title', 'loc-key': 'push.fallback.body' }
const ACTIVITY_ALERT = {
  title: { 'loc-key': 'push.activity.title' },
  body: { 'loc-key': 'push.activity.body' },
}

/** Apple takes nothing more at this token. */
const GONE = new Set(['Unregistered', 'ExpiredToken', 'BadDeviceToken', 'DeviceTokenNotForTopic'])

/** The key passes are made with, kept in the data folder and made at the first start. */
export async function loadPassKey(folder: string): Promise<Buffer> {
  const file = path.join(folder, PASS_KEY_FILE)
  const kept = await readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (kept) {
    if (kept.length !== 32) throw new Error(`${file} is no key`)
    return kept
  }
  const key = randomBytes(32)
  await writeFile(file, key, { mode: 0o600 })
  return key
}

export interface PushGatewayOptions {
  /** The origin hosts reach this gateway at, which each request is signed for. */
  url: string
  passKey: Uint8Array
  accounts: Pick<Accounts, 'alive'>
  apns: Pick<Apns, 'send' | 'topic' | 'close'>
  log(level: 'info' | 'warn', message: string): void
  now?: () => number
}

export class PushGateway {
  private readonly now: () => number
  private readonly limit: AttemptLimit

  constructor(private readonly options: PushGatewayOptions) {
    this.now = options.now ?? Date.now
    this.limit = new AttemptLimit(MAX_PUSHES, PUSH_WINDOW_MS, this.now)
  }

  /** Where the caller's hosts send its notifications, and the pass that lets them. */
  gatewayFor({ familyId }: Pick<Caller, 'familyId'>): GatewayAddress {
    return { url: this.options.url, pass: `kpp_${familyId}.${this.mac(familyId)}` }
  }

  /** Takes a host's push; throws a refusal in the words the hosts know. */
  async push(request: IncomingMessage): Promise<Record<string, never>> {
    const body = (await readBody(request)).toString('utf8')
    const familyId = this.passOf(bearer(request))
    if (!familyId) refuse(403, 'signed_out')
    const wait = this.limit.wait(familyId)
    if (wait > 0) refuse(429, 'too_many')
    this.limit.add(familyId)
    const parsed = parsePushRequest(body)
    if (!parsed) refuse(400, 'malformed')
    if (Math.abs(this.now() - parsed.time) > MAX_CLOCK_SKEW_MS) refuse(401, 'unauthorized')
    if (!(await this.signed(request, body))) refuse(401, 'unauthorized')

    const { headers, aps, sealed } = this.message(parsed.push)
    const payload = JSON.stringify({ aps, ...(sealed ? { sealed } : {}) })
    if (Buffer.byteLength(payload) > MAX_PAYLOAD) refuse(413, 'too_big')
    const { token, environment } = parsed
    const answer = await this.options.apns
      .send({ token, environment, headers, payload })
      .catch((error: Error): ApnsAnswer => ({ status: 0, reason: error.message }))
    if (answer.status === 200) return {}
    if (answer.status === 410 || GONE.has(answer.reason ?? '')) refuse(410, 'unregistered')
    this.options.log(
      'warn',
      `Apple took no ${parsed.push.type} push for ${environment}: ${answer.reason ?? answer.status}`,
    )
    if (answer.reason === 'TooManyRequests') refuse(429, 'too_many')
    refuse(502, 'apns')
  }

  /** Closes the connections to Apple. */
  close(): void {
    this.options.apns.close()
  }

  private mac(familyId: string): string {
    return createHmac('sha256', this.options.passKey)
      .update(`kettu-push-pass/1\n${familyId}`)
      .digest('base64url')
  }

  /** The sign-in a pass was given to, or null once it ended. */
  private passOf(pass: string | undefined): string | null {
    const [, familyId, mac] = PASS.exec(pass ?? '') ?? []
    if (!familyId || !mac) return null
    if (!timingSafeEqual(Buffer.from(mac), Buffer.from(this.mac(familyId)))) return null
    return this.options.accounts.alive(familyId) ? familyId : null
  }

  /** Whether the host whose key the request names signed this body for this gateway. */
  private async signed(request: IncomingMessage, body: string): Promise<boolean> {
    const bytes = (name: string): Uint8Array | null => {
      const value = request.headers[name.toLowerCase()]
      return typeof value === 'string' ? decodeRelayBytes(value) : null
    }
    const key = bytes(HOST_KEY_HEADER)
    const signature = bytes(SIGNATURE_HEADER)
    if (key?.length !== 32 || !signature) return false
    const text = pushRequestText(this.options.url, await relayHostId(key), body)
    return verifyRelaySignature(key, signature, text)
  }

  private message(push: GatewayPush): {
    headers: Record<string, string>
    aps: Record<string, unknown>
    sealed?: string
  } {
    const now = Math.floor(this.now() / 1000)
    const headers = (type: string, priority: 5 | 10, ttl: number, topic = '') => ({
      'apns-push-type': type,
      'apns-topic': `${this.options.apns.topic}${topic}`,
      'apns-priority': String(priority),
      'apns-expiration': String(now + ttl),
    })
    switch (push.type) {
      case 'alert':
        return {
          headers: {
            ...headers('alert', 10, push.ttl ?? MAX_ALERT_TTL_S),
            'apns-collapse-id': push.collapse,
          },
          // The app's extension opens the envelope and puts its text in place of this one.
          aps: { alert: ALERT, sound: 'default', 'mutable-content': 1 },
          sealed: push.sealed,
        }
      case 'background':
        return {
          headers: headers('background', 5, MAX_ALERT_TTL_S),
          aps: { 'content-available': 1 },
          sealed: push.sealed,
        }
      case 'liveactivity': {
        const ttl = push.event === 'end' ? END_TTL_S : (push.staleAfter ?? END_TTL_S)
        const stale =
          push.event !== 'end' && push.staleAfter !== undefined
            ? { 'stale-date': now + push.staleAfter }
            : {}
        return {
          headers: headers('liveactivity', 10, ttl, '.push-type.liveactivity'),
          aps: {
            timestamp: now,
            event: push.event,
            'content-state': { sealed: push.sealed },
            ...stale,
            ...(push.event === 'start'
              ? {
                  'attributes-type': ACTIVITY_TYPE,
                  attributes: { sealed: push.attributes },
                  alert: ACTIVITY_ALERT,
                  // From iOS 18 on, the activity gets a token for its updates only when asked.
                  'input-push-token': 1,
                }
              : {}),
            ...(push.event === 'end' ? { 'dismissal-date': now } : {}),
          },
        }
      }
    }
  }
}

function refuse(status: number, reason: PushRefusal): never {
  throw new Refused(status, reason, 'The push was not taken')
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  try {
    return await readBytes(request, MAX_PUSH_BODY)
  } catch (error) {
    if (error instanceof Refused) refuse(413, 'too_big')
    throw error
  }
}
