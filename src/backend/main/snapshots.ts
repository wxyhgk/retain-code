// The links to snapshots on the user's own account service. A window hands over a snapshot it
// encrypted; main signs the request in, and seals the note that lets the owner's computers list the
// link again. The key goes to neither the service nor a log.

import {
  isSnapshotDays,
  isSnapshotId,
  MAX_SNAPSHOT_BYTES,
  openSnapshotNote,
  parseSnapshotFragment,
  sealSnapshotNote,
  snapshotLink,
  SNAPSHOT_NOTE_HEADER,
  snapshotNeeds,
  SNAPSHOTS_API,
  type SnapshotLink,
  type SnapshotLinks,
  type SnapshotLinksOff,
  type SnapshotPublished,
  type SnapshotUpload,
} from '@shared/snapshot-link'
import { MAX_SHARE_PASSWORD } from '@shared/remote/share'
import { NotSignedIn, type Account } from './account'
import { createLogger } from '../../common/node/log'

const ASK_MS = 15_000
const UPLOAD_MS = 5 * 60_000
const MAX_TITLE_CHARS = 1000

const log = createLogger('snapshots')

/** A service the user is signed in to with a password, and how it is reached. */
export interface SnapshotService {
  base: string
  account: Pick<Account, 'accountKeys' | 'withAccessToken'>
  fetch: (url: string, init: RequestInit) => Promise<Response>
}

class Unauthorized extends Error {}

/** The service cannot be reached, or answered what a snapshot service does not. */
class Unavailable extends Error {
  constructor(readonly state: SnapshotLinksOff) {
    super(state)
  }
}

export class SnapshotAccess {
  /** `services`: those signed in to, in the order they are preferred; none while signed out. */
  constructor(private readonly services: () => readonly SnapshotService[]) {}

  private async service(): Promise<{ service: SnapshotService; syncKey: Uint8Array }> {
    let state: SnapshotLinksOff = 'signed-out'
    for (const service of this.services()) {
      const syncKey = service.account.accountKeys()?.sync
      const answer = await service
        .fetch(`${service.base}/api/v1/server`, { signal: AbortSignal.timeout(ASK_MS) })
        .catch(() => null)
      if (!answer) {
        state = 'offline'
        continue
      }
      const about: unknown = answer.ok ? await answer.json().catch(() => null) : null
      if (syncKey && (about as { snapshots?: unknown } | null)?.snapshots === true) {
        return { service, syncKey }
      }
      if (state === 'signed-out') state = 'unsupported'
    }
    throw new Unavailable(state)
  }

  private ask(
    { base, account, fetch }: SnapshotService,
    route: string,
    init: RequestInit,
    timeout = ASK_MS,
  ): Promise<Response> {
    return account.withAccessToken(
      async (token) => {
        const answer = await fetch(base + route, {
          ...init,
          headers: { ...init.headers, authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(timeout),
        })
        if (answer.status === 401) throw new Unauthorized()
        return answer
      },
      (error) => error instanceof Unauthorized,
    )
  }

  private stateOf(error: unknown): SnapshotLinksOff {
    if (error instanceof Unavailable) return error.state
    if (error instanceof NotSignedIn || error instanceof Unauthorized) return 'signed-out'
    log.warn(`The account service did not answer: ${(error as Error).message}`)
    return 'offline'
  }

  async links(): Promise<SnapshotLinks> {
    try {
      const { service, syncKey } = await this.service()
      const answer = await this.ask(service, SNAPSHOTS_API, {})
      if (!answer.ok) throw new Error(`Status ${answer.status}`)
      const { snapshots } = (await answer.json()) as { snapshots: unknown }
      const links = await Promise.all(
        (Array.isArray(snapshots) ? snapshots : []).map((row) =>
          readLink(row as Record<string, unknown>, service.base, syncKey),
        ),
      )
      return { state: 'ready', links: links.filter((link) => link !== null) }
    } catch (error) {
      return { state: this.stateOf(error) }
    }
  }

  async publish(value: unknown): Promise<SnapshotPublished> {
    const { id, key, password, title, days, sealed } = readUpload(value)
    if (sealed.byteLength > MAX_SNAPSHOT_BYTES) return { ok: false, reason: 'too-large' }
    try {
      const { service, syncKey } = await this.service()
      const note = await sealSnapshotNote({ title, key, password }, id, syncKey)
      const answer = await this.ask(
        service,
        `${SNAPSHOTS_API}/${id}?days=${days ?? 'never'}`,
        {
          method: 'PUT',
          body: Uint8Array.from(sealed),
          headers: { 'content-type': 'application/octet-stream', [SNAPSHOT_NOTE_HEADER]: note },
        },
        UPLOAD_MS,
      )
      if (answer.ok) return { ok: true, link: snapshotLink(service.base, { id, key }) }
      log.warn(`The account service refused a snapshot: ${answer.status}`)
      // A proxy in front of the service refuses a large body the same way.
      if (answer.status === 413) return { ok: false, reason: 'too-large' }
      return { ok: false, reason: answer.status === 507 ? 'full' : 'failed' }
    } catch (error) {
      return { ok: false, reason: this.stateOf(error) }
    }
  }

  /** Ends a link for good; one that is gone already is as good as deleted. */
  async remove(id: unknown): Promise<boolean> {
    if (!isSnapshotId(id)) throw new Error('A snapshot is named by its id')
    try {
      const { service } = await this.service()
      const answer = await this.ask(service, `${SNAPSHOTS_API}/${id}`, { method: 'DELETE' })
      return answer.ok || answer.status === 404
    } catch (error) {
      this.stateOf(error)
      return false
    }
  }
}

function readUpload(value: unknown): SnapshotUpload {
  const { id, key, password, title, days, sealed } = (value ?? {}) as Record<string, unknown>
  if (typeof id !== 'string' || typeof key !== 'string' || !parseSnapshotFragment(`${id}.${key}`)) {
    throw new Error('A snapshot has an id and a key')
  }
  if (password !== null && (typeof password !== 'string' || password.length > MAX_SHARE_PASSWORD)) {
    throw new Error("A snapshot's password must be a short string or null")
  }
  if (typeof title !== 'string' || title.length > MAX_TITLE_CHARS) {
    throw new Error(`A title must be a string of at most ${MAX_TITLE_CHARS} characters`)
  }
  if (!isSnapshotDays(days)) throw new Error('A snapshot ends after one of the offered times')
  // One that is not encrypted never leaves, whatever a window says.
  if (
    !(sealed instanceof Uint8Array) ||
    snapshotNeeds(sealed) !== (password === null ? 'link' : 'password')
  ) {
    throw new Error('A snapshot is encrypted before it is handed over')
  }
  return { id, key, password, title, days, sealed }
}

async function readLink(
  row: Record<string, unknown>,
  base: string,
  syncKey: Uint8Array,
): Promise<SnapshotLink | null> {
  const { id, createdAt, expiresAt, note, bytes } = row
  if (!isSnapshotId(id) || typeof createdAt !== 'number' || typeof bytes !== 'number') return null
  const opened = typeof note === 'string' ? await openSnapshotNote(note, id, syncKey) : null
  return {
    id,
    title: opened?.title ?? '',
    createdAt,
    expiresAt: typeof expiresAt === 'number' ? expiresAt : null,
    bytes,
    link: opened ? snapshotLink(base, { id, key: opened.key }) : null,
    password: opened?.password ?? null,
  }
}
