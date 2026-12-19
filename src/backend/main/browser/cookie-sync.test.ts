import type { Cookie, Session } from 'electron'
import { describe, expect, it } from 'vitest'
import { CookieSync, isSharedCookieDomain } from './cookie-sync'

describe('isSharedCookieDomain', () => {
  it('shares the cookies of public sites', () => {
    expect(isSharedCookieDomain('.github.com')).toBe(true)
    expect(isSharedCookieDomain('accounts.google.com')).toBe(true)
    expect(isSharedCookieDomain('user.github.io')).toBe(true)
  })

  it("keeps a host's own network's cookies, and those of no site, where they were set", () => {
    for (const domain of [
      'localhost',
      '127.0.0.1',
      '192.168.1.1',
      '.nas.lan',
      'ds720.local',
      'router',
      '8.8.8.8',
      'co.uk',
      '',
    ]) {
      expect(isSharedCookieDomain(domain), domain).toBe(false)
    }
  })
})

type Listener = (event: unknown, cookie: Cookie, cause: string, removed: boolean) => void

/** A partition's cookie jar that reports its changes as Chromium does. */
function jar(): { session: Session; cookies: Map<string, Cookie> } {
  const cookies = new Map<string, Cookie>()
  const listeners: Listener[] = []
  const emit = (cookie: Cookie, cause: string, removed: boolean): void => {
    for (const listener of listeners) listener({}, cookie, cause, removed)
  }
  const key = (name: string, domain: string, path: string): string => `${name}\n${domain}\n${path}`
  const session = {
    cookies: {
      on: (_: 'changed', listener: Listener) => listeners.push(listener),
      get: async () => [...cookies.values()],
      set: async (details: Electron.CookiesSetDetails) => {
        const url = new URL(details.url)
        const cookie: Cookie = {
          name: details.name!,
          value: details.value!,
          domain: details.domain ?? url.hostname,
          hostOnly: details.domain === undefined,
          path: details.path ?? '/',
          secure: details.secure ?? false,
          httpOnly: details.httpOnly ?? false,
          session: details.expirationDate === undefined,
          ...(details.expirationDate !== undefined
            ? { expirationDate: details.expirationDate }
            : {}),
          sameSite: details.sameSite ?? 'unspecified',
        }
        const id = key(cookie.name, cookie.domain!, cookie.path!)
        const old = cookies.get(id)
        if (old) emit(old, 'overwrite', true)
        cookies.set(id, cookie)
        emit(cookie, 'inserted', false)
      },
      remove: async (url: string, name: string) => {
        const host = new URL(url).hostname
        for (const [id, cookie] of cookies) {
          if (cookie.name === name && cookie.domain!.replace(/^\./, '') === host) {
            cookies.delete(id)
            emit(cookie, 'explicit', true)
          }
        }
      },
    },
  }
  return { session: session as unknown as Session, cookies }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('CookieSync', () => {
  it("copies the main partition's public sign-ins into a host's partition, and no local ones", async () => {
    const main = jar()
    await main.session.cookies.set({
      url: 'https://github.com/',
      name: 'sid',
      value: 'a',
      secure: true,
    })
    await main.session.cookies.set({ url: 'http://192.168.1.1/', name: 'router', value: 'x' })
    const host = jar()
    await new CookieSync(main.session, () => {}).add(host.session)
    await settle()
    expect([...host.cookies.values()].map((cookie) => [cookie.domain, cookie.name])).toEqual([
      ['github.com', 'sid'],
    ])
    expect([...host.cookies.values()][0]!.hostOnly).toBe(true)
  })

  it('sets and removes a public sign-in everywhere, once, and keeps a local one where it was set', async () => {
    const main = jar()
    const nas = jar()
    const hw = jar()
    const sync = new CookieSync(main.session, () => {})
    await sync.add(nas.session)
    await sync.add(hw.session)

    await nas.session.cookies.set({
      url: 'https://example.com/',
      name: 'token',
      value: 't1',
      domain: '.example.com',
    })
    await nas.session.cookies.set({ url: 'http://nas.lan/', name: 'dsm', value: 'd' })
    await settle()
    for (const other of [main, hw]) {
      expect([...other.cookies.values()].map((cookie) => [cookie.domain, cookie.value])).toEqual([
        ['.example.com', 't1'],
      ])
    }

    await hw.session.cookies.remove('https://example.com/', 'token')
    await settle()
    expect(main.cookies.size).toBe(0)
    expect([...nas.cookies.values()].map((cookie) => cookie.name)).toEqual(['dsm'])
  })
})
