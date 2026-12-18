// The keys of an account that signs in with a password. The account has one random 32-byte key,
// which only its clients ever hold: the service keeps it sealed with a key made from the password.
// The password itself never leaves the client either; the service gets another key made from it,
// which proves the password and opens nothing. From the account key come the key two computers of
// the account recognize each other by, and the key its synced configuration is encrypted with.

import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { scryptAsync } from '@noble/hashes/scrypt.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { PairTranscript } from './remote/discovery'
import { currentPrimitives } from './remote/primitives'
import { decodeRelayBytes, encodeRelayBytes } from './remote/relay'

export const ACCOUNT_KEY_BYTES = 32
/** The shortest password a new account takes. */
export const MIN_PASSWORD_CHARS = 10
/** The longest password taken, so a form cannot ask for endless work. */
export const MAX_PASSWORD_CHARS = 256
const MAX_EMAIL_CHARS = 254
const IV_BYTES = 12
const TAG_BYTES = 16
const SEALED_VERSION = 1
const SEALED_BYTES = 1 + IV_BYTES + ACCOUNT_KEY_BYTES + TAG_BYTES

// Fixed here and never read from the service, which could otherwise ask for a cheap one.
const SCRYPT = { N: 2 ** 16, r: 8, p: 2, dkLen: 32 } as const

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

const SALT_CONTEXT = utf8('kettu-account/password/1\0')
const SEAL_CONTEXT = utf8('kettu-account/key/1\0')
const PROOF_CONTEXT = utf8('kettu-account/proof/1\0')

/** What a password opens: the key that signs in, and the one that seals the account key. */
export interface PasswordKeys {
  /** Sent to the service in place of the password, in base64url. */
  signInKey: string
  /** Never sent anywhere. */
  sealingKey: Uint8Array
}

/** The keys a client keeps once signed in: not the account key, which only a new password needs. */
export interface AccountKeys {
  /** Proves to the account's other computers that this one is of the account. */
  pairing: Uint8Array
  /** The master key of the account's encrypted configuration sync. */
  sync: Uint8Array
}

/** An email address as an account is named by it, or null when it is none. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.normalize('NFKC').trim().toLowerCase()
  if (email.length > MAX_EMAIL_CHARS) return null
  return /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u.test(email) ? email : null
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const derive = (key: Uint8Array, purpose: string): Uint8Array =>
  hkdf(sha256, key, undefined, utf8(purpose), 32)

/** Stretches the password, which takes about a second and 64 MB on purpose. */
export async function passwordKeys(email: string, password: string): Promise<PasswordKeys> {
  const name = normalizeEmail(email)
  if (!name) throw new Error('Not an email address')
  const salt = sha256(concat(SALT_CONTEXT, utf8(name)))
  const stretched = await scryptAsync(utf8(password.normalize('NFKC')), salt, SCRYPT)
  const keys = {
    signInKey: encodeRelayBytes(derive(stretched, 'kettu-account/sign-in/1')),
    sealingKey: derive(stretched, 'kettu-account/seal/1'),
  }
  stretched.fill(0)
  return keys
}

export function newAccountKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(ACCOUNT_KEY_BYTES))
}

const sealedFor = (email: string): Uint8Array =>
  concat(SEAL_CONTEXT, utf8(normalizeEmail(email) ?? ''))

/** The account key as the service keeps it, in base64url. */
export async function sealAccountKey(
  accountKey: Uint8Array,
  sealingKey: Uint8Array,
  email: string,
): Promise<string> {
  if (accountKey.length !== ACCOUNT_KEY_BYTES) throw new Error('Not an account key')
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const cipher = await currentPrimitives().aesGcm(sealingKey)
  const sealed = await cipher.seal(iv, accountKey, sealedFor(email))
  return encodeRelayBytes(concat(new Uint8Array([SEALED_VERSION]), iv, sealed))
}

/** Whether `value` has the shape of a sealed account key, which is all the service can check. */
export function isSealedAccountKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128) return false
  const bytes = decodeRelayBytes(value)
  return bytes?.length === SEALED_BYTES && bytes[0] === SEALED_VERSION
}

/** The account key, or null when the password is not the one it was sealed with. */
export async function openAccountKey(
  sealed: string,
  sealingKey: Uint8Array,
  email: string,
): Promise<Uint8Array | null> {
  if (!isSealedAccountKey(sealed)) return null
  const bytes = decodeRelayBytes(sealed)!
  const iv = bytes.slice(1, 1 + IV_BYTES)
  const cipher = await currentPrimitives().aesGcm(sealingKey)
  return cipher.open(iv, bytes.slice(1 + IV_BYTES), sealedFor(email)).catch(() => null)
}

export function accountKeys(accountKey: Uint8Array): AccountKeys {
  return {
    pairing: derive(accountKey, 'kettu-account/pairing/1'),
    sync: derive(accountKey, 'kettu-account/sync/1'),
  }
}

/** Which side of a pairing a proof speaks for, so neither can send the other's back. */
export type ProofSide = 'device' | 'host'

/**
 * Proves, on one pairing exchange, that its sender holds the account's pairing key: an HMAC over
 * the side, the handshake's hash and both nonces, in base64url. Someone in the middle, as a relay
 * that listed a key of its own, has another handshake on each side, so a proof is worth nothing
 * on the other.
 */
export function accountProof(
  pairing: Uint8Array,
  side: ProofSide,
  transcript: PairTranscript,
): string | null {
  const hash = decodeRelayBytes(transcript.hash)
  const hostNonce = decodeRelayBytes(transcript.hostNonce)
  const deviceNonce = decodeRelayBytes(transcript.deviceNonce)
  if (hash?.length !== 32 || hostNonce?.length !== 32 || deviceNonce?.length !== 32) return null
  const said = concat(PROOF_CONTEXT, utf8(`${side}\0`), hash, hostNonce, deviceNonce)
  return encodeRelayBytes(hmac(sha256, pairing, said))
}

export function isAccountProof(value: unknown): value is string {
  return typeof value === 'string' && decodeRelayBytes(value)?.length === 32
}

/** Whether `proof` is the one `side` makes on this exchange with this account's key. */
export function provesAccount(
  proof: unknown,
  pairing: Uint8Array,
  side: ProofSide,
  transcript: PairTranscript,
): boolean {
  const expected = accountProof(pairing, side, transcript)
  if (!expected || !isAccountProof(proof)) return false
  const ours = decodeRelayBytes(expected)!
  const theirs = decodeRelayBytes(proof)!
  let difference = 0
  for (let i = 0; i < ours.length; i++) difference |= ours[i]! ^ theirs[i]!
  return difference === 0
}

/** An account's keys as a client stores them, or null when the value is not them. */
export function parseAccountKeys(value: unknown): AccountKeys | null {
  if (typeof value !== 'object' || value === null) return null
  const { pairing, sync } = value as Record<string, unknown>
  const pairingKey = typeof pairing === 'string' ? decodeRelayBytes(pairing) : null
  const syncKey = typeof sync === 'string' ? decodeRelayBytes(sync) : null
  return pairingKey?.length === 32 && syncKey?.length === 32
    ? { pairing: pairingKey, sync: syncKey }
    : null
}

export function encodeAccountKeys(keys: AccountKeys): { pairing: string; sync: string } {
  return { pairing: encodeRelayBytes(keys.pairing), sync: encodeRelayBytes(keys.sync) }
}
