// Waiting for background work: while agy or OMP waits on its commands or sub-agents before it
// carries on.

import type { AgyBackgroundWait } from '../agy-background-wait'
import type { OmpBackgroundWait } from '../omp-background-wait'

export class AcpWaits {
  /** Detects when agy finished replying and is idle waiting on background work. */
  agyWait: AgyBackgroundWait | null = null
  /** Detects when OMP finished replying and is held open waiting on async background jobs. */
  ompWait: OmpBackgroundWait | null = null
}
