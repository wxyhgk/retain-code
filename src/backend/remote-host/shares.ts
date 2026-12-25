// `remote/shares.json`: what the owner shares, the invitations to it and the guests who came in.
// The remote host alone owns it. An invitation keeps the handshake key made from its password and
// link, sealed with a key from the host's identity, and neither of the two themselves.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import path from 'node:path'
import {
  END_AFTER,
  INVITE_ID_BYTES,
  INVITE_TTL_MS,
  isShareId,
  LOCK_AFTER,
  LOCK_MS,
  MAX_GUEST_NAME,
  MAX_GUESTS,
  MAX_INVITES,
  guestIdOf,
  hexOf,
  normalizeGuestName,
  parseGuestRights,
  parseShareTarget,
  rightsOf,
  sameTarget,
  type GuestRefusal,
  type GuestRights,
  type Share,
  type ShareTarget,
} from '@shared/remote/share'
import { decodeRelayBytes } from '@shared/remote/relay'
import { cutText } from '@shared/whole-text'
import { JsonFile, type LogFn, type Migration } from '../agent-host/storage'
import { publicKeyBytes } from './devices'

const SHARES_VERSION = 2
const SHARES_MIGRATIONS: Readonly<Record<number, Migration>> = {
  // A guest saw less when these were made, so none of them opens what a guest sees now.
  1: () => ({ shares: [] }),
}
/** The most things shared at once. */
export const MAX_SHARES = 50
const MAX_REMOVED = 200
const NONCE_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const PASS_BYTES = 32

interface StoredGuest {
  id: string
  /** Their X25519 public key, in base64. */
  publicKey: string
  name: string
  rights: GuestRights
  joinedAt: number
  /** The invitation they came by, whose password they come back with. */
  inviteId: string
  /** A coding agent rather than a person. */
  agent?: true
}

interface StoredInvite {
  id: string
  /** The handshake key, sealed, in base64. */
  key: string
  /** The hash of the pass a relay lets its guests through by. */
  pass: string
  /** What the people who join by it may do, until the owner changes it for one of them. */
  rights: GuestRights
  expiresAt: number
  /** False once a guest was removed, who still knows its password. */
  open: boolean
  /** Wrong passwords since the last right one, and in all. */
  row: number
  wrong: number
  lockedUntil: number | null
}

interface StoredShare {
  id: string
  target: ShareTarget
  createdAt: number
  guests: StoredGuest[]
  invites: StoredInvite[]
  /** The public keys of the guests removed, oldest first. */
  removed: string[]
}

interface SharesFile {
  version: typeof SHARES_VERSION
  shares: StoredShare[]
}

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0

function parseGuest(value: unknown): StoredGuest | null {
  if (typeof value !== 'object' || value === null) return null
  const { publicKey, name, rights, joinedAt, inviteId, agent } = value as Record<string, unknown>
  const key = publicKeyBytes(publicKey)
  const given = parseGuestRights(rights)
  const named = normalizeGuestName(name)
  if (!key || !given || !named || !isTime(joinedAt) || !isShareId(inviteId)) return null
  // The id follows from the key, whatever the file says.
  return {
    id: guestIdOf(key),
    publicKey: publicKey as string,
    name: named,
    rights: rightsOf(given, agent === true),
    joinedAt,
    inviteId,
    ...(agent === true ? { agent } : {}),
  }
}

function parseInvite(value: unknown): StoredInvite | null {
  if (typeof value !== 'object' || value === null) return null
  const { id, key, pass, expiresAt, open, row, wrong, lockedUntil, ...rest } = value as Record<
    string,
    unknown
  >
  const rights = parseGuestRights(rest.rights)
  if (!isShareId(id) || typeof key !== 'string' || !isTime(expiresAt)) return null
  if (typeof pass !== 'string' || decodeRelayBytes(pass)?.length !== PASS_BYTES) return null
  if (!rights || typeof open !== 'boolean' || !isCount(row) || !isCount(wrong)) return null
  if (lockedUntil !== null && !isTime(lockedUntil)) return null
  return { id, key, pass, rights, expiresAt, open, row, wrong, lockedUntil }
}

function parseShare(value: unknown): StoredShare | null {
  if (typeof value !== 'object' || value === null) return null
  const { id, target, createdAt, guests, invites, removed } = value as Record<string, unknown>
  const shared = parseShareTarget(target)
  if (!isShareId(id) || !shared || !isTime(createdAt)) return null
  if (!Array.isArray(guests) || !Array.isArray(invites) || !Array.isArray(removed)) return null
  const people = guests.map(parseGuest)
  const open = invites.map(parseInvite)
  // One that does not read ends the whole share rather than letting someone in by a guess.
  if (people.includes(null) || open.includes(null)) return null
  if (removed.some((key) => publicKeyBytes(key) === null)) return null
  return {
    id,
    target: shared,
    createdAt,
    guests: people as StoredGuest[],
    invites: open as StoredInvite[],
    removed: removed as string[],
  }
}

function parseSharesFile(data: Record<string, unknown>): SharesFile | string {
  if (!Array.isArray(data.shares)) return 'shares is not a list'
  return { version: SHARES_VERSION, shares: data.shares.flatMap((item) => parseShare(item) ?? []) }
}

function admitted({ id: shareId, target }: StoredShare, guest: StoredGuest): AdmittedGuest {
  const { id, name, rights, agent = false } = guest
  return { id, name, shareId, target, rights, agent }
}

/** An invitation as a guest's first frame is tried against it. */
export interface InviteTry {
  shareId: string
  inviteId: string
  key: Uint8Array
}

/** A guest let in: who they are to the host, and what they reach. */
export interface AdmittedGuest {
  id: string
  name: string
  shareId: string
  target: ShareTarget
  rights: GuestRights
  agent: boolean
}

export interface ShareStoreOptions {
  /** Seals the invitations' keys. */
  storeKey: Uint8Array
  log: LogFn
  now?: () => number
  /** What is shared, by whom it is used or what waits changed. */
  changed?(): void
}

export class ShareStore {
  private readonly shares = new Map<string, StoredShare>()
  private readonly now: () => number

  private constructor(
    private readonly file: JsonFile<SharesFile>,
    private readonly options: ShareStoreOptions,
    shares: readonly StoredShare[],
  ) {
    this.now = options.now ?? Date.now
    for (const share of shares) this.shares.set(share.id, share)
  }

  static async load(userDataPath: string, options: ShareStoreOptions): Promise<ShareStore> {
    const file = new JsonFile<SharesFile>({
      file: path.join(userDataPath, 'remote', 'shares.json'),
      version: SHARES_VERSION,
      migrations: SHARES_MIGRATIONS,
      parse: parseSharesFile,
      empty: () => ({ version: SHARES_VERSION, shares: [] }),
      log: options.log,
    })
    const { shares } = await file.load()
    return new ShareStore(file, options, shares)
  }

  get empty(): boolean {
    return this.shares.size === 0
  }

  /** Everything shared, with who `online` says is connected. */
  list(online: (guestId: string, shareId: string) => boolean): Share[] {
    return [...this.shares.values()].map((share) => ({
      id: share.id,
      target: share.target,
      createdAt: share.createdAt,
      guests: share.guests.map(({ id, name, rights, joinedAt, agent }) => ({
        id,
        name,
        rights,
        agent: agent === true,
        joinedAt,
        online: online(id, share.id),
      })),
      invites: share.invites
        .filter((invite) => this.isOpen(invite))
        .map(({ id, expiresAt, lockedUntil }) => ({
          id,
          expiresAt,
          lockedUntil: lockedUntil !== null && lockedUntil > this.now() ? lockedUntil : null,
        })),
    }))
  }

  /**
   * A new invitation to `target`, which is shared from now on if it was not; null when there are
   * too many. `makeKeys` derives, for the invitation's id, the handshake key and the pass's hash.
   */
  async invite(
    target: ShareTarget,
    rights: GuestRights,
    makeKeys: (inviteId: Uint8Array) => Promise<{ key: Uint8Array; pass: string }>,
  ): Promise<{ shareId: string; inviteId: Uint8Array; expiresAt: number } | null> {
    const inviteId = new Uint8Array(randomBytes(INVITE_ID_BYTES))
    const { key, pass } = await makeKeys(inviteId)
    let share = [...this.shares.values()].find((item) => sameTarget(item.target, target))
    if (!share && this.shares.size >= MAX_SHARES) return null
    if (share && share.invites.filter((item) => this.isOpen(item)).length >= MAX_INVITES)
      return null
    if (!share) {
      share = {
        id: randomBytes(16).toString('hex'),
        target,
        createdAt: this.now(),
        guests: [],
        invites: [],
        removed: [],
      }
      this.shares.set(share.id, share)
    }
    const id = hexOf(inviteId)
    const expiresAt = this.now() + INVITE_TTL_MS
    share.invites.push({
      id,
      key: this.seal(key, id),
      pass,
      rights: { ...rights },
      expiresAt,
      open: true,
      row: 0,
      wrong: 0,
      lockedUntil: null,
    })
    this.tidy(share)
    this.save()
    return { shareId: share.id, inviteId, expiresAt }
  }

  /** The hashes of the passes a relay lets guests through by: those new people or guests use. */
  get passes(): string[] {
    return [...this.shares.values()].flatMap(({ guests, invites }) =>
      invites
        .filter(({ id, open, wrong, expiresAt }) => {
          const takesNew = open && wrong < END_AFTER && this.now() < expiresAt
          return takesNew || guests.some((guest) => guest.inviteId === id)
        })
        .map(({ pass }) => pass),
    )
  }

  /** The invitation a first frame names, or null for one that is gone. */
  find(inviteId: Uint8Array): InviteTry | null {
    const id = hexOf(inviteId)
    for (const share of this.shares.values()) {
      const invite = share.invites.find((item) => item.id === id)
      const key = invite && this.open(invite.key, id)
      if (invite && key) return { shareId: share.id, inviteId: id, key }
    }
    return null
  }

  /**
   * Whether the key a first frame named may try the password now, and if not, why. A new key's try
   * counts as wrong until `admit` says it was right, so tries sent at once cannot pass the limit.
   */
  mayTry(attempt: InviteTry, publicKey: Uint8Array): GuestRefusal | null {
    const { share, invite } = this.parts(attempt)
    if (!share || !invite) return 'ended'
    const key = Buffer.from(publicKey).toString('base64')
    if (share.removed.includes(key)) return 'removed'
    // A guest's own key comes with a proof of it, so nobody else learns of a password by it.
    if (share.guests.some((guest) => guest.publicKey === key)) return null
    if (!this.isOpen(invite)) return 'ended'
    if (invite.lockedUntil !== null && invite.lockedUntil > this.now()) return 'locked'
    if (share.guests.length >= MAX_GUESTS) return 'full'
    invite.row++
    invite.wrong++
    if (invite.row >= LOCK_AFTER) {
      invite.row = 0
      invite.lockedUntil = this.now() + LOCK_MS
    }
    this.save()
    return null
  }

  /** The password was right: a new key's try was not a wrong one after all. */
  passed(attempt: InviteTry, publicKey: Uint8Array): void {
    const { share, invite } = this.parts(attempt)
    const key = Buffer.from(publicKey).toString('base64')
    if (!share || !invite || share.guests.some((guest) => guest.publicKey === key)) return
    invite.wrong--
    invite.row = 0
    invite.lockedUntil = null
    this.save()
  }

  /**
   * The guest with this key, taken in now if they are new, once their password was right; null
   * when the share or its invitation ended meanwhile. A new guest may do what the invitation says,
   * but an agent's messages wait for the owner until they say otherwise for that one.
   */
  admit(
    attempt: InviteTry,
    publicKey: Uint8Array,
    name: string,
    agent = false,
  ): AdmittedGuest | null {
    const { share, invite } = this.parts(attempt)
    if (!share || !invite) return null
    const key = Buffer.from(publicKey).toString('base64')
    if (share.removed.includes(key)) return null
    let guest = share.guests.find((item) => item.publicKey === key)
    if (!guest) {
      if (!this.isOpen(invite) || share.guests.length >= MAX_GUESTS) return null
      guest = {
        id: guestIdOf(publicKey),
        publicKey: key,
        name: freeName(name, share.guests),
        rights: rightsOf({ ...invite.rights, direct: invite.rights.direct && !agent }, agent),
        joinedAt: this.now(),
        inviteId: invite.id,
        ...(agent ? { agent } : {}),
      }
      share.guests.push(guest)
      this.save()
    } else if (agent && !guest.agent) {
      // Who said once that they are an agent stays one, and keeps nothing only people have.
      guest.agent = true
      guest.rights = rightsOf({ ...guest.rights, direct: false }, true)
      this.save()
    }
    return admitted(share, guest)
  }

  /** What the guest may do now, as when a connection opens its port; null once they are out. */
  current(shareId: string, guestId: string): AdmittedGuest | null {
    const share = this.shares.get(shareId)
    const guest = share?.guests.find((item) => item.id === guestId)
    if (!share || !guest) return null
    return admitted(share, guest)
  }

  setRights(shareId: string, guestId: string, rights: GuestRights): boolean {
    const guest = this.shares.get(shareId)?.guests.find((item) => item.id === guestId)
    if (!guest) return false
    guest.rights = rightsOf(rights, guest.agent === true)
    this.save()
    return true
  }

  /**
   * Puts a guest out for good. They still know the link and the password, and a new key costs
   * nothing, so the open invitations take nobody new from now on either.
   */
  remove(shareId: string, guestId: string): boolean {
    const share = this.shares.get(shareId)
    const guest = share?.guests.find((item) => item.id === guestId)
    if (!share || !guest) return false
    share.guests = share.guests.filter((item) => item !== guest)
    share.removed = [...share.removed, guest.publicKey].slice(-MAX_REMOVED)
    for (const invite of share.invites) invite.open = false
    this.tidy(share)
    this.save()
    return true
  }

  /** Stops sharing: its guests and invitations are gone with it. */
  stop(shareId: string): boolean {
    if (!this.shares.delete(shareId)) return false
    this.save()
    return true
  }

  stopAll(): string[] {
    const ids = [...this.shares.keys()]
    this.shares.clear()
    if (ids.length > 0) this.save()
    return ids
  }

  flush(): Promise<unknown> {
    return this.file.flush()
  }

  private parts({ shareId, inviteId }: InviteTry): {
    share: StoredShare | undefined
    invite: StoredInvite | undefined
  } {
    const share = this.shares.get(shareId)
    return { share, invite: share?.invites.find((item) => item.id === inviteId) }
  }

  private isOpen(invite: StoredInvite): boolean {
    return invite.open && invite.wrong < END_AFTER && this.now() < invite.expiresAt
  }

  /** Forgets the invitations that take nobody new and that no guest comes back with. */
  private tidy(share: StoredShare): void {
    share.invites = share.invites.filter(
      (invite) => this.isOpen(invite) || share.guests.some((guest) => guest.inviteId === invite.id),
    )
  }

  private seal(key: Uint8Array, id: string): string {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.options.storeKey, nonce)
    cipher.setAAD(Buffer.from(id))
    return Buffer.concat([nonce, cipher.update(key), cipher.final(), cipher.getAuthTag()]).toString(
      'base64',
    )
  }

  private open(sealed: string, id: string): Uint8Array | null {
    const bytes = Buffer.from(sealed, 'base64')
    if (bytes.length !== NONCE_BYTES + KEY_BYTES + TAG_BYTES) return null
    try {
      const nonce = bytes.subarray(0, NONCE_BYTES)
      const decipher = createDecipheriv('aes-256-gcm', this.options.storeKey, nonce)
      decipher.setAAD(Buffer.from(id))
      decipher.setAuthTag(bytes.subarray(-TAG_BYTES))
      const body = bytes.subarray(NONCE_BYTES, -TAG_BYTES)
      return new Uint8Array(Buffer.concat([decipher.update(body), decipher.final()]))
    } catch {
      return null
    }
  }

  private save(): void {
    this.file.save({ version: SHARES_VERSION, shares: [...this.shares.values()] })
    this.options.changed?.()
  }
}

/** The name, with a number when another guest has it, so two people never look like one. */
function freeName(name: string, guests: readonly StoredGuest[]): string {
  const taken = new Set(guests.map((guest) => guest.name.toLowerCase()))
  if (!taken.has(name.toLowerCase())) return name
  for (let number = 2; ; number++) {
    const next = `${cutText(name, MAX_GUEST_NAME - 6).trim()} (${number})`
    if (!taken.has(next.toLowerCase())) return next
  }
}
