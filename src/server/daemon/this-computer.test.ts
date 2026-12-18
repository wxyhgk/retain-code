import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WEB_CLIENT } from '@shared/account-api'
import { sealForComputer } from '@shared/account-computer'
import { accountKeys, newAccountKey, sealAccountKey, type AccountKeys } from '@shared/account-key'
import { generateKeyPair, type KeyPair } from '@shared/remote/noise'
import { encodeRelayBytes } from '@shared/remote/relay'
import { Accounts, clientFields, type Caller } from '../account-server/accounts'
import { openKeys, readAccount, sealKeys, writeAccount } from '../../backend/main/account/store'
import { NO_SYSTEM_ENCRYPTION } from './key'
import { joinAccount, keepSignIn } from './this-computer'

describe('the account of the computer kettu serve runs on', () => {
  let folder: string
  let file: string
  let accounts: Accounts
  let computer: KeyPair
  let keys: AccountKeys
  let warnings: string[]

  const register = async (email: string): Promise<Caller> => {
    const { accessToken } = await accounts.register({
      email,
      key: 'k'.repeat(43),
      sealedKey: await sealAccountKey(newAccountKey(), new Uint8Array(32), email),
      code: null,
      clientId: WEB_CLIENT,
      client: clientFields(WEB_CLIENT, {}),
    })
    return accounts.caller(accessToken)!
  }
  const signIn = async (caller: Caller, given: AccountKeys): Promise<string> => {
    const { familyId, refreshToken } = accounts.delegate(caller, {})
    await writeAccount(file, {
      server: 'http://127.0.0.1:8799',
      profile: { id: caller.accountId, email: caller.email, name: null, avatarUrl: null },
      subscription: 'none',
      token: refreshToken,
      encrypted: false,
      plainText: true,
      keys: await sealKeys(given, NO_SYSTEM_ENCRYPTION),
    })
    return familyId
  }
  const join = (caller: Caller, sealed: unknown): Promise<string> =>
    joinAccount(
      { accounts, file, keys: computer, signIn, warn: (text) => void warnings.push(text) },
      caller,
      sealed,
    )
  const sealed = (): Promise<string> => sealForComputer(keys, encodeRelayBytes(computer.publicKey))

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'kettu-serve-'))
    file = path.join(folder, 'account.json')
    accounts = new Accounts({ file: ':memory:', signUp: 'open' })
    computer = await generateKeyPair()
    keys = accountKeys(newAccountKey())
    warnings = []
  })
  afterEach(async () => {
    accounts.close()
    await rm(folder, { recursive: true, force: true })
  })

  it('joins the first account with the keys sealed to it, and once', async () => {
    const owner = await register('a@example.com')
    const id = await join(owner, await sealed())
    expect(await openKeys(await readAccount(file, () => {}), NO_SYSTEM_ENCRYPTION)).toEqual(keys)
    expect(await join(owner, await sealed())).toBe(id)
    accounts.endFamily(owner, id)
    expect(await join(owner, await sealed())).not.toBe(id)
  })

  it('refuses every other account, also while it is of none', async () => {
    await register('a@example.com')
    const other = await register('b@example.com')
    await expect(join(other, await sealed())).rejects.toMatchObject({ code: 'not_owner' })
    expect(await readAccount(file, () => {})).toBeNull()
  })

  it('refuses keys that were sealed to another computer', async () => {
    const owner = await register('a@example.com')
    const { publicKey } = await generateKeyPair()
    const elsewhere = await sealForComputer(keys, encodeRelayBytes(publicKey))
    for (const bad of [elsewhere, 'AAAA', null]) {
      await expect(join(owner, bad)).rejects.toMatchObject({ code: 'invalid_request' })
    }
  })

  it('moves its sign-in to a new port, and leaves one at another service alone', async () => {
    const owner = await register('a@example.com')
    await signIn(owner, keys)
    expect(await keepSignIn(file, accounts, 'http://127.0.0.1:9000', () => {})).toBeNull()
    const moved = (await readAccount(file, () => {}))!
    expect(moved.server).toBe('http://127.0.0.1:9000')
    const elsewhere = {
      ...moved,
      server: 'https://kettu.example.com',
      profile: { ...moved.profile, id: 'someone-else' },
    }
    await writeAccount(file, elsewhere)
    expect(await keepSignIn(file, accounts, 'http://127.0.0.1:9000', () => {})).toContain(
      'kettu logout',
    )
    await expect(join(owner, await sealed())).rejects.toMatchObject({ code: 'other_account' })
    expect(await readAccount(file, () => {})).toMatchObject(elsewhere)
  })
})
