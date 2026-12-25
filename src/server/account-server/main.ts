// `kettu-account`: a self-hosted Kettu account service. One account signs in with a password on
// every computer and in the browser, and the computers know each other by it. Settings come from
// the environment; `accounts` and `remove <email>` manage the accounts from the command line.

import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { normalizeEmail } from '@shared/account-key'
import { WEBHOOKS_FEATURE } from '@shared/remote/relay'
import { Accounts, type SignUp } from './accounts'
import { pushFromSettings } from './push-settings'
import { RelaySigner } from './relay'
import { RelayHub } from './relay-hub'
import { accountServer } from './server'
import { SnapshotStore } from './snapshots'
import { WebClient } from './web'

const DEFAULT_LISTEN = '127.0.0.1:8799'
const DEFAULT_RELAY = 'http://127.0.0.1:8798'

function fail(message: string): never {
  process.stderr.write(`kettu-account: ${message}\n`)
  process.exit(1)
}

function setting(name: string): string | null {
  return process.env[name]?.trim() || null
}

function listenAddress(text: string): { host: string; port: number } {
  const match = /^(?:\[([^\]]+)\]|([^:]*)):(\d{1,5})$/.exec(text)
  const port = Number(match?.[3])
  if (!match || port > 65535) fail('KETTU_ACCOUNT_LISTEN is an address and a port, as 0.0.0.0:8799')
  return { host: match[1] || match[2] || '0.0.0.0', port }
}

async function main(): Promise<void> {
  const data = path.resolve(setting('KETTU_ACCOUNT_DATA') ?? 'kettu-account-data')
  const signUp = setting('KETTU_ACCOUNT_SIGNUP') ?? 'first'
  if (signUp !== 'first' && signUp !== 'open' && signUp !== 'closed') {
    fail('KETTU_ACCOUNT_SIGNUP is first, open or closed')
  }
  const relay = URL.parse(setting('KETTU_ACCOUNT_RELAY') ?? DEFAULT_RELAY)
  if (relay?.protocol !== 'http:') fail('KETTU_ACCOUNT_RELAY is the http address of the relay')
  await mkdir(data, { recursive: true, mode: 0o700 })
  const database = path.join(data, 'accounts.db')
  const accounts = new Accounts({
    file: database,
    signUp: signUp satisfies SignUp,
    signUpCode: setting('KETTU_ACCOUNT_SIGNUP_CODE'),
  })

  const [command, argument] = process.argv.slice(2)
  if (command === 'accounts') {
    process.stdout.write(
      accounts
        .emails()
        .map((email) => `${email}\n`)
        .join(''),
    )
    return accounts.close()
  }
  if (command === 'remove') {
    const email = normalizeEmail(argument)
    if (!email) fail('name the account to remove by its email address')
    const removed = accounts.remove(email)
    accounts.close()
    if (!removed) fail(`no account ${email}`)
    process.stdout.write(`Removed ${email}\n`)
    return
  }
  if (command !== undefined) fail('usage: kettu-account [accounts | remove <email>]')

  const signer = await RelaySigner.load(data, setting('KETTU_ACCOUNT_RELAY_KEYS') ?? undefined)
  // The relay program lets in no guests of what is shared, so with this set the service joins
  // computers, browsers and guests itself, and the program keeps the synced items and the webhooks.
  const hub =
    setting('KETTU_ACCOUNT_GUESTS') === '1'
      ? new RelayHub({
          verify: (token) => signer.caller(token, Date.now()) ?? accounts.caller(token),
          alive: (familyId) => accounts.alive(familyId),
          features: [WEBHOOKS_FEATURE],
        })
      : null
  const log = (level: 'info' | 'warn', message: string): void => {
    const line = `${new Date().toISOString()} ${level} ${message}\n`
    if (level === 'warn') process.stderr.write(line)
    else process.stdout.write(line)
  }
  const push = await pushFromSettings(setting, data, accounts, log)
  const snapshots = new SnapshotStore(database)
  const server = accountServer({
    accounts,
    signer,
    relay: hub ? { hub, sync: relay } : relay,
    web: new WebClient(setting('KETTU_ACCOUNT_WEB') ?? path.join(import.meta.dirname, 'web')),
    trustProxy: setting('KETTU_ACCOUNT_TRUST_PROXY') === '1',
    ...(push ? { push } : {}),
    snapshots,
    log,
  })
  const { host, port } = listenAddress(setting('KETTU_ACCOUNT_LISTEN') ?? DEFAULT_LISTEN)
  server.on('error', (error) => fail(error.message))
  server.listen(port, host, () => {
    process.stdout.write(`kettu-account listens on ${host}:${port}\n`)
  })
  const stop = (): void => {
    hub?.close()
    push?.close()
    server.close(() => {
      snapshots.close()
      accounts.close()
      process.exit(0)
    })
    server.closeAllConnections()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

main().catch((error: unknown) => fail((error as Error).message))
