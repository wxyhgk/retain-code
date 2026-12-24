// Serves mini apps' pages to signed-in clients: a page app's files, a project app's dev server and
// backend, or its build for the web client. A request names an app and a path; the server it goes
// to is the one the runner started for that app, so no page reaches another port or computer.

import { createReadStream } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import WebSocket from 'ws'
import { artifactFileType } from '@shared/artifact-files'
import {
  APP_BACKEND_PATH,
  APP_PAGE_LIMITS,
  appRequestHeaders,
  appResponseHeaders,
  parseAppUrl,
  type AppChange,
  type AppOpened,
  type AppPageRequests,
  type AppPart,
  type AppResponse,
} from '@shared/app-pages'
import type { AppSummary } from '@shared/mini-apps'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import type { LogFn } from '../storage'
import { AppRunError, filesMark, isWithin, type AppAddress, type AppRunner } from './runner'
import { arrayBuffer, AppStreams, Feed } from './streams'

/** What the pages need of an app; `AppSummary` fits. */
export type PageApp = Pick<
  AppSummary,
  'id' | 'kind' | 'folder' | 'manifest' | 'allowed' | 'install'
>

export interface AppPagesOptions {
  /** The app as it is now, or null for none by this id. */
  app(id: string): Promise<PageApp | null>
  runner: AppRunner
  log: LogFn
  /** The files of its own folder an app's pages wrote, which are no change of its source. */
  written?(id: string): readonly string[]
  /** A changed app could not be built, while what was built before is still shown. */
  buildFailed?(id: string, message: string): void
  /** How often a shown app's files are looked at. */
  pollMs?: number
  /** How long its server may take to begin an answer. */
  answerMs?: number
  streams?: AppStreams
}

const POLL_MS = 1_000
/** The folder an app's programs may write in without its pages loading again. */
const KEPT_FILES = 'files'
const ANSWER_MS = 60_000
const LINGER_MS = 15
const REDIRECTS = 5
const HTML = 'text/html; charset=utf-8'

interface Build {
  mark: string
  output: string | null
  running: Promise<string> | null
}

interface Follower {
  feeds: Set<Feed>
  mark: string | null
  /** How many files were left out of the mark. */
  skip: number | null
  timer: ReturnType<typeof setTimeout> | null
}

type Params<M extends keyof AppPageRequests> = AppPageRequests[M]['params']

export class AppPages {
  readonly streams: AppStreams
  private readonly builds = new Map<string, Build>()
  /** The shown apps by id, those shown from their build apart, as their changes are. */
  private readonly followers = new Map<string, Follower>()
  private closed = false

  constructor(private readonly options: AppPagesOptions) {
    this.streams = options.streams ?? new AppStreams()
  }

  /** Starts what the app needs to show, and waits for it. */
  async open({ id, built }: Params<'apps.open'>): Promise<AppOpened> {
    const app = await this.options.app(id)
    if (!app) {
      return {
        entry: '/',
        network: false,
        failed: { reason: 'not_found', message: t('appRun.noApp') },
      }
    }
    const opened: AppOpened = { entry: '/', network: app.allowed.includes('network') }
    if (app.kind === 'page') {
      const entry = app.manifest.entry ?? 'index.html'
      return { ...opened, entry: `/${entry.split('/').map(encodeURIComponent).join('/')}` }
    }
    const failed = (reason: NonNullable<AppOpened['failed']>['reason'], message: string) => ({
      ...opened,
      failed: { reason, message },
    })
    const dev = app.manifest.dev
    if (!dev) return failed('failed', t('appRun.noCommand'))
    if (!app.allowed.includes('run')) return failed('not_allowed', t('appRun.notAllowed'))
    if (app.install) return failed('failed', t('miniApps.notInstalled'))
    const runnable = { id, folder: app.folder, dev }
    if (!built) {
      const info = await this.options.runner.start(runnable)
      // A backend that fails leaves a page to show, whose requests to it answer 503.
      if (info.run === 'running') return opened
      return failed('failed', info.problem ?? t('appRun.stopped'))
    }
    try {
      await Promise.all([this.built(app), this.options.runner.startBackend(runnable)])
      return opened
    } catch (error) {
      if (error instanceof AppRunError) return failed(error.reason, error.message)
      return failed('failed', (error as Error).message)
    }
  }

  /** One request of the app's page. */
  async fetch(portId: string, params: Params<'apps.fetch'>): Promise<AppResponse> {
    const { id, url, method, built } = params
    const app = await this.allowed(id)
    const parsed = parseAppUrl(url)
    if (!parsed) return problem(400, t('appRun.badRequest'))
    const headers = appRequestHeaders(Object.entries(params.headers))
    const html = (headers.accept ?? '').includes('text/html')
    if (app.kind === 'project' && !isBackend(app, parsed.path) && !built) {
      const address = this.options.runner.address(id)
      if (!address) return down(t('appRun.down'), html)
      return this.proxy(portId, id, address, url, method, headers, params.body, html)
    }
    if (isBackend(app, parsed.path)) {
      const address = this.options.runner.address(id, 'backend')
      if (!address) return down(t('appRun.backendDown'), html)
      const target = `${backendPath(parsed.path)}${parsed.search}`
      return this.proxy(portId, id, address, target, method, headers, params.body, html)
    }
    if (method !== 'GET' && method !== 'HEAD') return problem(405, t('appRun.notFound'))
    const root = app.kind === 'page' ? app.folder : await this.output(app)
    if (!root) return down(t('appRun.down'), html)
    return this.file(portId, app, root, parsed.path, method === 'HEAD', html)
  }

  /** A WebSocket of the app's page: to its dev server, as hot reload is, or to its backend. */
  async connect(
    portId: string,
    { id, url, protocols }: Params<'apps.connect'>,
  ): Promise<{ stream: string; protocol: string }> {
    const app = await this.allowed(id)
    const parsed = parseAppUrl(url)
    if (!parsed) throw invalidParams(t('appRun.badRequest'))
    const backend = isBackend(app, parsed.path)
    const address = this.options.runner.address(id, backend ? 'backend' : 'page')
    if (!address) throw new HostError('unavailable', t('appRun.down'))
    const target = backend ? `${backendPath(parsed.path)}${parsed.search}` : url
    const authority = authorityOf(address)
    // eslint-disable-next-line kettu/one-way-out -- the app's own server on this computer.
    const socket = new WebSocket(`ws://${authority}${target}`, protocols, {
      origin: `http://${authority}`,
      followRedirects: false,
      maxPayload: APP_PAGE_LIMITS.message,
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
    })
    const feed = new Feed()
    feed.source = {
      close: () => socket.terminate(),
      pause: () => socket.pause(),
      resume: () => socket.resume(),
    }
    this.sockets.set(feed, socket)
    socket.on('message', (data: Buffer, binary) => {
      feed.item(
        { messages: [binary ? { base64: data.toString('base64') } : { text: data.toString() }] },
        data.length,
      )
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      // Before it opened, an error tells the page only that it did not.
      socket.on('error', (error) =>
        reject(new HostError('unavailable', error.message || t('appRun.noAnswerNow'))),
      )
    })
    socket.on('close', (code, reason) => {
      this.sockets.delete(feed)
      feed.finish({ code, reason: reason.toString() })
    })
    return { stream: this.streams.add(portId, id, feed), protocol: socket.protocol }
  }

  private readonly sockets = new WeakMap<Feed, WebSocket>()

  send(portId: string, { stream, text, base64 }: Params<'apps.send'>): null {
    const socket = this.sockets.get(this.streams.feed(portId, stream))
    if (!socket || socket.readyState !== WebSocket.OPEN) throw notFound('The stream ended')
    if (socket.bufferedAmount > 4 * APP_PAGE_LIMITS.message) {
      socket.terminate()
      throw new HostError('busy', 'The app does not read what its page sends')
    }
    socket.send(base64 !== undefined ? Buffer.from(base64, 'base64') : (text ?? ''))
    return null
  }

  /** The changes of a shown app: its files, its server and its build. */
  async follow(portId: string, { id, built }: Params<'apps.follow'>): Promise<{ stream: string }> {
    const app = await this.allowed(id)
    const key = followKey(id, built)
    let follower = this.followers.get(key)
    if (!follower) {
      follower = { feeds: new Set(), mark: null, skip: null, timer: null }
      this.followers.set(key, follower)
    }
    const held = follower
    const feed = new Feed()
    feed.source = {
      close: () => {
        held.feeds.delete(feed)
        if (held.feeds.size > 0) return
        if (held.timer) clearTimeout(held.timer)
        if (this.followers.get(key) === held) this.followers.delete(key)
      },
    }
    held.feeds.add(feed)
    const stream = this.streams.add(portId, id, feed)
    // A dev server tells its page of changed files itself.
    if ((app.kind === 'page' || built) && !held.timer) this.look(id, built, held)
    return { stream }
  }

  next(portId: string, { stream }: Params<'apps.next'>): Promise<AppPart> {
    return this.streams.next(portId, stream)
  }

  close(portId: string, { stream }: Params<'apps.close'>): null {
    this.streams.close(portId, stream)
    return null
  }

  /** The runner says an app's state changed, for those who show it. */
  runChanged(id: string): void {
    const info = this.options.runner.state(id)
    const change: AppChange | null =
      info.run === 'running' || info.run === 'stopped'
        ? { kind: info.run }
        : info.run === 'failed'
          ? { kind: 'failed', message: info.problem ?? '' }
          : null
    if (change) this.tell(id, false, change)
    // One shown from its build ends only when its user stops it, and a start has it try again.
    if (info.run === 'running') this.tell(id, true, { kind: 'running' })
    if (info.run === 'stopped' && info.backend === 'stopped')
      this.tell(id, true, { kind: 'stopped' })
  }

  /** The app was removed: what shows it ends. */
  forget(id: string): void {
    this.builds.delete(id)
    this.streams.endApp(id)
  }

  dispose(): void {
    this.closed = true
    this.streams.endApp(null)
  }

  private async allowed(id: string): Promise<PageApp> {
    const app = await this.options.app(id)
    if (!app) throw notFound(t('appRun.noApp'))
    if (app.kind === 'project' && !app.allowed.includes('run')) {
      throw new HostError('forbidden', t('appRun.notAllowed'))
    }
    return app
  }

  private tell(id: string, built: boolean, change: AppChange): void {
    for (const feed of this.followers.get(followKey(id, built))?.feeds ?? []) {
      feed.item({ changes: [change] })
    }
  }

  private look(id: string, built: boolean, follower: Follower): void {
    follower.timer = setTimeout(() => {
      void this.looked(id, built, follower)
        .catch((error: unknown) =>
          this.options.log('warn', `Could not look at an app's files: ${String(error)}`),
        )
        .finally(() => {
          if (!this.closed && follower.feeds.size > 0) this.look(id, built, follower)
        })
    }, this.options.pollMs ?? POLL_MS)
    follower.timer.unref?.()
  }

  /** What no change of the app's source goes into: its build, `files/`, and what its pages wrote. */
  private unwatched(app: PageApp): string[] {
    return [...outputOf(app), KEPT_FILES, ...(this.options.written?.(app.id) ?? [])]
  }

  private async looked(id: string, built: boolean, follower: Follower): Promise<void> {
    const app = await this.options.app(id)
    if (!app) return this.forget(id)
    const skip = this.unwatched(app)
    const mark = await filesMark(app.folder, skip)
    // A file its pages began to write leaves the mark, which is no change either.
    const newlyWritten = follower.skip !== null && follower.skip !== skip.length
    follower.skip = skip.length
    const before = newlyWritten ? mark : (follower.mark ?? this.builds.get(id)?.mark ?? mark)
    if (mark === before) {
      follower.mark = mark
      return
    }
    // An agent writes file after file: what it wrote last counts, once it rests.
    await new Promise((resolve) => setTimeout(resolve, 250))
    if ((await filesMark(app.folder, skip)) !== mark) return
    follower.mark = mark
    if (!built || app.kind === 'page') return this.tell(id, built, { kind: 'files' })
    try {
      await this.built(app)
      this.tell(id, true, { kind: 'files' })
    } catch (error) {
      const { message } = error as Error
      this.options.buildFailed?.(id, message)
      this.tell(id, true, { kind: 'build-failed', message })
    }
  }

  /** The folder of the app's build, made anew when its files changed since the last one. */
  private async built(app: PageApp): Promise<string> {
    const dev = app.manifest.dev
    if (!dev) throw new AppRunError('no_build', t('appRun.noBuild'))
    const mark = await filesMark(app.folder, this.unwatched(app))
    let build = this.builds.get(app.id)
    if (!build) {
      build = { mark: '', output: null, running: null }
      this.builds.set(app.id, build)
    }
    const held = build
    if (held.output && held.mark === mark) return held.output
    if (held.running && held.mark === mark) return held.running
    held.mark = mark
    const running = this.options.runner
      .build({ id: app.id, folder: app.folder, dev })
      .then((output) => (held.output = output))
      .catch((error: unknown) => {
        // The next one to ask tries again.
        if (held.mark === mark) held.mark = ''
        throw error
      })
      .finally(() => {
        if (held.running === running) held.running = null
      })
    held.running = running
    return running
  }

  private async output(app: PageApp): Promise<string | null> {
    const build = this.builds.get(app.id)
    if (build?.running) await build.running.catch(() => {})
    return build?.output ?? null
  }

  private async file(
    portId: string,
    app: PageApp,
    root: string,
    pathname: string,
    head: boolean,
    html: boolean,
  ): Promise<AppResponse> {
    let name = decodeURIComponent(pathname).slice(1)
    if (name === '' || name.endsWith('/')) name += 'index.html'
    const found =
      (await fileIn(root, name)) ??
      // A route of the page's own, as a router in it makes them.
      (app.kind === 'project' && html ? await fileIn(root, 'index.html') : null)
    if (!found) return problem(404, t('appRun.notFound'), html)
    const headers = { 'content-type': artifactFileType(found.file), 'cache-control': 'no-cache' }
    if (head) return { status: 200, headers, bytes: new ArrayBuffer(0), stream: null }
    if (found.size <= APP_PAGE_LIMITS.part) {
      const bytes = arrayBuffer(await readFile(found.file))
      return { status: 200, headers, bytes, stream: null }
    }
    const feed = new Feed()
    const read = createReadStream(found.file)
    return this.answer(portId, app.id, feed, read, 200, headers)
  }

  private proxy(
    portId: string,
    id: string,
    address: AppAddress,
    target: string,
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
    html: boolean,
    redirects = REDIRECTS,
  ): Promise<AppResponse> {
    const bytes = body === undefined ? null : Buffer.from(body, 'base64')
    return new Promise((resolve) => {
      // eslint-disable-next-line kettu/one-way-out -- the app's own server on this computer.
      const request = http.request({
        host: address.host,
        port: address.port,
        path: target,
        method,
        agent: false,
        headers: {
          ...headers,
          host: authorityOf(address),
          'accept-encoding': 'identity',
          ...(bytes ? { 'content-length': bytes.length } : {}),
        },
      })
      const timer = setTimeout(() => {
        request.destroy()
        resolve(problem(504, t('appRun.noAnswerNow'), html))
      }, this.options.answerMs ?? ANSWER_MS)
      request.on('error', () => {
        clearTimeout(timer)
        resolve(down(t('appRun.noAnswerNow'), html))
      })
      request.on('response', (response) => {
        clearTimeout(timer)
        const status = response.statusCode ?? 502
        const { location } = response.headers
        if (location !== undefined && status >= 300 && status < 400) {
          response.resume()
          const next = redirected(address, target, location)
          if (!next || redirects === 0) return resolve(problem(502, t('appRun.badRequest'), html))
          const keeps = status === 307 || status === 308
          return resolve(
            this.proxy(
              portId,
              id,
              address,
              next,
              keeps || method === 'HEAD' ? method : 'GET',
              headers,
              keeps ? body : undefined,
              html,
              redirects - 1,
            ),
          )
        }
        const seen = appResponseHeaders(
          Object.entries(response.headers).map(([name, value]) => [
            name,
            Array.isArray(value) ? value.join(', ') : (value ?? ''),
          ]),
        )
        void this.answer(portId, id, new Feed(), response, status, seen).then(resolve, (error) => {
          response.destroy()
          this.options.log('warn', `Could not pass an app's answer on: ${String(error)}`)
          resolve(problem(503, t('appRun.noAnswerNow'), html))
        })
      })
      request.end(bytes ?? undefined)
    })
  }

  /** The start of a body, and a stream for the rest when it has not ended by then. */
  private async answer(
    portId: string,
    id: string,
    feed: Feed,
    body: NodeJS.ReadableStream & { destroy(): unknown },
    status: number,
    headers: Record<string, string>,
  ): Promise<AppResponse> {
    feed.source = {
      close: () => void body.destroy(),
      pause: () => void body.pause(),
      resume: () => void body.resume(),
    }
    body.on('data', (chunk: Buffer) => feed.bytes(chunk))
    body.on('end', () => feed.finish())
    body.on('error', () => feed.finish({ failed: true }))
    body.on('close', () => feed.finish({ failed: true }))
    // The head of an answer that streams goes out before its first bytes do.
    const first = await feed.take(250, LINGER_MS)
    const bytes = first.bytes ?? new ArrayBuffer(0)
    if (first.done && !first.failed) return { status, headers, bytes, stream: null }
    return { status, headers, bytes, stream: this.streams.add(portId, id, feed) }
  }
}

const followKey = (id: string, built: boolean): string => `${built ? 'built' : 'dev'}:${id}`

/** The folders an app's own build writes, whose changes are none of its sources'. */
function outputOf(app: PageApp): string[] {
  return app.kind === 'project' ? [app.manifest.dev?.build?.output ?? 'dist', 'dist'] : []
}

function isBackend(app: PageApp, pathname: string): boolean {
  return (
    app.kind === 'project' &&
    app.manifest.dev?.backend !== undefined &&
    pathname.startsWith(APP_BACKEND_PATH)
  )
}

/** A backend sees its own paths: `/api/items` of the app is its `/items`. */
const backendPath = (pathname: string): string => pathname.slice(APP_BACKEND_PATH.length - 1)

const authorityOf = ({ host, port }: AppAddress): string =>
  host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`

/** Where a redirect leads on the same server, or null when it leads away from it. */
function redirected(address: AppAddress, from: string, location: string): string | null {
  const base = `http://${authorityOf(address)}`
  const next = URL.parse(location, `${base}${from}`)
  if (!next || next.protocol !== 'http:' || next.port !== String(address.port)) return null
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(next.hostname)) return null
  return `${next.pathname}${next.search}`
}

/** The file `name` of the folder, reached by no link out of it and by no hidden name. */
async function fileIn(root: string, name: string): Promise<{ file: string; size: number } | null> {
  const parts = name.split('/')
  if (/[\\\0:]/.test(name) || parts.some((part) => part === '' || part.startsWith('.'))) return null
  const real = await realpath(root).catch(() => null)
  const file = real && (await realpath(path.join(real, name)).catch(() => null))
  if (!real || !file || !isWithin(real, file)) return null
  // A link inside the folder leads to nothing hidden there either.
  if (
    path
      .relative(real, file)
      .split(path.sep)
      .some((part) => part.startsWith('.'))
  )
    return null
  const info = await stat(file).catch(() => null)
  return info?.isFile() ? { file, size: info.size } : null
}

const escape = (text: string): string =>
  text.replace(/[&<>"]/g, (char) => `&#${char.codePointAt(0)};`)

function text(status: number, type: string, body: string): AppResponse {
  return {
    status,
    headers: { 'content-type': type, 'cache-control': 'no-store' },
    bytes: arrayBuffer(Buffer.from(body, 'utf8')),
    stream: null,
  }
}

function problem(status: number, message: string, html = false, help = ''): AppResponse {
  if (!html) return text(status, 'text/plain; charset=utf-8', message)
  return text(
    status,
    HTML,
    '<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
      `<title>${escape(message)}</title><body style="display:grid;place-content:center;` +
      'min-height:90vh;font:14px/1.6 system-ui;text-align:center">' +
      `<h1 style="font-size:16px;margin:0">${escape(message)}</h1><p>${escape(help)}</p>`,
  )
}

const down = (message: string, html: boolean): AppResponse =>
  problem(503, message, html, html ? t('appRun.downHelp') : '')

type PageHandlers = {
  [M in keyof AppPageRequests]: (
    params: AppPageRequests[M]['params'],
    client: { portId: string },
  ) => Promise<AppPageRequests[M]['result']>
}

/** The requests of the clients that show apps, windows and paired devices alike. */
export function appPageHandlers(pages: AppPages): PageHandlers {
  return {
    'apps.open': (params) => pages.open(params),
    'apps.fetch': (params, { portId }) => pages.fetch(portId, params),
    'apps.connect': (params, { portId }) => pages.connect(portId, params),
    'apps.follow': (params, { portId }) => pages.follow(portId, params),
    'apps.next': (params, { portId }) => pages.next(portId, params),
    'apps.send': async (params, { portId }) => pages.send(portId, params),
    'apps.close': async (params, { portId }) => pages.close(portId, params),
  }
}
