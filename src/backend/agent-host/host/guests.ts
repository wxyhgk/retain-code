// The guests of what the owner shares: people without an account who joined by an invitation. Each
// has a port of their own that is not among the hub's, so nothing told to every window ever reaches
// one, and each request is checked here against what was shared with them and what they may do.

import {
  guestMayAsk,
  parseGuestParams,
  type GuestEvent,
  type GuestMethod,
  type GuestParams,
  type GuestResult,
  type GuestSession,
  type GuestSnapshot,
  type GuestState,
  type GuestChange,
} from '@shared/guest'
import type { HeldGuestMessage, SessionSummary } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import { GUEST_CHANNEL, GUEST_ROLE } from '@shared/from-channel'
import { isRankedHarness, permissionModeRank, rankedModesOf } from '@shared/permission-modes'
import type { PortChannel } from '@shared/port-channel'
import type { PortError } from '@shared/port-rpc'
import type { PortGuest } from '@shared/remote/share'
import type { PatchBatch } from '@shared/thread'
import { samePath } from '../../../common/node/paths'
import { HostError, notFound } from '../errors'
import { guestFile, guestFiles } from '../guests/files'
import { changesOf, entryView, guestOptions, queuedView, statusOf } from '../guests/view'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

const PORT_PREFIX = 'guest-'
/** Messages of one guest that may wait for the owner, and in the queue of one session. */
const MAX_HELD = 10
const MAX_QUEUED = 5
/** How long changes to the list of a project's sessions gather before a guest hears of them. */
const SESSIONS_WAIT_MS = 250
/** Sessions of a project a guest is listed, the latest first. */
const MAX_SESSIONS = 200

interface Watch {
  /** The snapshot's place in the session's patches; null until it was read. */
  seq: number | null
  /** What changed while the snapshot was read, and until the guest has it. */
  waiting: { seq: number; changes: GuestChange[] }[] | null
  /** The last state told, so the same is not told again. */
  state: string
}

interface Seat {
  id: string
  guest: PortGuest
  port: PortChannel
  watching: Map<string, Watch>
  sessions: { timer: ReturnType<typeof setTimeout> | null; told: string }
}

type GuestHandlers = {
  [M in GuestMethod]: (seat: Seat, params: GuestParams<M>) => Promise<GuestResult<M>>
}

export class HostGuests {
  private readonly seats = new Map<string, Seat>()
  /** The messages that wait for the owner, oldest first; a restart of the host drops them. */
  private held: HeldGuestMessage[] = []
  /** The sessions being made for a guest's message, by the message's id. */
  private readonly starting = new Map<string, Promise<string>>()
  private counter = 0

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'bots'>,
  ) {}

  connect(port: PortChannel, guest: PortGuest): void {
    const seat: Seat = {
      id: `${PORT_PREFIX}${++this.counter}`,
      guest,
      port,
      watching: new Map(),
      sessions: { timer: null, told: '' },
    }
    this.seats.set(seat.id, seat)
    port.onClose(() => this.leave(seat))
    port.onMessage((message) => this.receive(seat, message))
    if (!this.exists(guest)) this.tell(seat, { type: 'guest.gone' })
    // The owner took the right to write back from them.
    if (!guest.rights.send) this.dropHeld(guest.id)
  }

  private leave(seat: Seat): void {
    if (!this.seats.delete(seat.id)) return
    if (seat.sessions.timer) clearTimeout(seat.sessions.timer)
    for (const sessionId of seat.watching.keys()) this.core.sessions.unwatch(sessionId, seat.id)
    seat.watching.clear()
  }

  private receive(seat: Seat, message: unknown): void {
    const { type, id, method, params } = (message ?? {}) as Record<string, unknown>
    // The remote host alone sends this one: the guest was put out, or the share ended.
    if (type === 'notify' && method === 'guest.out') {
      this.dropHeld(seat.guest.id)
      return
    }
    if (type !== 'request' || typeof id !== 'number') return
    this.run(seat, method, params).then(
      (result) => {
        if (!this.seats.has(seat.id)) return
        seat.port.send({ type: 'response', id, result })
        this.settle(seat)
      },
      (error: unknown) => {
        if (this.seats.has(seat.id)) {
          seat.port.send({ type: 'error', id, error: this.errorOf(error, method) })
        }
      },
    )
  }

  private errorOf(error: unknown, method: unknown): PortError {
    if (error instanceof HostError) return { code: error.code, message: error.message }
    // What went wrong may name paths or settings, which are the owner's alone.
    this.core.diagnostics.log(
      'warn',
      `A guest's ${String(method)} failed: ${(error as Error).message}`,
    )
    return { code: 'internal', message: 'The request failed' }
  }

  private async run(seat: Seat, method: unknown, value: unknown): Promise<unknown> {
    if (!guestMayAsk(method, seat.guest)) {
      throw new HostError('forbidden', 'Not something this guest may ask')
    }
    const params = parseGuestParams(method, value)
    if (params === null) throw new HostError('invalid_params', 'The request is not valid')
    const { sessionId } = params as { sessionId?: string }
    if (sessionId !== undefined && !this.reaches(seat.guest, sessionId)) {
      throw notFound('There is no such session')
    }
    const handler = this.guestHandlers[method] as (seat: Seat, params: unknown) => Promise<unknown>
    return handler(seat, params)
  }

  private readonly guestHandlers: GuestHandlers = {
    'guest.sessions': async (seat) => {
      const sessions = this.sessionsOf(seat.guest)
      seat.sessions.told = JSON.stringify(sessions)
      return sessions
    },
    'guest.watch': (seat, { sessionId }) => this.watch(seat, sessionId),
    'guest.unwatch': async (seat, { sessionId }) => {
      if (seat.watching.delete(sessionId)) this.core.sessions.unwatch(sessionId, seat.id)
      return null
    },
    'guest.older': async (_, { sessionId, before }) => {
      const page = await this.core.sessions.page(sessionId, before)
      return { entries: page.entries.flatMap((entry) => entryView(entry) ?? []), older: page.older }
    },
    'guest.send': async ({ guest }, { sessionId, text, requestId }) => {
      this.core.sessions.assertUserWritable(sessionId)
      const id = `${guest.id}:${requestId}`
      if (!this.held.some((item) => item.id === id)) {
        this.assertRoom(guest)
        this.hold(guest, id, sessionId, text)
      }
      return null
    },
    'guest.answer': async ({ guest }, { sessionId, requestId, optionId }) => {
      const thread = this.core.sessions.liveThread(sessionId)
      const entry = Object.values(thread?.byId ?? {}).find(
        (item) => item.kind === 'tool' && item.permission?.requestId === requestId,
      )
      if (entry?.kind !== 'tool' || !entry.permission) {
        throw new HostError('conflict', 'It no longer waits for an answer')
      }
      if (!guestOptions(entry.permission, entry).some(({ id }) => id === optionId)) {
        throw new HostError('forbidden', 'Only the owner may give this answer')
      }
      const by = { id: guest.id, name: guest.name }
      await this.parts.bots.respondPermission(sessionId, requestId, { optionId }, by)
      return null
    },
    'guest.start': async (seat, { text, requestId }) => {
      const id = `${seat.guest.id}:${requestId}`
      const before = this.held.find((item) => item.id === id)
      if (before) return { sessionId: before.sessionId }
      let started = this.starting.get(id)
      if (!started) {
        // Before a session is made, which a refusal afterwards would leave behind empty.
        this.assertRoom(seat.guest)
        started = this.startWith(seat, id, text).finally(() => this.starting.delete(id))
        this.starting.set(id, started)
      }
      return { sessionId: await started }
    },
    'guest.files': ({ guest }, { path }) =>
      guestFiles(this.projectOf(guest), path, this.options.platform),
    'guest.file': ({ guest }, { path }) =>
      guestFile(this.projectOf(guest), path, this.options.platform),
  }

  private projectOf(guest: PortGuest): string {
    const { target } = guest
    if (target.kind !== 'project') throw new HostError('forbidden', 'Only a session is shared')
    if (!this.exists(guest)) throw notFound('There is no such project')
    return target.projectPath
  }

  /** Whether what was shared with the guest is still there. */
  private exists({ target }: PortGuest): boolean {
    if (target.kind === 'project') return this.core.projects.find(target.projectPath) !== undefined
    return this.shareable(this.core.sessions.summaryLookup(target.sessionId).summary)
  }

  /** A session of the user's own: no Bot's, routine's or helper's, which act for others too. */
  private shareable(summary: SessionSummary | null): summary is SessionSummary {
    return summary !== null && summary.origin === 'user' && summary.parentId === null
  }

  /** Whether the session is one the guest may see, asked for every request and every event. */
  private reaches(guest: PortGuest, sessionId: string): boolean {
    const { target } = guest
    if (target.kind === 'session' && target.sessionId !== sessionId) return false
    const { summary } = this.core.sessions.summaryLookup(sessionId)
    if (!this.shareable(summary)) return false
    return target.kind === 'session' || this.inProject(summary, target.projectPath)
  }

  private inProject(summary: SessionSummary, projectPath: string): boolean {
    if (summary.scratch || summary.archivedAt !== null) return false
    const owner = summary.projectOwner ?? summary.projectPath
    return samePath(owner, projectPath, this.options.platform)
  }

  private sessionsOf(guest: PortGuest): GuestSession[] {
    const { target } = guest
    const summaries =
      target.kind === 'session'
        ? [this.core.sessions.summaryLookup(target.sessionId).summary].filter((summary) =>
            this.shareable(summary),
          )
        : this.core.sessions
            .list()
            .filter((item) => this.shareable(item) && this.inProject(item, target.projectPath))
    return summaries.slice(0, MAX_SESSIONS).map(({ id, title, status, updatedAt }) => ({
      id,
      title: title ?? '',
      status: statusOf(status),
      updatedAt,
    }))
  }

  private async watch(seat: Seat, sessionId: string): Promise<GuestSnapshot> {
    const watch: Watch = { seq: null, waiting: [], state: '' }
    seat.watching.set(sessionId, watch)
    this.core.sessions.watch(sessionId, seat.id)
    try {
      const { entries, older, seq } = await this.core.sessions.snapshot(sessionId)
      watch.seq = seq
      const state = this.stateOf(seat.guest, sessionId)
      watch.state = JSON.stringify(state)
      return { state, entries: entries.flatMap((entry) => entryView(entry) ?? []), older }
    } catch (error) {
      if (seat.watching.get(sessionId) === watch) {
        seat.watching.delete(sessionId)
        this.core.sessions.unwatch(sessionId, seat.id)
      }
      throw error
    }
  }

  /** The guest has the snapshots answered so far: what changed meanwhile follows them. */
  private settle(seat: Seat): void {
    for (const [sessionId, watch] of seat.watching) {
      if (watch.seq === null || watch.waiting === null) continue
      const { waiting, seq: seen } = watch
      watch.waiting = null
      const changes = waiting.flatMap(({ seq, changes }) => (seq > seen ? changes : []))
      if (changes.length > 0) this.tell(seat, { type: 'guest.changes', sessionId, changes })
      this.tellState(seat, sessionId)
    }
  }

  private stateOf(guest: PortGuest, sessionId: string): GuestState {
    const { summary } = this.core.sessions.summaryLookup(sessionId)
    const queue = this.core.sessions.liveThread(sessionId)?.session.queue ?? []
    return {
      title: summary?.title ?? '',
      status: statusOf(summary?.status ?? 'closed'),
      queued: queue.map(queuedView),
      held: this.held.flatMap(({ id, guestId, sessionId: of, text }) =>
        of === sessionId && guestId === guest.id ? [{ id, text }] : [],
      ),
    }
  }

  private tellState(seat: Seat, sessionId: string): void {
    const watch = seat.watching.get(sessionId)
    if (!watch || watch.waiting !== null) return
    const state = this.stateOf(seat.guest, sessionId)
    const told = JSON.stringify(state)
    if (told === watch.state) return
    watch.state = told
    this.tell(seat, { type: 'guest.changes', sessionId, changes: [{ op: 'state', state }] })
  }

  private tell(seat: Seat, event: GuestEvent): void {
    seat.port.send({ type: 'event', event })
  }

  /** A batch of a session's patches, for the guests among the ports that watch it. */
  patched(
    batch: Pick<PatchBatch, 'sessionId' | 'seq' | 'patches'>,
    ports: readonly string[],
  ): void {
    const { sessionId, seq, patches } = batch
    const seats = ports.flatMap((portId) => this.seats.get(portId) ?? [])
    if (seats.length === 0) return
    const thread = this.core.sessions.liveThread(sessionId)
    const { changes, state } = changesOf(patches, (id) => thread?.byId[id])
    for (const seat of seats) {
      const watch = seat.watching.get(sessionId)
      if (!watch) continue
      if (watch.waiting) watch.waiting.push({ seq, changes })
      else if (changes.length > 0) this.tell(seat, { type: 'guest.changes', sessionId, changes })
      if (state) this.tellState(seat, sessionId)
    }
  }

  /** A session changed as lists show it, or is new. */
  sessionChanged(sessionId: string): void {
    for (const seat of this.seats.values()) {
      this.tellState(seat, sessionId)
      this.tellSessions(seat)
    }
  }

  sessionRemoved(sessionId: string): void {
    if (this.held.some((item) => item.sessionId === sessionId)) {
      this.setHeld(this.held.filter((item) => item.sessionId !== sessionId))
    }
    for (const seat of [...this.seats.values()]) {
      seat.watching.delete(sessionId)
      this.tellSessions(seat)
      if (!this.exists(seat.guest)) this.tell(seat, { type: 'guest.gone' })
    }
  }

  private tellSessions(seat: Seat): void {
    if (seat.guest.target.kind !== 'project' || seat.sessions.timer) return
    seat.sessions.timer = setTimeout(() => {
      seat.sessions.timer = null
      const sessions = this.sessionsOf(seat.guest)
      // A session that left the project, as an archived one does, is watched no more.
      for (const id of [...seat.watching.keys()]) {
        if (this.reaches(seat.guest, id)) continue
        seat.watching.delete(id)
        this.core.sessions.unwatch(id, seat.id)
      }
      const told = JSON.stringify(sessions)
      if (told === seat.sessions.told) return
      seat.sessions.told = told
      this.tell(seat, { type: 'guest.sessions', sessions })
    }, SESSIONS_WAIT_MS)
  }

  private async deliver({
    id,
    sessionId,
    guestId,
    guestName,
    text,
  }: HeldGuestMessage): Promise<void> {
    this.core.sessions.assertUserWritable(sessionId)
    const queue = this.core.sessions.liveThread(sessionId)?.session.queue ?? []
    if (queue.filter((item) => item.channel?.chatId === guestId).length >= MAX_QUEUED) {
      throw new HostError('busy', 'Too many messages wait in line')
    }
    const channel = {
      channelKey: GUEST_CHANNEL,
      title: 'Shared session',
      senderLabel: guestName,
      chatId: guestId,
      role: GUEST_ROLE,
    }
    // A guest's words cannot pass for the lines Kettu writes around them, such as who wrote them.
    const words = text.replace(/<(?=\/?kettu-)/gi, '&lt;')
    await this.core.sessions.queue(
      sessionId,
      [{ type: 'text', text: words }],
      undefined,
      undefined,
      undefined,
      { channel, requestId: id },
    )
  }

  /** A session of the project for a guest, at the narrowest its agent has. */
  private async start(guest: PortGuest): Promise<string> {
    const projectPath = this.projectOf(guest)
    // The agent the owner last used there, since a guest knows none of the owner's agents.
    const last = this.core.sessions
      .list()
      .find((item) => this.shareable(item) && this.inProject(item, projectPath))
    if (!last) throw new HostError('agent_unavailable', 'The owner has not worked here yet')
    const harness = harnessOf(last.agentId)
    const ask = isRankedHarness(harness)
      ? rankedModesOf(harness).find(
          (mode) => mode !== 'plan' && permissionModeRank(harness, mode) === 1,
        )
      : undefined
    await this.core.env.ready()
    const { id } = await this.core.sessions.create({
      agentId: last.agentId,
      projectPath,
      ...(ask !== undefined ? { options: { mode: ask } } : {}),
    })
    return id
  }

  private async startWith(seat: Seat, id: string, text: string): Promise<string> {
    const sessionId = await this.start(seat.guest)
    // Put out, or no longer allowed to write, while the session was made.
    if (!this.seats.has(seat.id)) throw new HostError('forbidden', 'The guest has left')
    this.hold(seat.guest, id, sessionId, text)
    return sessionId
  }

  private assertRoom({ id }: PortGuest): void {
    const starting = [...this.starting.keys()].filter((key) => key.startsWith(`${id}:`))
    const held = this.held.filter(({ guestId }) => guestId === id)
    if (held.length + starting.length >= MAX_HELD) {
      throw new HostError('busy', 'Too many messages wait for the owner')
    }
  }

  /**
   * Every message waits until the owner sends it on. The mode an agent runs in says nothing of what
   * it reads without asking, which may be the owner's other files and sessions.
   */
  private hold(guest: PortGuest, id: string, sessionId: string, text: string): void {
    const { id: guestId, name: guestName } = guest
    this.setHeld([...this.held, { id, sessionId, guestId, guestName, text, at: Date.now() }])
  }

  private dropHeld(guest: string): void {
    const kept = this.held.filter(({ guestId }) => guestId !== guest)
    if (kept.length < this.held.length) this.setHeld(kept)
  }

  private setHeld(held: HeldGuestMessage[]): void {
    const sessions = new Set([...this.held, ...held].map(({ sessionId }) => sessionId))
    this.held = held
    this.core.hub.broadcast({ type: 'guests.held', held })
    for (const seat of this.seats.values()) {
      for (const sessionId of sessions) this.tellState(seat, sessionId)
    }
  }

  handlers(): HandlersOf<`guests.${string}`> {
    return {
      'guests.held': () => this.held,
      'guests.release': async ({ id, send }) => {
        const message = this.held.find((item) => item.id === id)
        if (!message) return
        // At once, so a second click does not send it twice; back when it could not be sent.
        this.setHeld(this.held.filter((item) => item !== message))
        if (!send) return
        await this.deliver(message).catch((error: unknown) => {
          this.setHeld([message, ...this.held])
          throw error
        })
      },
    }
  }
}
