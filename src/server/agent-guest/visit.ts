// The agent's place in the share: it connects when a tool first needs it, leaves when none did
// for a while, and says in words an agent can act on why the host cannot be asked.

import { createHash } from 'node:crypto'
import type { HostEvent, HostParams, HostResult } from '@shared/agent-host'
import type { GuestMethod, GuestProblem, GuestWelcome } from '@shared/guest'
import { PortRequestError } from '@shared/port-rpc'
import { GuestLink, type GuestLinkState } from '@shared/remote/guest-link'
import type { Transport } from '@shared/remote/transport'
import type { Seat, SeatEnd } from './record'

/** How long a request waits for a connection that dropped, such as while the host restarts. */
const COME_BACK_MS = 20_000
/** How long the connection stays after the last use. */
const IDLE_MS = 10 * 60_000
const FETCH_TIMEOUT_MS = 5000

/** What went wrong, for the agent to read. */
export class VisitError extends Error {
  constructor(
    message: string,
    readonly problem?: GuestProblem,
  ) {
    super(message)
  }
}

const PROBLEMS: Record<GuestProblem, string> = {
  password:
    'The invitation no longer takes this password. Ask the user to run the join command again.',
  locked: 'Too many wrong passwords were tried on this invitation. Try again in 5 minutes.',
  ended:
    'This is no longer shared: the owner stopped sharing it. Tell the user, who can remove this MCP server, and do not try again.',
  removed:
    'The owner removed you from this share. Tell the user, who can remove this MCP server, and do not try again.',
  full: 'Too many guests are in this share already.',
  invalid: 'The host did not take this guest. Ask the user to run the join command again.',
  unreachable:
    "The owner's computer cannot be reached now. It may be asleep, on another network or no longer sharing this. Try again later.",
}
const AWAY =
  "The connection to the owner's computer dropped and did not come back yet. Try again in a minute."
const OTHER_VERSION =
  "The owner's app is of another version than this program. Ask the user to run the join command from the invitation again, which fetches the right one."

const NOT_JOINED =
  'Nobody joined the share from here yet. Ask the user to run the join command from the invitation in a terminal.'

export interface VisitOptions {
  /** Read each time it connects, so joining again needs no restart of the agent. */
  seat(): Promise<Seat | SeatEnd | null>
  dial(seat: Seat): () => Promise<Transport>
  /** The share is over for this guest, for good. */
  ended(why: SeatEnd): Promise<void>
  /** The program's own file, to tell another version of it at the host. */
  program: string | null
  delays?: readonly number[]
  comeBackMs?: number
  idleMs?: number
}

/** Hears what the host tells, and null when the connection changed. */
type Listener = (event: HostEvent | null) => void

export class Visit {
  private link: GuestLink | null = null
  private state: GuestLinkState = { state: 'connecting' }
  private seat: Seat | null = null
  private opening: Promise<void> | null = null
  private ending: Promise<void> = Promise.resolve()
  private using = 0
  private idle: ReturnType<typeof setTimeout> | undefined
  private readonly changes = new Set<() => void>()
  private readonly listeners = new Set<Listener>()

  constructor(private readonly options: VisitOptions) {}

  /** Runs `work` with the connection kept up. */
  async during<T>(work: () => Promise<T>): Promise<T> {
    this.using++
    clearTimeout(this.idle)
    try {
      return await work()
    } finally {
      this.using--
      if (this.using === 0) {
        this.idle = setTimeout(() => this.close(), this.options.idleMs ?? IDLE_MS)
        this.idle.unref()
      }
    }
  }

  /** The host's word on who this is, once connected. */
  async welcome(signal?: AbortSignal): Promise<GuestWelcome> {
    if (!this.link) {
      this.opening ??= this.open().finally(() => (this.opening = null))
      await this.opening
    }
    const until = Date.now() + (this.options.comeBackMs ?? COME_BACK_MS)
    for (;;) {
      signal?.throwIfAborted()
      const { state } = this
      if (state.state === 'open') return state.welcome
      if (state.state === 'ended') {
        this.link = null
        throw new VisitError(await this.reason(state.problem), state.problem)
      }
      const left = until - Date.now()
      // The first tries end on their own; only a connection that was there may come back late.
      if (state.state === 'reconnecting' && left <= 0) throw new VisitError(AWAY)
      await this.changed(Math.max(left, 1000), signal)
    }
  }

  async request<M extends GuestMethod>(
    method: M,
    params: HostParams<M>,
    signal?: AbortSignal,
  ): Promise<HostResult<M>> {
    for (let tries = 0; ; tries++) {
      await this.welcome(signal)
      try {
        return (await this.link!.request(method, params, signal)) as HostResult<M>
      } catch (error) {
        const dropped = error instanceof PortRequestError && error.code === 'unavailable'
        // What is asked again carries an id where it writes, so the host takes it once.
        if (!dropped || tries >= 2) throw error
        // The link says that it dropped a moment after the request failed.
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  }

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  close(): void {
    this.link?.close()
    this.link = null
    this.state = { state: 'connecting' }
  }

  private async open(): Promise<void> {
    const { dial, delays } = this.options
    await this.ending
    const seat = await this.options.seat()
    if (seat === null) throw new VisitError(NOT_JOINED)
    if (typeof seat === 'string') throw new VisitError(PROBLEMS[seat], seat)
    this.seat = seat
    this.state = { state: 'connecting' }
    const link: GuestLink = new GuestLink({
      dial: dial(seat),
      payload: seat.payload,
      key: seat.key,
      psk: seat.psk,
      name: seat.name,
      agent: true,
      ...(delays ? { delays } : {}),
      changed: (state) => {
        this.state = state
        if (state.state === 'ended' && (state.problem === 'ended' || state.problem === 'removed')) {
          this.ending = this.options.ended(state.problem).catch(() => {})
        }
        for (const wake of [...this.changes]) wake()
        for (const listener of [...this.listeners]) listener(null)
      },
      event: (event) => {
        for (const listener of [...this.listeners]) listener(event as HostEvent)
      },
    })
    this.link = link
  }

  private changed(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.changes.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.changes.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  private async reason(problem: GuestProblem): Promise<string> {
    if (problem === 'unreachable' && (await this.isOtherVersion())) return OTHER_VERSION
    return PROBLEMS[problem]
  }

  /** The host only hangs up on another version, so its own copy of the program tells. */
  private async isOtherVersion(): Promise<boolean> {
    const { seat } = this
    const { program } = this.options
    if (program === null || !seat) return false
    try {
      const response = await fetch(new URL('/join/agent.mjs', seat.origin), {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!response.ok || !/javascript/.test(response.headers.get('content-type') ?? '')) {
        return false
      }
      const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
      return digest(await response.text()) !== digest(program)
    } catch {
      return false
    }
  }
}
