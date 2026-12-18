// What the account service's parts share of reading a request and answering it.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Refused } from './accounts'

const MAX_BODY = 64 * 1024

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(text)
}

/** The request's bearer token, if it has one. */
export function bearer(request: IncomingMessage): string | undefined {
  return /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1]
}

export async function readBytes(request: IncomingMessage, max = MAX_BODY): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > max) throw new Refused(413, 'too_large', 'The request is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers['content-type'] ?? '')) {
    throw new Refused(415, 'invalid_request', 'This endpoint takes a form')
  }
  return new URLSearchParams((await readBytes(request)).toString('utf8'))
}

export async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    const value = JSON.parse((await readBytes(request)).toString('utf8')) as unknown
    if (typeof value === 'object' && value !== null) return value as Record<string, unknown>
  } catch (error) {
    if (error instanceof Refused) throw error
  }
  throw new Refused(400, 'invalid_request', 'This endpoint takes a JSON object')
}
