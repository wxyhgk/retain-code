import { describe, expect, it } from 'vitest'
import { AGENT_TIMER_LIMITS } from '@shared/agent-timers'
import type { Caller } from '../artifacts/tools'
import { AgentTimers, emptyAgentTimersFile, localMinute } from './manager'
import { CANCEL_TIMER, SET_TIMER, TimerTools } from './tools'

const MINUTE = 60_000
const NOW = new Date(2026, 2, 10, 9, 0).getTime()

function setup(mayWake = true) {
  const timers = new AgentTimers({
    file: {
      load: () => Promise.resolve(emptyAgentTimersFile()),
      save: () => {},
      flush: () => Promise.resolve(),
    },
    clock: { now: () => NOW, setTimeout: () => 0, clearTimeout: () => {} },
    open: () => true,
    allowed: () => true,
    wake: () => Promise.resolve(),
    dropped: () => Promise.resolve(),
    changed: () => {},
    log: () => {},
  })
  const tools = new TimerTools({ timers, mayWake: () => mayWake, now: () => NOW })
  const call = (name: string, input: unknown, sessionId = 'a', extra: Partial<Caller> = {}) => {
    const result = tools.call({ sessionId, ...extra } as Caller, name, input)
    const [first] = result.content
    return { failed: result.isError === true, text: first?.type === 'text' ? first.text : '' }
  }
  return { timers, call }
}

describe('set_timer', () => {
  it('sets a timer after a delay or at a local time, for the caller alone', () => {
    const { timers, call } = setup()
    expect(call(SET_TIMER, { in_minutes: 20, note: ' Check the build ' }).failed).toBe(false)
    expect(call(SET_TIMER, { at: '2026-03-10T10:30', note: 'x' }).failed).toBe(false)
    expect(timers.list('a').map((timer) => [timer.at, timer.note])).toEqual([
      [NOW + 20 * MINUTE, 'Check the build'],
      [NOW + 90 * MINUTE, 'x'],
    ])
    expect(timers.list('b')).toEqual([])
  })

  it.each([
    ['no arguments', undefined],
    ['a list', []],
    ['no time', { note: 'x' }],
    ['both times', { note: 'x', in_minutes: 5, at: '2026-03-10T10:30' }],
    ['an unknown argument', { note: 'x', in_minutes: 5, session: 'b' }],
    ['no note', { in_minutes: 5 }],
    ['an empty note', { in_minutes: 5, note: ' \u0000 ' }],
    ['a long note', { in_minutes: 5, note: 'x'.repeat(AGENT_TIMER_LIMITS.noteChars + 1) }],
    ['a delay too short', { in_minutes: 0.5, note: 'x' }],
    ['a delay too long', { in_minutes: 7 * 24 * 60 + 1, note: 'x' }],
    ['a delay that is no number', { in_minutes: '5', note: 'x' }],
    ['NaN', { in_minutes: Number.NaN, note: 'x' }],
    ['a time that does not exist', { at: '2026-02-30T10:00', note: 'x' }],
    ['a time in another form', { at: 'tomorrow', note: 'x' }],
    ['a time that passed', { at: localMinute(NOW - MINUTE), note: 'x' }],
    ['a time too far ahead', { at: '2026-03-18T09:00', note: 'x' }],
  ])('refuses %s', (_what, input) => {
    const { timers, call } = setup()
    expect(call(SET_TIMER, input).failed).toBe(true)
    expect(timers.list('a')).toEqual([])
  })

  it('refuses a subagent, and a session with a clock of its own', () => {
    const input = { in_minutes: 5, note: 'x' }
    expect(setup().call(SET_TIMER, input, 'a', { subagent: true }).failed).toBe(true)
    expect(setup(false).call(SET_TIMER, input).failed).toBe(true)
  })
})

describe('cancel_timer', () => {
  it("cancels the caller's own timer and no other session's", () => {
    const { timers, call } = setup()
    call(SET_TIMER, { in_minutes: 5, note: 'x' })
    const { id } = timers.list('a')[0]!
    expect(call(CANCEL_TIMER, { id }, 'b').failed).toBe(true)
    expect(call(CANCEL_TIMER, {}).failed).toBe(true)
    expect(call(CANCEL_TIMER, { id: 'tm-ffffffff' }).text).toContain(id)
    expect(call(CANCEL_TIMER, { id }).failed).toBe(false)
    expect(timers.list('a')).toEqual([])
  })
})
