// The encrypted items of each account's configuration sync, for a server that runs no relay program
// beside it. What an item holds only the account's clients can read; here it is a blob with a
// revision. An account's vault has a generation, which a reset raises, so a client that has not
// heard of the reset cannot write into the new one.

import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { isConfigSyncDomain, isValidSyncItemId } from '@shared/config-sync'
import { Refused } from './accounts'
import { readBytes, sendJson } from './http'
import { Statements } from './statements'

const MAX_ITEM_BYTES = 8 * 1024 * 1024
const QUOTA_BYTES = 64 * 1024 * 1024

type Row = Record<string, string | number | null | Uint8Array>

/** `accounts` is the accounts' own table, so an account deleted takes its items along. */
const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS vaults (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    revision INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS items (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    domain TEXT NOT NULL,
    item_id TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    etag TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    ciphertext BLOB,
    device_id TEXT,
    PRIMARY KEY (account_id, domain, item_id)
  ) STRICT;
`

export class SyncStore {
  private readonly db: DatabaseSync
  private readonly sql: Statements

  /** `file` is the accounts' database, opened by `Accounts` before. */
  constructor(
    file: string,
    private readonly now: () => number = Date.now,
  ) {
    this.db = new DatabaseSync(file)
    this.db.exec(SCHEMA)
    this.sql = new Statements(this.db)
  }

  close(): void {
    this.db.close()
  }

  /** Answers a request for the account's items; `route` is what follows `/sync/`. */
  async answer(
    accountId: string,
    route: string,
    query: URLSearchParams,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const { method } = request
    if (method === 'GET' && route === 'status')
      return sendJson(response, 200, this.status(accountId))
    if (method === 'GET' && route === 'items') {
      return sendJson(response, 200, this.list(accountId, query))
    }
    if (method === 'POST' && route === 'reset')
      return sendJson(response, 200, this.reset(accountId))
    const [, domain, itemId] = /^items\/([^/]+)\/([^/]+)$/.exec(route) ?? []
    if (!isConfigSyncDomain(domain) || !isValidSyncItemId(itemId)) {
      throw new Refused(404, 'not_found', 'No such item')
    }
    if (method === 'GET') return this.get(accountId, domain, itemId, response)
    if (method !== 'PUT' && method !== 'DELETE') {
      throw new Refused(405, 'invalid_request', 'Not a request for an item')
    }
    const ciphertext = method === 'PUT' ? await readBytes(request, MAX_ITEM_BYTES) : null
    sendJson(response, 200, this.write(accountId, domain, itemId, ciphertext, request))
  }

  private vault(accountId: string): { generation: number; revision: number } {
    const row = this.sql
      .of('SELECT generation, revision FROM vaults WHERE account_id = ?')
      .get(accountId) as Row | undefined
    return {
      generation: (row?.generation as number) ?? 1,
      revision: (row?.revision as number) ?? 0,
    }
  }

  private used(accountId: string): { usedBytes: number; itemCount: number } {
    const row = this.sql
      .of(
        `SELECT COALESCE(SUM(LENGTH(ciphertext)), 0) AS bytes, COUNT(ciphertext) AS n
         FROM items WHERE account_id = ?`,
      )
      .get(accountId) as Row
    return { usedBytes: row.bytes as number, itemCount: row.n as number }
  }

  private status(accountId: string) {
    const { generation, revision } = this.vault(accountId)
    return {
      enabled: true,
      vaultGeneration: generation,
      cursor: revision,
      quotaBytes: QUOTA_BYTES,
      ...this.used(accountId),
    }
  }

  private list(accountId: string, query: URLSearchParams) {
    const { generation, revision } = this.vault(accountId)
    const rows = this.sql
      .of(
        `SELECT domain, item_id, schema_version, etag, revision, updated_at, device_id,
                LENGTH(ciphertext) AS size
         FROM items
         WHERE account_id = ? AND revision > ? AND (? IS NULL OR domain = ?)
           AND (? = 1 OR ciphertext IS NOT NULL)
         ORDER BY revision`,
      )
      .all(
        accountId,
        Number(query.get('since')) || 0,
        query.get('domain'),
        query.get('domain'),
        query.get('includeDeleted') === '1' ? 1 : 0,
      ) as Row[]
    return {
      vaultGeneration: generation,
      nextCursor: revision,
      items: rows.map((row) => ({
        domain: row.domain,
        itemId: row.item_id,
        schemaVersion: row.schema_version,
        etag: row.etag,
        revision: row.revision,
        updatedAt: row.updated_at,
        deleted: row.size === null,
        sizeBytes: row.size ?? 0,
        deviceId: row.device_id,
      })),
    }
  }

  private item(accountId: string, domain: string, itemId: string): Row | undefined {
    return this.sql
      .of('SELECT * FROM items WHERE account_id = ? AND domain = ? AND item_id = ?')
      .get(accountId, domain, itemId) as Row | undefined
  }

  /** What a write compares with: the item without its blob. */
  private head(accountId: string, domain: string, itemId: string): Row | undefined {
    return this.sql
      .of(
        `SELECT etag, schema_version, LENGTH(ciphertext) AS size
         FROM items WHERE account_id = ? AND domain = ? AND item_id = ?`,
      )
      .get(accountId, domain, itemId) as Row | undefined
  }

  private get(accountId: string, domain: string, itemId: string, response: ServerResponse): void {
    const row = this.item(accountId, domain, itemId)
    if (!row) throw new Refused(404, 'not_found', 'No such item')
    const { revision, etag } = row
    const updatedAt = row.updated_at
    if (row.ciphertext === null) {
      return sendJson(response, 410, { error: 'deleted', revision, updatedAt, etag })
    }
    const ciphertext = row.ciphertext as Uint8Array
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': ciphertext.byteLength,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      etag: String(etag),
      'x-sync-revision': String(revision),
      'x-sync-updated-at': String(updatedAt),
      'x-sync-schema-version': String(row.schema_version),
      'x-sync-vault-generation': String(this.vault(accountId).generation),
      ...(row.device_id ? { 'x-sync-device-id': String(row.device_id) } : {}),
    })
    response.end(ciphertext)
  }

  /** Puts an item, or with `null` leaves a mark that it was deleted. */
  private write(
    accountId: string,
    domain: string,
    itemId: string,
    ciphertext: Buffer | null,
    { headers }: IncomingMessage,
  ) {
    const vault = this.vault(accountId)
    if (Number(headers['x-sync-vault-generation']) !== vault.generation) {
      throw new Refused(409, 'vault_generation_mismatch', 'The vault was reset', {
        serverGeneration: vault.generation,
      })
    }
    const before = this.head(accountId, domain, itemId)
    if (!before && !ciphertext) throw new Refused(404, 'not_found', 'No such item')
    const live = before && before.size !== null
    const { 'if-match': match, 'if-none-match': none } = headers
    if (live && ((none === '*' && ciphertext) || (match && match !== before.etag))) {
      throw new Refused(412, 'etag_mismatch', 'The item was changed', { currentEtag: before.etag })
    }
    const { usedBytes } = this.used(accountId)
    const kept = live ? (before.size as number) : 0
    if (ciphertext && usedBytes - kept + ciphertext.byteLength > QUOTA_BYTES) {
      throw new Refused(507, 'quota_exceeded', 'The vault is full', {
        usedBytes,
        quotaBytes: QUOTA_BYTES,
      })
    }
    const revision = vault.revision + 1
    const digest = createHash('sha256')
      .update(ciphertext ?? '')
      .digest('hex')
      .slice(0, 16)
    const etag = `"${digest}-${revision}"`
    const updatedAt = this.now()
    const device = headers['x-sync-device-id']
    this.sql.together(() => {
      this.setVault(accountId, vault.generation, revision)
      this.sql
        .of(
          `INSERT OR REPLACE INTO items (account_id, domain, item_id, schema_version, etag, revision,
           updated_at, ciphertext, device_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          accountId,
          domain,
          itemId,
          Math.trunc(Number(headers['x-sync-schema-version'])) ||
            Number(before?.schema_version ?? 1),
          etag,
          revision,
          updatedAt,
          ciphertext,
          typeof device === 'string' ? device.slice(0, 128) : null,
        )
    })
    return {
      etag,
      revision,
      updatedAt,
      vaultGeneration: vault.generation,
      usedBytes: usedBytes - kept + (ciphertext?.byteLength ?? 0),
    }
  }

  private setVault(accountId: string, generation: number, revision: number): void {
    this.sql
      .of('INSERT OR REPLACE INTO vaults (account_id, generation, revision) VALUES (?, ?, ?)')
      .run(accountId, generation, revision)
  }

  private reset(accountId: string) {
    const { generation, revision } = this.vault(accountId)
    this.sql.of('DELETE FROM items WHERE account_id = ?').run(accountId)
    this.setVault(accountId, generation + 1, revision)
    return { vaultGeneration: generation + 1, usedBytes: 0 }
  }
}
