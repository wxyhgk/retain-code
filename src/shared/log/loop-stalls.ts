// Notes in a host's log when its event loop was held up: nothing of that process answers
// meanwhile, and what was running is otherwise gone by the time someone looks.

import { performance } from 'node:perf_hooks'
import { writeLog } from './process-log'

/** How often the loop is looked at: rarely enough to cost nothing, so only long stalls are sure to show. */
const TICK_MS = 200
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

/** Notes that a request runs, under its method's name; call the result once it ends. */
export function noteRequest(name: string): () => void {
  if (!watching) return () => {}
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
  setInterval(() => {
    const now = performance.now()
    const late = now - last - TICK_MS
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
  }, TICK_MS).unref()
}
