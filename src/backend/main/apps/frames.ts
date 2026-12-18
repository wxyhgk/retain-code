// The mini apps a window shows, each on an origin of its own beside the artifacts', whose policy,
// request filter and guards hold for them too. Main keeps none of an app's files: the window that
// opened the app answers for it, from the host the app is on, so an app of another computer shows
// the same way and nothing listens for it here.

import { randomBytes } from 'node:crypto'
import type { WebContents } from 'electron'
import { APP_PAGE_LIMITS, APP_START_PATH } from '@shared/app-pages'
import type { AppFramePart, AppFrameRequest } from '@shared/ipc'
import { APP_ID } from '@shared/mini-apps'
import { DEVICE_ID } from '@shared/remote/device'
import { ARTIFACT_SCHEME, artifactHost, originId } from '../artifacts/origins'
import { artifactHeaders } from '../artifacts/policy'

/** How long a window may take to begin an answer: an app's server may build its page first. */
export const APP_ANSWER_MS = 90_000
/** Requests of one window's apps that may wait at once. */
const WAITING = 256

interface Waiting {
  contents: WebContents
  headers: Record<string, string>
  resolve(response: Response): void
  timer: NodeJS.Timeout
  stream: ReadableStreamDefaultController<Uint8Array> | null
  /** Lets the window send the next part once the page took the last. */
  ready: (() => void) | null
}

export interface AppFramesDeps {
  request(contents: WebContents, request: AppFrameRequest): void
  cancelled(contents: WebContents, id: string): void
  answerMs?: number
}

/** The name an app's origin is made of; no artifact's id has its form. */
export const appOriginId = (hostId: string | null, appId: string): string =>
  originId(`app:${hostId ?? ''}:${appId}`)

const START_PAGE =
  '<!doctype html><script>location.replace(location.origin+decodeURIComponent(location.search.slice(1)))</script>'

export class AppFrames {
  /** The origins each window opened, counted, since one window can show an app in two places. */
  private readonly opened = new Map<WebContents, Map<string, number>>()
  private readonly lax = new Set<string>()
  private readonly waiting = new Map<string, Waiting>()

  constructor(private readonly deps: AppFramesDeps) {}

  /** `app-frame:open`: lets the window frame the app; returns its origin's URL. */
  open(contents: WebContents, hostId: unknown, appId: unknown, network: unknown): string {
    if (hostId !== null && (typeof hostId !== 'string' || !DEVICE_ID.test(hostId))) {
      throw new Error('Not a host id')
    }
    if (typeof appId !== 'string' || !APP_ID.test(appId)) throw new Error('Not an app id')
    const host = appOriginId(hostId, appId)
    if (network === true) this.lax.add(host)
    else this.lax.delete(host)
    let counts = this.opened.get(contents)
    if (!counts) {
      counts = new Map()
      this.opened.set(contents, counts)
      const gone = (): void => this.left(contents)
      contents.on('did-navigate', gone)
      contents.once('destroyed', gone)
    }
    counts.set(host, (counts.get(host) ?? 0) + 1)
    return `${ARTIFACT_SCHEME}://${host}/`
  }

  /** `app-frame:close`: undoes one `open`. */
  close(contents: WebContents, url: unknown): void {
    const host = typeof url === 'string' ? artifactHost(url) : null
    const counts = this.opened.get(contents)
    const count = host ? counts?.get(host) : undefined
    if (!host || !counts || count === undefined) return
    if (count > 1) counts.set(host, count - 1)
    else counts.delete(host)
  }

  isOpenedIn(contents: WebContents, url: string): boolean {
    const host = artifactHost(url)
    return host !== null && (this.opened.get(contents)?.has(host) ?? false)
  }

  /** Whether an app is served on this origin id now. */
  has(host: string): boolean {
    return this.windowOf(host) !== null
  }

  /** Whether the app on this origin id may load nothing from the CDNs; null for no app's. */
  isStrict(host: string): boolean {
    return this.has(host) && !this.lax.has(host)
  }

  /** Answers a request on an app's origin, which only the app's own pages make. */
  async respond(request: Request): Promise<Response> {
    const host = artifactHost(request.url)
    const contents = host && this.windowOf(host)
    const url = URL.parse(request.url)
    const headers = artifactHeaders(host === null || this.isStrict(host))
    // The app's own type stands instead.
    delete headers['Content-Type']
    const refuse = (status: number): Response =>
      new Response(null, { status, headers: { ...headers, 'Content-Type': 'text/plain' } })
    if (!host || !contents || !url) return refuse(404)
    const origin = request.headers.get('origin')
    if (origin !== null && origin !== 'null' && artifactHost(origin) !== host) return refuse(404)
    if (url.pathname === APP_START_PATH) {
      return new Response(START_PAGE, {
        headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
      })
    }
    const body = request.body ? await request.arrayBuffer() : null
    if (body && body.byteLength > APP_PAGE_LIMITS.body) return refuse(413)
    if (this.waiting.size >= WAITING) return refuse(503)
    const id = randomBytes(12).toString('hex')
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        this.deps.cancelled(contents, id)
        resolve(refuse(504))
      }, this.deps.answerMs ?? APP_ANSWER_MS)
      this.waiting.set(id, { contents, headers, resolve, timer, stream: null, ready: null })
      this.deps.request(contents, {
        id,
        origin: `${ARTIFACT_SCHEME}://${host}`,
        url: url.pathname + url.search,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body,
      })
    })
  }

  /**
   * `app-frame:answer`: a part of an answer, from the window the request went to. Resolves once the
   * next may come, or with false when nobody waits for it.
   */
  async answer(contents: WebContents, id: unknown, part: unknown): Promise<boolean> {
    const waiting = typeof id === 'string' ? this.waiting.get(id) : undefined
    if (!waiting || waiting.contents !== contents) return false
    const { status, headers, bytes, done, failed } = part as AppFramePart
    if (status !== undefined && !waiting.stream) {
      clearTimeout(waiting.timer)
      const empty = [204, 205, 304].includes(status)
      const body = new ReadableStream<Uint8Array>(
        {
          start: (controller) => void (waiting.stream = controller),
          pull: () => waiting.ready?.(),
          cancel: () => {
            this.end(id as string)
            this.deps.cancelled(contents, id as string)
          },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: APP_PAGE_LIMITS.part }),
      )
      waiting.resolve(
        new Response(empty ? null : body, {
          status: Number.isInteger(status) && status >= 200 && status <= 599 ? status : 502,
          // The app's own first, so the policy here always stands.
          headers: answerHeaders(headers, waiting.headers),
        }),
      )
    }
    const { stream } = waiting
    if (!stream) return false
    if (bytes instanceof ArrayBuffer && bytes.byteLength > 0) stream.enqueue(new Uint8Array(bytes))
    if (failed) stream.error(new Error('The app stopped answering'))
    else if (done) stream.close()
    if (failed || done) {
      this.end(id as string)
      return true
    }
    if ((stream.desiredSize ?? 1) <= 0) {
      await new Promise<void>((resolve) => (waiting.ready = resolve))
      waiting.ready = null
    }
    return this.waiting.has(id as string)
  }

  private end(id: string): void {
    const waiting = this.waiting.get(id)
    if (!waiting) return
    clearTimeout(waiting.timer)
    this.waiting.delete(id)
    waiting.ready?.()
  }

  /** The window loaded anew or went: what it had open is closed, and nobody answers for it. */
  private left(contents: WebContents): void {
    this.opened.get(contents)?.clear()
    if (contents.isDestroyed()) this.opened.delete(contents)
    for (const [id, waiting] of [...this.waiting]) {
      if (waiting.contents !== contents) continue
      if (waiting.stream) waiting.stream.error(new Error('The window went'))
      else waiting.resolve(new Response(null, { status: 503, headers: waiting.headers }))
      this.end(id)
    }
  }

  private windowOf(host: string): WebContents | null {
    for (const [contents, counts] of this.opened) {
      if (counts.has(host) && !contents.isDestroyed()) return contents
    }
    return null
  }
}

function answerHeaders(page: unknown, own: Record<string, string>): Headers {
  const out = new Headers({ 'Content-Type': 'application/octet-stream' })
  for (const [name, value] of Object.entries((page ?? {}) as Record<string, unknown>)) {
    if (typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(name) && !/[\r\n\0]/.test(value)) {
      out.set(name, value)
    }
  }
  for (const [name, value] of Object.entries(own)) out.set(name, value)
  return out
}
