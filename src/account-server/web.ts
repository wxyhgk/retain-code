// Serves the hosted web client's build from the account service's own address, with the policies
// the relay serves its copy with: the page reaches nothing but this origin.

import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import {
  ARTIFACT_PERMISSIONS_POLICY,
  SANDBOX_FRAME_PATHS,
  SANDBOX_VIEWER_PREFIX,
  sandboxFrameCsp,
  type SandboxFrameMode,
} from '@shared/artifact-policy'

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

const IMMUTABLE = 'public, max-age=31536000, immutable'

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

const FRAMES = new Map<string, SandboxFrameMode>(
  Object.entries(SANDBOX_FRAME_PATHS).flatMap(([mode, route]) => [
    [route, mode as SandboxFrameMode],
    [`${route}.html`, mode as SandboxFrameMode],
  ]),
)

const PAGE_HEADERS = {
  'content-security-policy': PAGE_CSP,
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'x-frame-options': 'DENY',
}
const COMMON_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }

/** The file a request names inside `root`, or null when it is none or lies outside it. */
async function fileIn(root: string, name: string): Promise<string | null> {
  if (/[\\\0]/.test(name) || name.split('/').some((part) => part.startsWith('.'))) return null
  const real = await realpath(path.join(root, name)).catch(() => null)
  if (!real || !real.startsWith(`${root}${path.sep}`)) return null
  return (await stat(real)).isFile() ? real : null
}

export class WebClient {
  private root: Promise<string | null> | null = null

  /** `folder` holds the hosted build; without one, every page answers 404. */
  constructor(private readonly folder: string | null) {}

  async serve(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' }).end()
      return
    }
    this.root ??= this.folder ? realpath(this.folder).catch(() => null) : Promise.resolve(null)
    const root = await this.root
    if (!root) return notFound(response)
    let name: string
    try {
      name = decodeURIComponent(pathname).slice(1)
    } catch {
      return notFound(response)
    }
    const mode = FRAMES.get(pathname)
    if (mode) {
      const file = await fileIn(root, `${SANDBOX_FRAME_PATHS[mode].slice(1)}.html`)
      if (!file) return notFound(response)
      return this.send(request, response, file, {
        'content-security-policy': sandboxFrameCsp(mode),
        'permissions-policy': ARTIFACT_PERMISSIONS_POLICY,
        'cache-control': 'no-cache',
      })
    }
    if (pathname.startsWith(SANDBOX_VIEWER_PREFIX)) {
      const file = await fileIn(root, name)
      if (!file) return notFound(response)
      return this.send(request, response, file, {
        'access-control-allow-origin': 'null',
        'cross-origin-resource-policy': 'cross-origin',
        'cache-control': 'no-cache',
      })
    }
    const file = name ? await fileIn(root, name) : null
    if (!file && name.startsWith('assets/')) return notFound(response)
    // Every other path is a route of the client's own, such as /pair.
    const shown = file ?? (await fileIn(root, 'index.html'))
    if (!shown) return notFound(response)
    return this.send(request, response, shown, {
      ...PAGE_HEADERS,
      'cache-control': file && name.startsWith('assets/') ? IMMUTABLE : 'no-cache',
      // The media worker under /assets/ serves the whole site.
      ...(name.startsWith('assets/media-worker-') ? { 'service-worker-allowed': '/' } : {}),
    })
  }

  private async send(
    request: IncomingMessage,
    response: ServerResponse,
    file: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const { size } = await stat(file)
    response.writeHead(200, {
      ...COMMON_HEADERS,
      ...headers,
      'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': size,
    })
    if (request.method === 'HEAD') return void response.end()
    const stream = createReadStream(file)
    stream.on('error', () => response.destroy())
    response.on('close', () => stream.destroy())
    stream.pipe(response)
  }
}

function notFound(response: ServerResponse): void {
  response.writeHead(404, { ...COMMON_HEADERS, 'content-type': 'text/plain; charset=utf-8' })
  response.end('Not found')
}
