// The snapshots an account put behind links. The service holds them encrypted and without the key,
// which is in the link alone; it knows whose each one is, when it ends and how large it is.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import {
  isSnapshotDays,
  isSnapshotId,
  MAX_SNAPSHOT_BYTES,
  MAX_SNAPSHOT_NOTE_CHARS,
  SNAPSHOT_API,
  SNAPSHOT_NOTE_HEADER,
  SNAPSHOTS_API,
  snapshotNeeds,
} from '@shared/snapshot-link'
import { Refused } from './accounts'
import { readBytes, sendJson } from './http'
import { Statements } from './statements'

export interface SnapshotLimits {
  /** Of each account. */
  count: number
  bytes: number
}

const LIMITS: SnapshotLimits = { count: 200, bytes: 256 * 1024 * 1024 }
const DAY_MS = 24 * 60 * 60_000
const SWEEP_MS = 60 * 60_000
const NOTE = new RegExp(`^[\\w-]{1,${MAX_SNAPSHOT_NOTE_CHARS}}$`)

/** A new table beside the others: a service from before it leaves it alone, and it theirs. */
const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    note TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    ciphertext BLOB NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS snapshots_account ON snapshots(account_id, created_at);
`

type Row = Record<string, string | number | null | Uint8Array>

export class SnapshotStore {
  private readonly db: DatabaseSync
  private readonly sql: Statements
  private readonly timer: NodeJS.Timeout

  /** `file` is the accounts' database, opened by `Accounts` before. */
  constructor(
    file: string,
    private readonly now: () => number = Date.now,
    private readonly limits: SnapshotLimits = LIMITS,
  ) {
    this.db = new DatabaseSync(file)
    this.db.exec(SCHEMA)
    this.sql = new Statements(this.db)
    this.sweep()
    this.timer = setInterval(() => this.sweep(), SWEEP_MS).unref()
  }

  close(): void {
    clearInterval(this.timer)
    this.db.close()
  }

  /** Whether the path is one of a snapshot. */
  takes(pathname: string): boolean {
    return pathname === SNAPSHOTS_API || /^\/api\/v1\/snapshots?\//.test(pathname)
  }

  /** `accountOf` names the account that asks, or refuses a request without one. */
  async answer(
    { pathname, searchParams }: URL,
    accountOf: () => string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const { method } = request
    if (pathname.startsWith(SNAPSHOT_API)) {
      if (method !== 'GET') throw new Refused(405, 'invalid_request', 'A snapshot is only read')
      return this.open(pathname.slice(SNAPSHOT_API.length), response)
    }
    const accountId = accountOf()
    if (pathname === SNAPSHOTS_API) {
      if (method !== 'GET') throw new Refused(405, 'invalid_request', 'Name the snapshot')
      return sendJson(response, 200, this.list(accountId))
    }
    const id = pathname.slice(SNAPSHOTS_API.length + 1)
    if (!isSnapshotId(id)) throw new Refused(404, 'not_found', 'No such snapshot')
    if (method === 'DELETE') {
      const { changes } = this.sql
        .of('DELETE FROM snapshots WHERE id = ? AND account_id = ?')
        .run(id, accountId)
      if (changes === 0) throw new Refused(404, 'not_found', 'No such snapshot')
      return sendJson(response, 200, {})
    }
    if (method !== 'PUT') throw new Refused(405, 'invalid_request', 'Not a request for a snapshot')
    const text = searchParams.get('days')
    const days = text === 'never' ? null : Number(text ?? NaN)
    const note = request.headers[SNAPSHOT_NOTE_HEADER]
    if (!isSnapshotDays(days) || typeof note !== 'string' || !NOTE.test(note)) {
      throw new Refused(400, 'invalid_request', 'A snapshot has a note and an end')
    }
    // Before the body is read, so that a full account sends no megabytes for nothing.
    this.checkRoom(accountId, Number(request.headers['content-length']) || 0)
    const ciphertext = await readBytes(request, MAX_SNAPSHOT_BYTES)
    if (snapshotNeeds(ciphertext) === null) {
      throw new Refused(400, 'invalid_request', 'Not an encrypted snapshot')
    }
    sendJson(response, 200, this.add(accountId, id, days, note, ciphertext))
  }

  private checkRoom(accountId: string, bytes: number): void {
    if (bytes > MAX_SNAPSHOT_BYTES) throw new Refused(413, 'too_large', 'The snapshot is too large')
    const used = this.sql
      .of(
        `SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM snapshots
         WHERE account_id = ? AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(accountId, this.now()) as Row
    const { count, bytes: most } = this.limits
    if (Number(used.n) >= count || Number(used.bytes) + bytes > most) {
      throw new Refused(507, 'quota_exceeded', 'The account has too many snapshots')
    }
  }

  private add(
    accountId: string,
    id: string,
    days: number | null,
    note: string,
    ciphertext: Buffer,
  ) {
    const createdAt = this.now()
    const expiresAt = days === null ? null : createdAt + days * DAY_MS
    this.sweep()
    this.sql.together(() => {
      this.checkRoom(accountId, ciphertext.byteLength)
      if (this.sql.of('SELECT 1 FROM snapshots WHERE id = ?').get(id)) {
        throw new Refused(409, 'taken', 'There is a snapshot of this id')
      }
      this.sql
        .of(
          `INSERT INTO snapshots (id, account_id, created_at, expires_at, note, bytes, ciphertext)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, accountId, createdAt, expiresAt, note, ciphertext.byteLength, ciphertext)
    })
    return { createdAt, expiresAt }
  }

  private list(accountId: string) {
    const rows = this.sql
      .of(
        `SELECT id, created_at, expires_at, note, bytes FROM snapshots
         WHERE account_id = ? AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC, id`,
      )
      .all(accountId, this.now()) as Row[]
    return {
      snapshots: rows.map((row) => ({
        id: row.id,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        note: row.note,
        bytes: row.bytes,
      })),
    }
  }

  /** One that ended reads as one that never was, so an old link tells nothing. */
  private open(id: string, response: ServerResponse): void {
    const row = isSnapshotId(id)
      ? (this.sql
          .of(
            `SELECT ciphertext FROM snapshots
             WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)`,
          )
          .get(id, this.now()) as Row | undefined)
      : undefined
    if (!row) throw new Refused(404, 'not_found', 'No such snapshot')
    const ciphertext = row.ciphertext as Uint8Array
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': ciphertext.byteLength,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
    })
    response.end(ciphertext)
  }

  private sweep(): void {
    this.sql.of('DELETE FROM snapshots WHERE expires_at <= ?').run(this.now())
  }
}
