// What a mini app's page and the client around it say to each other over the port the client hands
// the page: the page's requests to its own server, its WebSockets and where it wants to go. What it
// asks of Kettu goes over the page runtime's port instead. See artifact-runtime.

/** The start of the script Kettu puts in an app's page. */
export interface AppShimConfig {
  /**
   * The page has no address of its own, as in the web client, so everything it loads goes over the
   * port; on the desktop its own origin answers it, and only its WebSockets do.
   */
  virtual: boolean
  /** The page's path and query on the app's origin. */
  url: string
}

/** The page is there and waits for its ports. */
export const APP_HELLO = 'kettu-app-hello'
export const APP_PORT = 'kettu-app-port'

/** Streams a page may have open at once; the host allows no more. */
export const APP_PAGE_STREAMS = 48

export type FromAppPage =
  | {
      type: 'fetch'
      id: number
      url: string
      method: string
      headers: Record<string, string>
      body?: ArrayBuffer
    }
  /** A style sheet with what it names put inside, as one text. */
  | { type: 'style'; id: number; url: string }
  | { type: 'abort'; id: number }
  /** The page took a part of its answer, so the next may come. */
  | { type: 'more'; id: number }
  | { type: 'socket'; id: number; url: string; protocols: string[] }
  | { type: 'socket-send'; id: number; data: string | ArrayBuffer }
  | { type: 'socket-close'; id: number }
  /** A link the page followed: one of its own pages, or an address on the web. */
  | { type: 'navigate'; url: string }
  | { type: 'link'; url: string }

export type ToAppPage =
  | { type: 'head'; id: number; status: number; headers: Record<string, string> }
  | { type: 'body'; id: number; bytes: ArrayBuffer }
  | { type: 'end'; id: number; failed: boolean }
  | { type: 'socket-open'; id: number; protocol: string }
  | { type: 'socket-message'; id: number; data: string | ArrayBuffer }
  | { type: 'socket-closed'; id: number; code: number; reason: string }

const URL_CHARS = 8 * 1024

/** A page's message when it has a shape above, or null; the host checks its values once more. */
export function parseAppMessage(value: unknown): FromAppPage | null {
  if (typeof value !== 'object' || value === null) return null
  const m = value as Record<string, unknown>
  const url = typeof m.url === 'string' && m.url.length <= URL_CHARS ? m.url : null
  if (m.type === 'navigate' || m.type === 'link') return url === null ? null : { type: m.type, url }
  const { id } = m
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) return null
  switch (m.type) {
    case 'fetch': {
      if (url === null || typeof m.method !== 'string' || !/^[A-Za-z]{1,16}$/.test(m.method)) {
        return null
      }
      if (typeof m.headers !== 'object' || m.headers === null) return null
      const headers = Object.entries(m.headers)
      if (headers.length > 100 || headers.some(([, header]) => typeof header !== 'string')) {
        return null
      }
      if (m.body !== undefined && !(m.body instanceof ArrayBuffer)) return null
      return {
        type: 'fetch',
        id,
        url,
        method: m.method.toUpperCase(),
        headers: Object.fromEntries(headers) as Record<string, string>,
        ...(m.body ? { body: m.body } : {}),
      }
    }
    case 'style':
      return url === null ? null : { type: 'style', id, url }
    case 'abort':
    case 'more':
    case 'socket-close':
      return { type: m.type, id }
    case 'socket': {
      const { protocols } = m
      if (url === null || !Array.isArray(protocols) || protocols.length > 10) return null
      if (protocols.some((p) => typeof p !== 'string' || p.length > 200)) return null
      return { type: 'socket', id, url, protocols: protocols as string[] }
    }
    case 'socket-send': {
      const { data } = m
      if (typeof data !== 'string' && !(data instanceof ArrayBuffer)) return null
      return { type: 'socket-send', id, data }
    }
    default:
      return null
  }
}
