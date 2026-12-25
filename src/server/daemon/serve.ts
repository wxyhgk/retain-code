// `kettu serve`: the daemon with the account service, the relay and the web client in one program,
// on one port. The daemon uses the service as it would one on another computer, at 127.0.0.1, so
// nothing between the two is a path of its own. The first account made here owns this computer: the
// browser that signs in to it hands the computer the account's keys, and it signs itself in.

import { access, mkdir } from 'node:fs/promises'
import { createServer, type AddressInfo, type Server } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { AccountKeys } from '@shared/account-key'
import { importKeyPair } from '@shared/remote/noise'
import { encodeRelayBytes, RELAY_URL_ENV } from '@shared/remote/relay'
import { Accounts, Refused, type Caller, type SignUp } from '../account-server/accounts'
import { pushFromSettings } from '../account-server/push-settings'
import { RelaySigner } from '../account-server/relay'
import { RelayHub } from '../account-server/relay-hub'
import { accountServer } from '../account-server/server'
import { SnapshotStore } from '../account-server/snapshots'
import { SyncStore } from '../account-server/sync-store'
import { WebClient } from '../account-server/web'
import { accountFile, loadAccountDeviceId } from '../../backend/main/account/store'
import { createLogger } from '../../common/node/log'
import { nodeSystemReleaseForRun } from '../../common/node/system-name'
import { startDaemon, type DaemonOptions, type RunningDaemon } from './daemon'
import { loadHostKey, prepareDataFolder } from './key'
import { joinAccount, keepSignIn, LOOPBACK } from './this-computer'

const DEFAULT_LISTEN = '127.0.0.1:8799'
/** Addresses a server listens on that take connections to 127.0.0.1 too. */
const WITH_LOOPBACK = new Set([LOOPBACK, '0.0.0.0', '::'])
/** How long a sign-in waits for this computer to be one the browser finds. */
const JOIN_WAIT_MS = 10_000

const log = createLogger('account-server')
const warn = (message: string): void => log.warn(message)

/** Why the server cannot start, in a line for whoever ran it. */
export class ServeError extends Error {}

export interface ServeOptions extends Omit<DaemonOptions, 'service'> {
  /** `--listen`; else `KETTU_ACCOUNT_LISTEN`, else this computer alone. */
  listen?: string
}

export interface RunningServer {
  /** Where to open it: the address it listens on, or every one this computer has. */
  urls: string[]
  /** No account yet, so whoever opens it first makes the one that owns this computer. */
  unclaimed: boolean
  stop(): Promise<void>
}

export function parseListen(text: string): { host: string; port: number } | null {
  const match = /^(?:\[([^\]]+)\]|([^:]*)):(\d{1,5})$/.exec(text.trim())
  const port = Number(match?.[3])
  if (!match || port > 65535) return null
  const host = match[1] || match[2] || '0.0.0.0'
  // Some systems resolve it to ::1 alone, where the daemon does not look.
  return { host: host === 'localhost' ? LOOPBACK : host, port }
}

function parseSignUp(value: string | null): SignUp {
  if (value === null) return 'first'
  if (value === 'first' || value === 'open' || value === 'closed') return value
  throw new ServeError('KETTU_ACCOUNT_SIGNUP is first, open or closed')
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      server.on('error', (error) => log.warn(error.message))
      resolve()
    })
  })
}

function addresses(host: string, port: number): string[] {
  if (host !== '0.0.0.0' && host !== '::') {
    return [`http://${host.includes(':') ? `[${host}]` : host}:${port}`]
  }
  const own = Object.values(os.networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map(({ address }) => address)
  return [LOOPBACK, ...own].map((address) => `http://${address}:${port}`)
}

export async function startServe(options: ServeOptions): Promise<RunningServer> {
  const { dataPath, env } = options
  const setting = (name: string): string | null => env[name]?.trim() || null
  const wanted = options.listen ?? setting('KETTU_ACCOUNT_LISTEN') ?? DEFAULT_LISTEN
  const at = parseListen(wanted)
  if (!at) throw new ServeError(`'${wanted}' is no address and port, such as 0.0.0.0:8799`)
  const signUp = parseSignUp(setting('KETTU_ACCOUNT_SIGNUP'))
  const webFolder =
    setting('KETTU_ACCOUNT_WEB') ?? path.join(options.bundleDir, '..', 'account-server', 'web')
  await access(path.join(webFolder, 'index.html')).catch(() => {
    throw new ServeError(`The web client is missing from ${webFolder}; build it with pnpm build`)
  })

  const file = accountFile(dataPath)
  await prepareDataFolder(dataPath)
  const identity = await loadHostKey(dataPath, warn)
  const keys = await importKeyPair(Buffer.from(identity.privateKey, 'base64'))
  const computerKey = encodeRelayBytes(keys.publicKey)
  const deviceId = await loadAccountDeviceId(dataPath, warn)
  const folder = path.resolve(setting('KETTU_ACCOUNT_DATA') ?? path.join(dataPath, 'server'))
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const signer = await RelaySigner.load(folder, setting('KETTU_ACCOUNT_RELAY_KEYS') ?? undefined)
  const database = path.join(folder, 'accounts.db')
  const accounts = new Accounts({
    file: database,
    signUp,
    signUpCode: setting('KETTU_ACCOUNT_SIGNUP_CODE'),
  })
  const push = await pushFromSettings(setting, folder, accounts, (level, message) =>
    log[level](message),
  ).catch((error: Error) => {
    accounts.close()
    throw new ServeError(error.message)
  })
  const sync = new SyncStore(database)
  const snapshots = new SnapshotStore(database)
  const hub = new RelayHub({
    verify: (token) => signer.caller(token, Date.now()) ?? accounts.caller(token),
    alive: (familyId) => accounts.alive(familyId),
  })

  let daemon: RunningDaemon | null = null
  let joining: Promise<unknown> = Promise.resolve()

  const join = async (caller: Caller, sealed: unknown): Promise<void> => {
    const running = daemon
    if (!running) throw new Refused(503, 'starting', 'This computer is still starting')
    const signIn = async (caller: Caller, accountKeys: AccountKeys): Promise<string> => {
      const { familyId, refreshToken } = accounts.delegate(caller, {
        name: running.hostName(),
        os: await nodeSystemReleaseForRun(),
        arch: process.arch,
        version: options.version,
        device_id: deviceId,
      })
      await running.signIn(
        {
          account: { id: caller.accountId, email: caller.email, name: null, avatarUrl: null },
          subscription: 'none',
          refreshToken,
        },
        accountKeys,
      )
      return familyId
    }
    const familyId = await joinAccount({ accounts, file, keys, signIn, warn }, caller, sealed)
    if (!(await hub.listedSoon(familyId, JOIN_WAIT_MS))) {
      log.warn('This computer is signed in, but has not reached the relay yet')
    }
  }

  const http = accountServer({
    accounts,
    signer,
    relay: { hub, sync },
    computer: {
      key: computerKey,
      deviceId,
      join: (caller, sealed) => {
        const run = joining.then(() => join(caller, sealed))
        joining = run.catch(() => undefined)
        return run
      },
    },
    ...(push ? { push } : {}),
    snapshots,
    web: new WebClient(webFolder),
    trustProxy: setting('KETTU_ACCOUNT_TRUST_PROXY') === '1',
    log: (level, message) => log[level](message),
  })
  // Where only another address is listened on, the daemon still finds the service here.
  const loopback = createServer((socket) => void http.emit('connection', socket))
  const close = async (): Promise<void> => {
    hub.close()
    push?.close()
    const closed = [http, loopback].map((server) => new Promise((done) => server.close(done)))
    http.closeAllConnections()
    await Promise.all(closed)
    sync.close()
    snapshots.close()
    accounts.close()
  }

  let port: number
  try {
    await listen(http, at.port, at.host)
    port = (http.address() as AddressInfo).port
    if (!WITH_LOOPBACK.has(at.host)) await listen(loopback, port, LOOPBACK)
    const base = `http://${LOOPBACK}:${port}`
    if (!(await answersHere(base, computerKey))) {
      throw new ServeError(`Another program listens on ${LOOPBACK}:${port}; choose another port`)
    }
    const refusal = await keepSignIn(file, accounts, base, warn)
    if (refusal) throw new ServeError(refusal)
    daemon = await startDaemon({ ...options, env: daemonEnv(env), service: base })
  } catch (error) {
    await close()
    const { code } = error as NodeJS.ErrnoException
    if (code === 'EADDRINUSE') throw new ServeError(`Something already listens on ${wanted}`)
    if (code === 'EADDRNOTAVAIL' || code === 'EACCES') {
      throw new ServeError(`Cannot listen on ${wanted}: ${(error as Error).message}`)
    }
    throw error
  }
  let stopped: Promise<void> | null = null
  return {
    urls: addresses(at.host, port),
    unclaimed: accounts.owner() === null && signUp !== 'closed',
    stop: () => (stopped ??= daemon!.stop().then(close)),
  }
}

/**
 * Whether 127.0.0.1 is this service. Some systems let one program listen on every address and
 * another on 127.0.0.1 with the same port, and the daemon would then sign in to that one.
 */
async function answersHere(base: string, computerKey: string): Promise<boolean> {
  const signal = AbortSignal.timeout(5000)
  // eslint-disable-next-line kettu/one-way-out -- this service's own address on this computer.
  const response = await fetch(`${base}/api/v1/server`, { signal }).catch(() => null)
  const server = (await response?.json().catch(() => null)) as { computer?: unknown } | null
  return server?.computer === computerKey
}

/**
 * The environment without the server's own settings: its agents and terminals need none of them,
 * least of all the sign-up code, and the daemon's service is this one.
 */
function daemonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !name.startsWith('KETTU_ACCOUNT_') && name !== RELAY_URL_ENV,
    ),
  )
}
