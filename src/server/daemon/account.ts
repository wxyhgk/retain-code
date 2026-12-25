// `kettu login`, `kettu logout` and the account line of `kettu status`. A daemon has no browser of
// its own, so it signs in with a device code (RFC 8628) that the user confirms on another device.
// On an account server of one's own it signs in with the email address and the password instead.
// The refresh token is kept like the host's private key: in a file only the user can read.

import { setTimeout as sleep } from 'node:timers/promises'
import type { SignInFailure } from '@shared/account'
import type { AccountAttachParams, AccountAttachResult } from '@shared/remote/host-admin'
import type { Account } from '../../backend/main/account'
import type { IdentityCipher } from '../../common/node/remote-identity'
import { MIN_PASSWORD_CHARS, type AccountKeys } from '@shared/account-key'
import { parsePasswordSignIn, signInWithPassword } from '@shared/account-password'
import { UnreadFileError } from '../../common/node/json-file'
import {
  AccountNetworkError,
  AccountServiceError,
  DAEMON_CLIENT,
  signInFailure,
  type AccountApi,
  type ClientInfo,
  type Me,
  type TokenSet,
} from '../../backend/main/account/service'
import {
  openToken,
  readAccount,
  removeAccount,
  sealKeys,
  sealToken,
  writeAccount,
  type StoredAccount,
} from '../../backend/main/account/store'
import { terminalQr } from './qr'
import type { Questions } from '../../common/node/questions'

export interface AccountCommandDeps {
  api: AccountApi
  file: string
  cipher: IdentityCipher
  clientInfo: () => Promise<ClientInfo>
  write: (text: string) => void
  /** A line for standard error, without the `kettu: ` prefix. */
  error: (message: string) => void
  /** Stops a login that waits, as Ctrl-C does. */
  signal: AbortSignal
  /** Whether stdout is an interactive terminal where a QR code should be rendered. */
  live?: boolean
  /** Omit the terminal QR code even when `live` is true (`kettu login --no-qr`). */
  noQr?: boolean
  wait?: (ms: number, signal: AbortSignal) => Promise<unknown>
  now?: () => number
}

/** How `kettu status` names the subscription's status. */
function subscriptionText(status: string): string {
  if (status === 'none') return 'not subscribed'
  if (status === 'active') return 'subscribed'
  return status
}

export function accountLine(stored: StoredAccount | null): string {
  if (!stored) return 'not signed in; kettu login signs in'
  return `signed in as ${stored.profile.email}, ${subscriptionText(stored.subscription)}`
}

const message = (error: unknown): string => (error as Error)?.message ?? String(error)

/** Why the server took no password sign-in, in the CLI's words. */
export function refusal(failure: SignInFailure, detail: string): string {
  switch (failure) {
    case 'password':
      return 'The email address or the password is wrong.'
    case 'attempts':
      return 'Too many wrong passwords. Wait a few minutes, then try again.'
    case 'email-taken':
      return 'An account with this email address exists already; leave out --create to sign in.'
    case 'sign-up-closed':
      return 'This server takes no new accounts. Ask whoever runs it.'
    case 'sign-up-code':
      return 'The sign-up code is wrong. Ask whoever runs the server.'
    default:
      return `Could not sign in: ${detail}`
  }
}

/**
 * Signs in to an account server of one's own with a password, making the account first with
 * `create`; 0 once signed in, else 1. The account's keys are kept beside the sign-in, so this
 * computer and the account's others need no pairing.
 */
export async function passwordLogin(
  deps: AccountCommandDeps & { questions: Questions; create: boolean },
): Promise<number> {
  const { api, write, questions } = deps
  const existing = await readAccount(deps.file, deps.error)
  if (existing) {
    write(
      `Already signed in as ${existing.profile.email}. To use another account, run kettu logout first.\n`,
    )
    return 0
  }
  let service
  try {
    service = await api.passwordService()
  } catch (error) {
    deps.error(`Could not reach ${api.base}: ${message(error)}`)
    return 1
  }
  if (!service) {
    deps.error(`${api.base} is no Kettu account server that signs in with a password.`)
    return 1
  }
  const email = await questions.ask('Email: ')
  const password = await questions.askHidden('Password: ')
  let code: string | null = null
  if (deps.create) {
    if (password !== (await questions.askHidden('Password again: '))) {
      deps.error('The passwords do not match.')
      return 1
    }
    if (service.signUp === 'code') code = await questions.ask('Sign-up code: ')
  }
  const form = parsePasswordSignIn({
    email,
    password,
    ...(deps.create ? { signUp: { code } } : {}),
  })
  if (!form) {
    deps.error(
      deps.create
        ? `Give an email address and a password of at least ${MIN_PASSWORD_CHARS} characters.`
        : 'Give an email address and a password.',
    )
    return 1
  }
  let tokens: TokenSet | null = null
  try {
    const signedIn = await signInWithPassword(api, DAEMON_CLIENT, await deps.clientInfo(), form)
    tokens = signedIn.tokens
    const me = await api.me(tokens.accessToken)
    await writeAccount(deps.file, {
      server: api.base,
      profile: me.account,
      subscription: me.subscription,
      ...(await sealToken(tokens.refreshToken, deps.cipher)),
      keys: await sealKeys(signedIn.keys, deps.cipher),
    })
    write(
      `Signed in as ${me.account.email}.\n` +
        'Every computer and browser signed in to this account connects by itself, without pairing.\n',
    )
    return 0
  } catch (error) {
    if (tokens) await api.revoke(DAEMON_CLIENT, tokens.refreshToken).catch(() => undefined)
    deps.error(refusal(signInFailure(error), message(error)))
    return 1
  }
}

/** Signs in with a device code; 0 once signed in, 1 when it ends without, 130 when stopped. */
export async function login(deps: AccountCommandDeps): Promise<number> {
  const { api, write } = deps
  const wait = deps.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }))
  const now = deps.now ?? Date.now
  const existing = await readAccount(deps.file, deps.error)
  if (existing) {
    write(
      `Already signed in as ${existing.profile.email}. To use another account, run kettu logout first.\n`,
    )
    return 0
  }
  let code
  try {
    code = await api.startDevice(await deps.clientInfo())
  } catch (error) {
    deps.error(`Could not start signing in: ${message(error)}`)
    return 1
  }
  const complete = code.verificationUriComplete
  const showQr = Boolean(complete && deps.live && !deps.noQr)
  write(
    (showQr ? `${terminalQr(complete!)}\n\n` : '') +
      (showQr
        ? `Scan the QR code with your phone, or open ${code.verificationUri} in a browser and enter the code\n\n`
        : `To sign in, open ${code.verificationUri} in a browser on any device and enter the code\n\n`) +
      `    ${code.userCode}\n\n` +
      (complete ? `or open ${complete}, which fills it in.\n` : '') +
      'Waiting for the sign-in to be confirmed. Press Ctrl-C to stop.\n',
  )
  const deadline = now() + code.expiresIn * 1000
  let interval = code.interval
  let unreachable = false
  for (;;) {
    try {
      await wait(interval * 1000, deps.signal)
    } catch {
      write('\nStopped; nothing was signed in.\n')
      return 130
    }
    if (now() >= deadline) {
      deps.error('The code expired before the sign-in was confirmed. Run kettu login again.')
      return 1
    }
    let tokens: TokenSet
    try {
      tokens = await api.pollDevice(code.deviceCode)
    } catch (error) {
      if (error instanceof AccountNetworkError) {
        if (!unreachable) deps.error(`Could not reach the account service; still trying`)
        unreachable = true
        continue
      }
      unreachable = false
      if (!(error instanceof AccountServiceError)) throw error
      switch (error.code) {
        case 'authorization_pending':
          continue
        case 'slow_down':
          // RFC 8628 section 3.5: every slow_down adds 5 seconds for good.
          interval = error.interval ?? interval + 5
          continue
        case 'access_denied':
          deps.error('The sign-in was denied in the browser.')
          return 1
        case 'expired_token':
          deps.error('The code expired before the sign-in was confirmed. Run kettu login again.')
          return 1
        case 'device_limit':
          deps.error(
            `This account's devices are full. Sign one out at ${api.base}/account/devices/, then run kettu login again.`,
          )
          return 1
        default:
          deps.error(`The account service refused the sign-in: ${error.message}`)
          return 1
      }
    }
    let me: Me
    try {
      me = await api.me(tokens.accessToken)
      await writeAccount(deps.file, {
        server: api.base,
        profile: me.account,
        subscription: me.subscription,
        ...(await sealToken(tokens.refreshToken, deps.cipher)),
      })
    } catch (error) {
      // Not kept here, so the sign-in the service just made is ended there too.
      await api.revoke(DAEMON_CLIENT, tokens.refreshToken).catch(() => undefined)
      deps.error(`Could not finish signing in: ${message(error)}`)
      return 1
    }
    write(
      `Signed in as ${me.account.email}.\n` +
        'Next: run `kettu pair` to connect your phone or another computer.\n',
    )
    return 0
  }
}

/** Signs out at the service, then forgets the sign-in here, even when the service is away. */
export async function logout(deps: AccountCommandDeps): Promise<number> {
  const stored = await readAccount(deps.file, deps.error)
  if (!stored) {
    deps.write('Not signed in.\n')
    return 0
  }
  let ended = true
  try {
    await deps.api.revoke(DAEMON_CLIENT, await openToken(stored, deps.cipher))
  } catch (error) {
    ended = false
    deps.error(`Could not sign out at the account service: ${message(error)}`)
  }
  await removeAccount(deps.file)
  deps.write(
    ended
      ? `Signed out of ${stored.profile.email}.\n`
      : `Signed out here. To end the sign-in at the service too, sign this computer out on your account page.\n`,
  )
  return ended ? 0 : 1
}

/**
 * 构造单飞串行的 daemon 账号挂载处理器：
 * 并发调用或与 `kettu login` 竞态时严格串行检查磁盘与内存，避免覆盖已有登录态或重复入账。
 */
export function createDaemonAccountAttacher(deps: {
  file: string
  /** The service this daemon talks to, which the sign-in it is handed is for. */
  server?: string
  cipher: IdentityCipher
  account: Pick<Account, 'signedIn' | 'reload'> | null
  log: { info(message: string): void; warn(message: string): void }
}): (params: AccountAttachParams, keys?: AccountKeys) => Promise<AccountAttachResult> {
  let queue: Promise<unknown> = Promise.resolve()
  return (params, keys) => {
    const run = queue.then(async (): Promise<AccountAttachResult> => {
      if (!deps.account) {
        return { status: 'unsupported', accountId: null, clientId: null }
      }
      const existing = await readAccount(deps.file, (text) => deps.log.warn(text)).catch(
        (error: unknown) => {
          // A sign-in that could not be read is still there, and is not replaced by this one.
          if (error instanceof UnreadFileError) throw error
          return null
        },
      )
      const current = deps.account.signedIn()
      const activeId = existing?.profile.id ?? current?.id ?? null
      // With keys it comes from the service this daemon runs, which looked at the sign-in before.
      if (activeId !== null && !keys) {
        if (existing && !current) await deps.account.reload()
        if (activeId === params.account.id) {
          return { status: 'already_signed_in', accountId: activeId, clientId: null }
        }
        return { status: 'other_account', accountId: activeId, clientId: null }
      }
      await writeAccount(deps.file, {
        ...(deps.server ? { server: deps.server } : {}),
        profile: params.account,
        subscription: params.subscription,
        ...(await sealToken(params.refreshToken, deps.cipher)),
        ...(keys ? { keys: await sealKeys(keys, deps.cipher) } : {}),
      })
      await deps.account.reload()
      deps.log.info(
        `Attached Kettu account ${params.account.id} via ${keys ? 'its own server' : 'paired device'}`,
      )
      return { status: 'attached', accountId: params.account.id, clientId: null }
    })
    queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}
