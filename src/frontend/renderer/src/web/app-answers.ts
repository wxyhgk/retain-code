// Reads what a mini app's page asks for from the host the app is on, a part at a time: the start of
// an answer comes with the request, and the rest is pulled as the page takes it.

import type { AppPageRequests, AppResponse } from '@shared/app-pages'
import type { ReadAppFile } from './app-html'

export type AppRequest = <M extends keyof AppPageRequests>(
  method: M,
  params: AppPageRequests[M]['params'],
) => Promise<AppPageRequests[M]['result']>

export interface AppAsk {
  url: string
  method: string
  headers: Record<string, string>
  body?: ArrayBuffer | null
}

/** The most one document, module or style sheet may hold. */
const WHOLE_BYTES = 32 * 1024 * 1024

export function toBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes)
  let binary = ''
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode(...view.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

export function fromBase64(text: string): ArrayBuffer {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0)).buffer
}

export class AppAnswers {
  constructor(
    readonly appId: string,
    /** The project's build rather than its dev server. */
    readonly built: boolean,
    private readonly request: AppRequest,
  ) {}

  ask({ url, method, headers, body }: AppAsk): Promise<AppResponse> {
    return this.request('apps.fetch', {
      id: this.appId,
      url,
      method,
      headers,
      ...(body && body.byteLength > 0 ? { body: toBase64(body) } : {}),
      built: this.built,
    })
  }

  /** The parts after the first, until the answer ends; throws when it broke off. */
  async *rest(answer: AppResponse): AsyncGenerator<ArrayBuffer> {
    if (answer.stream === null) return
    let done = false
    try {
      while (!done) {
        const part = await this.request('apps.next', { stream: answer.stream })
        done = part.done === true
        if (part.bytes && part.bytes.byteLength > 0) yield part.bytes
        if (part.failed) throw new Error('The answer broke off')
      }
    } finally {
      if (!done) void this.request('apps.close', { stream: answer.stream }).catch(() => {})
    }
  }

  async whole(answer: AppResponse): Promise<Uint8Array> {
    const parts = [new Uint8Array(answer.bytes)]
    let size = parts[0]!.byteLength
    for await (const bytes of this.rest(answer)) {
      parts.push(new Uint8Array(bytes))
      size += bytes.byteLength
      if (size > WHOLE_BYTES) throw new Error('The answer is too large')
    }
    const out = new Uint8Array(size)
    let at = 0
    for (const part of parts) {
      out.set(part, at)
      at += part.byteLength
    }
    return out
  }

  /** A file of the app by its path without the first slash, or null for none. */
  readonly file: ReadAppFile = async (path) => {
    const url = `/${path.split('/').map(encodeURIComponent).join('/')}`
    const answer = await this.ask({ url, method: 'GET', headers: { accept: '*/*' } })
    if (answer.status !== 200) {
      if (answer.stream) void this.request('apps.close', { stream: answer.stream }).catch(() => {})
      return null
    }
    const type = answer.headers['content-type'] ?? 'application/octet-stream'
    return { bytes: await this.whole(answer), type }
  }

  /** A style sheet with what it names inside. */
  async style(url: string): Promise<string | null> {
    const { appStyle } = await import('./app-html')
    return appStyle(decodeURIComponent(url.split('?')[0]!).slice(1), this.file)
  }
}
