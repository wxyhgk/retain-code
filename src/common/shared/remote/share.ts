// Sharing a session or a project with people who have no account: what an invitation link carries,
// how its password goes into the handshake, and who a guest is to the host. A guest is no paired
// device: its first frame names an invitation, and everything after it goes to the guests' own
// part of the host, which knows only what was shared.

import { hkdf } from '@noble/hashes/hkdf.js'
import { scryptAsync } from '@noble/hashes/scrypt.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { cutText } from '../whole-text'
import { decodePairing, encodePairing, type PairingPayload } from './pairing'
import type { DirectAddress } from './protocol'
import { decodeRelayBytes, encodeRelayBytes } from './relay'

/** What a guest may do besides watching, each given by the owner on its own. */
export interface GuestRights {
  /** Write messages to the agent, which is close to using the owner's computer. */
  send: boolean
  /** With `send`: their messages reach the agent without the owner sending each one on. */
  direct: boolean
  /** Answer the agent's requests for permission. */
  approve: boolean
  /** Take the session and its files along, to go on with them on their own computer. */
  take: boolean
}

/** A new guest only watches. */
export const LEAST_RIGHTS: GuestRights = {
  send: false,
  direct: false,
  approve: false,
  take: false,
}

/** An agent proves nothing by approving another, and takes nothing along: a person does both. */
export function rightsOf(rights: GuestRights, agent: boolean): GuestRights {
  return agent ? { ...rights, approve: false, take: false } : { ...rights }
}

export function sameRights(a: GuestRights, b: GuestRights): boolean {
  return a.send === b.send && a.direct === b.direct && a.approve === b.approve && a.take === b.take
}

export type ShareTarget =
  { kind: 'session'; sessionId: string } | { kind: 'project'; projectPath: string }

/** A guest as the owner sees them. */
export interface ShareGuest {
  id: string
  name: string
  rights: GuestRights
  /** A coding agent of someone's, which joined with its own key. */
  agent: boolean
  online: boolean
  joinedAt: number
}

/** An invitation the owner made that still takes people. */
export interface ShareInvite {
  id: string
  expiresAt: number
  /** Too many wrong passwords: nobody new gets in until then. */
  lockedUntil: number | null
}

/** Something shared, as the owner sees it. */
export interface Share {
  id: string
  target: ShareTarget
  createdAt: number
  guests: ShareGuest[]
  invites: ShareInvite[]
}

/** The links of a new invitation, which the host shows once and does not keep. */
export interface NewInvite {
  shareId: string
  inviteId: string
  expiresAt: number
  /** Opens on the same network, one for each address the host listens on. */
  local: string[]
  /** Opens from anywhere, through a relay the owner runs; null without one that takes guests. */
  anywhere: string | null
}

/** Who a guest's port to the agent host serves, and what it reaches. */
export interface PortGuest {
  id: string
  name: string
  shareId: string
  target: ShareTarget
  rights: GuestRights
  agent: boolean
}

export const INVITE_ID_BYTES = 16
/** How long an invitation takes people. */
export const INVITE_TTL_MS = 24 * 60 * 60_000
/** The wrong passwords in a row that lock an invitation for a while, and those that end it. */
export const LOCK_AFTER = 5
export const END_AFTER = 20
export const LOCK_MS = 5 * 60_000
export const MAX_INVITES = 8
export const MAX_GUESTS = 32
export const MIN_SHARE_PASSWORD = 6
export const MAX_SHARE_PASSWORD = 128
export const MAX_GUEST_NAME = 40

const SHARE_ID = /^[0-9a-f]{32}$/
const MAX_TARGET_CHARS = 4096

export const isShareId = (value: unknown): value is string =>
  typeof value === 'string' && SHARE_ID.test(value)

/** A guest's id, from their public key: the same shape as a device's, and never one's. */
export function guestIdOf(publicKey: Uint8Array): string {
  const digest = sha256(joined(utf8('kettu-share/guest/1\0'), publicKey))
  return hexOf(digest.subarray(0, 16))
}

export function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

function joined(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** The name on one line, without marks that would let it pose as something else; null when empty. */
export function normalizeGuestName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 1000) return null
  const name = value
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}<>"]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return name === '' ? null : cutText(name, MAX_GUEST_NAME)
}

/**
 * Reads rights; those kept before `direct` or `take` was one have it off, and `direct` means
 * nothing alone.
 */
export function parseGuestRights(value: unknown): GuestRights | null {
  if (typeof value !== 'object' || value === null) return null
  const { send, direct = false, approve, take = false } = value as Record<string, unknown>
  if (typeof send !== 'boolean' || typeof direct !== 'boolean') return null
  if (typeof approve !== 'boolean' || typeof take !== 'boolean') return null
  return { send, direct: send && direct, approve, take }
}

export function parseShareTarget(value: unknown): ShareTarget | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, sessionId, projectPath } = value as Record<string, unknown>
  const named = (text: unknown): text is string =>
    typeof text === 'string' && text !== '' && text.length <= MAX_TARGET_CHARS
  if (kind === 'session' && named(sessionId)) return { kind, sessionId }
  if (kind === 'project' && named(projectPath)) return { kind, projectPath }
  return null
}

export function sameTarget(a: ShareTarget, b: ShareTarget): boolean {
  return a.kind === 'session'
    ? b.kind === 'session' && a.sessionId === b.sessionId
    : b.kind === 'project' && a.projectPath === b.projectPath
}

/** Reads the identity of a guest's port, checked where it crosses a process. */
export function parsePortGuest(value: unknown): PortGuest | null {
  if (typeof value !== 'object' || value === null) return null
  const { id, name, shareId, target, rights, agent } = value as Record<string, unknown>
  const shared = parseShareTarget(target)
  const given = parseGuestRights(rights)
  if (!isShareId(id) || !isShareId(shareId) || !shared || !given) return null
  if (typeof agent !== 'boolean') return null
  return normalizeGuestName(name) === name && typeof name === 'string'
    ? { id, name, shareId, target: shared, rights: given, agent }
    : null
}

export function isSharePassword(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length >= MIN_SHARE_PASSWORD &&
    value.length <= MAX_SHARE_PASSWORD
  )
}

// Without the letters and digits that read alike, since people copy it by hand.
const PASSWORD_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'
const NEW_PASSWORD_CHARS = 10

/** A password to offer the owner: ten random characters, about 49 bits. */
export function newSharePassword(): string {
  let text = ''
  while (text.length < NEW_PASSWORD_CHARS) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      // The bytes past the last whole run of the alphabet would favor its first letters.
      if (byte >= 248 || text.length === NEW_PASSWORD_CHARS) continue
      text += PASSWORD_CHARS[byte % PASSWORD_CHARS.length]
    }
  }
  return text
}

// Fixed here and never read from a link, which could otherwise ask for a cheap one.
const SCRYPT = { N: 2 ** 16, r: 8, p: 2, dkLen: 32 } as const

/**
 * The handshake's pre-shared key, from the password and the link's secret, so neither alone is
 * worth anything: whoever has only the link can try a password against the running host alone,
 * which counts the tries, and whoever has only the password cannot try at all.
 */
export async function shareKey(
  password: string,
  inviteId: Uint8Array,
  secret: Uint8Array,
): Promise<Uint8Array> {
  const salt = sha256(joined(utf8('kettu-share/password/1\0'), inviteId))
  const stretched = await scryptAsync(utf8(password.normalize('NFKC').trim()), salt, SCRYPT)
  const key = hkdf(sha256, stretched, secret, utf8('kettu-share/psk/1'), 32)
  stretched.fill(0)
  return key
}

/**
 * What a relay lets a guest through by. It comes from the link alone, so the relay learns nothing
 * of the password, and it opens nothing: behind it the host still asks for the password.
 */
export function guestPass(inviteId: Uint8Array, secret: Uint8Array): string {
  return encodeRelayBytes(hkdf(sha256, secret, inviteId, utf8('kettu-share/relay/1'), 32))
}

/** The pass as the host and the relay keep it, which nobody can connect with. */
export function guestPassHash(pass: string): string {
  return encodeRelayBytes(sha256(utf8(pass)))
}

/** Binds a handshake to its invitation, and keeps it apart from a device's. */
export const sharePrologue = (inviteId: Uint8Array): Uint8Array =>
  joined(utf8('kettu-share/1\0'), inviteId)

// A device's first message is at least 96 bytes and starts with a random key, so eight fixed bytes
// tell the two apart for good.
const MARK = utf8('KTSHARE1')

/** A guest's first frame: the mark, the invitation's id and the handshake's first message. */
export function guestFrame(inviteId: Uint8Array, message: Uint8Array): Uint8Array {
  return joined(MARK, inviteId, message)
}

/** The parts of a guest's first frame, or null for anything else, as a device's first message. */
export function parseGuestFrame(
  frame: Uint8Array,
): { inviteId: Uint8Array; message: Uint8Array } | null {
  const start = MARK.length + INVITE_ID_BYTES
  if (frame.length <= start || !MARK.every((byte, index) => frame[index] === byte)) return null
  return { inviteId: frame.slice(MARK.length, start), message: frame.slice(start) }
}

/**
 * Why a guest is turned away. It goes in the clear, since there is no shared key to tell it with,
 * so it only chooses the words the page shows.
 */
export const REFUSALS = ['password', 'locked', 'ended', 'removed', 'full', 'invalid'] as const
export type GuestRefusal = (typeof REFUSALS)[number]

export function refusalFrame(reason: GuestRefusal): Uint8Array {
  return joined(MARK, Uint8Array.of(REFUSALS.indexOf(reason)))
}

export function parseRefusal(frame: Uint8Array): GuestRefusal | null {
  if (frame.length !== MARK.length + 1) return null
  if (!MARK.every((byte, index) => frame[index] === byte)) return null
  return REFUSALS[frame[MARK.length]!] ?? null
}

/** What an invitation link carries, all of it in the fragment, which no server is sent. */
export interface SharePayload {
  inviteId: Uint8Array
  /** The host's key, the link's secret and where the host is reached, as a pairing code has them. */
  host: PairingPayload
}

/** The page of the web client that opens an invitation. */
export const SHARE_PATH = '/join'

export function encodeShare({ inviteId, host }: SharePayload): string {
  if (inviteId.length !== INVITE_ID_BYTES) throw new RangeError('An invitation id is 16 bytes')
  return `${encodeRelayBytes(inviteId)}.${encodePairing(host)}`
}

export function decodeShare(text: string): SharePayload | null {
  const at = text.indexOf('.')
  if (at < 0 || text.length > 8192) return null
  const inviteId = decodeRelayBytes(text.slice(0, at))
  const host = decodePairing(text.slice(at + 1))
  return inviteId?.length === INVITE_ID_BYTES && host ? { inviteId, host } : null
}

/** The link on the host's own port; null for an address a browser cannot open. */
export function localShareLink(
  { host, port }: DirectAddress,
  payload: SharePayload,
): string | null {
  if (host.includes('%')) return null
  const name = host.includes(':') ? `[${host}]` : host
  return `http://${name}:${port}${SHARE_PATH}#${encodeShare(payload)}`
}

/** The link on the web client a relay serves. */
export function relayShareLink(origin: string, payload: SharePayload): string {
  return `${origin}${SHARE_PATH}#${encodeShare(payload)}`
}
