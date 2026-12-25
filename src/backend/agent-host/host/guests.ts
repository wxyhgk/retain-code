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
import { GUEST_CHANNEL, GUEST_ROLE } from '@shared/from-channel'
import { isRankedHarness, permissionModeRank, rankedModesOf } from '@shared/permission-modes'
import type { PortChannel } from '@shared/port-channel'
import type { FromPort, PortError } from '@shared/port-rpc'
import type { PortGuest } from '@shared/remote/share'
import { isInside, samePath } from '../../../common/node/paths'
import { HostError, notFound } from '../errors'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

/** Messages of one guest that may wait for the owner, and in the queue of one session. */
const MAX_HELD = 10
const MAX_QUEUED = 5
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
  /** The sessions being made for a guest's message, by the message's id. */
  private readonly starting = new Map<string, Promise<SessionSummary>>()

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'agents'>,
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
  }

  private receive(seat: Seat, message: unknown): void {
    const { type, id, method, params } = (message ?? {}) as Params
    // The remote host alone sends this one: the guest was put out, or the share ended.
    if (type === 'notify' && method === 'guest.out') return this.dropHeld(seat.guest.id)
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
      case 'sessions.queue':
      case 'sessions.prompt':
        this.write(guest, params)
        return answer(method === 'sessions.queue' ? { itemId: null } : undefined)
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

  private reaches(guest: PortGuest, sessionId: string): boolean {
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
  private async reachesFolder(guest: PortGuest, folder: string): Promise<boolean> {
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
    if (this.held.some((item) => item.sessionId === sessionId)) {
      this.setHeld(this.held.filter((item) => item.sessionId !== sessionId))
    }
    for (const seat of [...this.seats]) if (!this.exists(seat.guest)) this.gone(seat)
  }

  private write(guest: PortGuest, { sessionId, content, requestId }: Params): void {
    const text = textOf(content)
    if (typeof sessionId !== 'string') throw new HostError('invalid_params', 'No session is named')
    this.core.sessions.assertUserWritable(sessionId)
    const id = messageId(guest, requestId)
    if (this.held.some((item) => item.id === id)) return
    this.assertRoom(guest)
    this.hold(guest, id, sessionId, text)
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

  /** A session of the project for a guest, whose first message waits for the owner in it. */
  private start(seat: Seat, params: Params): Promise<SessionSummary> {
    const { guest } = seat
    const text = textOf(params.prompt)
    // The page names no request of its own here, so the same words twice at once are one.
    const id = messageId(guest, `new:${text}`)
    const before = this.starting.get(id)
    if (before) return before
    // Before a session is made, which a refusal afterwards would leave behind empty.
    this.assertRoom(guest)
    const started = this.create(guest, params)
      .then((summary) => {
        // Put out, or no longer allowed to write, while the session was made.
        if (!this.seats.has(seat)) throw new HostError('forbidden', 'The guest has left')
        this.hold(guest, `${id}:${summary.id}`, summary.id, text)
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
        if (!send) return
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

/** The words of a message, which is all a guest may send. */
function textOf(content: unknown): string {
  const parts = Array.isArray(content) ? (content as { type?: unknown; text?: unknown }[]) : []
  if (parts.some((part) => part?.type !== 'text' || typeof part.text !== 'string')) {
    throw new HostError('invalid_params', 'A guest sends words alone')
  }
  const text = parts.map((part) => part.text as string).join('\n')
  if (text.trim() === '' || text.length > MAX_GUEST_TEXT) {
    throw new HostError('invalid_params', 'The message is empty or too long')
  }
  return text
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
