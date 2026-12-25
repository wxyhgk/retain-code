// A guest's session with the host: joins with the invitation's link and password, keeps what the
// page shows up to date, and comes back by itself after the connection drops. This browser keeps
// the guest's key and the one made from the password, so opening the link again asks for neither;
// the password itself is kept nowhere.

import type { GuestChange, GuestEvent, GuestMethod, GuestParams, GuestResult } from '@shared/guest'
import { portErrorCode } from '@shared/port-rpc'
import { GuestLink, type GuestLinkState } from '@shared/remote/guest-link'
import { generateKeyPair, type KeyPair } from '@shared/remote/noise'
import { hexOf, shareKey, type SharePayload } from '@shared/remote/share'
import type { Transport } from '@shared/remote/transport'
import { changedView, useGuestViewStore } from '@renderer/stores/guest-view'
import { run } from '../storage'

interface KeptGuest {
  key: KeyPair
  psk: Uint8Array
  name: string
}

const show = useGuestViewStore.setState
const shown = useGuestViewStore.getState

/** Why a request failed, as `share:guest.why` words it; the host's own words are in English alone. */
export function whyOf(error: unknown): 'busy' | 'conflict' | 'unavailable' | 'other' {
  const code = portErrorCode(error)
  return code === 'busy' || code === 'conflict' || code === 'unavailable' ? code : 'other'
}

export class GuestClient {
  private link: GuestLink | null = null
  private kept: KeptGuest | null = null
  /** Changes of the session asked for that came before its snapshot was taken in. */
  private early: { sessionId: string; changes: GuestChange[] } | null = null

  constructor(
    private readonly payload: SharePayload,
    private readonly dial: () => Promise<Transport>,
  ) {}

  /** Goes on as the guest this browser was before, if it was one of this invitation. */
  async resume(): Promise<void> {
    const kept = await run<unknown>('readonly', (store) => store.get(this.record)).catch(() => null)
    if (!isKept(kept)) return
    this.kept = kept
    this.open(kept)
  }

  get name(): string {
    return this.kept?.name ?? ''
  }

  async join(name: string, password: string): Promise<void> {
    show({ phase: 'joining', problem: null })
    try {
      const { inviteId, host } = this.payload
      const [key, psk] = await Promise.all([
        this.kept?.key ?? generateKeyPair(),
        shareKey(password, inviteId, host.secret),
      ])
      this.kept = { key, psk, name }
      this.open(this.kept)
    } catch (error) {
      console.error('Could not prepare to join', error)
      show({ phase: 'join', problem: 'invalid' })
    }
  }

  /** Forgets the guest here, so the link asks for the password again. */
  async leave(): Promise<void> {
    this.link?.close()
    await this.forget()
    location.reload()
  }

  request<M extends GuestMethod>(method: M, params: GuestParams<M>): Promise<GuestResult<M>> {
    if (!this.link) return Promise.reject(new Error('Not connected'))
    return this.link.request(method, params)
  }

  /** Shows a session, or none for the list on a narrow window. */
  watch(sessionId: string | null): void {
    const before = shown().sessionId
    if (before === sessionId && shown().view) return
    if (before && before !== sessionId) {
      this.request('guest.unwatch', { sessionId: before }).catch(() => {})
    }
    show({ sessionId, view: null, failed: false })
    if (sessionId) void this.load(sessionId)
  }

  /** Reads again what did not come. */
  retry(): void {
    show({ failed: false })
    void this.refresh()
  }

  async older(): Promise<void> {
    const { sessionId, view } = shown()
    if (!sessionId || view?.older == null) return
    const page = await this.request('guest.older', { sessionId, before: view.older })
    const now = shown()
    if (now.sessionId !== sessionId || now.view?.older !== view.older) return
    const have = new Set(now.view.entries.map(({ id }) => id))
    const entries = page.entries.filter(({ id }) => !have.has(id))
    show({
      view: { ...now.view, entries: [...entries, ...now.view.entries], older: page.older },
    })
  }

  private get record(): string {
    return `guest:${hexOf(this.payload.inviteId)}`
  }

  private open({ key, psk, name }: KeptGuest): void {
    this.link?.close()
    show({ phase: 'joining', problem: null })
    this.link = new GuestLink({
      dial: this.dial,
      payload: this.payload,
      key,
      psk,
      name,
      changed: (state) => this.changed(state),
      event: (event) => this.event(event),
    })
  }

  private changed(state: GuestLinkState): void {
    switch (state.state) {
      case 'connecting':
        return
      case 'open':
        show({ phase: 'in', connected: true, welcome: state.welcome })
        if (this.kept) {
          const { kept } = this
          run('readwrite', (store) => store.put(kept, this.record)).catch(() => {})
        }
        void this.refresh()
        return
      case 'reconnecting':
        show({ connected: false })
        return
      case 'ended':
        if (state.problem === 'ended' || state.problem === 'removed') void this.forget()
        show({
          phase: 'join',
          problem: state.problem,
          connected: false,
          sessions: null,
          sessionId: null,
          view: null,
        })
    }
  }

  private event(event: GuestEvent): void {
    if (event.type === 'guest.sessions') {
      show({ sessions: event.sessions })
      const { sessionId } = shown()
      if (sessionId && !event.sessions.some(({ id }) => id === sessionId)) this.watch(null)
    } else if (event.type === 'guest.changes') {
      if (this.early?.sessionId === event.sessionId) this.early.changes.push(...event.changes)
      else if (event.sessionId === shown().sessionId) this.apply(event.changes)
    }
  }

  private apply(changes: readonly GuestChange[]): void {
    const { view } = shown()
    if (view) show({ view: changedView(view, changes) })
  }

  /** The list, then the session: the only one of a share of one, else the one that showed. */
  private async refresh(): Promise<void> {
    try {
      const sessions = await this.request('guest.sessions', {})
      show({ sessions, failed: false })
      const { sessionId, welcome } = shown()
      const next = welcome?.kind === 'session' ? (sessions[0]?.id ?? null) : sessionId
      show({ sessionId: next })
      if (next) await this.load(next)
    } catch {
      // Without a connection, the next one reads it all again.
      if (shown().connected) show({ failed: true })
    }
  }

  private async load(sessionId: string): Promise<void> {
    const early = { sessionId, changes: [] as GuestChange[] }
    this.early = early
    try {
      const view = await this.request('guest.watch', { sessionId })
      if (this.early !== early || shown().sessionId !== sessionId) return
      this.early = null
      show({ view: changedView(view, early.changes), failed: false })
    } catch {
      if (this.early !== early) return
      this.early = null
      if (shown().connected && shown().sessionId === sessionId) show({ failed: true })
    }
  }

  private async forget(): Promise<void> {
    await run('readwrite', (store) => store.delete(this.record)).catch(() => {})
  }
}

function isKept(value: unknown): value is KeptGuest {
  const { key, psk, name } = (value ?? {}) as Partial<KeptGuest>
  return (
    key?.publicKey instanceof Uint8Array && psk instanceof Uint8Array && typeof name === 'string'
  )
}
