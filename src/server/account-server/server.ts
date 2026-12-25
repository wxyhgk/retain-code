// The HTTP side of a self-hosted account service: the part of the Kettu account API its clients
// need to sign in with a password and to use the relay, the relay itself under the same address,
// run beside this service or inside it, and the web client. Everything else a client may ask for
// answers 404.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { PUSH_PATH } from '@shared/remote/push'
import { Accounts, clientFields, Refused, type Caller, type Tokens } from './accounts'
import { bearer, readForm, readJson, sendJson } from './http'
import { AttemptLimit } from './limits'
import type { PushGateway } from './push-gateway'
import { proxyToRelay, tunnelToRelay, type RelaySigner } from './relay'
import type { RelayHub } from './relay-hub'
import { SnapshotStore } from './snapshots'
import type { SyncStore } from './sync-store'
import type { WebClient } from './web'

export { SnapshotStore }

const SYNC_PATH = '/api/v1/sync/'
const RELAY_SYNC_PATH = '/v1/sync/'
/** Where a computer waits for the webhooks a relay program takes for it. */
const WEBHOOKS_PATH = '/v1/host'

/** The relay run inside this service. */
export interface OwnRelay {
  hub: RelayHub
  /**
   * The encrypted items a relay keeps, or the address of the relay program that keeps them, and
   * takes the webhooks, beside this service.
   */
  sync: SyncStore | URL
}

/** The computer this service runs on, when it is one of the account's: `kettu serve`. */
export interface ThisComputer {
  /** The X25519 key a client seals the account's keys to, in base64url. */
  key: string
  /** Its installation id, whose sign-in a new password leaves alone. */
  deviceId: string
  /** Signs the computer in to the caller's account with the keys sealed to it. */
  join(caller: Caller, sealed: unknown): Promise<void>
}

export interface AccountServerOptions {
  accounts: Accounts
  signer: RelaySigner
  /** Where the relay listens, such as `http://127.0.0.1:8798`, or the one inside this service. */
  relay: URL | OwnRelay
  computer?: ThisComputer
  /** Sends the hosts' notifications to the user's own build of the phone app. */
  push?: PushGateway
  /** Keeps the encrypted snapshots behind the links the accounts made. */
  snapshots?: SnapshotStore
  web: WebClient
  /** Whether a reverse proxy in front names the client in `X-Forwarded-For`. */
  trustProxy: boolean
  log(level: 'info' | 'warn', message: string): void
  now?: () => number
}

export function accountServer(options: AccountServerOptions): Server {
  const { accounts, signer, relay, computer, push, snapshots } = options
  const own = relay instanceof URL ? null : relay
  const store = own && !(own.sync instanceof URL) ? own.sync : null
  /** The relay program beside this service, for all it does or for what the own one leaves it. */
  const beside = relay instanceof URL ? relay : relay.sync instanceof URL ? relay.sync : null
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
    const caller = accounts.caller(bearer(request))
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
      ...(computer ? { computer: computer.key } : {}),
      ...(snapshots ? { snapshots: true } : {}),
    }),
    'POST /api/oauth/token': token,
    'POST /api/oauth/revoke': async (request) => {
      const form = await readForm(request)
      accounts.revoke(form.get('client_id') ?? '', form.get('token'))
      own?.hub.sweep()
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
        accounts.changePassword(
          caller,
          {
            key: form.get('password'),
            newKey: form.get('new_password'),
            sealedKey: form.get('account_key'),
          },
          computer?.deviceId,
        ),
      )
      own?.hub.sweep()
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
    ...(computer
      ? {
          'POST /api/v1/computer': async (request: IncomingMessage) => {
            const caller = callerOf(request)
            await computer.join(caller, (await readJson(request)).keys)
            return {}
          },
        }
      : {}),
    ...(push
      ? {
          'GET /api/v1/push/gateway': (request: IncomingMessage) =>
            push.gatewayFor(callerOf(request)),
        }
      : {}),
    'POST /api/v1/relay/token': (request) => signer.token(callerOf(request), now()),
  }

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = URL.parse(request.url ?? '/', 'http://localhost')
    if (!url) throw new Refused(400, 'invalid_request', 'Not a path')
    const { pathname, search } = url
    if (computer) sameSite(request)
    if (push && pathname === PUSH_PATH && request.method === 'POST') {
      return sendJson(response, 200, await push.push(request))
    }
    if (snapshots?.takes(pathname)) {
      return snapshots.answer(url, () => callerOf(request).accountId, request, response)
    }
    if (own && store) {
      for (const prefix of [SYNC_PATH, RELAY_SYNC_PATH]) {
        if (!pathname.startsWith(prefix)) continue
        const accountId =
          prefix === SYNC_PATH
            ? callerOf(request).accountId
            : own.hub.caller(bearer(request))?.accountId
        if (!accountId) throw new Refused(401, 'invalid_token', 'Sign in again')
        const route = pathname.slice(prefix.length)
        return store.answer(accountId, route, url.searchParams, request, response)
      }
      if (pathname.startsWith('/hooks/')) throw new Refused(404, 'not_found', 'No such hook')
    }
    if (own && isHubPath(pathname)) return own.hub.answer(request, response, pathname)
    if (beside && isRelayPath(pathname)) {
      return proxyToRelay(beside, `${pathname}${search}`, request, response, addressOf(request))
    }
    if (pathname.startsWith(SYNC_PATH) && beside) {
      // The relay keeps the encrypted items of each account, and takes the same requests.
      const { token } = signer.token(callerOf(request), now())
      const target = `/v1/sync/${pathname.slice(SYNC_PATH.length)}${search}`
      return proxyToRelay(beside, target, request, response, addressOf(request), {
        authorization: `Bearer ${token}`,
      })
    }
    if (!pathname.startsWith('/api/')) return options.web.serve(request, response, pathname)
    const ended = /^\/api\/v1\/me\/clients\/([0-9a-f-]{36})$/.exec(pathname)?.[1]
    if (ended && request.method === 'DELETE') {
      const found = accounts.endFamily(callerOf(request), ended)
      if (!found) throw new Refused(404, 'not_found', 'No such sign-in')
      own?.hub.sweep()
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
    const webhooks = request.url.split('?')[0] === WEBHOOKS_PATH
    if (own && !(webhooks && beside)) return own.hub.upgrade(request, socket, head)
    if (beside) tunnelToRelay(beside, request, socket, head, addressOf(request))
  })
  return server
}

/** What the relay inside this service answers itself; the items are asked for elsewhere. */
const isHubPath = (pathname: string): boolean =>
  pathname === '/v1' || (pathname.startsWith('/v1/') && !pathname.startsWith(RELAY_SYNC_PATH))

const isRelayPath = (pathname: string): boolean =>
  pathname === '/v1' || pathname.startsWith('/v1/') || pathname.startsWith('/hooks/')

/**
 * Refuses a change another site's page asks for. A form needs nobody's leave to be sent across
 * sites, and the first account made is the one that runs this computer. A proxy that renames the
 * host says so in a header no page can set.
 */
function sameSite({ method, headers }: IncomingMessage): void {
  if (method === 'GET' || method === 'HEAD' || headers.origin === undefined) return
  if (headers['x-forwarded-for'] !== undefined || headers['x-forwarded-host'] !== undefined) return
  if (URL.parse(headers.origin)?.host === headers.host) return
  throw new Refused(403, 'cross_site', 'Open the server at its own address')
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
    usage: { devices: accounts.clientCount(caller), storageBytes: 0 },
  }
}
