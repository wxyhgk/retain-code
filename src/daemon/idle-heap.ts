// Gives the memory a burst of work took back to the system once a host goes quiet. V8 collects its
// old space when the process allocates, so one that stops allocating, as a host with nothing to do,
// keeps what starting up or the last long turn left behind until the next one.

import { PerformanceObserver } from 'node:perf_hooks'
import { getHeapStatistics, setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

/** How long a process is quiet before its garbage is collected. */
const QUIET_MS = 2_000
/** A process under this share of one processor since the last check is quiet. */
const QUIET_CPU_SHARE = 0.03
/** How much the heap grows past what the last collection left before another is worth its pause. */
const WORTH_BYTES = 12 * 1024 * 1024

type Collect = (options: { type: 'major'; flavor: 'last-resort' }) => void

function collect(): void {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as Collect
  // The compile cache is keyed by V8's flags, so one written later must find them as before.
  setFlagsFromString('--no-expose-gc')
  // This flavor also returns the emptied pages, which a plain one keeps for the next burst.
  gc({ type: 'major', flavor: 'last-resort' })
}

/** Collects this process's garbage whenever it goes quiet, without keeping the process alive. */
export function trimIdleHeap(): void {
  let cpu = process.cpuUsage()
  let at = performance.now()
  let kept = 0
  let timer: NodeJS.Timeout | null = null
  const check = (): void => {
    timer = null
    const { user, system } = process.cpuUsage(cpu)
    const share = (user + system) / 1000 / (performance.now() - at)
    if (share >= QUIET_CPU_SHARE) return watch()
    if (getHeapStatistics().total_heap_size < kept + WORTH_BYTES) return
    collect()
    kept = getHeapStatistics().total_heap_size
  }
  const watch = (): void => {
    if (timer) return
    cpu = process.cpuUsage()
    at = performance.now()
    timer = setTimeout(check, QUIET_MS).unref()
  }
  // A heap that grows is collected on the way, so one without collections needs no look: an idle
  // process has no timer of this.
  new PerformanceObserver(watch).observe({ entryTypes: ['gc'] })
  watch()
}
