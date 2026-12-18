import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_TIMER_LIMITS, type AgentTimer } from '@shared/agent-timers'
import type { RoutineClock } from '../routines/scheduler'
import {
  AgentTimers,
  agentTimersFile,
  parseAgentTimersFile,
  type AgentTimersDeps,
  type TimerDropReason,
} from './manager'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const START = new Date(2026, 2, 10, 9, 0).getTime()

/** A clock the test moves; pending waits run as it passes them. */
class ManualClock implements RoutineClock {
  time = START
  private waits = new Map<number, { at: number; run: () => void }>()
  private next = 1

  now(): number {
    return this.time
  }
  setTimeout(run: () => void, ms: number): unknown {
    this.waits.set(this.next, { at: this.time + ms, run })
    return this.next++
  }
  clearTimeout(handle: unknown): void {
    this.waits.delete(handle as number)
  }
  async pass(ms: number): Promise<void> {
    const end = this.time + ms
    for (;;) {
      await settle()
      const due = [...this.waits].filter(([, wait]) => wait.at <= end)
      const first = due.sort((a, b) => a[1].at - b[1].at)[0]
      if (!first) break
      this.waits.delete(first[0])
      this.time = Math.max(this.time, first[1].at)
      first[1].run()
    }
    this.time = end
    await settle()
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function setup(over: Partial<AgentTimersDeps> = {}, dir?: string, clock = new ManualClock()) {
  const userData = dir ?? (await mkdtemp(path.join(tmpdir(), 'kettu-agent-timers-')))
  if (!dir) dirs.push(userData)
  const woken: { sessionId: string; text: string; due: () => boolean }[] = []
  const dropped: { sessionId: string; timers: readonly AgentTimer[]; reason: TimerDropReason }[] =
    []
  const ended = new Set<string>()
  const timers = new AgentTimers({
    file: agentTimersFile(userData, () => {}),
    clock,
    open: (sessionId) => !ended.has(sessionId),
    allowed: () => true,
    wake: (sessionId, text, due) => {
      woken.push({ sessionId, text, due })
      return Promise.resolve('sent')
    },
    dropped: (sessionId, gone, reason) => {
      dropped.push({ sessionId, timers: gone, reason })
      return Promise.resolve()
    },
    changed: () => {},
    log: () => {},
    ...over,
  })
  await timers.load()
  timers.start()
  return { timers, clock, woken, dropped, ended, userData }
}

describe('AgentTimers', () => {
  it('wakes the session that set the timer, once, as the agent rather than the user', async () => {
    const { timers, clock, woken } = await setup()
    timers.set('a', START + 20 * MINUTE, 'Check the build again')
    timers.set('b', START + 60 * MINUTE, 'Other')
    await clock.pass(19 * MINUTE)
    expect(woken).toEqual([])
    await clock.pass(2 * MINUTE)
    expect(woken.map((wake) => wake.sessionId)).toEqual(['a'])
    expect(woken[0]!.text).toContain('a timer you set yourself')
    expect(woken[0]!.text).toContain('The user did not write it')
    expect(woken[0]!.text).toContain('Check the build again')
    expect(timers.list('a')).toEqual([])
    await clock.pass(10 * MINUTE)
    expect(woken).toHaveLength(1)
  })

  it('fires once after a restart for a time that passed, and drops one over a day late', async () => {
    const first = await setup()
    first.timers.set('a', START + 10 * MINUTE, 'Missed')
    first.timers.set('b', START + 2 * DAY, 'Less than a day late')
    first.timers.stop()
    await first.timers.flush()
    const clock = new ManualClock()
    clock.time = START + 2 * DAY + 60 * MINUTE
    const second = await setup({}, first.userData, clock)
    await clock.pass(MINUTE)
    expect(second.woken.map((wake) => wake.sessionId)).toEqual(['b'])
    expect(second.dropped.map((drop) => [drop.sessionId, drop.reason])).toEqual([['a', 'late']])
    second.timers.stop()
    await second.timers.flush()
    const file = path.join(first.userData, 'state', 'agent-timers.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ timers: [], wakes: { b: 1 } })
  })

  it('holds a session to its count, delay and horizon', async () => {
    const { timers } = await setup()
    expect(() => timers.set('a', START + MINUTE - 1, 'x')).toThrow(/at least 1 minute/)
    expect(() => timers.set('a', START + AGENT_TIMER_LIMITS.maxAheadMs + 1, 'x')).toThrow(
      /at most 7 days/,
    )
    for (let i = 0; i < AGENT_TIMER_LIMITS.perSession; i++) timers.set('a', START + DAY, 'x')
    expect(() => timers.set('a', START + DAY, 'x')).toThrow(/already has 5 timers/)
    expect(timers.set('b', START + DAY, 'x').sessionId).toBe('b')
  })

  it('stops an agent that keeps waking itself until the user writes, over a restart too', async () => {
    const { timers, clock, woken, userData } = await setup()
    for (let i = 0; i < AGENT_TIMER_LIMITS.wakesInRow; i++) {
      timers.set('a', clock.now() + MINUTE, 'again')
      await clock.pass(2 * MINUTE)
    }
    expect(woken).toHaveLength(AGENT_TIMER_LIMITS.wakesInRow)
    expect(woken.at(-1)!.text).toContain('cannot set another timer')
    expect(() => timers.set('a', clock.now() + MINUTE, 'again')).toThrow(/10 times in a row/)
    timers.stop()
    await timers.flush()
    const later = await setup({}, userData, clock)
    expect(() => later.timers.set('a', clock.now() + MINUTE, 'again')).toThrow(/10 times in a row/)
    later.timers.userWrote('a')
    expect(later.timers.set('a', clock.now() + MINUTE, 'again').note).toBe('again')
  })

  it('drops the timers of an ended session, also one that ended while Kettu was closed', async () => {
    const { timers, clock, woken, ended, userData } = await setup()
    timers.set('a', START + MINUTE, 'x')
    timers.set('b', START + 5 * MINUTE, 'x')
    ended.add('a')
    timers.sessionsEnded(['a'])
    await clock.pass(2 * MINUTE)
    expect(woken).toEqual([])
    timers.stop()
    await timers.flush()
    const later = await setup({ open: () => false }, userData, clock)
    expect(later.timers.list('b')).toEqual([])
  })

  it('lets a wake-up be cancelled while it is being sent', async () => {
    let release = (): void => {}
    const asked: (() => boolean)[] = []
    const { timers, clock } = await setup({
      wake: (_sessionId, _text, due) => {
        asked.push(due)
        return new Promise((resolve) => {
          release = () => resolve(due() ? 'sent' : 'dropped')
        })
      },
    })
    const timer = timers.set('a', START + MINUTE, 'x')
    await clock.pass(MINUTE)
    expect(asked[0]!()).toBe(true)
    expect(timers.cancel('b', timer.id)).toBe(false)
    expect(timers.cancel('a', timer.id)).toBe(true)
    expect(asked[0]!()).toBe(false)
    release()
    await clock.pass(10 * MINUTE)
    expect(asked).toHaveLength(1)
  })

  it('tries a failed wake-up again, then drops it with a note', async () => {
    let tries = 0
    const { timers, clock, dropped } = await setup({
      wake: () => {
        tries++
        return Promise.reject(new Error('busy'))
      },
    })
    timers.set('a', START + MINUTE, 'x')
    await clock.pass(30 * MINUTE)
    expect(tries).toBe(3)
    expect(dropped.map((drop) => drop.reason)).toEqual(['failed'])
    expect(timers.list('a')).toEqual([])
  })

  it('does not wake a session whose timer tool was turned off since', async () => {
    const { timers, clock, woken, dropped } = await setup({ allowed: () => false })
    timers.set('a', START + MINUTE, 'x')
    await clock.pass(2 * MINUTE)
    expect(woken).toEqual([])
    expect(dropped.map((drop) => drop.reason)).toEqual(['off'])
  })
})

describe('parseAgentTimersFile', () => {
  const good = {
    id: 'tm-0123abcd',
    sessionId: 'a',
    note: 'x',
    createdAt: START,
    at: START + MINUTE,
  }

  it('keeps sound timers and leaves out damaged ones and those past the limits', () => {
    const parsed = parseAgentTimersFile({
      version: 1,
      timers: [
        good,
        good,
        null,
        { ...good, id: '../x' },
        { ...good, id: 'tm-00000001', note: ' ' },
        { ...good, id: 'tm-00000002', note: 'x'.repeat(AGENT_TIMER_LIMITS.noteChars + 1) },
        { ...good, id: 'tm-00000003', at: START + AGENT_TIMER_LIMITS.maxAheadMs + 1 },
        { ...good, id: 'tm-00000004', at: '9' },
        ...Array.from({ length: 9 }, (_, i) => ({ ...good, id: `tm-1000000${i}` })),
      ],
      wakes: { a: 3, b: -1, c: 'x' },
    })
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(parsed.timers).toHaveLength(AGENT_TIMER_LIMITS.perSession)
    expect(parsed.timers[0]).toEqual(good)
    expect(parsed.wakes).toEqual({ a: 3 })
  })

  it('refuses a file without timers', () => {
    expect(parseAgentTimersFile({ version: 1 })).toBe('timers is not an array')
  })
})
