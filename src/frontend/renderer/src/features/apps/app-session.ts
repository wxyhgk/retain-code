// One shown mini app, apart from the component that shows it, so its page keeps its state while it
// moves from one place to another: the frame, the ports its page talks over, and what becomes of it.

import {
  APP_PAGE_LIMITS,
  APP_START_PATH,
  type AppChange,
  type AppOpenFailure,
} from '@shared/app-pages'
import {
  errorAnswer,
  isCapabilityKind,
  messageHeader,
  RUNTIME_MESSAGE_BYTES,
  type RuntimeAnswer,
} from '@shared/artifact-capabilities'
import { SANDBOX_FRAME_PATHS } from '@shared/artifact-policy'
import {
  parsePageError,
  RUNTIME_VERSION,
  type DriveMessage,
} from '@shared/artifact-runtime/page-messages'
import { ARTIFACT_FRAME_SANDBOX, WEB_ARTIFACT_FRAME_SANDBOX } from '@shared/artifacts'
import type { AppFrameRequest } from '@shared/ipc'
import type { AppError } from '@shared/mini-apps'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { AppAnswers, type AppRequest } from '@renderer/web/app-answers'
import { APP_HELLO, APP_PORT } from '@renderer/web/app-frame-messages'
import { withAppShim } from '@renderer/web/app-shim-html'
import { followApp, serveAppPort } from '@renderer/web/app-port'
import { closeAppStream, openAppStream } from './page-streams'

export type AppFrameState = 'loading' | 'ready' | 'stopped' | 'failed'

export interface AppView {
  state: AppFrameState
  failure: { reason: AppOpenFailure['reason'] | 'page'; message: string } | null
  /** An address on the web the page wanted to go to, for the user to open. */
  blocked: string | null
}

/** A page whose load event is this late shows as it is. */
const SHOW_MS = 2_500
/** A frame that shows no page of the app this long after it loaded left it. */
const LEFT_MS = 1_500
const ERRORS_PER_SECOND = 10
/** How long an app nobody shows keeps its page, and how many do. */
const KEPT_MS = 5 * 60_000
const KEPT = 4

const newId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')

/** The desktop's origins of the apps shown, for the requests main passes on. */
const origins = new Map<string, AppSession>()
/** The answers on their way to main, which a page may stop waiting for. */
const cancels = new Set<string>()
let serving = false

function serve(): void {
  const frames = window.kettu.appFrames
  if (serving || !frames) return
  serving = true
  frames.onRequest((request) => {
    const session = origins.get(request.origin)
    if (session) void session.answer(request)
    else void frames.answer(request.id, { status: 404, done: true })
  })
  frames.onCancel((id) => {
    cancels.add(id)
    setTimeout(() => cancels.delete(id), 120_000)
  })
}

export class AppSession {
  private readonly iframe: HTMLIFrameElement
  private parent: HTMLElement | null = null
  private onError: ((error: AppError) => void) | null = null
  private view: AppView = { state: 'loading', failure: null, blocked: null }
  private readonly listeners = new Set<() => void>()
  private readonly request: AppRequest
  private readonly answers: AppAnswers
  private readonly life = new AbortController()
  private readonly offs: (() => void)[] = []
  /** The page shown, from the app's origin; null before the first. */
  private url: string | null = null
  private network = false
  private load = 0
  private nonce = ''
  private html: string | null = null
  private origin: string | null = null
  private closePage: (() => void) | null = null
  private hello = 0
  private second = 0
  private errors = 0

  constructor(
    readonly hostId: string | null,
    readonly appId: string,
    title: string,
  ) {
    this.request = (method, params) => hostAt(hostId, method, params)
    this.answers = new AppAnswers(appId, isWeb, this.request)
    const iframe = document.createElement('iframe')
    iframe.title = title
    iframe.setAttribute('sandbox', isWeb ? WEB_ARTIFACT_FRAME_SANDBOX : ARTIFACT_FRAME_SANDBOX)
    iframe.allow = ''
    iframe.referrerPolicy = 'no-referrer'
    iframe.addEventListener('load', () => this.loaded())
    this.iframe = iframe
    const message = (event: MessageEvent): void => this.received(event)
    window.addEventListener('message', message)
    this.offs.push(() => window.removeEventListener('message', message))
    this.listen()
    serve()
    void followApp(
      this.answers,
      this.request,
      this.life.signal,
      (change) => this.changed(change),
      () => this.hostBack(),
    )
    void this.open()
  }

  getView = (): AppView => this.view

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Starts the app if need be and loads its page, the one it showed last. */
  async open(): Promise<void> {
    const load = ++this.load
    this.set({ state: 'loading', failure: null, blocked: null })
    const current = (): boolean => load === this.load && !this.life.signal.aborted
    try {
      const opened = await this.request('apps.open', { id: this.appId, built: isWeb })
      if (!current()) return
      if (opened.failed) return this.fail(opened.failed)
      this.network = opened.network
      const url = this.url ?? opened.entry
      if (isWeb) await this.prepare(url, current)
      else await this.navigate(url, current)
    } catch (error) {
      if (current()) this.fail({ reason: 'failed', message: errorMessage(error) })
    }
  }

  /**
   * Shows the frame in `parent`, with its page as it is where the browser can move one. It joins the
   * document only with an address: main cuts off a window that makes a frame without a known one.
   */
  place(parent: HTMLElement): void {
    this.parent = parent
    const { iframe, origin, url } = this
    if (iframe.parentNode === parent) return
    if (iframe.isConnected && parent.isConnected && 'moveBefore' in parent) {
      ;(parent as { moveBefore(node: Node, before: Node | null): void }).moveBefore(iframe, null)
      return
    }
    if (!isWeb) {
      if (origin === null || url === null) return
      iframe.src = `${origin}${APP_START_PATH}?${encodeURIComponent(url)}`
    }
    if (iframe.hasAttribute('src')) parent.append(iframe)
  }

  rename(title: string): void {
    this.iframe.title = title
  }

  /** Takes the errors of the page and its build, until null. */
  report(listener: ((error: AppError) => void) | null): void {
    this.onError = listener
  }

  dismissBlocked(): void {
    this.set({ blocked: null })
  }

  dispose(): void {
    this.life.abort()
    this.leavePage()
    for (const off of this.offs) off()
    this.iframe.remove()
    if (!this.origin) return
    if (origins.get(this.origin) === this) origins.delete(this.origin)
    void window.kettu.appFrames?.close(`${this.origin}/`)
  }

  /** The desktop: the page lies on the app's own origin, whose requests `answer` takes. */
  private async navigate(url: string, current: () => boolean): Promise<void> {
    const frames = window.kettu.appFrames!
    const opened = new URL(await frames.open(this.hostId, this.appId, this.network))
    const origin = `${opened.protocol}//${opened.host}`
    if (this.origin) void frames.close(`${origin}/`)
    this.origin = origin
    if (this.life.signal.aborted) return void frames.close(`${origin}/`)
    if (!current()) return
    origins.set(origin, this)
    this.url = url
    if (this.iframe.isConnected) this.iframe.src = origin + url
    else if (this.parent) this.place(this.parent)
  }

  /** The web client: the page goes whole into a frame without an origin. */
  private async prepare(url: string, current: () => boolean): Promise<void> {
    const headers = { accept: 'text/html' }
    const answer = await this.answers.ask({ url, method: 'GET', headers })
    const html = new TextDecoder().decode(await this.answers.whole(answer))
    // Only the web client needs it.
    const { assembleAppPage } = await import('@renderer/web/app-html')
    const page =
      answer.status === 200
        ? await assembleAppPage(html, url, this.answers.file)
        : withAppShim(html, { virtual: true, url })
    if (!current()) return
    this.url = url
    this.html = page
    this.nonce = newId()
    this.iframe.src = `${SANDBOX_FRAME_PATHS[this.network ? 'default' : 'strict']}#${this.nonce}`
    if (this.parent) this.place(this.parent)
  }

  /** Answers a request of the page on its own origin. */
  async answer({ id, url, method, headers, body }: AppFrameRequest): Promise<void> {
    const frames = window.kettu.appFrames!
    try {
      const answer = await this.answers.ask({ url, method, headers, body })
      const type = answer.headers['content-type'] ?? ''
      if (/\btext\/html\b/.test(headers.accept ?? '') && type.startsWith('text/html')) {
        const html = new TextDecoder().decode(await this.answers.whole(answer))
        const page = new TextEncoder().encode(withAppShim(html, { virtual: false, url }))
        await frames.answer(id, {
          status: answer.status,
          headers: { ...answer.headers, 'content-type': 'text/html; charset=utf-8' },
          bytes: page.buffer,
          done: true,
        })
        return
      }
      const { status, bytes, stream } = answer
      let waits = await frames.answer(id, {
        status,
        headers: answer.headers,
        bytes,
        done: stream === null,
      })
      if (stream === null) return
      for await (const part of this.answers.rest(answer)) {
        if (waits) waits = await frames.answer(id, { bytes: part })
        if (!waits || cancels.has(id)) return
      }
      await frames.answer(id, { done: true })
    } catch {
      // The first part says so with its status, a later one by breaking off.
      if (!(await frames.answer(id, { failed: true }))) {
        await frames.answer(id, {
          status: 503,
          headers: { 'content-type': 'text/plain' },
          done: true,
        })
      }
    }
  }

  /** Has the host run a shown app again if it no longer does; its page stays as it is. */
  private hostBack(): void {
    const { state } = this.view
    if (state === 'failed') void this.open()
    else if (state === 'ready' && this.parent !== corner) {
      void this.request('apps.open', { id: this.appId, built: isWeb }).catch(() => {})
    }
  }

  private changed(change: AppChange): void {
    const { state } = this.view
    switch (change.kind) {
      case 'files':
        void this.open()
        break
      case 'running':
        if (state === 'failed' || state === 'stopped') void this.open()
        break
      case 'stopped':
        if (state === 'failed') break
        this.load++
        this.set({ state: 'stopped', failure: null })
        break
      case 'failed':
        this.load++
        this.fail({ reason: 'failed', message: change.message })
        break
      case 'build-failed':
        this.onError?.({ at: Date.now(), message: change.message })
        if (state !== 'ready') this.fail({ reason: 'failed', message: change.message })
    }
  }

  private received(event: MessageEvent): void {
    const target = this.iframe.contentWindow
    if (!target || event.source !== target) return
    if (!isWeb && event.origin !== this.origin) return
    const data = event.data as { kettuSandbox?: unknown; nonce?: unknown } | string | null
    if (typeof data === 'object' && data?.kettuSandbox === 'ready') {
      // Also the same shell again, after a reload of the page's own or a move that lost it.
      if (!isWeb || data.nonce !== this.nonce || this.html === null) return
      target.postMessage({ kettuSandbox: 'render', nonce: this.nonce, html: this.html }, '*')
      return
    }
    if (data === APP_HELLO) this.greet(target)
  }

  /** A page of the app is there: it gets its ports, and what the one before it held ends. */
  private greet(target: Window): void {
    this.leavePage()
    const hello = ++this.hello
    const page = new MessageChannel()
    const closePort = serveAppPort(page.port1, {
      answers: this.answers,
      request: this.request,
      virtual: isWeb,
      navigate: (url) => {
        this.url = url
        void this.open()
      },
      link: (url) => this.blocked(url),
    })
    target.postMessage(APP_PORT, '*', [page.port2])
    const runtime = new MessageChannel()
    const closeRuntime = this.relay(runtime.port1)
    const transport: DriveMessage = { v: RUNTIME_VERSION, kind: 'transport' }
    target.postMessage(transport, '*', [runtime.port2])
    this.closePage = () => {
      closePort()
      closeRuntime()
    }
    setTimeout(() => {
      if (hello === this.hello && this.closePage) this.shown()
    }, SHOW_MS)
  }

  /**
   * Passes what the page asks of Kettu on to the app's host, which checks it, and the answers back.
   * Only the app this frame shows is ever named.
   */
  private relay(port: MessagePort): () => void {
    const own = new Map<string, string>()
    let open = true
    const post = (answer: RuntimeAnswer): void => {
      if (open) port.postMessage(answer)
    }
    const { hostId, appId } = this
    // What the last page reported is past before this one reports anything.
    const loaded = hostAt(hostId, 'apps.loaded', { id: appId }).catch(() => null)
    const send = (message: unknown, stream?: string): Promise<RuntimeAnswer> =>
      loaded
        .then(() =>
          hostAt(hostId, 'apps.runtime', {
            id: appId,
            message,
            ...(stream === undefined ? {} : { stream }),
          }),
        )
        .catch((error: unknown) =>
          errorAnswer(messageHeader(message), 'failed', errorMessage(error)),
        )
    port.onmessage = (event: MessageEvent) => {
      const text = JSON.stringify(event.data ?? null)
      const header = messageHeader(event.data)
      if (text.length > RUNTIME_MESSAGE_BYTES) {
        return post(errorAnswer(header, 'invalid', 'The message is too large.'))
      }
      const message = JSON.parse(text) as { kind?: unknown } | null
      const error = parsePageError(message)
      if (error) {
        if (!this.takesError()) return
        const { message: what, source, line } = error.error
        const where = source ?? error.path
        const at = {
          at: Date.now(),
          message: what,
          source: line === null ? where : `${where}:${line}`,
        }
        this.onError?.(at)
        void send(message)
        return
      }
      if (!message || !isCapabilityKind(message.kind)) return
      if (message.kind === 'cancel') {
        const stream = own.get(header.id)
        if (!stream) return
        own.delete(header.id)
        closeAppStream(stream)
        void send(message, stream)
        return
      }
      if (message.kind !== 'stream') return void send(message).then(post)
      if (own.size >= APP_PAGE_LIMITS.streams || own.has(header.id)) {
        return post(errorAnswer(header, 'failed', 'Too many streams are open.'))
      }
      const stream = newId()
      own.set(header.id, stream)
      openAppStream(stream, post)
      void send(message, stream).then((last) => {
        closeAppStream(stream)
        if (own.delete(header.id)) post(last)
      })
    }
    return () => {
      open = false
      port.close()
      for (const [id, stream] of own) {
        closeAppStream(stream)
        void send({ v: RUNTIME_VERSION, id, kind: 'cancel' }, stream)
      }
    }
  }

  /** What main says of this app on the desktop. */
  private listen(): void {
    if (isWeb) return
    const { artifacts } = window.kettu
    this.offs.push(
      artifacts.onBlocked(({ origin, url, reload }) => {
        if (origin !== this.origin) return
        this.blocked(url)
        if (reload) void this.navigate(this.url ?? '/', () => true)
      }),
      artifacts.onStopped(({ origin }) => {
        if (origin !== this.origin) return
        this.fail({ reason: 'page', message: '' })
      }),
      artifacts.onNavigated(({ origin, url }) => {
        if (origin !== this.origin) return
        const at = URL.parse(url)
        if (at && at.pathname !== APP_START_PATH) this.url = at.pathname + at.search
      }),
    )
  }

  private loaded(): void {
    if (this.closePage) return this.shown()
    const { hello, load } = this
    setTimeout(() => {
      // The page went where no page of the app is, as a reload in the web client's frame can.
      if (hello !== this.hello || load !== this.load || this.view.state !== 'ready') return
      void this.open()
    }, LEFT_MS)
  }

  private shown(): void {
    if (this.view.state === 'loading') this.set({ state: 'ready' })
  }

  private leavePage(): void {
    this.closePage?.()
    this.closePage = null
  }

  private blocked(url: string): void {
    const parsed = URL.parse(url)
    if (parsed?.protocol === 'https:' || parsed?.protocol === 'http:') {
      this.set({ blocked: parsed.href })
    }
  }

  private fail(failure: NonNullable<AppView['failure']>): void {
    this.leavePage()
    this.set({ state: 'failed', failure })
  }

  private takesError(): boolean {
    const second = Math.floor(Date.now() / 1000)
    if (second !== this.second) {
      this.second = second
      this.errors = 0
    }
    return ++this.errors <= ERRORS_PER_SECOND
  }

  private set(change: Partial<AppView>): void {
    if (this.life.signal.aborted) return
    this.view = { ...this.view, ...change }
    for (const listener of this.listeners) listener()
  }
}

// The apps nobody shows just now wait in a corner of the page, since a frame taken out of the
// document loses its page.

interface Kept {
  session: AppSession
  timer: ReturnType<typeof setTimeout>
}

const kept: Kept[] = []
let corner: HTMLElement | null = null

function keepIn(): HTMLElement {
  if (corner) return corner
  corner = document.createElement('div')
  corner.inert = true
  corner.setAttribute('aria-hidden', 'true')
  corner.style.cssText = 'position:fixed;inset:0;visibility:hidden;pointer-events:none;z-index:-1'
  document.body.append(corner)
  return corner
}

/** The app's session that waits, or a new one. */
export function takeSession(hostId: string | null, appId: string, title: string): AppSession {
  const index = kept.findIndex(
    ({ session }) => session.hostId === hostId && session.appId === appId,
  )
  if (index < 0) return new AppSession(hostId, appId, title)
  const [{ session, timer }] = kept.splice(index, 1) as [Kept]
  clearTimeout(timer)
  session.rename(title)
  return session
}

/** Nobody shows the session now: it waits for the next place, and ends after a while. */
export function releaseSession(session: AppSession): void {
  session.report(null)
  // Nothing of one that failed is worth keeping.
  if (session.getView().state === 'failed') return session.dispose()
  session.place(keepIn())
  const drop = (entry: Kept): void => {
    const at = kept.indexOf(entry)
    if (at < 0) return
    kept.splice(at, 1)
    clearTimeout(entry.timer)
    entry.session.dispose()
  }
  const entry: Kept = { session, timer: setTimeout(() => drop(entry), KEPT_MS) }
  kept.push(entry)
  while (kept.length > KEPT) drop(kept[0]!)
}
