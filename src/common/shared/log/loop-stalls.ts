// Notes in a host's log when its event loop was held up: nothing of that process answers
// meanwhile, and what was running is otherwise gone by the time someone looks.

import { performance } from 'node:perf_hooks'
import { writeLog } from './process-log'

/** How often the loop is looked at while it has work: so only long stalls are sure to show. */
const TICK_MS = 200
/**
 * How often an idle loop is looked at, so that it can sleep: a request brings the short ticks back
 * at once, and a longer stall of anything else shows in how busy the loop was since.
 */
const IDLE_TICK_MS = 10_000
/** The loop is idle after this many short ticks in a row with next to nothing to do. */
const IDLE_AFTER_TICKS = 10
const IDLE_SHARE = 0.02
/** Many short turns of the loop may add up to a stall's length; one stall leaves a high mean. */
const STALL_MEAN_MS = 25
const STALL_MS = 250
/** A loop that keeps stalling writes one line per this long, with the rest counted in it. */
const LINE_EVERY_MS = 10_000
/** A request still open from longer before is waiting on something, not what held the loop up. */
const RECENT_MS = 10_000
const NAMES_MAX = 8
/** This long without using the processor, the computer slept rather than the loop stalled. */
const SLEPT_MS = 10_000
const SLEPT_CPU_SHARE = 0.05

/** Requests running now, by when they began; names alone, never what they were given. */
const running = new Map<symbol, { name: string; startedAt: number }>()
/** Names of requests that ended since the loop was last looked at. */
const ended = new Set<string>()
let watching = false
/** Brings the short ticks back; does nothing while they run. */
let wake = (): void => {}

/** Notes that a request runs, under its method's name; call the result once it ends. */
export function noteRequest(name: string): () => void {
  if (!watching) return () => {}
  wake()
  const key = Symbol()
  running.set(key, { name, startedAt: performance.now() })
  return () => {
    if (running.delete(key)) ended.add(name)
  }
}

/** Watches this process's loop from here on, without keeping the process alive. */
export function watchLoopStalls(): void {
  if (watching) return
  watching = true
  let last = performance.now()
  let cpu = process.cpuUsage()
  let wroteAt = -Infinity
  let held: { count: number; ms: number; cpuMs: number; requests: Set<string> } | null = null
  let load = performance.eventLoopUtilization()
  let turns = loopTurns()
  let quiet = 0
  let every = TICK_MS
  const tick = (): void => {
    const now = performance.now()
    const since = performance.eventLoopUtilization(load)
    load = performance.eventLoopUtilization()
    const turned = Math.max(1, loopTurns() - turns)
    turns += turned
    let late = now - last - every
    // The timer of an idle loop was rarely due during the stall, so the busy time tells instead.
    if (every === IDLE_TICK_MS && since.active / turned >= STALL_MEAN_MS) {
      late = Math.max(late, since.active)
    }
    if (late >= STALL_MS) {
      const used = process.cpuUsage(cpu)
      const cpuMs = (used.user + used.system) / 1000
      if (late < SLEPT_MS || cpuMs >= late * SLEPT_CPU_SHARE) {
        const requests = new Set([...(held?.requests ?? []), ...ended])
        for (const request of running.values()) {
          if (request.startedAt >= last - RECENT_MS) requests.add(request.name)
        }
        const worst = held !== null && held.ms > late ? held : { ms: late, cpuMs }
        held = { count: (held?.count ?? 0) + 1, ms: worst.ms, cpuMs: worst.cpuMs, requests }
      }
    }
    if (held !== null && now - wroteAt >= LINE_EVERY_MS) {
      const ms = Math.round(held.ms)
      writeLog('warn', 'loop', `The event loop was held up for ${ms} ms`, {
        ms,
        cpuMs: Math.round(held.cpuMs),
        requests: [...held.requests].slice(0, NAMES_MAX),
        // More than one since the last line: the longest is the one above.
        ...(held.count > 1 ? { stalls: held.count } : {}),
      })
      wroteAt = now
      held = null
    }
    last = now
    cpu = process.cpuUsage()
    ended.clear()
    // Where the idle time is not counted, as in some Electron processes, the ticks stay short.
    quiet = since.idle > 0 && since.utilization < IDLE_SHARE && running.size === 0 ? quiet + 1 : 0
    schedule(quiet >= IDLE_AFTER_TICKS && held === null ? IDLE_TICK_MS : TICK_MS)
  }
  const schedule = (ms: number): void => {
    every = ms
    timer = setTimeout(tick, ms).unref()
  }
  let timer: NodeJS.Timeout
  schedule(TICK_MS)
  wake = () => {
    if (every === TICK_MS) return
    clearTimeout(timer)
    quiet = -1
    tick()
  }
}

function loopTurns(): number {
  return performance.nodeTiming.uvMetricsInfo?.loopCount ?? 0
}
