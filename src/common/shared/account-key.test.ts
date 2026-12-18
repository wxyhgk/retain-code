import { describe, expect, it } from 'vitest'
import {
  accountKeys,
  accountProof,
  encodeAccountKeys,
  newAccountKey,
  openAccountKey,
  parseAccountKeys,
  passwordKeys,
  provesAccount,
  sealAccountKey,
} from './account-key'
import { encodeRelayBytes } from './remote/relay'

const bytes = (fill: number): string => encodeRelayBytes(new Uint8Array(32).fill(fill))
const transcript = { hash: bytes(1), hostNonce: bytes(2), deviceNonce: bytes(3) }

describe('the account key', () => {
  it('opens with the password it was sealed with alone, for its own account', async () => {
    const key = newAccountKey()
    const right = await passwordKeys('Ada@Example.com ', 'correct horse battery')
    const wrong = await passwordKeys('ada@example.com', 'correct horse batterz')
    const sealed = await sealAccountKey(key, right.sealingKey, 'ada@example.com')
    const again = await passwordKeys('ada@example.com', 'correct horse battery')
    expect(await openAccountKey(sealed, again.sealingKey, 'ada@example.com')).toEqual(key)
    expect(await openAccountKey(sealed, wrong.sealingKey, 'ada@example.com')).toBeNull()
    expect(await openAccountKey(sealed, right.sealingKey, 'eve@example.com')).toBeNull()
  })

  it('gives the service a sign-in key that is not the key that opens it', async () => {
    const { signInKey, sealingKey } = await passwordKeys('ada@example.com', 'correct horse battery')
    expect(signInKey).not.toBe(encodeRelayBytes(sealingKey))
    expect(signInKey).not.toContain('correct')
    const other = await passwordKeys('eve@example.com', 'correct horse battery')
    expect(other.signInKey).not.toBe(signInKey)
  })

  it('reads back the keys a client stores, and nothing else', () => {
    const keys = accountKeys(newAccountKey())
    expect(parseAccountKeys(JSON.parse(JSON.stringify(encodeAccountKeys(keys))))).toEqual(keys)
    expect(keys.pairing).not.toEqual(keys.sync)
    expect(parseAccountKeys({ pairing: bytes(1) })).toBeNull()
    expect(parseAccountKeys({ pairing: bytes(1), sync: 'short' })).toBeNull()
  })
})

describe('the proof of an account', () => {
  const { pairing } = accountKeys(new Uint8Array(32).fill(9))

  it('holds for its side of its exchange alone', () => {
    const proof = accountProof(pairing, 'device', transcript)
    expect(provesAccount(proof, pairing, 'device', transcript)).toBe(true)
    // Sent back by the other side, or on another handshake, as through someone in the middle.
    expect(provesAccount(proof, pairing, 'host', transcript)).toBe(false)
    for (const field of ['hash', 'hostNonce', 'deviceNonce'] as const) {
      const other = { ...transcript, [field]: bytes(7) }
      expect(provesAccount(proof, pairing, 'device', other)).toBe(false)
    }
    const { pairing: another } = accountKeys(new Uint8Array(32).fill(8))
    expect(provesAccount(proof, another, 'device', transcript)).toBe(false)
  })

  it('takes nothing malformed', () => {
    for (const proof of [undefined, null, '', 'x', 5, {}, bytes(0)]) {
      expect(provesAccount(proof, pairing, 'device', transcript)).toBe(false)
    }
    expect(accountProof(pairing, 'device', { ...transcript, hash: 'x' })).toBeNull()
  })
})
