import { describe, expect, it } from 'vitest'
import { encodeRelayBytes } from '@shared/remote/relay'
import { pairingKeyOf } from './sync-account'

const holding = (fill: number) => ({
  accountKeys: () => ({
    pairing: new Uint8Array(32).fill(fill),
    sync: new Uint8Array(32).fill(fill + 100),
  }),
})
const without = { accountKeys: () => null }

describe('pairingKeyOf', () => {
  it("takes the computer's own account before the one sync goes by, and never the sync key", () => {
    expect(pairingKeyOf(holding(1), holding(2))).toBe(encodeRelayBytes(new Uint8Array(32).fill(1)))
    expect(pairingKeyOf(without, holding(2))).toBe(encodeRelayBytes(new Uint8Array(32).fill(2)))
  })

  it('has none while signed out of the account computers connect by, or without a key', () => {
    expect(pairingKeyOf(null, holding(2))).toBeNull()
    expect(pairingKeyOf(without, without)).toBeNull()
    expect(pairingKeyOf(without, null)).toBeNull()
  })
})
