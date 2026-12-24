import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { DESKTOP_CLIENT, WEB_CLIENT } from '@shared/account-api'
import { newAccountKey, sealAccountKey } from '@shared/account-key'
import { Accounts, clientFields, REFRESH_TTL_MS, REUSE_GRACE_MS, type SignUp } from './accounts'
import { Statements } from './statements'

const KEY = 'k'.repeat(43)
const OTHER_KEY = 'o'.repeat(43)
const sealed = () => sealAccountKey(newAccountKey(), new Uint8Array(32), 'a@example.com')
const client = (name: string) =>
  clientFields(DESKTOP_CLIENT, { name, device_id: `device-${name}-0123456789abcdef` })

function setup(signUp: SignUp = 'open', signUpCode: string | null = null) {
  const clock = { now: 1_000_000 }
  const accounts = new Accounts({ file: ':memory:', signUp, signUpCode, now: () => clock.now })
  const register = async (email: string, code: unknown = null) =>
    accounts.register({
      email,
      key: KEY,
      sealedKey: await sealed(),
      code,
      clientId: DESKTOP_CLIENT,
      client: client('a'),
    })
  const signIn = (key = KEY, email = 'a@example.com') =>
    accounts.signIn({ email, key, clientId: DESKTOP_CLIENT, client: client('b') })
  return { accounts, clock, register, signIn }
}

const refused = (code: string, extra: Record<string, unknown> = {}) =>
  expect.objectContaining({ code, extra })

describe('who may make an account', () => {
  it('is only the first one by default', async () => {
    const { accounts, register } = setup('first')
    await register('a@example.com')
    await expect(register('b@example.com')).rejects.toEqual(refused('signup_closed'))
    expect(accounts.signUp()).toBe('closed')
  })

  it('is whoever has the code, where one is set', async () => {
    const { register } = setup('open', 'let-me-in')
    await expect(register('a@example.com')).rejects.toEqual(refused('signup_code'))
    await expect(register('a@example.com', 'let-me-i')).rejects.toEqual(refused('signup_code'))
    await register('a@example.com', 'let-me-in')
  })

  it('never takes over an address that has one, however it is written', async () => {
    const { register } = setup()
    await register('a@example.com')
    await expect(register(' A@Example.com ')).rejects.toEqual(refused('email_taken'))
  })
})

describe('a sign-in', () => {
  it('takes the right key, and says the same of a wrong one and of an unknown address', async () => {
    const { accounts, register, signIn } = setup()
    await register('a@example.com')
    const tokens = await signIn()
    expect(accounts.caller(tokens.accessToken)?.email).toBe('a@example.com')
    const wrong = refused('invalid_grant', { reason: 'password' })
    await expect(signIn(OTHER_KEY)).rejects.toEqual(wrong)
    await expect(signIn('')).rejects.toEqual(wrong)
    await expect(signIn(KEY, 'b@example.com')).rejects.toEqual(wrong)
  })

  it('takes the phone app, listed as one, and no client it does not know', async () => {
    const { accounts, register } = setup()
    await register('a@example.com')
    const signIn = (clientId: string) =>
      accounts.signIn({
        email: 'a@example.com',
        key: KEY,
        clientId,
        client: clientFields(clientId, { name: 'Phone' }),
      })
    const tokens = await signIn('kettu-ios')
    const listed = accounts.clients(accounts.caller(tokens.accessToken)!)
    expect(listed).toContainEqual(expect.objectContaining({ kind: 'ios', name: 'Phone' }))
    expect(accounts.refresh('kettu-ios', tokens.refreshToken).accessToken).toBeTruthy()
    await expect(signIn('kettu-other')).rejects.toEqual(refused('invalid_client'))
  })

  it('takes neither token for the other', async () => {
    const { accounts, register } = setup()
    const tokens = await register('a@example.com')
    expect(accounts.caller(tokens.refreshToken)).toBeNull()
    expect(() => accounts.refresh(DESKTOP_CLIENT, tokens.accessToken)).toThrow()
    expect(() => accounts.refresh(WEB_CLIENT, tokens.refreshToken)).toThrow()
  })

  it('ends when a refresh token comes back long after its use', async () => {
    const { accounts, clock, register } = setup()
    const first = await register('a@example.com')
    const second = accounts.refresh(DESKTOP_CLIENT, first.refreshToken)
    clock.now += REUSE_GRACE_MS + 1
    expect(() => accounts.refresh(DESKTOP_CLIENT, first.refreshToken)).toThrowError(
      refused('invalid_grant', { reason: 'refresh_token_reused' }),
    )
    expect(accounts.caller(second.accessToken)).toBeNull()
    expect(() => accounts.refresh(DESKTOP_CLIENT, second.refreshToken)).toThrow()
  })

  it('lapses when it is not used', async () => {
    const { accounts, clock, register } = setup()
    const tokens = await register('a@example.com')
    clock.now += REFRESH_TTL_MS + 1
    expect(accounts.caller(tokens.accessToken)).toBeNull()
    expect(() => accounts.refresh(DESKTOP_CLIENT, tokens.refreshToken)).toThrow()
  })
})

describe("an account's other sign-ins", () => {
  it('are its own alone to end', async () => {
    const { accounts, register } = setup()
    const a = accounts.caller((await register('a@example.com')).accessToken)!
    const b = accounts.caller((await register('b@example.com')).accessToken)!
    expect(accounts.endFamily(b, a.familyId)).toBe(false)
    expect(accounts.clients(b)).toHaveLength(1)
    expect(accounts.endFamily(a, a.familyId)).toBe(true)
  })

  it('end with a new password, which takes the old one', async () => {
    const { accounts, register, signIn } = setup()
    const lost = await register('a@example.com')
    const kept = await signIn()
    const caller = accounts.caller(kept.accessToken)!
    const change = { newKey: OTHER_KEY, sealedKey: await sealed() }
    await expect(accounts.changePassword(caller, { key: OTHER_KEY, ...change })).rejects.toEqual(
      refused('invalid_grant', { reason: 'password' }),
    )
    expect(accounts.caller(lost.accessToken)).not.toBeNull()
    await accounts.changePassword(caller, { key: KEY, ...change })
    expect(accounts.caller(lost.accessToken)).toBeNull()
    expect(accounts.caller(kept.accessToken)).not.toBeNull()
    await expect(signIn(KEY)).rejects.toThrow()
    expect((await signIn(OTHER_KEY)).sealedKey).toBe(change.sealedKey)
  })
})

describe('what a change writes', () => {
  it('is kept whole or not at all', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE t (n INTEGER)')
    const sql = new Statements(db)
    const add = (n: number) => sql.of('INSERT INTO t VALUES (?)').run(n)
    expect(() =>
      sql.together(() => {
        add(1)
        throw new Error('no')
      }),
    ).toThrow('no')
    expect(sql.together(() => add(2).changes)).toBe(1)
    expect(sql.of('SELECT n FROM t').all()).toEqual([{ n: 2 }])
    expect(sql.of('SELECT n FROM t').all()).toEqual([{ n: 2 }])
    db.close()
  })
})
