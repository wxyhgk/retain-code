// Runs first in a mini app's page, before its own scripts. Its WebSockets go over the client's
// port, so hot reload and a backend's sockets work without the page reaching any address. In the
// web client, where the page has no address of its own, the rest it loads does too: fetch,
// XMLHttpRequest, EventSource, media, style sheets and links. Bundled on its own.

import {
  APP_HELLO,
  APP_PORT,
  type AppShimConfig,
  type FromAppPage,
  type ToAppPage,
} from './app-frame-messages'

interface Answer {
  head(status: number, headers: Record<string, string>): void
  body(bytes: ArrayBuffer): void
  end(failed: boolean): void
}

interface Socket {
  open(protocol: string): void
  message(data: string | ArrayBuffer): void
  closed(code: number, reason: string): void
}

export function start(config: AppShimConfig): void {
  // Taken before the page's own scripts run, which may replace them.
  const NativeRequest = window.Request
  const NativeResponse = window.Response
  const NativeHeaders = window.Headers
  const NativeBlob = window.Blob
  const nativeFetch = window.fetch.bind(window)
  const createObjectUrl = URL.createObjectURL.bind(URL)
  const { parent } = window
  const base = new URL(config.url, 'http://app.invalid')

  const answers = new Map<number, Answer>()
  const sockets = new Map<number, Socket>()
  const queued: FromAppPage[] = []
  let port: MessagePort | null = null
  let last = 0

  function post(message: FromAppPage, transfer: Transferable[] = []): void {
    if (port) port.postMessage(message, transfer)
    else queued.push(message)
  }

  function received(message: ToAppPage): void {
    const answer = answers.get(message.id)
    const socket = sockets.get(message.id)
    switch (message.type) {
      case 'head':
        answer?.head(message.status, message.headers)
        break
      case 'body':
        answer?.body(message.bytes)
        break
      case 'end':
        answers.delete(message.id)
        answer?.end(message.failed)
        break
      case 'socket-open':
        socket?.open(message.protocol)
        break
      case 'socket-message':
        socket?.message(message.data)
        break
      case 'socket-closed':
        sockets.delete(message.id)
        socket?.closed(message.code, message.reason)
    }
  }

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== parent || port || event.data !== APP_PORT) return
    event.stopImmediatePropagation()
    port = event.ports[0] ?? null
    if (!port) return
    port.onmessage = (message: MessageEvent) => received(message.data as ToAppPage)
    for (const message of queued.splice(0)) port.postMessage(message)
  })
  parent.postMessage(APP_HELLO, '*')

  /** The path and query on the app's origin a URL of the page names, or null for another place. */
  function own(raw: string | URL): string | null {
    const text = String(raw).trim()
    if (text === '' || text.startsWith('#')) return null
    const url = URL.parse(text, config.virtual ? base : location.href)
    if (!url) return null
    if (url.origin === base.origin) return url.pathname + url.search
    // A socket's scheme is never the page's own.
    const same = url.protocol === location.protocol || /^wss?:$/.test(url.protocol)
    if (!same || url.host !== location.host) return null
    // What was resolved against the frame's own address names a file beside the page.
    const beside = config.virtual && /^\/_kettu\/(.*)$/.exec(url.pathname)
    if (!beside) return url.pathname + url.search
    const from = new URL(beside[1]!, base)
    return from.pathname + url.search
  }

  class AppSocket extends EventTarget {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    readonly CONNECTING = 0
    readonly OPEN = 1
    readonly CLOSING = 2
    readonly CLOSED = 3
    readyState = 0
    protocol = ''
    binaryType: BinaryType = 'blob'
    readonly extensions = ''
    readonly bufferedAmount = 0
    readonly url: string
    onopen: ((event: Event) => void) | null = null
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: ((event: Event) => void) | null = null
    onclose: ((event: CloseEvent) => void) | null = null
    private readonly id = ++last

    constructor(url: string | URL, protocols: string | string[] = []) {
      super()
      const path = own(url)
      this.url = String(url)
      for (const type of ['open', 'message', 'error', 'close'] as const) {
        this.addEventListener(type, (event) => {
          const handler = this[`on${type}`] as ((event: Event) => void) | null
          if (typeof handler === 'function') handler.call(this, event)
        })
      }
      const ended = (code: number, reason: string): void => {
        if (this.readyState === 3) return
        const opened = this.readyState !== 0
        this.readyState = 3
        if (!opened || code === 1006) this.dispatchEvent(new Event('error'))
        this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean: code !== 1006 }))
      }
      if (path === null) {
        // Another address, which the page's policy refuses anyway.
        setTimeout(() => ended(1006, ''))
        return
      }
      sockets.set(this.id, {
        open: (protocol) => {
          if (this.readyState !== 0) return
          this.readyState = 1
          this.protocol = protocol
          this.dispatchEvent(new Event('open'))
        },
        message: (data) => {
          if (this.readyState !== 1) return
          const value =
            typeof data === 'string' || this.binaryType === 'arraybuffer'
              ? data
              : new NativeBlob([data])
          this.dispatchEvent(new MessageEvent('message', { data: value }))
        },
        closed: ended,
      })
      post({
        type: 'socket',
        id: this.id,
        url: path,
        protocols: typeof protocols === 'string' ? [protocols] : [...protocols],
      })
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (this.readyState === 0) throw new DOMException('Still connecting', 'InvalidStateError')
      if (this.readyState !== 1) return
      if (typeof data === 'string') return post({ type: 'socket-send', id: this.id, data })
      void new NativeResponse(data as BodyInit)
        .arrayBuffer()
        .then((bytes) => post({ type: 'socket-send', id: this.id, data: bytes }, [bytes]))
    }

    close(code = 1000, reason = ''): void {
      if (this.readyState >= 2) return
      this.readyState = 2
      post({ type: 'socket-close', id: this.id })
      sockets.delete(this.id)
      setTimeout(() => {
        this.readyState = 3
        this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean: true }))
      })
    }
  }
  window.WebSocket = AppSocket as unknown as typeof WebSocket

  if (!config.virtual) return

  /** One request over the port. */
  function ask(
    request: Omit<Extract<FromAppPage, { type: 'fetch' }>, 'id' | 'type'>,
    answer: Answer,
  ): () => void {
    const id = ++last
    answers.set(id, {
      ...answer,
      body: (bytes) => {
        answer.body(bytes)
        post({ type: 'more', id })
      },
    })
    post({ type: 'fetch', id, ...request }, request.body ? [request.body] : [])
    return () => {
      if (answers.delete(id)) post({ type: 'abort', id })
    }
  }

  async function appFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = own(input instanceof NativeRequest ? input.url : input)
    if (url === null) return nativeFetch(input, init)
    // A request of the page's own address, which takes what any fetch does.
    const request = new NativeRequest(
      input instanceof NativeRequest ? input : new URL(url, location.href),
      init,
    )
    request.signal.throwIfAborted()
    const body = request.body || init?.body ? await request.arrayBuffer() : undefined
    const { promise, resolve, reject } = Promise.withResolvers<Response>()
    let stream: ReadableStreamDefaultController<Uint8Array> | null = null
    const cancel = ask(
      {
        url,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        ...(body && body.byteLength > 0 ? { body } : {}),
      },
      {
        head: (status, headers) => {
          const empty = [101, 204, 205, 304].includes(status) || request.method === 'HEAD'
          const readable = new ReadableStream<Uint8Array>({
            start: (controller) => void (stream = controller),
            cancel: () => cancel(),
          })
          const response = new NativeResponse(empty ? null : readable, {
            status: status < 200 ? 200 : status,
            headers: new NativeHeaders(headers),
          })
          Object.defineProperty(response, 'url', { value: location.origin + url })
          resolve(response)
        },
        body: (bytes) => stream?.enqueue(new Uint8Array(bytes)),
        end: (failed) => {
          const error = new TypeError('Failed to fetch')
          if (failed) {
            stream?.error(error)
            reject(error)
          } else {
            stream?.close()
          }
        },
      },
    )
    request.signal.addEventListener('abort', () => {
      cancel()
      reject(request.signal.reason as Error)
      try {
        stream?.error(request.signal.reason)
      } catch {
        // It had ended.
      }
    })
    return promise
  }
  window.fetch = appFetch

  // XMLHttpRequest, for the libraries that use it: asynchronous requests of the app's own.
  const open = XMLHttpRequest.prototype.open
  window.XMLHttpRequest = class extends XMLHttpRequest {
    private ours: { url: string; method: string; headers: Headers } | null = null
    private abortOurs: AbortController | null = null

    override open(
      method: string,
      url: string | URL,
      async = true,
      ...rest: (string | null)[]
    ): void {
      const path = own(url)
      this.ours = path === null ? null : { url: path, method, headers: new NativeHeaders() }
      if (!this.ours) return open.call(this, method, url, async, ...(rest as [string?, string?]))
      this.set({ readyState: 1, status: 0, response: '', responseText: '' })
      this.dispatchEvent(new Event('readystatechange'))
    }

    override setRequestHeader(name: string, value: string): void {
      if (this.ours) this.ours.headers.append(name, value)
      else super.setRequestHeader(name, value)
    }

    override send(body?: Document | XMLHttpRequestBodyInit | null): void {
      const { ours } = this
      if (!ours) return super.send(body)
      const abort = (this.abortOurs = new AbortController())
      const ended = (type: string): void => {
        this.set({ readyState: 4 })
        this.dispatchEvent(new Event('readystatechange'))
        this.dispatchEvent(new ProgressEvent(type))
        this.dispatchEvent(new ProgressEvent('loadend'))
      }
      const timer = this.timeout > 0 ? setTimeout(() => abort.abort('timeout'), this.timeout) : 0
      appFetch(ours.url, {
        method: ours.method,
        headers: ours.headers,
        signal: abort.signal,
        ...(body && !/^(?:get|head)$/i.test(ours.method) ? { body: body as BodyInit } : {}),
      })
        .then(async (response) => {
          this.getResponseHeader = (name) => response.headers.get(name)
          this.getAllResponseHeaders = () =>
            [...response.headers].map(([name, value]) => `${name}: ${value}\r\n`).join('')
          const { status } = response
          this.set({ readyState: 2, status, responseURL: location.origin + ours.url })
          this.dispatchEvent(new Event('readystatechange'))
          const type = this.responseType
          if (type === 'arraybuffer') this.set({ response: await response.arrayBuffer() })
          else if (type === 'blob') this.set({ response: await response.blob() })
          else {
            const text = await response.text()
            if (type === 'json') {
              let response: unknown = null
              try {
                response = JSON.parse(text)
              } catch {
                // The browser's own gives null too.
              }
              this.set({ response })
            } else {
              this.set({ response: text, responseText: text })
            }
          }
          ended('load')
        })
        .catch(() => {
          if (!abort.signal.aborted) ended('error')
          else ended(abort.signal.reason === 'timeout' ? 'timeout' : 'abort')
        })
        .finally(() => clearTimeout(timer))
    }

    override abort(): void {
      if (this.ours) this.abortOurs?.abort('abort')
      else super.abort()
    }

    private set(values: Record<string, unknown>): void {
      for (const [name, value] of Object.entries(values)) {
        Object.defineProperty(this, name, { configurable: true, get: () => value })
      }
    }
  }

  const NativeEventSource = window.EventSource
  class AppEventSource extends EventTarget {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    readonly CONNECTING = 0
    readonly OPEN = 1
    readonly CLOSED = 2
    readyState = 0
    readonly withCredentials = false
    onopen: ((event: Event) => void) | null = null
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: ((event: Event) => void) | null = null
    private readonly stop = new AbortController()
    private lastId = ''
    private retryMs = 3_000

    constructor(readonly url: string) {
      super()
      for (const type of ['open', 'message', 'error'] as const) {
        this.addEventListener(type, (event) => {
          const handler = this[`on${type}`] as ((event: Event) => void) | null
          if (typeof handler === 'function') handler.call(this, event)
        })
      }
      void this.run()
    }

    close(): void {
      this.readyState = 2
      this.stop.abort()
    }

    private async run(): Promise<void> {
      while (this.readyState !== 2) {
        try {
          const response = await appFetch(this.url, {
            signal: this.stop.signal,
            headers: {
              accept: 'text/event-stream',
              ...(this.lastId ? { 'last-event-id': this.lastId } : {}),
            },
          })
          const type = response.headers.get('content-type') ?? ''
          if (!response.ok || !type.startsWith('text/event-stream')) {
            this.readyState = 2
            this.dispatchEvent(new Event('error'))
            return
          }
          this.readyState = 1
          this.dispatchEvent(new Event('open'))
          await this.read(response.body!.pipeThrough(new TextDecoderStream() as never))
        } catch {
          // Connects again below.
        }
        if ((this.readyState as number) === 2) return
        this.readyState = 0
        this.dispatchEvent(new Event('error'))
        await new Promise((resolve) => setTimeout(resolve, this.retryMs))
      }
    }

    private async read(body: ReadableStream<string>): Promise<void> {
      const reader = body.getReader()
      let rest = ''
      let data: string[] = []
      let type = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        const lines = (rest + value).split(/\r\n|\n|\r(?!$)/)
        rest = lines.pop()!
        for (const line of lines) {
          if (line === '') {
            if (data.length > 0) {
              const init = { data: data.join('\n'), lastEventId: this.lastId }
              this.dispatchEvent(new MessageEvent(type || 'message', init))
            }
            data = []
            type = ''
            continue
          }
          const [, field, text = ''] = /^([^:]*)(?::\s?(.*))?$/.exec(line) ?? []
          if (field === 'data') data.push(text)
          else if (field === 'event') type = text
          else if (field === 'id') this.lastId = text
          else if (field === 'retry' && /^\d+$/.test(text)) this.retryMs = Number(text)
        }
      }
    }
  }
  window.EventSource = new Proxy(NativeEventSource, {
    construct: (target, [url, init]: [string | URL, EventSourceInit?]) =>
      own(url) === null ? new target(url, init) : new AppEventSource(String(url)),
  })

  // Storage, which a page without an origin is refused: kept while the page is open.
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    const held = new Map<string, string>()
    const storage = {
      get length() {
        return held.size
      },
      key: (index: number) => [...held.keys()][index] ?? null,
      getItem: (key: string) => held.get(String(key)) ?? null,
      setItem: (key: string, value: string) => void held.set(String(key), String(value)),
      removeItem: (key: string) => void held.delete(String(key)),
      clear: () => held.clear(),
    }
    const value = new Proxy(storage, {
      get: (target, key) =>
        key in target || typeof key === 'symbol'
          ? (target[key as keyof typeof target] as unknown)
          : held.get(key),
      set: (_, key, text) => {
        held.set(String(key), String(text))
        return true
      },
      deleteProperty: (_, key) => {
        held.delete(String(key))
        return true
      },
      ownKeys: () => [...held.keys()],
      getOwnPropertyDescriptor: (_, key) =>
        held.has(String(key))
          ? { value: held.get(String(key)), configurable: true, enumerable: true, writable: true }
          : undefined,
    })
    Object.defineProperty(window, name, { configurable: true, value })
  }
  Object.defineProperty(document, 'cookie', { configurable: true, get: () => '', set: () => {} })

  // The page's address is its own path where the browser lets it be, for a router in it; where a
  // change of address is refused, the state alone changes.
  const { history } = window
  for (const name of ['pushState', 'replaceState'] as const) {
    const native = history[name].bind(history)
    history[name] = (state: unknown, title: string, url?: string | URL | null) => {
      const path = url === undefined || url === null ? null : own(url)
      try {
        native(state, title, path ?? url)
      } catch {
        native(state, title)
      }
    }
  }
  history.replaceState(history.state, '', config.url)

  // Media and style sheets set by the page's scripts.
  const assets = new Map<string, Promise<string | null>>()
  function asset(url: string, style: boolean): Promise<string | null> {
    const key = `${style ? 'style' : 'file'} ${url}`
    let found = assets.get(key)
    if (!found) {
      found = new Promise<string | null>((resolve) => {
        const parts: ArrayBuffer[] = []
        let status = 0
        let type = style ? 'text/css' : 'application/octet-stream'
        const id = ++last
        answers.set(id, {
          head: (code, headers) => {
            status = code
            type = headers['content-type'] ?? type
          },
          body: (bytes) => {
            parts.push(bytes)
            post({ type: 'more', id })
          },
          end: (failed) =>
            resolve(
              failed || status < 200 || status >= 300
                ? null
                : createObjectUrl(new NativeBlob(parts, { type })),
            ),
        })
        post(
          style
            ? { type: 'style', id, url }
            : { type: 'fetch', id, url, method: 'GET', headers: { accept: '*/*' } },
        )
      })
      assets.set(key, found)
    }
    return found
  }

  const MEDIA = 'img,source,video,audio,track,input,image,link'
  const setAttribute = Element.prototype.setAttribute
  const wanted = new WeakMap<Element, Map<string, string>>()
  /** Loads what the element's attribute names, when that is the app's own; whether it is. */
  function load(element: Element, name: string, raw: string): boolean {
    const tag = element.localName
    const link = tag === 'link'
    if (!(link ? name === 'href' : /^(?:src|poster|href|xlink:href)$/.test(name))) return false
    if (!MEDIA.split(',').includes(tag)) return false
    const url = own(raw)
    if (url === null) return false
    // Its modules are in the page already.
    const rel = element.getAttribute('rel')?.toLowerCase() ?? ''
    if (link && /preload/.test(rel)) return true
    let names = wanted.get(element)
    if (!names) wanted.set(element, (names = new Map()))
    names.set(name, url)
    void asset(url, link && rel.includes('stylesheet')).then((found) => {
      if (names.get(name) !== url) return
      if (found) setAttribute.call(element, name, found)
      else element.dispatchEvent(new Event('error'))
    })
    return true
  }
  Element.prototype.setAttribute = function (name: string, value: string): void {
    const lower = String(name).toLowerCase()
    wanted.get(this)?.delete(lower)
    if (!load(this, lower, String(value))) setAttribute.call(this, name, value)
  }
  for (const [type, name] of [
    [HTMLImageElement, 'src'],
    [HTMLMediaElement, 'src'],
    [HTMLSourceElement, 'src'],
    [HTMLVideoElement, 'poster'],
    [HTMLLinkElement, 'href'],
  ] as const) {
    const native = Object.getOwnPropertyDescriptor(type.prototype, name)!
    Object.defineProperty(type.prototype, name, {
      ...native,
      set(this: Element, value: string) {
        this.setAttribute(name, value)
      },
    })
  }
  // What markup brought in, which set no attribute.
  const scan = (element: Element): void => {
    for (const name of ['src', 'poster', 'href', 'xlink:href']) {
      const raw = element.getAttribute(name)
      if (raw !== null && !wanted.get(element)?.has(name)) load(element, name, raw)
    }
  }
  new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        if (!(node instanceof Element)) continue
        if (node.matches(MEDIA)) scan(node)
        for (const element of node.querySelectorAll(MEDIA)) scan(element)
      }
    }
  }).observe(document, { childList: true, subtree: true })

  // Links, which would take the frame to an address the app does not have.
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return
    const target = event.target instanceof Element ? event.target.closest('a[href]') : null
    const href = target?.getAttribute('href')
    if (!target || !href || href.startsWith('#')) return
    const url = own(href)
    if (url === null) {
      const away = URL.parse(href, base)
      if (away?.protocol !== 'http:' && away?.protocol !== 'https:') return
      event.preventDefault()
      post({ type: 'link', url: away.href })
      return
    }
    event.preventDefault()
    if (!target.hasAttribute('download')) return post({ type: 'navigate', url })
    void asset(url, false).then((found) => {
      if (!found) return
      const link = document.createElement('a')
      setAttribute.call(link, 'href', found)
      link.download = target.getAttribute('download') || url.split('?')[0]!.split('/').pop()!
      link.click()
    })
  })
}
