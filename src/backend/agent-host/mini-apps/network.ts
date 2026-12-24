// `network`: web requests of an app's pages, made by the host after the user allowed them, with the
// plugins' transports: https alone, and never to this computer or a private network, which is
// checked on the address connected to, so a name that changes its answer gains nothing.

import dns from 'node:dns/promises'
import { CapabilityError, type CapabilityHandler } from '../artifacts/runtime/dispatcher'
import {
  FETCH_MAX_TIMEOUT_MS,
  FETCH_MIN_TIMEOUT_MS,
  FETCH_REQUEST_BYTES,
  FETCH_TIMEOUT_MS,
  FETCH_URL_CHARS,
  isPublicAddress,
  isPublicHost,
  type BinaryHttpTransport,
  type HttpTransport,
} from '../plugin-runtime/network'
import { PRODUCT_NAME } from '@shared/product'

export const MAX_REDIRECTS = 5
export const RESPONSE_BYTES = 4 * 1024 * 1024
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']
const MAX_HEADERS = 50
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/
const FORBIDDEN = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'expect',
  'accept-encoding',
  'proxy-authorization',
  'proxy-connection',
])
/** What still goes along when a redirect leads to another site; the rest may hold a secret. */
const CROSSING = new Set(['accept', 'accept-language', 'content-type', 'user-agent'])

export interface AppNetworkDeps {
  /** For GET, whose answer may be large or binary. */
  binary: BinaryHttpTransport
  /** For the other methods. */
  text: HttpTransport
  /** The addresses a name has here; by default the system's. */
  resolve?(hostname: string): Promise<string[]>
}

const fields = (args: unknown): Record<string, unknown> =>
  typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}

const invalid = (message: string): CapabilityError => new CapabilityError('invalid', message)

function target(value: unknown, base?: URL): URL {
  if (typeof value !== 'string' || value.length > FETCH_URL_CHARS) {
    throw invalid(`The address must be a text of at most ${FETCH_URL_CHARS} characters.`)
  }
  const url = URL.parse(value, base?.toString())
  if (!url) throw invalid('The address is not a URL.')
  if (url.protocol !== 'https:') throw invalid('Only https addresses can be reached.')
  if (url.port !== '') throw invalid('Only the default https port can be reached.')
  if (url.username !== '' || url.password !== '') {
    throw invalid('An address with a user name or password cannot be reached.')
  }
  if (!isPublicHost(url.hostname)) {
    throw new CapabilityError(
      'not_allowed',
      `${url.hostname} is on this computer or a private network.`,
    )
  }
  return url
}

function headersOf(value: unknown): Record<string, string> {
  const out: Record<string, string> = { 'user-agent': 'Kettu', 'accept-encoding': 'identity' }
  if (value === undefined || value === null) return out
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid('headers must be an object.')
  const entries = Object.entries(value)
  if (entries.length > MAX_HEADERS) throw invalid(`At most ${MAX_HEADERS} headers can be sent.`)
  for (const [name, text] of entries) {
    const key = name.toLowerCase()
    if (
      !HEADER_NAME.test(name) ||
      typeof text !== 'string' ||
      text.length > 8_192 ||
      !HEADER_VALUE.test(text)
    ) {
      throw invalid(`The header ${name.slice(0, 100)} is not a name and a text.`)
    }
    if (FORBIDDEN.has(key)) throw invalid(`The header ${name} is set by ${PRODUCT_NAME}.`)
    out[key] = text
  }
  return out
}

export function appNetworkCapability(deps: AppNetworkDeps): CapabilityHandler {
  const resolve =
    deps.resolve ??
    (async (hostname: string) =>
      (await dns.lookup(hostname, { all: true })).map(({ address }) => address))
  return {
    name: 'network',
    consent: true,
    ops: ['fetch'],
    async call(ctx, op, args) {
      if (op !== 'fetch') throw new CapabilityError('unsupported', `network has no ${op}.`)
      const o = fields(args)
      let url = target(o.url)
      let method = typeof o.method === 'string' ? o.method.toUpperCase() : 'GET'
      if ((o.method !== undefined && typeof o.method !== 'string') || !METHODS.includes(method)) {
        throw invalid(`method must be one of ${METHODS.join(', ')}.`)
      }
      let body: string | null = null
      if (o.body !== undefined && o.body !== null) {
        if (typeof o.body !== 'string') throw invalid('body must be text.')
        if (method === 'GET' || method === 'HEAD') throw invalid(`${method} takes no body.`)
        if (Buffer.byteLength(o.body) > FETCH_REQUEST_BYTES) {
          throw new CapabilityError('too_large', 'body may be at most 256 KiB.')
        }
        body = o.body
      }
      if (o.as !== undefined && o.as !== 'text' && o.as !== 'base64') {
        throw invalid('as must be text or base64.')
      }
      if (o.as === 'base64' && method !== 'GET') throw invalid('Only GET can answer bytes.')
      const wait = o.timeoutMs ?? FETCH_TIMEOUT_MS
      if (
        typeof wait !== 'number' ||
        !(wait >= FETCH_MIN_TIMEOUT_MS && wait <= FETCH_MAX_TIMEOUT_MS)
      ) {
        throw invalid(`timeoutMs must be from ${FETCH_MIN_TIMEOUT_MS} to ${FETCH_MAX_TIMEOUT_MS}.`)
      }
      let headers = headersOf(o.headers)
      // One limit for the whole chain, so redirects cannot stretch it.
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.round(wait))])
      for (let hops = 0; ; hops++) {
        await refusePrivateName(url.hostname, resolve)
        const response = await send(deps, { url, method, headers, body, signal })
        const location = response.headers.location
        if (![301, 302, 303, 307, 308].includes(response.status) || location === undefined) {
          const about = {
            status: response.status,
            ok: response.status >= 200 && response.status < 300,
            url: url.toString(),
            headers: response.headers,
          }
          return o.as === 'base64'
            ? { ...about, base64: response.body.toString('base64') }
            : { ...about, text: response.body.toString('utf8') }
        }
        if (hops >= MAX_REDIRECTS) {
          throw new CapabilityError('failed', `More than ${MAX_REDIRECTS} redirects.`)
        }
        const next = target(location, url)
        if (
          (response.status === 303 && method !== 'HEAD') ||
          (method === 'POST' && (response.status === 301 || response.status === 302))
        ) {
          method = 'GET'
          body = null
          delete headers['content-type']
        }
        if (next.origin !== url.origin) {
          headers = Object.fromEntries(
            Object.entries(headers).filter(
              ([name]) => CROSSING.has(name) || name === 'accept-encoding',
            ),
          )
        }
        url = next
      }
    },
  }
}

/**
 * Over a proxy the proxy finds the address, so the check on the connection does not see it: a name
 * that has only private addresses here is refused before. One that has none here still goes, as
 * where only the proxy can tell.
 */
async function refusePrivateName(
  hostname: string,
  resolve: (hostname: string) => Promise<string[]>,
): Promise<void> {
  const addresses = await resolve(hostname).catch(() => [])
  if (addresses.length > 0 && !addresses.some(isPublicAddress)) {
    throw new CapabilityError(
      'not_allowed',
      `${hostname} is on this computer or a private network.`,
    )
  }
}

interface Sent {
  url: URL
  method: string
  headers: Record<string, string>
  body: string | null
  signal: AbortSignal
}

async function send(
  deps: AppNetworkDeps,
  request: Sent,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  try {
    if (request.method === 'GET') {
      const { url, headers, signal } = request
      return await deps.binary({ url, headers, signal, maxBytes: RESPONSE_BYTES })
    }
    const response = await deps.text(request)
    return { ...response, body: Buffer.from(response.body, 'utf8') }
  } catch (error) {
    if (request.signal.aborted && !(error as Error)?.message) {
      throw new CapabilityError('failed', 'The request was cancelled.')
    }
    throw new CapabilityError('failed', (error as Error).message)
  }
}
