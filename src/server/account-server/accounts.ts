// The accounts of a self-hosted account service and their sign-ins, in one SQLite file. A password
// never reaches this service: clients send a key made from it, kept here only as a slow hash, and
// the account's own key sealed with another one, which nothing here can open.

import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isSealedAccountKey, normalizeEmail } from '@shared/account-key'
import {
  DAEMON_CLIENT,
  DESKTOP_CLIENT,
  normalizeClientField,
  normalizeClientName,
  normalizeDeviceId,
  IOS_CLIENT,
  WEB_CLIENT,
} from '@shared/account-api'
import { Statements } from './statements'

export const ACCESS_TTL_MS = 60 * 60_000
export const REFRESH_TTL_MS = 60 * 24 * 60 * 60_000
/** How long a refresh token that was used already is taken again, for an answer that got lost. */
export const REUSE_GRACE_MS = 120_000
const MAX_FAMILIES = 200
const CLIENT_IDS: readonly string[] = [DESKTOP_CLIENT, DAEMON_CLIENT, WEB_CLIENT, IOS_CLIENT]
// What the account's list of sign-ins calls each; any other is a desktop app.
const CLIENT_KINDS: Readonly<Record<string, ClientFields['kind']>> = {
  [DAEMON_CLIENT]: 'daemon',
  [WEB_CLIENT]: 'web',
  [IOS_CLIENT]: 'ios',
}
const SIGN_IN_KEY = /^[A-Za-z0-9_-]{43}$/

/** A refusal, answered as `{error, error_description}` with its status. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'Refused'
  }
}

/** What a client says about itself when it signs in. */
export interface ClientFields {
  kind: 'desktop' | 'daemon' | 'web' | 'ios'
  name: string
  os: string
  arch: string
  version: string | null
  deviceId: string | null
}

export interface Tokens {
  accessToken: string
  refreshToken: string
  expiresIn: number
}

/** The sign-in an access token belongs to. */
export interface Caller {
  accountId: string
  familyId: string
  email: string
  /** When the access token lapses. */
  expiresAt: number
}

export type SignUp = 'first' | 'open' | 'closed'

export interface AccountsOptions {
  /** The SQLite file, or `:memory:`. */
  file: string
  /** Who may make an account: only the first one, anyone, or nobody. */
  signUp: SignUp
  /** With a code, making an account needs it, whatever `signUp` says but `closed`. */
  signUpCode?: string | null
  now?: () => number
}

type Row = Record<string, string | number | null | Uint8Array>

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    salt BLOB NOT NULL,
    verifier BLOB NOT NULL,
    sealed_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS families (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    os TEXT NOT NULL,
    arch TEXT NOT NULL,
    version TEXT,
    device_id TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS families_account ON families(account_id);
  CREATE TABLE IF NOT EXISTS tokens (
    hash BLOB PRIMARY KEY,
    family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS tokens_family ON tokens(family_id);
`

const hashOf = (token: string): Uint8Array => createHash('sha256').update(token).digest()
const newToken = (prefix: string): string => `${prefix}_${randomBytes(32).toString('base64url')}`

// The key is already stretched by the client, so this only has to keep a leaked file from being
// used to sign in.
function verifierOf(key: string, salt: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(key, salt, 32, { N: 2 ** 14, r: 8, p: 1 }, (error, derived) =>
      error ? reject(error) : resolve(derived),
    )
  })
}

/** The client's account of itself from a form's JSON or a body's object. */
export function clientFields(clientId: string, value: unknown): ClientFields {
  let raw = value
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown
    } catch {
      raw = null
    }
  }
  const info = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const text = (field: unknown): string | null =>
    typeof field === 'string' ? normalizeClientField(field) : null
  return {
    kind: CLIENT_KINDS[clientId] ?? 'desktop',
    name: (typeof info.name === 'string' ? normalizeClientName(info.name) : null) ?? 'Computer',
    os: text(info.os) ?? 'unknown',
    arch: text(info.arch) ?? 'unknown',
    version: text(info.version),
    deviceId: normalizeDeviceId(info.device_id),
  }
}

export class Accounts {
  private readonly db: DatabaseSync
  private readonly sql: Statements
  private readonly now: () => number

  constructor(private readonly options: AccountsOptions) {
    this.db = new DatabaseSync(options.file)
    this.db.exec(SCHEMA)
    this.sql = new Statements(this.db)
    this.now = options.now ?? Date.now
  }

  close(): void {
    this.db.close()
  }

  /** What making an account takes now. */
  signUp(): 'open' | 'code' | 'closed' {
    const { signUp, signUpCode } = this.options
    if (signUp === 'closed') return 'closed'
    if (signUp === 'first' && this.count() > 0) return 'closed'
    return signUpCode ? 'code' : 'open'
  }

  private count(): number {
    return (this.sql.of('SELECT COUNT(*) AS n FROM accounts').get() as Row).n as number
  }

  async register(input: {
    email: unknown
    key: unknown
    sealedKey: unknown
    code: unknown
    clientId: string
    client: ClientFields
  }): Promise<Tokens> {
    const open = this.signUp()
    if (open === 'closed') {
      throw new Refused(403, 'signup_closed', 'This server takes no new accounts')
    }
    if (open === 'code' && !sameText(input.code, this.options.signUpCode!)) {
      throw new Refused(403, 'signup_code', 'The sign-up code is not the one this server takes')
    }
    const email = normalizeEmail(input.email)
    if (!email || !isSignInKey(input.key) || !isSealedAccountKey(input.sealedKey)) {
      throw new Refused(400, 'invalid_request', 'Not a new account')
    }
    this.checkClient(input.clientId)
    const salt = randomBytes(16)
    const verifier = await verifierOf(input.key, salt)
    // Others may have signed up while the key was hashed.
    if (this.signUp() === 'closed') {
      throw new Refused(403, 'signup_closed', 'This server takes no new accounts')
    }
    const id = randomUUID()
    const added = this.sql
      .of(
        `INSERT INTO accounts (id, email, salt, verifier, sealed_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING`,
      )
      .run(id, email, salt, verifier, input.sealedKey, this.now())
    if (added.changes === 0) {
      throw new Refused(409, 'email_taken', 'An account with this email address exists already')
    }
    return this.startFamily(id, input.clientId, input.client)
  }

  /** Signs in with the key made from the password; the answer brings the sealed account key. */
  async signIn(input: {
    email: unknown
    key: unknown
    clientId: string
    client: ClientFields
  }): Promise<Tokens & { sealedKey: string }> {
    this.checkClient(input.clientId)
    const account = await this.checkPassword(input.email, input.key)
    const tokens = this.startFamily(account.id as string, input.clientId, input.client)
    return { ...tokens, sealedKey: account.sealed_key as string }
  }

  private async checkPassword(email: unknown, key: unknown): Promise<Row> {
    const name = normalizeEmail(email)
    const account = name
      ? (this.sql.of('SELECT * FROM accounts WHERE email = ?').get(name) as Row | undefined)
      : undefined
    // An unknown address takes as long as a wrong password, so neither says which it was.
    const salt = (account?.salt as Uint8Array | undefined) ?? randomBytes(16)
    const given = await verifierOf(isSignInKey(key) ? key : '', salt)
    if (!account || !timingSafeEqual(given, account.verifier as Uint8Array)) {
      throw new Refused(400, 'invalid_grant', 'The email address or password is wrong', {
        reason: 'password',
      })
    }
    return account
  }

  /** The sealed account key, for a client about to change the password. */
  sealedKey(caller: Caller): string {
    const row = this.sql
      .of('SELECT sealed_key FROM accounts WHERE id = ?')
      .get(caller.accountId) as Row
    return row.sealed_key as string
  }

  /**
   * Changes the password, which takes the old one, and signs out every other client but the
   * computer at `keptDevice`, the one this service runs on.
   */
  async changePassword(
    caller: Caller,
    input: { key: unknown; newKey: unknown; sealedKey: unknown },
    keptDevice: string | null = null,
  ): Promise<void> {
    if (!isSignInKey(input.newKey) || !isSealedAccountKey(input.sealedKey)) {
      throw new Refused(400, 'invalid_request', 'Not a new password')
    }
    await this.checkPassword(caller.email, input.key)
    const salt = randomBytes(16)
    const verifier = await verifierOf(input.newKey, salt)
    this.sql
      .of('UPDATE accounts SET salt = ?, verifier = ?, sealed_key = ? WHERE id = ?')
      .run(salt, verifier, input.sealedKey, caller.accountId)
    this.sql
      .of(
        `DELETE FROM families WHERE account_id = ? AND id <> ?
           AND NOT (client_id = ? AND COALESCE(device_id = ?, 0))`,
      )
      .run(caller.accountId, caller.familyId, DAEMON_CLIENT, keptDevice)
  }

  private startFamily(accountId: string, clientId: string, client: ClientFields): Tokens {
    const id = randomUUID()
    const now = this.now()
    return this.sql.together(() => {
      this.prune(accountId)
      // The same installation signing in again replaces its earlier sign-in.
      if (client.deviceId) {
        this.sql
          .of('DELETE FROM families WHERE account_id = ? AND client_id = ? AND device_id = ?')
          .run(accountId, clientId, client.deviceId)
      }
      this.sql
        .of(
          `INSERT INTO families
           (id, account_id, client_id, kind, name, os, arch, version, device_id,
            created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          accountId,
          clientId,
          client.kind,
          client.name,
          client.os,
          client.arch,
          client.version,
          client.deviceId,
          now,
          now,
        )
      return this.issue(id)
    })
  }

  /** Drops what has lapsed, and the sign-ins unused longest past the most kept. */
  private prune(accountId: string): void {
    const now = this.now()
    this.sql.of('DELETE FROM tokens WHERE expires_at < ?').run(now)
    this.sql.of('DELETE FROM families WHERE id NOT IN (SELECT family_id FROM tokens)').run()
    this.sql
      .of(
        `DELETE FROM families WHERE id IN (
           SELECT id FROM families WHERE account_id = ?
           ORDER BY last_used_at DESC LIMIT -1 OFFSET ?)`,
      )
      .run(accountId, MAX_FAMILIES - 1)
  }

  private issue(familyId: string): Tokens {
    const now = this.now()
    const accessToken = newToken('kat')
    const refreshToken = newToken('krt')
    const add = this.sql.of(
      'INSERT INTO tokens (hash, family_id, kind, expires_at) VALUES (?, ?, ?, ?)',
    )
    add.run(hashOf(accessToken), familyId, 'access', now + ACCESS_TTL_MS)
    add.run(hashOf(refreshToken), familyId, 'refresh', now + REFRESH_TTL_MS)
    this.sql.of('UPDATE families SET last_used_at = ? WHERE id = ?').run(now, familyId)
    return { accessToken, refreshToken, expiresIn: ACCESS_TTL_MS / 1000 }
  }

  /** Trades a refresh token for new tokens; one used again past the grace ends its sign-in. */
  refresh(clientId: string, refreshToken: unknown): Tokens {
    this.checkClient(clientId)
    const row = this.token(refreshToken, 'refresh')
    if (!row || row.client_id !== clientId) {
      throw new Refused(400, 'invalid_grant', 'The sign-in has ended', { reason: 'invalid' })
    }
    const now = this.now()
    const familyId = row.family_id as string
    if ((row.expires_at as number) < now) {
      throw new Refused(400, 'invalid_grant', 'The sign-in has expired', { reason: 'expired' })
    }
    const usedAt = row.used_at as number | null
    if (usedAt !== null && now - usedAt > REUSE_GRACE_MS) {
      this.sql.of('DELETE FROM families WHERE id = ?').run(familyId)
      throw new Refused(400, 'invalid_grant', 'The sign-in was used twice', {
        reason: 'refresh_token_reused',
      })
    }
    return this.sql.together(() => {
      this.sql
        .of('UPDATE tokens SET used_at = COALESCE(used_at, ?) WHERE hash = ?')
        .run(now, hashOf(refreshToken as string))
      this.sql.of('DELETE FROM tokens WHERE expires_at < ?').run(now)
      return this.issue(familyId)
    })
  }

  private token(token: unknown, kind: 'access' | 'refresh'): Row | null {
    if (typeof token !== 'string' || token.length > 128) return null
    const row = this.sql
      .of(
        `SELECT t.family_id, t.expires_at, t.used_at, f.client_id, f.account_id, a.email
         FROM tokens t JOIN families f ON f.id = t.family_id JOIN accounts a ON a.id = f.account_id
         WHERE t.hash = ? AND t.kind = ?`,
      )
      .get(hashOf(token), kind) as Row | undefined
    return row ?? null
  }

  /** Whose access token this is; null once it lapsed or its sign-in ended. */
  caller(accessToken: unknown): Caller | null {
    const row = this.token(accessToken, 'access')
    if (!row || (row.expires_at as number) < this.now()) return null
    return {
      accountId: row.account_id as string,
      familyId: row.family_id as string,
      email: row.email as string,
      expiresAt: row.expires_at as number,
    }
  }

  /** Whether the sign-in has not ended. */
  alive(familyId: string): boolean {
    return this.sql.of('SELECT 1 FROM families WHERE id = ?').get(familyId) !== undefined
  }

  /** The sign-in a refresh token belongs to, or null once it ended. */
  signInOf(refreshToken: string): string | null {
    return (this.token(refreshToken, 'refresh')?.family_id as string | undefined) ?? null
  }

  /** The first account made here, whose computer this one is when it is one. */
  owner(): string | null {
    const row = this.sql.of('SELECT id FROM accounts ORDER BY created_at, rowid').get() as
      Row | undefined
    return (row?.id as string | undefined) ?? null
  }

  has(accountId: string): boolean {
    return this.sql.of('SELECT 1 FROM accounts WHERE id = ?').get(accountId) !== undefined
  }

  /** Ends the sign-in a refresh token belongs to; an unknown one is no error (RFC 7009). */
  revoke(clientId: string, token: unknown): void {
    const row = this.token(token, 'refresh')
    if (row && row.client_id === clientId) {
      this.sql.of('DELETE FROM families WHERE id = ?').run(row.family_id as string)
    }
  }

  /** Ends another of the account's sign-ins, as a lost computer's. */
  endFamily(caller: Caller, familyId: string): boolean {
    return (
      this.sql
        .of('DELETE FROM families WHERE id = ? AND account_id = ?')
        .run(familyId, caller.accountId).changes > 0
    )
  }

  clients(caller: Caller): Record<string, unknown>[] {
    const rows = this.sql
      .of('SELECT * FROM families WHERE account_id = ? ORDER BY last_used_at DESC')
      .all(caller.accountId) as Row[]
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      os: row.os,
      version: row.version,
      lastUsedAt: new Date(row.last_used_at as number).toISOString(),
      current: row.id === caller.familyId,
    }))
  }

  /** How many sign-ins the caller's account has. */
  clientCount(caller: Caller): number {
    const row = this.sql
      .of('SELECT COUNT(*) AS n FROM families WHERE account_id = ?')
      .get(caller.accountId) as Row
    return row.n as number
  }

  updateClient(caller: Caller, patch: Record<string, unknown>): void {
    const text = (value: unknown): string | null =>
      typeof value === 'string' ? normalizeClientField(value) : null
    this.sql
      .of(
        `UPDATE families SET name = COALESCE(?, name), os = COALESCE(?, os),
           arch = COALESCE(?, arch), version = COALESCE(?, version),
           device_id = COALESCE(?, device_id), last_used_at = ? WHERE id = ?`,
      )
      .run(
        typeof patch.name === 'string' ? normalizeClientName(patch.name) : null,
        text(patch.os),
        text(patch.arch),
        text(patch.version),
        normalizeDeviceId(patch.deviceId),
        this.now(),
        caller.familyId,
      )
  }

  /** A sign-in of its own for a daemon the caller attaches to the account. */
  delegate(caller: Caller, info: unknown): Tokens & { familyId: string } {
    const tokens = this.startFamily(
      caller.accountId,
      DAEMON_CLIENT,
      clientFields(DAEMON_CLIENT, info),
    )
    return { ...tokens, familyId: this.caller(tokens.accessToken)!.familyId }
  }

  /** The addresses of the accounts, for the command line. */
  emails(): string[] {
    const rows = this.sql.of('SELECT email FROM accounts ORDER BY created_at').all() as Row[]
    return rows.map((row) => row.email as string)
  }

  /** Deletes an account and its sign-ins, for the command line. */
  remove(email: string): boolean {
    return this.sql.of('DELETE FROM accounts WHERE email = ?').run(email).changes > 0
  }

  private checkClient(clientId: string): void {
    if (!CLIENT_IDS.includes(clientId)) {
      throw new Refused(400, 'invalid_client', 'This server does not know this client')
    }
  }
}

const isSignInKey = (value: unknown): value is string =>
  typeof value === 'string' && SIGN_IN_KEY.test(value)

function sameText(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false
  return timingSafeEqual(
    createHash('sha256').update(given.trim()).digest(),
    createHash('sha256').update(expected).digest(),
  )
}
