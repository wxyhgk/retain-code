import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { accountEnv, hasOwnAccountServer, parseAccountServer, writeAccountServer } from './server'
import { ACCOUNT_URL } from './service'

describe('the address a sign-in is sent to', () => {
  it.each([
    ['kettu.example.com', 'https://kettu.example.com'],
    [' https://kettu.example.com:8443/ ', 'https://kettu.example.com:8443'],
    ['http://127.0.0.1:8799', 'http://127.0.0.1:8799'],
    ['http://192.168.1.5:8799', 'http://192.168.1.5:8799'],
  ])('reads %s', (address, origin) => {
    expect(parseAccountServer(address)).toBe(origin)
  })

  it.each([
    'http://kettu.example.com',
    'http://127.0.0.1.example.com',
    'https://user:pass@kettu.example.com',
    'https://kettu.example.com/path',
    'https://kettu.example.com/?next=x',
    'file:///etc/passwd',
    'javascript:alert(1)',
    '',
    null,
    {},
  ])('refuses %s', (address) => {
    expect(parseAccountServer(address)).toBeNull()
  })
})

describe('the server kept for this computer', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-account-server-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('is the account service and the relay, unless the environment names one', async () => {
    await writeAccountServer(dir, 'https://kettu.example.com')
    expect(await accountEnv({}, dir)).toEqual({
      KETTU_ACCOUNT_URL: 'https://kettu.example.com',
      KETTU_RELAY_URL: 'https://kettu.example.com',
    })
    const env = { KETTU_ACCOUNT_URL: 'https://other.example.com' }
    expect(await accountEnv(env, dir)).toBe(env)
  })

  it('is forgotten for the official one, and a file that names none counts for nothing', async () => {
    await writeAccountServer(dir, 'https://kettu.example.com')
    await writeAccountServer(dir, null)
    expect(await accountEnv({}, dir)).toEqual({})
    await writeFile(join(dir, 'account-server.json'), '{"url":"http://kettu.example.com"}')
    expect(await accountEnv({}, dir)).toEqual({})
  })

  it('keeps its sign-in from the Marketplace of the official service', () => {
    expect(hasOwnAccountServer({}, 'https://kettu.example.com')).toBe(true)
    expect(hasOwnAccountServer({}, ACCOUNT_URL)).toBe(false)
  })
})
