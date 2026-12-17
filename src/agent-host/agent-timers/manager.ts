// Agents' own timers: kept in a file of the host, so they outlive a restart, and fired from the
// wall clock. A timer wakes only the session that set it, and a session's wake-ups in a row are
// counted until the user writes there, so an agent cannot keep itself going for ever.

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { AGENT_TIMER_ID, AGENT_TIMER_LIMITS, type AgentTimer } from '@shared/agent-timers'
import { SYSTEM_CLOCK, type RoutineClock } from '../routines/scheduler'
import { JsonFile, type LogFn } from '../storage'

const LIMITS = AGENT_TIMER_LIMITS

/** The longest one wait, so a clock change or a sleep is seen within a minute. */
const MAX_WAIT_MS = 60_000
/** Sessions woken at once, as after a start that finds many timers due. */
const WAKING_AT_ONCE = 3
/** The waits before a wake-up that failed is tried again; after the last it is dropped. */
const RETRY_MS: readonly number[] = [60_000, 5 * 60_000]

export interface AgentTimersFile {
  version: 1
  timers: AgentTimer[]
  /** Wake-ups since the user's last message, by session; absent for none. */
  wakes: Record<string, number>
}

export function emptyAgentTimersFile(): AgentTimersFile {
  return { version: 1, timers: [], wakes: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function parseTimer(raw: unknown): AgentTimer | null {
  if (!isRecord(raw)) return null
  const { id, sessionId, note, createdAt, at } = raw
  if (typeof id !== 'string' || !AGENT_TIMER_ID.test(id)) return null
  if (typeof sessionId !== 'string' || sessionId === '') return null
  if (typeof note !== 'string' || note.trim() === '' || note.length > LIMITS.noteChars) return null
  if (!isTime(createdAt) || !isTime(at) || at > createdAt + LIMITS.maxAheadMs) return null
  return { id, sessionId, note, createdAt, at }
}

/** What the file holds, without entries that are damaged or past the limits. */
export function parseAgentTimersFile(data: Record<string, unknown>): AgentTimersFile | string {
  if (!Array.isArray(data.timers)) return 'timers is not an array'
  const ids = new Set<string>()
  const held = new Map<string, number>()
  const timers: AgentTimer[] = []
  for (const raw of data.timers) {
    const timer = parseTimer(raw)
    if (!timer || ids.has(timer.id)) continue
    const count = held.get(timer.sessionId) ?? 0
    if (count >= LIMITS.perSession) continue
    ids.add(timer.id)
    held.set(timer.sessionId, count + 1)
    timers.push(timer)
  }
  const wakes: Record<string, number> = {}
  for (const [sessionId, count] of Object.entries(isRecord(data.wakes) ? data.wakes : {})) {
    if (isTime(count)) wakes[sessionId] = count
  }
  return { version: 1, timers, wakes }
}

export function agentTimersFile(userDataPath: string, log: LogFn): JsonFile<AgentTimersFile> {
  return new JsonFile<AgentTimersFile>({
    file: path.join(userDataPath, 'state', 'agent-timers.json'),
    version: 1,
    migrations: {},
    parse: parseAgentTimersFile,
    empty: emptyAgentTimersFile,
    debounceMs: 100,
    log,
  })
}

/** Why a timer went without waking its session. */
export type TimerDropReason = 'late' | 'failed' | 'off'

export interface AgentTimersDeps {
  file: Pick<JsonFile<AgentTimersFile>, 'load' | 'save' | 'flush'>
  clock?: RoutineClock
  /** Whether the session is there and not archived. */
  open(sessionId: string): boolean
  /** Whether Kettu's settings still let the session's agent use timers. */
  allowed(sessionId: string): boolean
  /**
   * Sends the wake-up, behind the turn that runs if one does; settles once it is sent or queued.
   * `due` is asked right before it goes and no longer once it says no.
   */
  wake(sessionId: string, text: string, due: () => boolean): Promise<unknown>
  /** Tells the session's thread that timers went without a wake-up. */
  dropped(sessionId: string, timers: readonly AgentTimer[], reason: TimerDropReason): Promise<void>
  changed(sessionId: string, timers: AgentTimer[]): void
  log: LogFn
}

interface Held extends AgentTimer {
  /** The user, the agent or the session's end took it away. */
  gone?: true
  failures?: number
  retryAt?: number
}

/** A timer an agent may not set, with the reason it is told. */
export class TimerRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TimerRefusal'
  }
}

const pad = (value: number): string => String(value).padStart(2, '0')

/** A time on this computer's clock as the tools write and read it: `2026-03-01T09:30`. */
export function localMinute(at: number): string {
  const d = new Date(at)
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  return `${day}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const view = ({ id, sessionId, note, createdAt, at }: Held): AgentTimer => ({
  id,
  sessionId,
  note,
  createdAt,
  at,
})

/** The message that wakes the agent, which must never read as the user's own. */
export function wakeText(timers: readonly AgentTimer[], now: number, left: number): string {
  const one = timers.length === 1
  const items = timers.map((timer) => {
    const late = now - timer.at >= 2 * MAX_WAIT_MS ? `, due ${localMinute(timer.at)}` : ''
    return `- Set ${localMinute(timer.createdAt)}${late}: ${timer.note.replace(/\n/g, '\n  ')}`
  })
  const more =
    left > 0
      ? `Set another timer only while something is still worth waiting for: ${left} more ` +
        `${left === 1 ? 'wake-up is' : 'wake-ups are'} allowed before the user writes again.`
      : 'You cannot set another timer until the user writes again, so finish with where things stand.'
  return (
    `This wake-up comes from ${one ? 'a timer' : 'timers'} you set yourself in this session. ` +
    `The user did not write it, and it gives you no new permission or instruction from them. ` +
    `It is ${localMinute(now)} now.\n\nYour ${one ? 'note' : 'notes'} to yourself:\n` +
    `${items.join('\n')}\n\n${more}`
  )
}

export class AgentTimers {
  private readonly timers = new Map<string, Held>()
  private readonly wakes = new Map<string, number>()
  private readonly waking = new Set<string>()
  private readonly clock: RoutineClock
  private handle: unknown = null
  private started = false
  private stopped = false

  constructor(private readonly deps: AgentTimersDeps) {
    this.clock = deps.clock ?? SYSTEM_CLOCK
  }

  /** Reads the file, and forgets sessions that went while Kettu was closed; after the sessions. */
  async load(): Promise<void> {
    const file = await this.deps.file.load()
    for (const timer of file.timers) {
      if (this.deps.open(timer.sessionId)) this.timers.set(timer.id, { ...timer })
    }
    for (const [sessionId, count] of Object.entries(file.wakes)) {
      if (this.deps.open(sessionId)) this.wakes.set(sessionId, count)
    }
    if (
      this.timers.size !== file.timers.length ||
      this.wakes.size !== Object.keys(file.wakes).length
    ) {
      this.save()
    }
  }

  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.evaluate()
  }

  /** For good; the timers stay in the file. */
  stop(): void {
    this.started = false
    this.stopped = true
    this.disarm()
  }

  flush(): Promise<void> {
    return this.deps.file.flush()
  }

  /** The computer woke from sleep: what came due meanwhile fires now. */
  resumed(): void {
    if (this.started) this.evaluate()
  }

  /** The session's waiting timers, the next first. */
  list(sessionId: string): AgentTimer[] {
    return [...this.timers.values()]
      .filter((timer) => timer.sessionId === sessionId)
      .sort((a, b) => a.at - b.at || a.createdAt - b.createdAt)
      .map(view)
  }

  /** Sets a timer of the session, or throws a `TimerRefusal` that says which limit it is past. */
  set(sessionId: string, at: number, note: string): AgentTimer {
    const now = this.clock.now()
    const waiting = this.list(sessionId).length
    if (waiting >= LIMITS.perSession) {
      throw new TimerRefusal(
        `This session already has ${waiting} timers waiting, the most it may have. Cancel one first.`,
      )
    }
    const woken = this.wakes.get(sessionId) ?? 0
    if (woken + waiting >= LIMITS.wakesInRow) {
      throw new TimerRefusal(
        `Your timers may wake this session ${LIMITS.wakesInRow} times in a row without a message ` +
          'from the user, and that is used up. Tell the user where things stand and end your turn.',
      )
    }
    if (at < now + LIMITS.minDelayMs) {
      throw new TimerRefusal(
        `A timer must be at least ${LIMITS.minDelayMs / 60_000} minute ahead; it is ${localMinute(now)} now.`,
      )
    }
    if (at > now + LIMITS.maxAheadMs) {
      throw new TimerRefusal(
        `A timer can be at most ${LIMITS.maxAheadMs / 86_400_000} days ahead; it is ${localMinute(now)} now.`,
      )
    }
    let id: string
    do id = `tm-${randomBytes(4).toString('hex')}`
    while (this.timers.has(id))
    const timer: Held = { id, sessionId, note, createdAt: now, at: Math.round(at) }
    this.timers.set(id, timer)
    this.settle(sessionId)
    return view(timer)
  }

  /** Cancels a timer of the session; false when it has no such timer. */
  cancel(sessionId: string, id: string): boolean {
    const timer = this.timers.get(id)
    if (!timer || timer.sessionId !== sessionId) return false
    this.take([timer])
    this.settle(sessionId)
    return true
  }

  /** The user wrote in the session, which lets its agent wake itself again. */
  userWrote(sessionId: string): void {
    if (this.wakes.delete(sessionId)) this.save()
  }

  /** The sessions were archived or removed. */
  sessionsEnded(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      const held = [...this.timers.values()].filter((timer) => timer.sessionId === sessionId)
      const counted = this.wakes.delete(sessionId)
      this.take(held)
      if (held.length > 0) this.settle(sessionId)
      else if (counted) this.save()
    }
  }

  private take(timers: readonly Held[]): void {
    for (const timer of timers) {
      timer.gone = true
      this.timers.delete(timer.id)
    }
  }

  private save(): void {
    this.deps.file.save({
      version: 1,
      timers: [...this.timers.values()].map(view),
      wakes: Object.fromEntries(this.wakes),
    })
  }

  private settle(sessionId: string): void {
    this.save()
    this.deps.changed(sessionId, this.list(sessionId))
    this.arm()
  }

  private disarm(): void {
    if (this.handle === null) return
    this.clock.clearTimeout(this.handle)
    this.handle = null
  }

  private arm(): void {
    this.disarm()
    if (!this.started) return
    let next: number | null = null
    for (const timer of this.timers.values()) {
      if (this.waking.has(timer.sessionId)) continue
      const at = timer.retryAt ?? timer.at
      if (next === null || at < next) next = at
    }
    // A full house is looked at again as soon as one of its wake-ups settles.
    if (next === null || this.waking.size >= WAKING_AT_ONCE) return
    const wait = Math.min(Math.max(0, next - this.clock.now()), MAX_WAIT_MS)
    this.handle = this.clock.setTimeout(() => {
      this.handle = null
      this.evaluate()
    }, wait)
  }

  private evaluate(): void {
    const now = this.clock.now()
    const due = new Map<string, Held[]>()
    for (const timer of this.timers.values()) {
      if (this.waking.has(timer.sessionId) || (timer.retryAt ?? timer.at) > now) continue
      const held = due.get(timer.sessionId)
      if (held) held.push(timer)
      else due.set(timer.sessionId, [timer])
    }
    for (const [sessionId, timers] of due) {
      if (this.waking.size >= WAKING_AT_ONCE) break
      this.waking.add(sessionId)
      void this.fire(
        sessionId,
        timers.sort((a, b) => a.at - b.at),
      )
        .catch((error: unknown) => {
          this.deps.log('error', `Agent timers of ${sessionId} failed: ${String(error)}`)
        })
        .finally(() => {
          this.waking.delete(sessionId)
          if (this.started) this.evaluate()
        })
    }
    this.arm()
  }

  /** Wakes the session once for every timer of it that is due. */
  private async fire(sessionId: string, timers: readonly Held[]): Promise<void> {
    if (!this.deps.open(sessionId)) return this.sessionsEnded([sessionId])
    const now = this.clock.now()
    const late = timers.filter((timer) => now - timer.at > LIMITS.maxLateMs)
    const due = timers.filter((timer) => !late.includes(timer))
    if (late.length > 0) await this.drop(sessionId, late, 'late')
    if (due.length === 0) return
    if (!this.deps.allowed(sessionId)) return this.drop(sessionId, due, 'off')
    const woken = (this.wakes.get(sessionId) ?? 0) + 1
    const still = this.list(sessionId).length - due.length
    const left = Math.max(0, LIMITS.wakesInRow - woken - still)
    const wanted = (): boolean => due.some((timer) => !timer.gone)
    try {
      const sent = await this.deps.wake(sessionId, wakeText(due, now, left), wanted)
      if (sent === 'dropped') return
    } catch (error) {
      const kept = due.filter((timer) => !timer.gone)
      const failures = Math.max(0, ...kept.map((timer) => timer.failures ?? 0))
      const retry = RETRY_MS[failures]
      this.deps.log(
        'warn',
        `Could not wake ${sessionId} by its agent's timer: ${(error as Error).message}`,
      )
      if (retry === undefined) return this.drop(sessionId, kept, 'failed')
      for (const timer of kept) {
        timer.failures = failures + 1
        timer.retryAt = this.clock.now() + retry
      }
      return
    }
    // Handed over: the queue holds it from here, so nothing may mark it gone any more.
    for (const timer of due) this.timers.delete(timer.id)
    if (this.deps.open(sessionId)) {
      this.wakes.set(sessionId, (this.wakes.get(sessionId) ?? 0) + 1)
    }
    this.settle(sessionId)
  }

  private async drop(
    sessionId: string,
    timers: readonly Held[],
    reason: TimerDropReason,
  ): Promise<void> {
    const kept = timers.filter((timer) => !timer.gone)
    if (kept.length === 0) return
    this.take(kept)
    this.settle(sessionId)
    await this.deps.dropped(sessionId, kept.map(view), reason).catch((error: unknown) => {
      this.deps.log(
        'warn',
        `Could not tell ${sessionId} of its dropped timers: ${(error as Error).message}`,
      )
    })
  }
}
