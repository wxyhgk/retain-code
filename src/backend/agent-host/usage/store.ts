// The host's side of the usage database: a promise API over the usage worker.

import type { Worker } from 'node:worker_threads'
import type { AgentId, TurnUsage } from '@shared/thread'
import type { ClockRequest, ScanProgress, TokenParts } from '@shared/usage'
import { isDiskFullText } from '../system/disk-full'
import { t } from '../i18n'
import { notifyStorageWrite, type LogFn } from '../storage'
import type {
  BucketPage,
  BucketQuery,
  DbSummary,
  DbSummaryFilter,
  SourceMap,
  SourceStats,
  UsageDbStatus,
} from './db'
import type { UsageRow } from './model'
import type { ScanRequest, UsageReply, UsageRequest } from './protocol'
import type { ScanOutcome } from './service'

/** What the store needs of a worker, so tests can run the service in their own thread. */
export interface UsageWorker {
  postMessage(request: UsageRequest): void
  onMessage(listener: (reply: UsageReply) => void): void
  /** Called once when the worker stops, with the error that stopped it, if any. */
  onExit(listener: (error: Error | null) => void): void
  terminate(): Promise<unknown>
}

export type UsageWorkerFactory = (file: string) => UsageWorker

export function nodeUsageWorker(worker: Worker): UsageWorker {
  return {
    postMessage: (request) => worker.postMessage(request),
    onMessage: (listener) => worker.on('message', listener),
    onExit: (listener) => {
      let failure: Error | null = null
      worker.on('error', (error) => {
        failure = error
      })
      worker.on('exit', (code) =>
        listener(
          failure ??
            (code === 0 ? null : new Error(t('git.failure.exitCode', { code: String(code) }))),
        ),
      )
    },
    terminate: () => worker.terminate(),
  }
}

export interface UsageStoreOptions {
  file: string
  createWorker: UsageWorkerFactory
  log: LogFn
  onChanged(): void
  onProgress(progress: ScanProgress | null): void
  /** How the database opened after the worker restarted, or `unavailable` once it stays stopped. */
  onStatus(status: UsageDbStatus): void
  /** How long closing waits for the worker to fold the WAL before stopping it. */
  closeTimeoutMs?: number
  /** How long the worker stays without work before it is stopped until the next request. */
  restAfterMs?: number
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }

const REST_AFTER_MS = 60_000

/** How many times a worker that stopped on its own is started again. */
const RESTARTS = 2
const usable = (status: UsageDbStatus): boolean => status === 'ok' || status === 'created'
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never

export class UsageStore {
  /** How the database opened; `unavailable` when the worker never got that far. */
  readonly ready: Promise<UsageDbStatus>
  private settleReady: (status: UsageDbStatus) => void = () => {}
  /** Null while it rests: a thread of its own takes about 9 MB, for a scan every ten minutes. */
  private worker: UsageWorker | null
  private restTimer: ReturnType<typeof setTimeout> | null = null
  /** Whether the worker would forget what spares later scans work, so it does not rest. */
  private remembers = false
  /** The worker on its way out to rest, which the next request waits for. */
  private resting: Promise<void> | null = null
  /** How the last worker found the database, since one back from its rest is no news. */
  private usable: boolean | null = null
  private restarts = 0
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private stopped: string | null = null
  private closing: Promise<void> | null = null

  constructor(private readonly options: UsageStoreOptions) {
    this.ready = new Promise((resolve) => {
      this.settleReady = resolve
    })
    this.worker = this.startWorker()
  }

  private startWorker(): UsageWorker {
    const { options } = this
    const worker = options.createWorker(options.file)
    worker.onMessage((reply) => {
      this.restLater()
      switch (reply.type) {
        case 'ready':
          if (this.restarts > 0 || (this.usable !== null && usable(reply.status) !== this.usable)) {
            options.onStatus(reply.status)
          }
          this.usable = usable(reply.status)
          this.settleReady(reply.status)
          break
        case 'log':
          options.log(reply.level, `Usage: ${reply.message}`)
          if (reply.level === 'error' && isDiskFullText(reply.message)) {
            notifyStorageWrite(options.file, false, new Error(reply.message))
          }
          break
        case 'progress':
          options.onProgress(reply.progress)
          break
        case 'changed':
          notifyStorageWrite(options.file, true)
          options.onChanged()
          break
        case 'remembers':
          this.remembers = reply.value
          break
        case 'result':
          this.settle(reply.id)?.resolve(reply.value)
          break
        case 'error': {
          const error = new Error(reply.message)
          if (isDiskFullText(reply.message)) notifyStorageWrite(options.file, false, error)
          this.settle(reply.id)?.reject(error)
          break
        }
      }
    })
    worker.onExit((error) => {
      if (this.closing) {
        this.settleReady('unavailable')
        return
      }
      if (worker !== this.worker) return
      const reason = error
        ? t('usage.workerStoppedWith', { error: error.message })
        : t('usage.workerStopped')
      // What it was doing is lost; the next scan reads from the cursors it committed.
      this.failPending(reason)
      options.onProgress(null)
      if (this.restarts < RESTARTS) {
        this.restarts++
        options.log('warn', `${reason}; starting it again`)
        this.worker = this.startWorker()
        return
      }
      options.log('error', reason)
      this.stop(reason)
      this.settleReady('unavailable')
      options.onStatus('unavailable')
    })
    return worker
  }

  /** Counts the rest from now; an answer still due counts it again. */
  private restLater(): void {
    if (this.restTimer) clearTimeout(this.restTimer)
    this.restTimer = setTimeout(() => this.rest(), this.options.restAfterMs ?? REST_AFTER_MS)
    this.restTimer.unref?.()
  }

  private rest(): void {
    const { worker } = this
    if (!worker || this.resting || this.closing || this.stopped) return
    if (this.pending.size > 0 || this.remembers) return
    const ended = this.endWorker(worker).finally(() => {
      this.resting = null
    })
    this.resting = ended
  }

  private settle(id: number): Pending | undefined {
    const pending = this.pending.get(id)
    this.pending.delete(id)
    return pending
  }

  private stop(reason: string): void {
    this.stopped = reason
    this.failPending(reason)
  }

  private failPending(reason: string): void {
    for (const pending of this.pending.values()) pending.reject(new Error(reason))
    this.pending.clear()
  }

  private request<T>(request: WithoutId<UsageRequest>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error(this.stopped))
    const id = this.nextId++
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
    })
    // A write made before closing still gets a worker, and what comes later fails with the store.
    const late = this.closing !== null
    const send = (): void => {
      if (!this.pending.has(id) || (late && !this.worker)) return
      this.worker ??= this.startWorker()
      this.worker.postMessage({ ...request, id } as UsageRequest)
    }
    if (this.resting) void this.resting.then(send)
    else send()
    return promise
  }

  write(rows: UsageRow[]): Promise<number> {
    return this.request({ op: 'write', rows })
  }

  summary(
    dayStarts: number[],
    from: number,
    to: number,
    sources: SourceMap,
    clock?: ClockRequest,
    filter?: DbSummaryFilter,
  ): Promise<DbSummary> {
    return this.request({ op: 'summary', dayStarts, from, to, sources, clock, filter })
  }

  projects(): Promise<string[]> {
    return this.request({ op: 'projects' })
  }

  buckets(query: BucketQuery): Promise<BucketPage> {
    return this.request({ op: 'buckets', query })
  }

  totals(
    from: number,
    to: number,
    sources: SourceMap,
  ): Promise<(TokenParts & { agentId: AgentId })[]> {
    return this.request({ op: 'totals', from, to, sources })
  }

  sessionTurnUsage(
    sessionId: string,
    turnEntryIds?: readonly string[],
  ): Promise<Record<string, TurnUsage>> {
    if (turnEntryIds !== undefined && turnEntryIds.length === 0) return Promise.resolve({})
    return this.request({
      op: 'sessionTurnUsage',
      sessionId,
      ...(turnEntryIds !== undefined ? { turnEntryIds: [...turnEntryIds] } : {}),
    })
  }

  subagentTurnUsage(agentId: AgentId, acpSessionId: string): Promise<TurnUsage | null> {
    if (!agentId || !acpSessionId.trim()) return Promise.resolve(null)
    return this.request({
      op: 'subagentTurnUsage',
      agentId,
      acpSessionId,
    })
  }

  stats(): Promise<SourceStats[]> {
    return this.request({ op: 'stats' })
  }

  /** Reads what is new in the agents' logs; waits for a scan already running. */
  scan(request: ScanRequest): Promise<ScanOutcome> {
    return this.request({ op: 'scan', ...request })
  }

  /** Stops the scan in progress, which then resolves as cancelled. */
  cancel(): Promise<void> {
    return this.request({ op: 'cancel' })
  }

  removeLogs(agentId: AgentId, includeAdded?: boolean): Promise<void> {
    return this.request({
      op: 'removeLogs',
      agentId,
      ...(includeAdded !== undefined ? { includeAdded } : {}),
    })
  }

  clearRecord(): Promise<void> {
    return this.request({ op: 'clearRecord' })
  }

  /** Stops any scan, folds the WAL into the file and stops the worker. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      if (this.restTimer) clearTimeout(this.restTimer)
      if (this.resting) await this.resting
      const { worker } = this
      if (worker) await this.endWorker(worker)
      this.stop('The usage store is closed')
    })()
    return this.closing
  }

  /** Has the worker fold the WAL into the file, unless the store stopped, and stops it. */
  private async endWorker(worker: UsageWorker): Promise<void> {
    if (!this.stopped) {
      const id = this.nextId++
      const closed = new Promise<unknown>((resolve, reject) => {
        this.pending.set(id, { resolve, reject })
      }).catch((error: unknown) => {
        this.options.log('warn', `Closing the usage database failed: ${(error as Error).message}`)
      })
      worker.postMessage({ op: 'close', id })
      let timer: ReturnType<typeof setTimeout> | null = null
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), this.options.closeTimeoutMs ?? 2_000)
      })
      const outcome = await Promise.race([closed, timeout])
      if (timer) clearTimeout(timer)
      if (outcome === 'timeout') {
        this.pending.delete(id)
        this.options.log('warn', 'The usage database did not close in time; stopping its worker')
      }
    }
    if (this.worker === worker) this.worker = null
    await worker.terminate()
  }
}
