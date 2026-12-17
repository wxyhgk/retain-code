// The HTTP side of a self-hosted account service: the part of the Kettu account API its clients
// need to sign in with a password and to use the relay, the relay itself under the same address,
// and the web client. Everything else a client may ask for answers 404.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { Accounts, clientFields, Refused, type Caller, type Tokens } from './accounts'
import { AttemptLimit } from './limits'
import { proxyToRelay, tunnelToRelay, type RelaySigner } from './relay'
import type { WebClient } from './web'

const MAX_BODY = 64 * 1024
const SYNC_PATH = '/api/v1/sync/'

export interface AccountServerOptions {
  accounts: Accounts
  signer: RelaySigner
  /** Where the relay listens, such as `http://127.0.0.1:8798`. */
  relay: URL
  web: WebClient
  /** Whether a reverse proxy in front names the client in `X-Forwarded-For`. */
  trustProxy: boolean
  log(level: 'info' | 'warn', message: string): void
  now?: () => number
}

export function accountServer(options: AccountServerOptions): Server {
  const { accounts, signer, relay } = options
  const now = options.now ?? Date.now
  // Guesses at one account from one address, and all guesses from one address.
  const perAccount = new AttemptLimit(10, 15 * 60_000, now)
  const perAddress = new AttemptLimit(50, 15 * 60_000, now)

  const addressOf = (request: IncomingMessage): string => {
    const direct = request.socket.remoteAddress ?? 'unknown'
    if (!options.trustProxy) return direct
    const header = request.headers['x-forwarded-for']
    const last = (Array.isArray(header) ? header.join(',') : (header ?? '')).split(',').at(-1)
    return last?.trim() || direct
  }

  const callerOf = (request: IncomingMessage): Caller => {
    const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1]
    const caller = accounts.caller(token)
    if (!caller) throw new Refused(401, 'invalid_token', 'Sign in again')
    return caller
  }

  /** Runs `attempt`, counting it against the limits only when the password was wrong. */
  const guarded = async <T>(
    request: IncomingMessage,
    email: string,
    attempt: () => Promise<T>,
  ): Promise<T> => {
    const address = addressOf(request)
    const account = `${address}\0${email.trim().toLowerCase().slice(0, 254)}`
    const wait = Math.max(perAccount.wait(account), perAddress.wait(address))
    if (wait > 0) {
      throw new Refused(429, 'too_many_attempts', 'Too many attempts; try again later', {
        interval: Math.ceil(wait / 1000),
      })
    }
    // Counted before the slow check, so guesses sent at once are counted too.
    perAccount.add(account)
    perAddress.add(address)
    const result = await attempt()
    perAccount.clear(account)
    perAddress.undo(address)
    return result
  }

  const token = async (request: IncomingMessage): Promise<unknown> => {
    const form = await readForm(request)
    const clientId = form.get('client_id') ?? ''
    switch (form.get('grant_type')) {
      case 'refresh_token':
        return tokenAnswer(accounts.refresh(clientId, form.get('refresh_token')))
      case 'password': {
        const email = form.get('username') ?? ''
        const signedIn = await guarded(request, email, () =>
          accounts.signIn({
            email,
            key: form.get('password'),
            clientId,
            client: clientFields(clientId, form.get('client_info')),
          }),
        )
        return { ...tokenAnswer(signedIn), account_key: signedIn.sealedKey }
      }
      default:
        throw new Refused(400, 'unsupported_grant_type', 'This server signs in with a password')
    }
  }

  const routes: Record<string, (request: IncomingMessage) => unknown> = {
    'GET /api/v1/server': () => ({
      service: 'kettu-account',
      version: 1,
      password: true,
      signUp: accounts.signUp(),
    }),
    'POST /api/oauth/token': token,
    'POST /api/oauth/revoke': async (request) => {
      const form = await readForm(request)
      accounts.revoke(form.get('client_id') ?? '', form.get('token'))
      return {}
    },
    'POST /api/v1/accounts': async (request) => {
      const form = await readForm(request)
      const clientId = form.get('client_id') ?? ''
      const email = form.get('email') ?? ''
      const tokens = await guarded(request, email, () =>
        accounts.register({
          email,
          key: form.get('password'),
          sealedKey: form.get('account_key'),
          code: form.get('code'),
          clientId,
          client: clientFields(clientId, form.get('client_info')),
        }),
      )
      options.log('info', 'Made a new account')
      return tokenAnswer(tokens)
    },
    'GET /api/v1/me': (request) => me(accounts, callerOf(request)),
    'GET /api/v1/me/key': (request) => ({ accountKey: accounts.sealedKey(callerOf(request)) }),
    'POST /api/v1/me/password': async (request) => {
      const caller = callerOf(request)
      const form = await readForm(request)
      await guarded(request, caller.email, () =>
        accounts.changePassword(caller, {
          key: form.get('password'),
          newKey: form.get('new_password'),
          sealedKey: form.get('account_key'),
        }),
      )
      return {}
    },
    'GET /api/v1/me/clients': (request) => ({ clients: accounts.clients(callerOf(request)) }),
    'PATCH /api/v1/me/clients/current': async (request) => {
      accounts.updateClient(callerOf(request), await readJson(request))
      return {}
    },
    'POST /api/v1/me/clients/daemon': async (request) => {
      const caller = callerOf(request)
      const body = await readJson(request)
      const { familyId, ...tokens } = accounts.delegate(caller, body.client_info)
      const { account, subscription } = me(accounts, caller)
      return { familyId, ...tokenAnswer(tokens), account, subscription }
    },
    'POST /api/v1/relay/token': (request) => signer.token(callerOf(request), now()),
  }

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = URL.parse(request.url ?? '/', 'http://localhost')
    if (!url) throw new Refused(400, 'invalid_request', 'Not a path')
    const { pathname, search } = url
    if (pathname === '/v1' || pathname.startsWith('/v1/') || pathname.startsWith('/hooks/')) {
      return proxyToRelay(relay, `${pathname}${search}`, request, response, addressOf(request))
    }
    if (pathname.startsWith(SYNC_PATH)) {
      // The relay keeps the encrypted items of each account, and takes the same requests.
      const { token } = signer.token(callerOf(request), now())
      const target = `/v1/sync/${pathname.slice(SYNC_PATH.length)}${search}`
      return proxyToRelay(relay, target, request, response, addressOf(request), {
        authorization: `Bearer ${token}`,
      })
    }
    if (!pathname.startsWith('/api/')) return options.web.serve(request, response, pathname)
    const ended = /^\/api\/v1\/me\/clients\/([0-9a-f-]{36})$/.exec(pathname)?.[1]
    if (ended && request.method === 'DELETE') {
      const found = accounts.endFamily(callerOf(request), ended)
      if (!found) throw new Refused(404, 'not_found', 'No such sign-in')
      return sendJson(response, 200, {})
    }
    const key = `${request.method} ${pathname}`
    const route = Object.hasOwn(routes, key) ? routes[key] : undefined
    if (!route) throw new Refused(404, 'not_found', 'This server has no such endpoint')
    sendJson(response, 200, await route(request))
  }

  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      if (response.headersSent) return void response.destroy()
      if (error instanceof Refused) {
        return sendJson(response, error.status, {
          error: error.code,
          error_description: error.message,
          ...error.extra,
        })
      }
      options.log('warn', `${request.method} failed: ${(error as Error).message}`)
      sendJson(response, 500, { error: 'server_error' })
    })
  })
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!request.url?.startsWith('/v1/')) return void socket.destroy()
    tunnelToRelay(relay, request, socket, head, addressOf(request))
  })
  return server
}

function tokenAnswer(tokens: Tokens): Record<string, unknown> {
  return {
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    token_type: 'Bearer',
    expires_in: tokens.expiresIn,
  }
}

function me(accounts: Accounts, caller: Caller) {
  return {
    account: { id: caller.accountId, email: caller.email, name: null, avatarUrl: null },
    subscription: { status: 'none' },
    usage: { devices: accounts.clients(caller).length, storageBytes: 0 },
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(text)
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) throw new Refused(413, 'too_large', 'The request is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers['content-type'] ?? '')) {
    throw new Refused(415, 'invalid_request', 'This endpoint takes a form')
  }
  return new URLSearchParams(await readBody(request))
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    const value = JSON.parse(await readBody(request)) as unknown
    if (typeof value === 'object' && value !== null) return value as Record<string, unknown>
  } catch (error) {
    if (error instanceof Refused) throw error
  }
  throw new Refused(400, 'invalid_request', 'This endpoint takes a JSON object')
}
