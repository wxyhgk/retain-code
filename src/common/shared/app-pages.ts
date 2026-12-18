// How a client shows a mini app's page. Everything the page loads comes through requests of the
// host the app is on, over the client's own signed-in connection: no port is opened for it, so a
// page or device that is not signed in has nothing to ask. What arrives in pieces, as a long
// answer, a WebSocket or a stream of changes, the client pulls with `apps.next`. What the page asks
// of Kettu itself goes with `apps.runtime` instead. See mini-apps.

export const APP_PAGE_LIMITS = {
  /** Bytes of a request's body. */
  body: 8 * 1024 * 1024,
  /** Bytes of one part of an answer. */
  part: 1024 * 1024,
  /** Bytes one WebSocket message may have, either way. */
  message: 4 * 1024 * 1024,
  url: 8 * 1024,
  /** Names and values of a request's headers. */
  headers: 32 * 1024,
  /** Streams one connection may have open at once. */
  streams: 64,
} as const

/** How long `apps.next` waits for something to pass on before it answers with nothing. */
export const APP_NEXT_WAIT_MS = 20_000
/** A stream nobody pulled for this long ends. */
export const APP_STREAM_IDLE_MS = 60_000

/** Where a project app's backend answers on the app's own origin; the rest is its page's. */
export const APP_BACKEND_PATH = '/api/'
/**
 * Where a desktop frame of an app begins, with the page it is for as the query. Main answers it by
 * itself: it holds the window's calls until a new frame has a document, so nothing the window must
 * answer can be a frame's first.
 */
export const APP_START_PATH = '/.kettu-start'

/** What a client needs to know to show an app, once it runs. */
export interface AppOpened {
  /** The path of the page that opens, on the app's own origin. */
  entry: string
  /** Whether the app may load from the CDNs, as its `network` permission says. */
  network: boolean
  /** Why the app does not run, when it does not. */
  failed?: AppOpenFailure
}

export interface AppOpenFailure {
  /** `not_allowed`: the user has not allowed `run`. `no_build`: the app cannot show in the web client. */
  reason: 'not_found' | 'not_allowed' | 'no_build' | 'failed'
  message: string
}

/** The start of an answer, and the stream that brings the rest when there is more. */
export interface AppResponse {
  status: number
  headers: Record<string, string>
  bytes: ArrayBuffer
  stream: string | null
}

/**
 * What changed about an open app: its files, its dev server, or its build, whose last good copy
 * goes on being served after one that failed.
 */
export type AppChange =
  { kind: 'files' | 'running' | 'stopped' } | { kind: 'failed' | 'build-failed'; message: string }

/** What a stream brought since the last pull; all empty after a wait without news. */
export interface AppPart {
  bytes?: ArrayBuffer
  /** A WebSocket's messages: text, or binary as base64. */
  messages?: { text?: string; base64?: string }[]
  changes?: AppChange[]
  /** Nothing follows; `code` and `reason` are a WebSocket's. */
  done?: boolean
  failed?: boolean
  code?: number
  reason?: string
}

/**
 * `built` asks for a project app as its build rather than from its dev server, for the web client:
 * its frame has no address of its own that a dev server's modules could load from.
 */
export interface AppPageRequests {
  /** Starts what the app needs, waits for it, and says how to show it. */
  'apps.open': { params: { id: string; built: boolean }; result: AppOpened }
  /** One request of the page, whose `url` is a path with its query; `body` is base64. */
  'apps.fetch': {
    params: {
      id: string
      url: string
      method: string
      headers: Record<string, string>
      body?: string
      built: boolean
    }
    result: AppResponse
  }
  /** A WebSocket of the page. */
  'apps.connect': {
    params: { id: string; url: string; protocols: string[] }
    result: { stream: string; protocol: string }
  }
  /** Follows what changes about the app. */
  'apps.follow': { params: { id: string; built: boolean }; result: { stream: string } }
  'apps.next': { params: { stream: string }; result: AppPart }
  /** A message on a WebSocket; binary as base64. */
  'apps.send': { params: { stream: string; text?: string; base64?: string }; result: null }
  'apps.close': { params: { stream: string }; result: null }
}

/** The request headers of a page that go on to its server; the rest is the client's business. */
const REQUEST_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-language',
  'authorization',
  'cache-control',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'last-event-id',
  'range',
])

/** The answer's headers the page may see. Cookies, policies and framing rules are left out. */
const RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'accept-ranges',
  'allow',
  'cache-control',
  'content-disposition',
  'content-language',
  'content-range',
  'content-type',
  'etag',
  'expires',
  'last-modified',
  'retry-after',
])

function kept(
  headers: Iterable<readonly [string, string]>,
  names: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  let size = 0
  for (const [name, value] of headers) {
    const lower = name.toLowerCase()
    if (!names.has(lower) && !/^x-(?!forwarded|real-ip|frame-|kettu)[a-z0-9-]{1,60}$/.test(lower)) {
      continue
    }
    if (/[\r\n\0]/.test(value)) continue
    size += lower.length + value.length
    if (size > APP_PAGE_LIMITS.headers) break
    out[lower] = value
  }
  return out
}

export const appRequestHeaders = (
  headers: Iterable<readonly [string, string]>,
): Record<string, string> => kept(headers, REQUEST_HEADERS)

export const appResponseHeaders = (
  headers: Iterable<readonly [string, string]>,
): Record<string, string> => kept(headers, RESPONSE_HEADERS)

/**
 * The path and query of a page's request, or null for what names another place. Only the path ever
 * reaches the app's server, whose address the host alone decides.
 */
export function parseAppUrl(url: string): { path: string; search: string } | null {
  if (url.length > APP_PAGE_LIMITS.url || !url.startsWith('/')) return null
  // Outside printable ASCII a URL is escaped, so anything else is no URL a page's request has.
  if (!/^[\x21-\x7e]+$/.test(url) || url.includes('\\') || url.includes('#')) return null
  const at = url.indexOf('?')
  const path = at < 0 ? url : url.slice(0, at)
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return null
  }
  if (decoded.split(/[/\\]/).some((part) => part === '..' || part === '.')) return null
  return { path, search: at < 0 ? '' : url.slice(at) }
}
