// A download over several connections at once, as GitHub gives each only a little from some
// countries. The bytes come out in order, so a caller that appends them to a file can resume it.

import { setTimeout as delay } from 'node:timers/promises'

/** How many connections one download uses. */
export const DOWNLOAD_CONNECTIONS = 8
const PIECE_BYTES = 2 * 1024 * 1024
/** Pieces in memory from the one being read on, so one slow connection does not stop the others. */
const PIECES_AHEAD = 24
/** A connection that gives nothing for this long asks again for the rest of its piece. */
const IDLE_MS = 15_000
const RETRY_MS = 1_000
/** A connection that fails this often in a row, with no byte in between, is given up. */
const TRIES = 3

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/i

export interface ParallelBodyOptions {
  /** The answer to the caller's own request, on connection 0, whose bytes begin at `start`. */
  response: Response
  start: number
  /** The whole file's size, or null when the answer did not say. */
  total: number | null
  url: string
  headers: Record<string, string>
  /** `connection` counts from 0, for a client that would put them all on one connection. */
  fetch(url: string, init: RequestInit, connection: number): Promise<Response>
  signal: AbortSignal
  /** Told of bytes as they arrive on any connection, before they come out in order. */
  onBytes(count: number): void
}

interface Piece {
  /** Where the next byte goes, and where the piece ends. */
  at: number
  end: number
  chunks: Uint8Array[]
}

/** The body's chunks; an abort ends the stream even where the client's own ignores it. */
async function* chunksOf(response: Response, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  if (!response.body) return
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
  const cancel = (): void => void reader.cancel().catch(() => {})
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return
      if (value.byteLength > 0) yield value
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

function canSplit({ response, start, total }: ParallelBodyOptions): boolean {
  const encoding = response.headers.get('content-encoding')
  return (
    total !== null &&
    total - start > PIECE_BYTES &&
    (!encoding || encoding === 'identity') &&
    (response.status === 206 || response.headers.get('accept-ranges') === 'bytes')
  )
}

/** The file's bytes from `start` on, in order, over several connections where the server lets it. */
export async function* parallelBody(options: ParallelBodyOptions): AsyncGenerator<Uint8Array> {
  const { response, start, url, signal, onBytes } = options
  if (!canSplit(options)) {
    for await (const chunk of chunksOf(response, signal)) {
      onBytes(chunk.byteLength)
      yield chunk
    }
    return
  }

  const total = options.total!
  const count = Math.ceil((total - start) / PIECE_BYTES)
  const pieces = new Map<number, Piece>()
  const returned: number[] = []
  const stop = new AbortController()
  let head = 0
  let next = 0
  let working = DOWNLOAD_CONNECTIONS
  let failure: unknown = null
  // Whether the server gave any part it was asked for; some say they do and answer with the whole.
  let gaveParts = false
  // Past the redirect, whose address is only good for a while.
  let address = response.url || url

  let wake = (): void => {}
  let changed = new Promise<void>((resolve) => (wake = resolve))
  const change = (): void => {
    wake()
    changed = new Promise<void>((resolve) => (wake = resolve))
  }
  const onAbort = (): void => {
    stop.abort(signal.reason)
    change()
  }
  signal.addEventListener('abort', onAbort, { once: true })

  const take = (): number | null => {
    const again = returned.sort((a, b) => a - b).shift()
    if (again !== undefined) return again
    if (next >= count || next >= head + PIECES_AHEAD) return null
    const at = start + next * PIECE_BYTES
    pieces.set(next, { at, end: Math.min(at + PIECE_BYTES, total), chunks: [] })
    return next++
  }

  const fill = async (
    piece: Piece,
    connection: number,
    first: Response | null,
    from: string,
  ): Promise<void> => {
    const idle = new AbortController()
    const expire = (): void => idle.abort(new Error(`No data for ${IDLE_MS / 1000} s`))
    let timer = setTimeout(expire, IDLE_MS)
    const either = AbortSignal.any([stop.signal, idle.signal])
    try {
      let answer = first
      if (!answer) {
        const Range = `bytes=${piece.at}-${piece.end - 1}`
        const init = { headers: { ...options.headers, Range }, signal: either }
        answer = await options.fetch(from, init, connection)
        const range = CONTENT_RANGE.exec(answer.headers.get('content-range') ?? '')
        const [at, last, size] = (range ?? []).slice(1).map(Number)
        if (answer.status !== 206 || at !== piece.at || last !== piece.end - 1 || size !== total) {
          void answer.body?.cancel().catch(() => {})
          throw new Error(`The server answered ${answer.status} for a part of the file`)
        }
        gaveParts = true
        address = answer.url || address
      }
      for await (const chunk of chunksOf(answer, either)) {
        clearTimeout(timer)
        timer = setTimeout(expire, IDLE_MS)
        const part = chunk.subarray(0, piece.end - piece.at)
        if (part.byteLength === 0) break
        piece.chunks.push(part)
        piece.at += part.byteLength
        onBytes(part.byteLength)
        change()
        // The first answer goes on to the end of the file. Any other is read to its end, as
        // stopping it would close the connection the next piece can use.
        if (first && piece.at === piece.end) break
      }
      if (piece.at < piece.end) throw new Error('The connection ended early')
    } finally {
      clearTimeout(timer)
    }
  }

  const work = async (connection: number): Promise<void> => {
    let first = connection === 0 ? response : null
    let failures = 0
    while (!stop.signal.aborted) {
      const index = take()
      if (index === null) {
        await changed
        continue
      }
      const piece = pieces.get(index)!
      const before = piece.at
      try {
        await fill(piece, connection, first, failures === 0 ? address : url)
        failures = 0
      } catch (error) {
        if (stop.signal.aborted) return
        first = null
        if (piece.at === piece.end) continue
        returned.push(index)
        failures = piece.at > before ? 1 : failures + 1
        if (failures >= TRIES) {
          working--
          failure = error
          change()
          return
        }
        change()
        await delay(RETRY_MS * failures, undefined, {
          signal: stop.signal,
        }).catch(() => {})
      }
      first = null
    }
  }

  let position = start
  try {
    for (let i = 0; i < DOWNLOAD_CONNECTIONS; i++) void work(i)
    for (; head < count; head++) {
      for (;;) {
        signal.throwIfAborted()
        const piece = pieces.get(head)
        const chunk = piece?.chunks.shift()
        if (chunk) {
          position += chunk.byteLength
          yield chunk
        } else if (piece && piece.at === piece.end) {
          break
        } else if (working === 0) {
          if (gaveParts) throw failure
          yield* rest(options, position)
          return
        } else {
          await changed
        }
      }
      pieces.delete(head)
      change()
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    stop.abort()
    change()
  }
}

/** The file from `position` on, from a server that only ever gives the whole. */
async function* rest(
  { url, headers, fetch, signal, onBytes }: ParallelBodyOptions,
  position: number,
): AsyncGenerator<Uint8Array> {
  const response = await fetch(url, { headers, signal }, 0)
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`The server answered ${response.status}`)
  }
  let skip = position
  for await (const chunk of chunksOf(response, signal)) {
    const part = chunk.subarray(skip)
    skip -= chunk.byteLength - part.byteLength
    if (part.byteLength === 0) continue
    onBytes(part.byteLength)
    yield part
  }
}
