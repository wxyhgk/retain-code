import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SyncRelayInit } from '@shared/host-control'
import { SyncRelay } from './sync-relay'

const HOUR = 60 * 60_000

function account(id: string) {
  return {
    signedIn: () => ({ id }),
    accountKeys: () => null,
    currentToken: async () => ({ token: `${id} access`, expiresAt: Date.now() + HOUR }),
    relayToken: async () => ({ token: `${id} relay`, expiresAt: Date.now() + HOUR }),
  }
}

let relay: SyncRelay | null = null
afterEach(() => relay?.stop())

describe('SyncRelay', () => {
  it('hands on the token of the account sync goes by, and none once it is signed out', async () => {
    const sent: (SyncRelayInit | null)[] = []
    let sync: { server: string; account: ReturnType<typeof account> } | null = null
    let needed = true
    relay = new SyncRelay({
      sync: () => sync,
      needed: () => needed,
      send: (init) => sent.push(init),
    })
    relay.update()
    expect(sent.at(-1)).toBeNull()

    sync = { server: 'https://one.test', account: account('one') }
    relay.update()
    await vi.waitFor(() =>
      expect(sent.at(-1)).toEqual({
        url: 'https://one.test',
        account: 'one',
        accountKey: null,
        token: 'one relay',
      }),
    )

    // Another account: nothing of the first goes to its server.
    sync = { server: 'https://two.test', account: account('two') }
    relay.update()
    expect(sent.at(-1)).toBeNull()
    await vi.waitFor(() =>
      expect(sent.at(-1)).toMatchObject({ url: 'https://two.test', token: 'two relay' }),
    )
    expect(sent).not.toContainEqual(
      expect.objectContaining({ url: 'https://two.test', token: 'one relay' }),
    )

    needed = false
    relay.update()
    expect(sent.at(-1)).toBeNull()
  })
})
