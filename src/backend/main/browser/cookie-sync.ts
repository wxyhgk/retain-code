// Sign-ins shared between the built-in browser's partitions: the pages of another host's sessions
// live in a partition of that host's, and a cookie of a public site set in one partition is set
// in the others too. Only cookies of sites every partition reaches from this computer are shared;
// those of a host's own network (its loopback, LAN addresses and local names) stay in the
// partition that set them, since one network's 192.168.1.1 is not another's and those requests
// go through the host.

import type { Cookie, Session } from 'electron'
import { parse } from 'tldts'
import { browseRoute } from '@shared/browse-route'

/** How long a cookie this side set waits for the partition to report it before it is forgotten. */
const ECHO_MS = 10_000

/** Whether a cookie of `domain` is one every partition shares: a public site's, under a public suffix. */
export function isSharedCookieDomain(domain: string): boolean {
  const name = domain.replace(/^\./, '').toLowerCase()
  if (name.length === 0 || browseRoute(name).via !== 'here') return false
  const parsed = parse(name, { allowPrivateDomains: true })
  return (
    !parsed.isIp && parsed.domain !== null && (parsed.isIcann === true || parsed.isPrivate === true)
  )
}

/** The address Electron sets or removes `cookie` at. */
function cookieUrl(cookie: Pick<Cookie, 'domain' | 'path' | 'secure'>): string | null {
  const host = (cookie.domain ?? '').replace(/^\./, '')
  if (!host) return null
  return `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`
}

function setKey(cookie: Cookie): string {
  return `set\n${cookie.name}\n${cookie.domain ?? ''}\n${cookie.path ?? ''}\n${cookie.value}`
}

function removeKey(cookie: Cookie): string {
  return `remove\n${cookie.name}\n${cookie.domain ?? ''}\n${cookie.path ?? ''}`
}

type CookieCause = Parameters<Parameters<Electron.Cookies['on']>[1]>[2]

export class CookieSync {
  private readonly sessions: Session[] = []
  /** What this side set or removed in each partition, which its change event must not echo. */
  private readonly echoes = new WeakMap<Session, Map<string, number>>()

  constructor(
    private readonly main: Session,
    private readonly log: (message: string) => void,
  ) {}

  /** Takes `session` into the sync, with the shared cookies the main partition has now. */
  async add(session: Session): Promise<void> {
    if (this.sessions.includes(session) || session === this.main) return
    if (this.sessions.length === 0) this.listen(this.main)
    this.sessions.push(session)
    this.listen(session)
    let cookies: Cookie[]
    try {
      cookies = await this.main.cookies.get({})
    } catch (error) {
      this.log(`Could not read cookies to share: ${(error as Error).message}`)
      return
    }
    for (const cookie of cookies) {
      if (isSharedCookieDomain(cookie.domain ?? '')) this.apply(session, cookie, false)
    }
  }

  private listen(session: Session): void {
    session.cookies.on('changed', (_event, cookie, cause, removed) =>
      this.changed(session, cookie, cause, removed),
    )
  }

  private changed(from: Session, cookie: Cookie, cause: CookieCause, removed: boolean): void {
    if (!isSharedCookieDomain(cookie.domain ?? '')) return
    // An overwrite reports the old cookie gone before the new one, and expiry and eviction
    // happen in each partition by themselves.
    if (removed && cause !== 'explicit' && cause !== 'expired-overwrite') return
    if (this.echoed(from, removed ? removeKey(cookie) : setKey(cookie))) return
    for (const to of [this.main, ...this.sessions]) {
      if (to !== from) this.apply(to, cookie, removed)
    }
  }

  /** Whether `key` is a change this side made in `session`, which it then forgets. */
  private echoed(session: Session, key: string): boolean {
    const echoes = this.echoes.get(session)
    const at = echoes?.get(key)
    if (at === undefined) return false
    echoes!.delete(key)
    return Date.now() - at < ECHO_MS
  }

  private apply(to: Session, cookie: Cookie, removed: boolean): void {
    const url = cookieUrl(cookie)
    if (!url) return
    let echoes = this.echoes.get(to)
    if (!echoes) {
      echoes = new Map()
      this.echoes.set(to, echoes)
    }
    const now = Date.now()
    for (const [key, at] of echoes) if (now - at >= ECHO_MS) echoes.delete(key)
    echoes.set(removed ? removeKey(cookie) : setKey(cookie), now)
    const done = removed
      ? to.cookies.remove(url, cookie.name)
      : to.cookies.set({
          url,
          name: cookie.name,
          value: cookie.value,
          // A host-only cookie stays one when it is set without a domain.
          ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
          path: cookie.path || '/',
          secure: cookie.secure === true,
          httpOnly: cookie.httpOnly === true,
          ...(cookie.session || cookie.expirationDate === undefined
            ? {}
            : { expirationDate: cookie.expirationDate }),
          ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
        })
    done.catch((error: unknown) => {
      echoes.delete(removed ? removeKey(cookie) : setKey(cookie))
      this.log(`Could not share a cookie of ${cookie.domain}: ${(error as Error).message}`)
    })
  }
}
