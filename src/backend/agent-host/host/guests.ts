// The guests of what the owner shares: people without an account who joined by an invitation. Each
// is served as a paired device is, through a port of the hub's, but with this in between: a request
// goes on only when a guest may make it and it is about what was shared with them, lists are cut to
// that, and an event reaches them only when it is about it too.

import {
  GUEST_EVENTS,
  guestMayAsk,
  MAX_GUEST_TEXT,
  type GuestGone,
  type GuestMethod,
} from '@shared/guest'
import type {
  AgentStatus,
  HeldGuestMessage,
  HostEvent,
  Project,
  SessionSummary,
  SessionSummaryResult,
} from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import { GUEST_AGENT_ROLE, GUEST_CHANNEL, GUEST_ROLE } from '@shared/from-channel'
import { isRankedHarness, permissionModeRank, rankedModesOf } from '@shared/permission-modes'
import type { PortChannel } from '@shared/port-channel'
import type { FromPort, PortError } from '@shared/port-rpc'
import type { PortGuest } from '@shared/remote/share'
import type { Attachment, UserContent } from '@shared/thread'
import { isInside, samePath } from '../../../common/node/paths'
import { HostError, notFound } from '../errors'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

/** Messages of one guest that may wait for the owner, and in the queue of one session. */
const MAX_HELD = 10
const MAX_QUEUED = 5
/** An agent's messages that may wait, and those it may write in `AGENT_SPAN_MS`, sent or not. */
const MAX_AGENT_HELD = 3
const MAX_AGENT_WRITES = 6
const AGENT_SPAN_MS = 10 * 60_000
/** Files one guest may have added to messages not written yet. */
const MAX_ATTACHED = 2 * ATTACHMENT_LIMIT
/** The latest messages remembered, so one asked for again after a drop is not sent twice. */
const MAX_TAKEN = 500
/** More generations of sessions than any starts from one another. */
const MAX_DEPTH = 32

type Params = Record<string, unknown>

interface Seat {
  guest: PortGuest
  port: PortChannel
  portId: string
  /** Hands a request on to the hub. */
  pass(message: unknown): void
  /** The requests the hub has yet to answer. */
  asked: Map<number, GuestMethod>
  /** The sessions the guest was told of or asked about, whose going they hear of. */
  known: Set<string>
}

export class HostGuests {
  private readonly seats = new Set<Seat>()
  /** The messages that wait for the owner, oldest first; a restart of the host drops them. */
  private held: HeldGuestMessage[] = []
  /** What each guest added to messages not written yet, by its id. */
  private readonly attached = new Map<string, Map<string, Attachment>>()
  private readonly taken = new Set<string>()
  /** When each agent wrote its latest messages. */
  private readonly agentWrites = new Map<string, number[]>()
  /** The sessions being made for a guest's message, by the message's id. */
  private readonly starting = new Map<string, Promise<SessionSummary>>()

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'agents' | 'files' | 'handoff' | 'presence'>,
  ) {}

  connect(port: PortChannel, guest: PortGuest): void {
    const seat: Seat = {
      guest,
      port,
      portId: '',
      pass: () => {},
      asked: new Map(),
      known: new Set(),
    }
    this.seats.add(seat)
    const channel: PortChannel<FromPort<HostEvent>> = {
      send: (message) => this.answered(seat, message),
      onMessage: (listener) => (seat.pass = listener),
      onClose: (listener) =>
        port.onClose(() => {
          this.seats.delete(seat)
          listener()
        }),
      close: () => port.close(),
    }
    seat.portId = this.core.hub.add(
      channel,
      {
        id: guest.id,
        name: guest.name,
        imageRefs: true,
        toolDigests: true,
        toolOutputAppend: true,
        structuredDiff: true,
        pluginAgents: true,
      },
      GUEST_EVENTS,
    )
    port.onMessage((message) => this.receive(seat, message))
    if (!this.exists(guest)) this.gone(seat)
    // The owner took the right to write back from them.
    if (!guest.rights.send) this.dropHeld(guest.id)
    this.parts.presence.joined()
    if (!guest.rights.take) this.parts.handoff.guestOut(guest.id)
  }

  /** The guest a port serves; null for the owner's windows and devices. */
  at(portId: string): PortGuest | null {
    for (const seat of this.seats) if (seat.portId === portId) return seat.guest
    return null
  }

  /** Every guest who is here now, once for each port. */
  here(): { portId: string; guest: PortGuest }[] {
    return [...this.seats].map(({ portId, guest }) => ({ portId, guest }))
  }

  private receive(seat: Seat, message: unknown): void {
    const { type, id, method, params } = (message ?? {}) as Params
    // The remote host alone sends this one: the guest was put out, or the share ended.
    if (type === 'notify' && method === 'guest.out') {
      this.parts.handoff.guestOut(seat.guest.id)
      return this.dropHeld(seat.guest.id)
    }
    if (type !== 'request' || !Number.isSafeInteger(id)) return
    this.run(seat, id as number, method, (params ?? {}) as Params).catch((error: unknown) => {
      seat.port.send({ type: 'error', id, error: this.errorOf(error, method) })
    })
  }

  private errorOf(error: unknown, method: unknown): PortError {
    if (error instanceof HostError) return { code: error.code, message: error.message }
    const { message } = error as Error
    this.core.diagnostics.log('warn', `A guest's ${String(method)} failed: ${message}`)
    return { code: 'internal', message: 'The request failed' }
  }

  private async run(seat: Seat, id: number, method: unknown, params: Params): Promise<void> {
    const { guest } = seat
    if (!guestMayAsk(method, guest)) {
      throw new HostError('forbidden', 'Not something this guest may ask')
    }
    for (const sessionId of namedSessions(params)) {
      if (!this.reaches(guest, sessionId)) throw notFound('There is no such session')
      seat.known.add(sessionId)
    }
    // Only a request about a folder waits here, so those about a session keep their order.
    if (typeof params.projectPath === 'string') {
      if (!(await this.reachesFolder(guest, params.projectPath))) {
        throw notFound('There is no such project')
      }
    }
    const answer = (result: unknown): void => void seat.port.send({ type: 'response', id, result })
    const pass = (as: GuestMethod, given: Params): void => {
      seat.asked.set(id, method)
      seat.pass({ type: 'request', id, method: as, params: given })
    }
    switch (method) {
      // Read as it is: opening a session may start its agent, which is the owner's to do.
      case 'sessions.open':
        return pass('sessions.snapshot', { sessionId: params.sessionId })
      case 'sessions.list': {
        const all = { ...params }
        delete all.since
        return pass(method, all)
      }
      case 'guests.held':
        return answer(this.held.filter(({ guestId }) => guestId === guest.id))
      case 'attachments.add':
        return pass(method, this.uploaded(guest, params))
      case 'attachments.read': {
        const id = String(params.id)
        const written = this.held.filter((item) => item.guestId === guest.id)
        const own =
          this.attached.get(guest.id)?.has(id) ||
          written.some(({ attachments }) => attachments?.some((file) => file.id === id))
        if (!own) throw notFound('There is no such attachment')
        return pass(method, params)
      }
      case 'attachments.update':
      case 'attachments.remove': {
        const own = this.attached.get(guest.id)
        if (!own?.has(String(params.id))) throw notFound('There is no such attachment')
        if (method === 'attachments.remove') own.delete(String(params.id))
        return pass(method, params)
      }
      case 'attachments.held': {
        const ids: unknown[] = Array.isArray(params.ids) ? params.ids : []
        const own = this.attached.get(guest.id)
        return pass(method, { ids: ids.filter((item) => own?.has(String(item))) })
      }
      case 'browser.answerOrigin':
      case 'computer.answerApp':
      case 'devices.answerAccess':
        // An allow that outlasts the session holds for the owner's other work too.
        if (params.decision !== 'session' && params.decision !== 'deny') {
          throw new HostError('forbidden', 'Only the owner may allow this for good')
        }
        return pass(method, params)
      case 'sessions.queue':
      case 'sessions.prompt': {
        const written = await this.write(guest, params)
        return answer(method === 'sessions.queue' ? written : undefined)
      }
      case 'sessions.create':
        return answer(await this.start(seat, params))
      default:
        return pass(method, params)
    }
  }

  /** What the hub sends the guest: an answer to a request, or an event. */
  private answered(seat: Seat, message: FromPort<HostEvent>): number | void {
    if (message.type === 'event') {
      const event = this.eventFor(seat, message.event)
      return event ? seat.port.send({ type: 'event', event }) : undefined
    }
    const method = seat.asked.get(message.id)
    seat.asked.delete(message.id)
    if (message.type !== 'response' || !method) return seat.port.send(message)
    return seat.port.send({ ...message, result: this.resultFor(seat, method, message.result) })
  }

  private resultFor(seat: Seat, method: GuestMethod, result: unknown): unknown {
    const { guest } = seat
    switch (method) {
      case 'sessions.list': {
        const list = (result as SessionSummary[]).filter((item) => this.within(guest, item))
        for (const { id } of list) seat.known.add(id)
        return list
      }
      case 'sessions.summary': {
        const { summary, related } = result as SessionSummaryResult
        return {
          summary,
          ...(related ? { related: related.filter((item) => this.within(guest, item)) } : {}),
        }
      }
      case 'projects.list':
        return this.projectsFor(guest, result as Project[])
      case 'agents.list':
        return (result as AgentStatus[]).map(agentForGuest)
      case 'attachments.add':
      case 'attachments.update': {
        const added = result as Attachment
        const own = this.attached.get(guest.id) ?? new Map<string, Attachment>()
        this.attached.set(guest.id, own.set(added.id, added))
        return added
      }
      default:
        return result
    }
  }

  private eventFor(seat: Seat, event: HostEvent): HostEvent | null {
    const { guest, known } = seat
    switch (event.type) {
      case 'session.summary': {
        const { id } = event.summary
        if (this.within(guest, event.summary)) {
          known.add(id)
          return event
        }
        if (!known.has(id)) return null
        // It left the project, as an archived one does, and what it started left with it.
        for (const left of [...known].filter((item) => !this.reaches(guest, item))) {
          known.delete(left)
          this.core.sessions.unwatch(left, seat.portId)
        }
        return { type: 'session.removed', sessionId: id }
      }
      case 'session.removed':
        return known.delete(event.sessionId) ? event : null
      case 'projects.changed':
        if (!this.exists(guest)) this.gone(seat)
        return { type: 'projects.changed', projects: this.projectsFor(guest, event.projects) }
      case 'agent.status':
        return { type: 'agent.status', status: agentForGuest(event.status) }
      case 'discussion.note':
        return this.reaches(guest, event.note.sessionId) ? event : null
      case 'discussion.removed':
      case 'timers.changed':
        return this.reaches(guest, event.sessionId) ? event : null
      case 'guests.held':
        return { type: event.type, held: event.held.filter(({ guestId }) => guestId === guest.id) }
      default:
        // The rest is about agents, or goes only to the ports that asked to follow it.
        return event
    }
  }

  /** Whether what was shared with the guest is still there. */
  private exists({ target }: PortGuest): boolean {
    if (target.kind === 'project') return this.core.projects.find(target.projectPath) !== undefined
    return this.shareable(this.summary(target.sessionId))
  }

  private gone(seat: Seat): void {
    const event: GuestGone = { type: 'guest.gone' }
    seat.port.send({ type: 'event', event })
  }

  private summary(sessionId: string): SessionSummary | null {
    return this.core.sessions.summaryLookup(sessionId).summary
  }

  /** A session of the user's own: no Bot's, routine's or workflow's, which act for others too. */
  private shareable(summary: SessionSummary | null): summary is SessionSummary {
    return summary !== null && summary.origin === 'user' && summary.parentId === null
  }

  /** Whether the session is within what is shared with the guest. */
  reaches(guest: PortGuest, sessionId: string): boolean {
    const summary = this.summary(sessionId)
    return summary !== null && this.within(guest, summary)
  }

  /** Whether the session is one the guest may see, or was started from one, as a subagent is. */
  private within({ target }: PortGuest, summary: SessionSummary): boolean {
    let first: SessionSummary | null = summary
    for (let depth = 0; first?.parentId; depth++) {
      if (depth > MAX_DEPTH) return false
      first = this.summary(first.parentId)
    }
    if (!this.shareable(first)) return false
    return target.kind === 'session'
      ? target.sessionId === first.id
      : this.inProject(first, target.projectPath)
  }

  private inProject(summary: SessionSummary, projectPath: string): boolean {
    if (summary.scratch || summary.archivedAt !== null) return false
    const owner = summary.projectOwner ?? summary.projectPath
    return samePath(owner, projectPath, this.options.platform)
  }

  private sessionsOf(guest: PortGuest): SessionSummary[] {
    const { target } = guest
    if (target.kind === 'session') {
      const summary = this.summary(target.sessionId)
      return summary ? [summary] : []
    }
    return this.core.sessions
      .list()
      .filter((item) => this.shareable(item) && this.inProject(item, target.projectPath))
  }

  /** Whether the folder is the shared project's, or one a shared session works in. */
  async reachesFolder(guest: PortGuest, folder: string): Promise<boolean> {
    const { target } = guest
    const project =
      target.kind === 'project' ? this.core.projects.find(target.projectPath) : undefined
    const roots = [
      ...(project ? [project.path, ...(project.folders ?? [])] : []),
      ...this.sessionsOf(guest).flatMap(({ projectPath, folders, worktree }) => [
        projectPath,
        ...(folders ?? []),
        ...(worktree ? [worktree.path] : []),
      ]),
    ]
    // Where the folder really is, so a link in a shared folder leads to no other.
    const real = await this.core.projects.resolveDirectory(folder).catch(() => null)
    if (real === null) return false
    const { platform } = this.options
    return roots.some((root) => samePath(real, root, platform) || isInside(real, root, platform))
  }

  private projectsFor(guest: PortGuest, projects: readonly Project[]): Project[] {
    const { target } = guest
    const summary = target.kind === 'session' ? this.summary(target.sessionId) : null
    const shared =
      target.kind === 'project'
        ? target.projectPath
        : (summary?.projectOwner ?? summary?.projectPath)
    if (shared === undefined) return []
    return projects
      .filter(({ path }) => samePath(path, shared, this.options.platform))
      .map((project) => {
        const own = { ...project }
        delete own.groupId
        return own
      })
  }

  /** A session was deleted: its messages go, and a share of it ends. */
  sessionRemoved(sessionId: string): void {
    this.dropWhere((item) => item.sessionId === sessionId)
    for (const seat of [...this.seats]) if (!this.exists(seat.guest)) this.gone(seat)
  }

  /** A file of the guest's own, by its bytes: the other sources name files of the owner's. */
  private uploaded({ id }: PortGuest, { source, thumb }: Params): Params {
    const { bytes, mimeType, name } = (source ?? {}) as Params
    if (!(bytes instanceof ArrayBuffer)) {
      throw new HostError('invalid_params', 'A guest adds only what they send')
    }
    if ((this.attached.get(id)?.size ?? 0) >= MAX_ATTACHED) {
      throw new HostError('busy', 'Too many files wait to be sent')
    }
    return { source: { bytes, mimeType, name }, thumb }
  }

  private async write(
    guest: PortGuest,
    { sessionId, content, requestId }: Params,
  ): Promise<{ itemId: string | null }> {
    if (typeof sessionId !== 'string') throw new HostError('invalid_params', 'No session is named')
    this.core.sessions.assertUserWritable(sessionId)
    const id = messageId(guest, requestId)
    if (this.taken.has(id)) return { itemId: null }
    const message = this.messageOf(guest, id, sessionId, content)
    if (!guest.rights.direct) this.assertRoom(guest)
    if (guest.agent) this.countAgent(guest.id)
    return this.accept(guest, message)
  }

  /** Sends the message on for a guest who may send directly, or keeps it for the owner. */
  private async accept(
    guest: PortGuest,
    message: HeldGuestMessage,
  ): Promise<{ itemId: string | null }> {
    const own = this.attached.get(guest.id)
    const files = message.attachments ?? []
    this.taken.add(message.id)
    for (const { id } of files) own?.delete(id)
    for (const id of this.taken) {
      if (this.taken.size <= MAX_TAKEN) break
      this.taken.delete(id)
    }
    if (!guest.rights.direct) {
      this.setHeld([...this.held, message])
      return { itemId: null }
    }
    try {
      return await this.deliver(message)
    } catch (error) {
      // The guest still has it in the composer, to send again.
      this.taken.delete(message.id)
      for (const file of files) own?.set(file.id, file)
      throw error
    }
  }

  /** What a guest wrote: words, and files they added themselves. */
  private messageOf(
    { id: guestId, name: guestName, agent }: PortGuest,
    id: string,
    sessionId: string,
    content: unknown,
  ): HeldGuestMessage {
    const parts = Array.isArray(content) ? (content as Partial<UserContent>[]) : []
    const words: string[] = []
    const attachments: Attachment[] = []
    for (const part of parts) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        words.push(part.text)
        continue
      }
      const ref = part?.type === 'ref' ? part.ref : undefined
      if (ref?.kind !== 'attachment') {
        throw new HostError('invalid_params', 'A guest sends words and files alone')
      }
      const file = this.attached.get(guestId)?.get(String(ref.attachment?.id))
      if (!file) throw notFound('There is no such attachment')
      attachments.push(file)
    }
    const text = words.join('\n')
    if ((text.trim() === '' && attachments.length === 0) || text.length > MAX_GUEST_TEXT) {
      throw new HostError('invalid_params', 'The message is empty or too long')
    }
    if (attachments.length > ATTACHMENT_LIMIT) {
      throw new HostError('invalid_params', 'The message has too many files')
    }
    return {
      id,
      sessionId,
      guestId,
      guestName,
      ...(agent ? { agent } : {}),
      text,
      attachments,
      at: Date.now(),
    }
  }

  private deliver({
    id,
    sessionId,
    guestId,
    guestName,
    agent,
    text,
    attachments = [],
  }: HeldGuestMessage): Promise<{ itemId: string | null }> {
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
      role: agent ? GUEST_AGENT_ROLE : GUEST_ROLE,
    }
    // A guest's words cannot pass for the lines Kettu writes around them, such as who wrote them.
    const words = text.replace(/<(?=\/?kettu-)/gi, '&lt;')
    const content: UserContent[] = [
      ...(text.trim() === '' ? [] : [{ type: 'text' as const, text: words }]),
      ...attachments.map((attachment) => ({
        type: 'ref' as const,
        ref: { kind: 'attachment' as const, attachment },
      })),
    ]
    return this.core.sessions.queue(sessionId, content, undefined, undefined, undefined, {
      channel,
      requestId: id,
    })
  }

  /** A session of the project for a guest, made for their first message in it. */
  private start(seat: Seat, params: Params): Promise<SessionSummary> {
    const { guest } = seat
    const { text, attachments = [] } = this.messageOf(guest, '', '', params.prompt)
    // The page names no request of its own here, so the same words twice at once are one.
    const names = attachments.map((file) => file.id).join()
    const id = messageId(guest, `new:${text}${names}`)
    const before = this.starting.get(id)
    if (before) return before
    // Before a session is made, which a refusal afterwards would leave behind empty.
    this.assertRoom(guest)
    const started = this.create(guest, params)
      .then(async (summary) => {
        // Put out, or no longer allowed to write, while the session was made.
        if (!this.seats.has(seat)) throw new HostError('forbidden', 'The guest has left')
        await this.accept(
          guest,
          this.messageOf(guest, `${id}:${summary.id}`, summary.id, params.prompt),
        )
        return summary
      })
      .finally(() => this.starting.delete(id))
    this.starting.set(id, started)
    return started
  }

  /** The agent and model the guest chose, else those last used there; at the narrowest mode. */
  private async create(guest: PortGuest, params: Params): Promise<SessionSummary> {
    const { target } = guest
    if (target.kind !== 'project' || !this.exists(guest)) throw notFound('There is no such project')
    const agents = this.core.agents.statuses()
    const agentId =
      agents.find(({ id }) => id === params.agentId)?.id ?? this.sessionsOf(guest)[0]?.agentId
    if (!agentId) throw new HostError('agent_unavailable', 'The owner has not worked here yet')
    const chosen = (params.options ?? {}) as Params
    const options: Record<string, string | boolean> = {}
    for (const { id, category } of this.parts.agents.agentOptions.get(agentId)?.config ?? []) {
      const value = chosen[id]
      if (category !== 'model' && category !== 'thought_level') continue
      if (typeof value === 'string' || typeof value === 'boolean') options[id] = value
    }
    const harness = harnessOf(agentId)
    const ask = isRankedHarness(harness)
      ? rankedModesOf(harness).find(
          (mode) => mode !== 'plan' && permissionModeRank(harness, mode) === 1,
        )
      : undefined
    if (ask !== undefined) options.mode = ask
    await this.core.env.ready()
    return this.core.sessions.create({ agentId, projectPath: target.projectPath, options })
  }

  private countAgent(id: string): void {
    const now = Date.now()
    const recent = (this.agentWrites.get(id) ?? []).filter((at) => now - at < AGENT_SPAN_MS)
    if (recent.length >= MAX_AGENT_WRITES) {
      throw new HostError('busy', 'An agent writes only so many messages in ten minutes')
    }
    this.agentWrites.set(id, [...recent, now])
  }

  private assertRoom({ id, agent }: PortGuest): void {
    const starting = [...this.starting.keys()].filter((key) => key.startsWith(`${id}:`))
    const held = this.held.filter(({ guestId }) => guestId === id)
    if (held.length + starting.length >= (agent ? MAX_AGENT_HELD : MAX_HELD)) {
      throw new HostError('busy', 'Too many messages wait for the owner')
    }
  }

  private dropHeld(guest: string): void {
    this.dropWhere(({ guestId }) => guestId === guest)
    this.releaseFiles([...(this.attached.get(guest)?.values() ?? [])])
    this.attached.delete(guest)
  }

  private dropWhere(gone: (message: HeldGuestMessage) => boolean): void {
    const dropped = this.held.filter(gone)
    if (dropped.length === 0) return
    this.setHeld(this.held.filter((item) => !dropped.includes(item)))
    this.releaseFiles(dropped.flatMap(({ attachments }) => attachments ?? []))
  }

  private releaseFiles(files: readonly Attachment[]): void {
    if (files.length > 0) void this.parts.files.attachments.release(files.map(({ id }) => id))
  }

  private setHeld(held: HeldGuestMessage[]): void {
    this.held = held
    this.core.hub.broadcast({ type: 'guests.held', held })
  }

  handlers(): HandlersOf<`guests.${string}`> {
    return {
      'guests.held': () => this.held,
      'guests.release': async ({ id, send }) => {
        const message = this.held.find((item) => item.id === id)
        if (!message) return
        // At once, so a second click does not send it twice; back when it could not be sent.
        this.setHeld(this.held.filter((item) => item !== message))
        if (!send) return this.releaseFiles(message.attachments ?? [])
        await this.deliver(message).catch((error: unknown) => {
          this.setHeld([message, ...this.held])
          throw error
        })
      },
    }
  }
}

/** Every session a request names; one that is no text names none that is there. */
function namedSessions({ sessionId, grantSessionId, sessionIds }: Params): string[] {
  const named: unknown[] = [sessionId, grantSessionId].filter((id) => id !== undefined)
  if (Array.isArray(sessionIds)) named.push(...(sessionIds as unknown[]))
  return named.map(String)
}

function messageId({ id }: PortGuest, requestId: unknown): string {
  return `${id}:${typeof requestId === 'string' ? requestId.slice(0, 200) : crypto.randomUUID()}`
}

/** An agent as a guest sees it: which one it is, and nothing of the owner's accounts and setup. */
function agentForGuest(status: AgentStatus): AgentStatus {
  return {
    id: status.id,
    name: status.name,
    harnessId: status.harnessId,
    harnessName: status.harnessName,
    isDefault: status.isDefault,
    ...(status.plugin ? { plugin: status.plugin } : {}),
    ...(status.registered !== undefined ? { registered: status.registered } : {}),
    ...(status.uninstalled !== undefined ? { uninstalled: status.uninstalled } : {}),
    hidden: status.hidden,
    ...(status.disabled !== undefined ? { disabled: status.disabled } : {}),
    ...(status.color ? { color: status.color } : {}),
    apiKey: null,
    state: status.state,
    version: status.version,
    package: null,
    signIn: status.signIn,
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: '',
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: status.kettuServer,
    // Both make or change a session, which only the owner does.
    capabilities: { ...status.capabilities, forkSession: false, rewind: false },
  }
}
