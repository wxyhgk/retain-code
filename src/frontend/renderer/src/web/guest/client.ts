// A guest's way in: joins with the invitation's link and password, and comes back by itself after
// the connection drops. This browser keeps the guest's key and the one made from the password, so
// opening the link again asks for neither; the password itself is kept nowhere.

import type { GuestProblem, GuestWelcome } from '@shared/guest'
import { GuestLink, type GuestLinkState } from '@shared/remote/guest-link'
import { generateKeyPair, type KeyPair } from '@shared/remote/noise'
import { hexOf, shareKey, type SharePayload } from '@shared/remote/share'
import type { Transport } from '@shared/remote/transport'
import { run } from '../storage'
import type { GuestHost } from './host'

interface KeptGuest {
  key: KeyPair
  psk: Uint8Array
  name: string
}

export type JoinResult = { welcome: GuestWelcome; link: GuestLink } | { problem: GuestProblem }

export class GuestClient {
  private link: GuestLink | null = null
  private kept: KeptGuest | null = null
  private host: GuestHost | null = null

  constructor(
    private readonly payload: SharePayload,
    private readonly dial: () => Promise<Transport>,
  ) {}

  /** The invitation, as this browser's keys name it. */
  get record(): string {
    return `guest:${hexOf(this.payload.inviteId)}`
  }

  get name(): string {
    return this.kept?.name ?? ''
  }

  /** Goes on as the guest this browser was before, if it was one of this invitation. */
  async resume(): Promise<JoinResult | null> {
    const why = sessionStorage.getItem(this.record)
    sessionStorage.removeItem(this.record)
    if (why) return { problem: why as GuestProblem }
    const kept = await run<unknown>('readonly', (store) => store.get(this.record)).catch(() => null)
    if (!isKept(kept)) return null
    this.kept = kept
    return this.open(kept)
  }

  async join(name: string, password: string): Promise<JoinResult> {
    try {
      const { inviteId, host } = this.payload
      const [key, psk] = await Promise.all([
        this.kept?.key ?? generateKeyPair(),
        shareKey(password, inviteId, host.secret),
      ])
      this.kept = { key, psk, name }
      return await this.open(this.kept)
    } catch (error) {
      console.error('Could not prepare to join', error)
      return { problem: 'invalid' }
    }
  }

  /** Where the link's changes and events go once the app shows. */
  show(host: GuestHost): void {
    this.host = host
  }

  /** Forgets the guest here, so the link asks for the password again. */
  async leave(): Promise<void> {
    this.link?.close()
    await this.forget()
    location.reload()
  }

  private open({ key, psk, name }: KeptGuest): Promise<JoinResult> {
    this.link?.close()
    return new Promise((resolve) => {
      let first: GuestWelcome | null = null
      const link: GuestLink = new GuestLink({
        dial: this.dial,
        payload: this.payload,
        key,
        psk,
        name,
        changed: (state) => {
          if (state.state === 'ended') void this.ended(state.problem, first !== null, resolve)
          else if (state.state === 'open' && !first) {
            first = state.welcome
            void run('readwrite', (store) => store.put({ key, psk, name }, this.record)).catch(
              () => {},
            )
            // The link is only given back once its constructor returned.
            queueMicrotask(() => resolve({ welcome: state.welcome, link }))
          } else if (first) this.changed(first, state)
        },
        event: (event) => this.host?.event(event),
      })
      this.link = link
    })
  }

  private changed(first: GuestWelcome, state: GuestLinkState): void {
    // The app is built for what the guest may do, so it starts again when that changed.
    if (
      state.state === 'open' &&
      (state.welcome.rights.send !== first.rights.send ||
        state.welcome.rights.approve !== first.rights.approve)
    ) {
      return location.reload()
    }
    this.host?.changed(state)
  }

  private async ended(
    problem: GuestProblem,
    shown: boolean,
    resolve: (result: JoinResult) => void,
  ): Promise<void> {
    if (problem === 'ended' || problem === 'removed') await this.forget()
    if (!shown) return resolve({ problem })
    // The app gives way to the invitation, which says why.
    sessionStorage.setItem(this.record, problem)
    location.reload()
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
