// `sync/shared.json`: signing the user's other computers in to the account sync has of its own, so
// its password is typed once. Each computer gets a sign-in of its own from the service, handed to
// it with the account's keys over the encrypted connection. Only computers of the account this one
// is reached by are asked, and one the user signed sync out on is left alone.

import type { ConfigSyncShare } from '@shared/config-sync'
import { encodeAccountKeys } from '@shared/account-key'
import { parseJoinable, type SyncJoin } from '@shared/remote/sync-join'
import { hostDisplayName, isHostOnline, type HostStatus } from '@shared/remote/hosts'
import { readJsonFile, writeFileAtomic } from '../../../common/node/json-file'
import type { Account } from '../account'

const VERSION = 1
const FILE_MODE = 0o600
/** A computer that could not be asked or did not take its sign-in is asked again after this. */
const RETRY_MS = 5 * 60_000

type SharingAccount = Pick<Account, 'signedIn' | 'accountKeys' | 'delegateDaemon' | 'revokeDaemon'>

export interface SyncShareDeps {
  file: string
  hosts(): readonly HostStatus[]
  /** Whether requests reach the host now: it is online a moment before its session opens. */
  isOpen(hostId: string): boolean
  /** The account computers connect by, null while signed out: only its computers are asked. */
  accountId(): string | null
  /** The account sync has of its own; null for none. */
  own(): { server: string; account: SharingAccount } | null
  call(hostId: string, method: 'sync.joinable' | 'sync.join', params?: unknown): Promise<unknown>
  changed(): void
  log: { info(message: string): void; warn(message: string): void }
  retryMs?: number
  now?: () => number
}

interface Shared {
  enabled: boolean
  /**
   * When the user last turned this on or signed in: a computer whose sign-in the service ended
   * since it was given one is only signed in again after another such act.
   */
  since: number
  joined: Record<string, number>
}

export class SyncShare {
  private readonly asked = new Set<string>()
  private readonly asking = new Set<string>()
  private retry: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  private constructor(
    private readonly deps: SyncShareDeps,
    private shared: Shared,
  ) {}

  static async load(deps: SyncShareDeps): Promise<SyncShare> {
    const read = await readJsonFile(deps.file)
    const kept = read.kind === 'ok' ? (read.value as Partial<Shared> | null) : null
    const joined = Object.entries(kept?.joined ?? {}).filter(([, at]) => typeof at === 'number')
    return new SyncShare(deps, {
      enabled: kept?.enabled === true,
      since: typeof kept?.since === 'number' ? kept.since : 0,
      joined: Object.fromEntries(joined),
    })
  }

  status(): ConfigSyncShare {
    const { enabled, joined } = this.shared
    const names = this.deps.hosts().filter((host) => !host.removed && joined[host.id] !== undefined)
    return { enabled, computers: enabled ? names.map(hostDisplayName) : [] }
  }

  /** Turns it on or off; computers signed in already stay so. */
  async set(enabled: boolean): Promise<void> {
    this.shared = { ...this.shared, enabled, since: (this.deps.now ?? Date.now)() }
    this.asked.clear()
    await this.save()
    this.deps.changed()
    this.offer()
  }

  /** Sync signed in here again, which its other computers follow. */
  async renew(): Promise<void> {
    if (this.shared.enabled) await this.set(true)
  }

  /** Asks each connected computer not asked since it connected, in the background. */
  offer(): void {
    const online = new Set(
      this.deps
        .hosts()
        .filter(
          (host) => !host.removed && isHostOnline(host.connection) && this.deps.isOpen(host.id),
        )
        .map((host) => host.id),
    )
    for (const id of this.asked) if (!online.has(id)) this.asked.delete(id)
    const accountId = this.deps.accountId()
    if (this.stopped || !this.shared.enabled || !accountId || !this.deps.own()) return
    for (const host of this.deps.hosts()) {
      if (!online.has(host.id) || host.account !== accountId) continue
      if (this.asked.has(host.id) || this.asking.has(host.id)) continue
      this.asked.add(host.id)
      this.asking.add(host.id)
      const { since } = this.shared
      this.join(host.id)
        .catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'unknown_method') {
            this.deps.log.info(`Host ${host.id} is too old to have sync signed in from here`)
            return
          }
          this.deps.log.warn(`Could not sign sync in on host ${host.id}: ${reason(error)}`)
          this.retryLater()
        })
        .finally(() => {
          this.asking.delete(host.id)
          // Turned on again meanwhile, which this one was not asked for.
          if (this.shared.since !== since) this.offer()
        })
    }
  }

  stop(): void {
    this.stopped = true
    if (this.retry) clearTimeout(this.retry)
  }

  private async join(hostId: string): Promise<void> {
    const own = this.deps.own()
    const keys = own?.account.accountKeys()
    if (!own || !keys) return
    const { since } = this.shared
    const found = parseJoinable(await this.deps.call(hostId, 'sync.joinable'))
    if (!found) throw new Error('The answer is not one')
    if (found.state === 'signed-in' && found.server === own.server) {
      return this.mark(hostId, this.shared.joined[hostId] ?? since)
    }
    const ended = found.state === 'ended' && found.server === own.server
    if (found.state !== 'open' && !(ended && this.shared.joined[hostId] !== since)) {
      return this.mark(hostId, null)
    }
    // The user may have turned this off or signed sync out while the computer answered.
    if (!this.shared.enabled || this.deps.own()?.account !== own.account) return
    const given = await own.account.delegateDaemon(found.client)
    const sent: SyncJoin = {
      server: own.server,
      account: given.account,
      subscription: given.subscription,
      refreshToken: given.refreshToken,
      keys: encodeAccountKeys(keys),
    }
    const joined = await this.deps.call(hostId, 'sync.join', sent).then(
      (answer) => answer === true,
      // It may have taken the sign-in all the same, which then is not to be ended.
      async () => {
        const now = parseJoinable(await this.deps.call(hostId, 'sync.joinable').catch(() => null))
        return now?.state === 'signed-in' && now.server === own.server
      },
    )
    if (!joined) {
      await own.account.revokeDaemon(given.refreshToken).catch(() => undefined)
      throw new Error('It did not take the sign-in')
    }
    this.deps.log.info(`Signed sync in on host ${hostId}`)
    await this.mark(hostId, since)
  }

  private async mark(hostId: string, since: number | null): Promise<void> {
    if ((this.shared.joined[hostId] ?? null) === since) return
    const joined = { ...this.shared.joined }
    if (since === null) delete joined[hostId]
    else joined[hostId] = since
    this.shared = { ...this.shared, joined }
    await this.save()
    this.deps.changed()
  }

  /** The computer counts as asked until then, or every change of a host would ask it again. */
  private retryLater(): void {
    if (this.retry || this.stopped) return
    this.retry = setTimeout(() => {
      this.retry = null
      this.asked.clear()
      this.offer()
    }, this.deps.retryMs ?? RETRY_MS)
    this.retry.unref?.()
  }

  private save(): Promise<void> {
    const text = `${JSON.stringify({ version: VERSION, ...this.shared }, null, 2)}\n`
    return writeFileAtomic(this.deps.file, text, FILE_MODE)
  }
}

function reason(error: unknown): string {
  const message = (error as { message?: unknown } | null)?.message
  return typeof message === 'string' ? message : String(error)
}
