// The client's end of the port a mini app's page talks over: its requests and WebSockets, each
// passed on to the host the app is on. A page's messages are checked here and again there.

import { APP_PAGE_LIMITS, type AppChange } from '@shared/app-pages'
import { fromBase64, toBase64, type AppAnswers, type AppRequest } from './app-answers'
import { APP_PAGE_STREAMS, parseAppMessage, type ToAppPage } from './app-frame-messages'

export interface AppPortDeps {
  answers: AppAnswers
  request: AppRequest
  /** Whether the page has no address of its own and loads everything over the port. */
  virtual: boolean
  /** It followed a link to another of its pages. */
  navigate(url: string): void
  /** It followed a link to an address on the web. */
  link(url: string): void
}

interface Asked {
  cancelled: boolean
  taken: (() => void) | null
  stream: string | null
}

/** Serves one page over `port`; returns the end of it. */
export function serveAppPort(port: MessagePort, deps: AppPortDeps): () => void {
  const { answers, request } = deps
  const asked = new Map<number, Asked>()
  const sockets = new Map<number, { stream: string | null; sending: Promise<unknown> }>()
  let open = true
  const post = (message: ToAppPage, transfer: Transferable[] = []): void => {
    if (open) port.postMessage(message, transfer)
  }

  async function answer(id: number, read: (entry: Asked) => Promise<void>): Promise<void> {
    const entry: Asked = { cancelled: false, taken: null, stream: null }
    asked.set(id, entry)
    let failed = false
    try {
      await read(entry)
    } catch {
      failed = true
    }
    asked.delete(id)
    if (!entry.cancelled) post({ type: 'end', id, failed })
  }

  const body = async (id: number, entry: Asked, bytes: ArrayBuffer): Promise<void> => {
    if (bytes.byteLength === 0 || entry.cancelled) return
    const taken = new Promise<void>((resolve) => (entry.taken = resolve))
    post({ type: 'body', id, bytes }, [bytes])
    await taken
  }

  async function socket(id: number, url: string, protocols: string[]): Promise<void> {
    const entry = { stream: null as string | null, sending: Promise.resolve() as Promise<unknown> }
    sockets.set(id, entry)
    const closed = (code: number, reason: string): void => {
      if (sockets.delete(id)) post({ type: 'socket-closed', id, code, reason })
    }
    try {
      const { stream, protocol } = await request('apps.connect', {
        id: answers.appId,
        url,
        protocols,
      })
      if (!sockets.has(id)) return void request('apps.close', { stream }).catch(() => {})
      entry.stream = stream
      post({ type: 'socket-open', id, protocol })
      for (;;) {
        const part = await request('apps.next', { stream })
        if (!sockets.has(id)) return
        for (const { text, base64 } of part.messages ?? []) {
          const data = base64 === undefined ? (text ?? '') : fromBase64(base64)
          post({ type: 'socket-message', id, data })
        }
        if (part.done) return closed(part.code ?? 1006, part.reason ?? '')
      }
    } catch {
      closed(1006, '')
    }
  }

  port.onmessage = (event: MessageEvent) => {
    const message = parseAppMessage(event.data)
    if (!message || !open) return
    // On the desktop the page's own origin answers its requests.
    if (!deps.virtual && message.type !== 'socket' && !message.type.startsWith('socket-')) return
    switch (message.type) {
      case 'fetch':
      case 'style': {
        const { id } = message
        if (asked.has(id)) return
        const tooMuch =
          message.type === 'fetch' && (message.body?.byteLength ?? 0) > APP_PAGE_LIMITS.body
        if (asked.size >= 4 * APP_PAGE_STREAMS || tooMuch) {
          return post({ type: 'end', id, failed: true })
        }
        void answer(id, async (entry) => {
          if (message.type === 'style') {
            const css = await answers.style(message.url)
            const headers = { 'content-type': 'text/css; charset=utf-8' }
            post({ type: 'head', id, status: css === null ? 404 : 200, headers })
            return body(id, entry, new TextEncoder().encode(css ?? '').buffer)
          }
          const head = await answers.ask(message)
          entry.stream = head.stream
          if (entry.cancelled) {
            if (head.stream) void request('apps.close', { stream: head.stream }).catch(() => {})
            return
          }
          post({ type: 'head', id, status: head.status, headers: head.headers })
          await body(id, entry, head.bytes)
          for await (const bytes of answers.rest(head)) {
            await body(id, entry, bytes)
            if (entry.cancelled) return
          }
        })
        return
      }
      case 'abort': {
        const entry = asked.get(message.id)
        if (!entry) return
        entry.cancelled = true
        entry.taken?.()
        // It may wait for a part that never comes.
        if (entry.stream) void request('apps.close', { stream: entry.stream }).catch(() => {})
        return
      }
      case 'more':
        asked.get(message.id)?.taken?.()
        return
      case 'socket':
        if (sockets.has(message.id)) return
        if (sockets.size >= APP_PAGE_STREAMS) {
          return post({ type: 'socket-closed', id: message.id, code: 1006, reason: '' })
        }
        void socket(message.id, message.url, message.protocols)
        return
      case 'socket-send': {
        const entry = sockets.get(message.id)
        if (!entry?.stream) return
        const { stream } = entry
        const { data } = message
        // One after another, so they arrive in the order the page sent them.
        entry.sending = entry.sending.then(() =>
          request('apps.send', {
            stream,
            ...(typeof data === 'string' ? { text: data } : { base64: toBase64(data) }),
          }).catch(() => {}),
        )
        return
      }
      case 'socket-close': {
        const entry = sockets.get(message.id)
        sockets.delete(message.id)
        if (!entry?.stream) return
        const { stream } = entry
        void entry.sending.then(() => request('apps.close', { stream }).catch(() => {}))
        return
      }
      case 'navigate':
        return deps.navigate(message.url)
      case 'link':
        return deps.link(message.url)
    }
  }

  return () => {
    open = false
    port.close()
    for (const entry of asked.values()) {
      entry.cancelled = true
      entry.taken?.()
      if (entry.stream) void request('apps.close', { stream: entry.stream }).catch(() => {})
    }
    for (const { stream } of sockets.values()) {
      if (stream) void request('apps.close', { stream }).catch(() => {})
    }
    asked.clear()
    sockets.clear()
  }
}

/**
 * Follows the app's changes until `signal` ends it, also over a connection that comes back: `again`
 * runs then, as the host may have started anew, without the app.
 */
export async function followApp(
  answers: AppAnswers,
  request: AppRequest,
  signal: AbortSignal,
  changed: (change: AppChange) => void,
  again: () => void,
): Promise<void> {
  let followed = false
  while (!signal.aborted) {
    let stream: string | null = null
    const end = (): void => {
      if (stream) void request('apps.close', { stream }).catch(() => {})
    }
    signal.addEventListener('abort', end)
    try {
      ;({ stream } = await request('apps.follow', { id: answers.appId, built: answers.built }))
      if (signal.aborted) end()
      else if (followed) again()
      followed = true
      for (let done = false; !done && !signal.aborted;) {
        const part = await request('apps.next', { stream })
        done = part.done === true
        for (const change of part.changes ?? []) if (!signal.aborted) changed(change)
      }
    } catch {
      // The host is away, or the app may not run yet.
    }
    signal.removeEventListener('abort', end)
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
}
