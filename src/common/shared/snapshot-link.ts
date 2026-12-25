// A snapshot behind a link. A window encrypts the file with a fresh key, the user's account service
// keeps the ciphertext, and the key is in the link's fragment, which no browser sends: whoever has
// the link can read the snapshot, and the service cannot. With a password as well, the key takes
// both, so a link that went astray opens nothing.

import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { currentPrimitives } from './remote/primitives'
import { decodeRelayBytes, encodeRelayBytes } from './remote/relay'
import { shareKey } from './remote/share'

/** The page of the web client that opens a snapshot. */
export const SNAPSHOT_PATH = '/snapshot'
/** What the owner asks the service for: the list, and one snapshot by its id. */
export const SNAPSHOTS_API = '/api/v1/snapshots'
/** What anybody with a link asks for. */
export const SNAPSHOT_API = '/api/v1/snapshot/'
/** The owner's sealed note on a snapshot, which goes along with its upload. */
export const SNAPSHOT_NOTE_HEADER = 'x-snapshot-note'

/** The largest ciphertext the service takes. */
export const MAX_SNAPSHOT_BYTES = 12 * 1024 * 1024
/** The largest finished page a client opens, in the preview and behind a link. */
export const MAX_SNAPSHOT_HTML_BYTES = 64 * 1024 * 1024
export const MAX_SNAPSHOT_NOTE_CHARS = 4096
/** How many days a link can work; null for one that ends only when it is deleted. */
export const SNAPSHOT_DAYS = [1, 7, 30, null] as const
export type SnapshotDays = (typeof SNAPSHOT_DAYS)[number]

export const isSnapshotDays = (value: unknown): value is SnapshotDays =>
  (SNAPSHOT_DAYS as readonly unknown[]).includes(value)

const ID_BYTES = 16
const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
const MAX_TITLE_CHARS = 200

/** The first byte of a sealed snapshot: its version, and whether it takes a password. */
const OPEN_BY_LINK = 1
const OPEN_BY_PASSWORD = 2

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const BODY_CONTEXT = utf8('kettu-snapshot/body/1\0')
const NOTE_CONTEXT = utf8('kettu-snapshot/note/1\0')

function joined(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** What a link names: the snapshot, and the secret that opens it. */
export interface SnapshotSecret {
  id: string
  key: string
}

const isBytes = (value: unknown, length: number): value is string =>
  typeof value === 'string' &&
  value.length < 64 &&
  decodeRelayBytes(value)?.length === length &&
  encodeRelayBytes(decodeRelayBytes(value)!) === value

export const isSnapshotId = (value: unknown): value is string => isBytes(value, ID_BYTES)

export function newSnapshotSecret(): SnapshotSecret {
  const random = (length: number): string =>
    encodeRelayBytes(crypto.getRandomValues(new Uint8Array(length)))
  return { id: random(ID_BYTES), key: random(KEY_BYTES) }
}

export const snapshotLink = (origin: string, { id, key }: SnapshotSecret): string =>
  `${origin}${SNAPSHOT_PATH}#${id}.${key}`

/** Reads a link's fragment without its `#`; null when it is cut off or is none. */
export function parseSnapshotFragment(fragment: string): SnapshotSecret | null {
  const [id, key, ...rest] = fragment.split('.')
  return rest.length === 0 && isSnapshotId(id) && isBytes(key, KEY_BYTES) ? { id, key } : null
}

/** The key of the snapshot, for which guessing at a password takes the link too. */
async function cipherOf({ id, key }: SnapshotSecret, password: string | null) {
  const secret = decodeRelayBytes(key)!
  const from = password === null ? secret : await shareKey(password, decodeRelayBytes(id)!, secret)
  return currentPrimitives().aesGcm(
    hkdf(sha256, from, decodeRelayBytes(id)!, utf8('kettu-snapshot/key/1'), KEY_BYTES),
  )
}

export async function sealSnapshot(
  content: Uint8Array,
  secret: SnapshotSecret,
  password: string | null,
): Promise<Uint8Array> {
  const mark = Uint8Array.of(password === null ? OPEN_BY_LINK : OPEN_BY_PASSWORD)
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const cipher = await cipherOf(secret, password)
  const about = joined(BODY_CONTEXT, mark, decodeRelayBytes(secret.id)!)
  return joined(mark, nonce, await cipher.seal(nonce, content, about))
}

/** Whether the bytes are a sealed snapshot at all, and whether it takes a password. */
export function snapshotNeeds(sealed: Uint8Array): 'link' | 'password' | null {
  if (sealed.length < 1 + NONCE_BYTES + TAG_BYTES) return null
  return sealed[0] === OPEN_BY_LINK ? 'link' : sealed[0] === OPEN_BY_PASSWORD ? 'password' : null
}

/** What was sealed; null when the link, the password or the bytes are not the right ones. */
export async function openSnapshot(
  sealed: Uint8Array,
  secret: SnapshotSecret,
  password: string | null,
): Promise<Uint8Array | null> {
  const needs = snapshotNeeds(sealed)
  if (needs === null || (needs === 'password') !== (password !== null)) return null
  const cipher = await cipherOf(secret, password)
  const start = 1 + NONCE_BYTES
  const about = joined(BODY_CONTEXT, sealed.slice(0, 1), decodeRelayBytes(secret.id)!)
  return cipher.open(sealed.slice(1, start), sealed.slice(start), about).catch(() => null)
}

/** What the owner's computers keep of a link, so that each of them lists it and can copy it. */
export interface SnapshotNote {
  title: string
  key: string
  password: string | null
}

const noteCipher = (syncKey: Uint8Array) =>
  currentPrimitives().aesGcm(
    hkdf(sha256, syncKey, undefined, utf8('kettu-snapshot/notes/1'), KEY_BYTES),
  )

/** Seals the note with a key made from the account's sync key, which the service never has. */
export async function sealSnapshotNote(
  note: SnapshotNote,
  id: string,
  syncKey: Uint8Array,
): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const title = Array.from(note.title).slice(0, MAX_TITLE_CHARS).join('')
  const cipher = await noteCipher(syncKey)
  const sealed = await cipher.seal(
    nonce,
    utf8(JSON.stringify({ ...note, title })),
    joined(NOTE_CONTEXT, decodeRelayBytes(id)!),
  )
  return encodeRelayBytes(joined(nonce, sealed))
}

/** The note, or null when another account's keys sealed it. */
export async function openSnapshotNote(
  sealed: string,
  id: string,
  syncKey: Uint8Array,
): Promise<SnapshotNote | null> {
  const bytes = sealed.length <= MAX_SNAPSHOT_NOTE_CHARS ? decodeRelayBytes(sealed) : null
  if (!bytes || bytes.length < NONCE_BYTES + TAG_BYTES || !isSnapshotId(id)) return null
  try {
    const cipher = await noteCipher(syncKey)
    const about = joined(NOTE_CONTEXT, decodeRelayBytes(id)!)
    const opened = await cipher.open(bytes.slice(0, NONCE_BYTES), bytes.slice(NONCE_BYTES), about)
    const note = JSON.parse(new TextDecoder().decode(opened)) as Record<string, unknown>
    const { title, key, password } = note
    if (typeof title !== 'string' || !isBytes(key, KEY_BYTES)) return null
    return { title, key, password: typeof password === 'string' ? password : null }
  } catch {
    return null
  }
}

/** One of the owner's links, as the dialog lists it. */
export interface SnapshotLink {
  id: string
  title: string
  createdAt: number
  expiresAt: number | null
  bytes: number
  /** Null when only another account's computers can tell the link. */
  link: string | null
  password: string | null
}

/** Why a link cannot be made here and now. */
export type SnapshotLinksOff = 'signed-out' | 'unsupported' | 'offline' | 'web'

export type SnapshotLinks = { state: 'ready'; links: SnapshotLink[] } | { state: SnapshotLinksOff }

export interface SnapshotUpload {
  id: string
  key: string
  password: string | null
  title: string
  days: SnapshotDays
  sealed: Uint8Array
}

export type SnapshotPublished =
  | { ok: true; link: string }
  | { ok: false; reason: SnapshotLinksOff | 'too-large' | 'full' | 'failed' }
