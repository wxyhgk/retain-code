// The timer tools of Kettu's MCP service: an agent has itself woken in its own session later,
// instead of sleeping or polling through a turn. No card asks first: the session shows every
// timer while it waits, with a button that cancels it.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { AGENT_TIMER_LIMITS, type AgentTimer } from '@shared/agent-timers'
import { resolveOnceAt } from '@shared/schedule'
import type { Caller } from '../artifacts/tools'
import { localMinute, TimerRefusal, type AgentTimers } from './manager'

const LIMITS = AGENT_TIMER_LIMITS
const MAX_MINUTES = LIMITS.maxAheadMs / 60_000

export const SET_TIMER = 'set_timer'
export const CANCEL_TIMER = 'cancel_timer'

export const TIMER_TOOLS: Tool[] = [
  {
    name: SET_TIMER,
    title: 'Wake this session later',
    description:
      'Wakes you in this same session later with a note to yourself, such as to check a build ' +
      'again in 20 minutes. Set it, then end your turn instead of sleeping or polling. It ' +
      'outlives a restart of Kettu and waits while a turn runs; the user sees it and can cancel ' +
      'it. Give exactly one of in_minutes and at. For runs that start fresh on a schedule, the ' +
      'user wants a Routine instead.',
    inputSchema: {
      type: 'object',
      properties: {
        note: {
          type: 'string',
          minLength: 1,
          maxLength: LIMITS.noteChars,
          description: 'What to do once woken, with the names, paths or links it needs.',
        },
        in_minutes: { type: 'number', minimum: 1, maximum: MAX_MINUTES },
        at: {
          type: 'string',
          description: "This computer's local time, YYYY-MM-DDTHH:mm, at most 7 days ahead.",
        },
      },
      required: ['note'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: CANCEL_TIMER,
    title: 'Cancel a timer of this session',
    description: 'Cancels a timer you set with set_timer in this session, by its id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

export const TIMER_TOOL_NAMES = TIMER_TOOLS.map((tool) => tool.name)
const NAMES: ReadonlySet<string> = new Set(TIMER_TOOL_NAMES)

export function isTimerToolName(name: string): boolean {
  return NAMES.has(name)
}

export interface TimerToolsDeps {
  timers: Pick<AgentTimers, 'set' | 'cancel' | 'list'>
  /**
   * Whether the session may wake itself: one the user keeps. A Routine's run, a workflow's step
   * and a Bot's session have their own clock, which ends or restarts them.
   */
  mayWake(sessionId: string): boolean
  now?(): number
}

function args(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  const value = input ?? {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TimerRefusal('The arguments must be an object.')
  }
  const unknown = Object.keys(value).find((key) => !allowed.includes(key))
  if (unknown !== undefined) throw new TimerRefusal(`Unknown argument "${unknown}".`)
  return value as Record<string, unknown>
}

function noteOf(value: unknown): string {
  if (typeof value !== 'string') throw new TimerRefusal('note must be text.')
  const note = value
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{Cc}\n\t]/gu, '')
    .trim()
  if (note === '') throw new TimerRefusal('note must say what to do once woken.')
  if (note.length > LIMITS.noteChars) {
    throw new TimerRefusal(`note can have at most ${LIMITS.noteChars} characters.`)
  }
  return note
}

function timeOf(input: Record<string, unknown>, now: number): number {
  const minutes = input.in_minutes ?? undefined
  const at = input.at ?? undefined
  if ((minutes === undefined) === (at === undefined)) {
    throw new TimerRefusal('Give exactly one of in_minutes and at.')
  }
  if (minutes !== undefined) {
    if (typeof minutes !== 'number' || !(minutes >= 1 && minutes <= MAX_MINUTES)) {
      throw new TimerRefusal(`in_minutes must be a number from 1 to ${MAX_MINUTES}.`)
    }
    return now + minutes * 60_000
  }
  const time = typeof at === 'string' ? resolveOnceAt({ kind: 'once', at }) : null
  if (time === null) {
    throw new TimerRefusal(
      `at must be a time such as ${localMinute(now + 60 * 60_000)}, on this computer's clock.`,
    )
  }
  return time
}

const line = (timer: AgentTimer): string =>
  `- ${timer.id}, ${localMinute(timer.at)}: ${timer.note.split('\n')[0]}`

export class TimerTools {
  constructor(private readonly deps: TimerToolsDeps) {}

  call(caller: Caller, name: string, input: unknown): CallToolResult {
    try {
      if (caller.subagent || !this.deps.mayWake(caller.sessionId)) {
        throw new TimerRefusal(
          caller.subagent
            ? 'A subagent cannot set timers. Say in your result what to check later and when.'
            : 'Timers work only in sessions the user keeps, not in a Routine run, a workflow ' +
                "step or a Bot's session.",
        )
      }
      return name === SET_TIMER
        ? this.set(caller.sessionId, input)
        : this.cancel(caller.sessionId, input)
    } catch (error) {
      if (!(error instanceof TimerRefusal)) throw error
      return {
        content: [{ type: 'text', text: error.message }],
        structuredContent: { ok: false, error: error.message },
        isError: true,
      }
    }
  }

  private set(sessionId: string, input: unknown): CallToolResult {
    const given = args(input, ['note', 'in_minutes', 'at'])
    const note = noteOf(given.note)
    const timer = this.deps.timers.set(
      sessionId,
      timeOf(given, (this.deps.now ?? Date.now)()),
      note,
    )
    return this.reply(
      sessionId,
      `Timer ${timer.id} wakes this session at ${localMinute(timer.at)}. End your turn when you ` +
        'have nothing else to do; do not wait for it.',
    )
  }

  private cancel(sessionId: string, input: unknown): CallToolResult {
    const { id } = args(input, ['id'])
    if (typeof id !== 'string' || id === '') throw new TimerRefusal("id must be a timer's id.")
    if (!this.deps.timers.cancel(sessionId, id)) {
      const waiting = this.deps.timers.list(sessionId)
      throw new TimerRefusal(
        `This session has no timer ${id.slice(0, 40)}. ` +
          (waiting.length > 0
            ? `It has:\n${waiting.map(line).join('\n')}`
            : 'It has none waiting; it may have gone off or been cancelled by the user.'),
      )
    }
    return this.reply(sessionId, `Timer ${id} is cancelled.`)
  }

  private reply(sessionId: string, text: string): CallToolResult {
    const waiting = this.deps.timers.list(sessionId)
    const rest = waiting.length > 0 ? `\n\nWaiting:\n${waiting.map(line).join('\n')}` : ''
    return {
      content: [{ type: 'text', text: `${text}${rest}` }],
      structuredContent: {
        ok: true,
        timers: waiting.map((timer) => ({
          id: timer.id,
          at: localMinute(timer.at),
          note: timer.note,
        })),
      },
    }
  }
}
