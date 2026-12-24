// The deadline a step's report runs under, and the error it ends with when the deadline passes or
// the call is cancelled.

/** 工作流步骤上报的默认服务端执行期限（毫秒），远低于客户端 3 分钟超时。 */
export const DEFAULT_REPORT_TIMEOUT_MS = 30_000

/** `report_step` 执行生命周期中的关键阶段，用于诊断日志与超时归因。 */
export type ReportStage =
  'preflight' | 'verify_document' | 'verify_deliverables' | 'lock_wait' | 'commit'

export type ReportAbortCode = 'timeout' | 'cancelled'

/** 工作流步骤上报因服务端期限到期或外部取消信号中止时抛出的错误。 */
export class ReportAbortError extends Error {
  constructor(
    readonly code: ReportAbortCode,
    readonly stage: ReportStage,
    message: string,
  ) {
    super(message)
    this.name = 'ReportAbortError'
  }
}

export interface ReportOptions {
  /** 外部取消信号（来自 MCP 请求取消、会话关闭或客户端断连）。 */
  signal?: AbortSignal
  /** 服务端执行期限（毫秒），默认 `DEFAULT_REPORT_TIMEOUT_MS`。 */
  timeoutMs?: number
}

export interface ReportMetrics {
  docVerifyMs: number
  filesVerifyMs: number
  gitVerifyMs: number
  lockWaitMs: number
  commitMs: number
  attempts: number
}

export interface ReportDeadline {
  readonly timeoutMs: number
  readonly signal: AbortSignal
  readonly aborted: boolean
  readonly code: ReportAbortCode | null
  abortByClose(): void
  throwIfAborted(stage: ReportStage): void
  race<T>(promise: Promise<T>, stage: ReportStage | (() => ReportStage)): Promise<T>
  dispose(): void
}

function reportAbortMessage(code: ReportAbortCode, stage: ReportStage, timeoutMs: number): string {
  if (code === 'cancelled') {
    if (stage === 'commit') {
      return 'report_step was cancelled while committing the step report. Check the step status before retrying.'
    }
    return `report_step was cancelled during ${stage}; the report was not committed.`
  }
  switch (stage) {
    case 'lock_wait':
      return `report_step timed out after ${timeoutMs}ms while waiting for the workflow engine lock. The report was not committed; please retry report_step.`
    case 'verify_document':
      return `report_step timed out after ${timeoutMs}ms while verifying the document artifact. The report was not committed; please retry report_step.`
    case 'verify_deliverables':
      return `report_step timed out after ${timeoutMs}ms while checking deliverable files. The report was not committed; please retry report_step.`
    case 'commit':
      return `report_step timed out after ${timeoutMs}ms while committing the step report. Please retry or check the step status.`
    default:
      return `report_step timed out after ${timeoutMs}ms before validation started. The report was not committed; please retry report_step.`
  }
}

/** 创建带服务端超时与外部取消信号联动的可释放 deadline 上下文。 */
export function createReportDeadline(options?: ReportOptions): ReportDeadline {
  const timeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_REPORT_TIMEOUT_MS
  const controller = new AbortController()
  let abortCode: ReportAbortCode | null = null
  const trigger = (code: ReportAbortCode, reason: Error) => {
    if (abortCode !== null) return
    abortCode = code
    if (!controller.signal.aborted) controller.abort(reason)
  }
  const external = options?.signal
  const onExternalAbort = () => trigger('cancelled', new Error('Report cancelled'))
  if (external) {
    if (external.aborted) onExternalAbort()
    else external.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer =
    abortCode === null
      ? setTimeout(() => trigger('timeout', new Error('Report timed out')), timeoutMs)
      : null
  timer?.unref?.()

  const buildError = (stage: ReportStage): ReportAbortError => {
    const code = abortCode ?? 'cancelled'
    return new ReportAbortError(code, stage, reportAbortMessage(code, stage, timeoutMs))
  }

  return {
    timeoutMs,
    signal: controller.signal,
    get aborted(): boolean {
      return controller.signal.aborted
    },
    get code(): ReportAbortCode | null {
      return abortCode
    },
    abortByClose(): void {
      trigger('cancelled', new Error('Workflow engine closed'))
    },
    throwIfAborted(stage: ReportStage): void {
      if (controller.signal.aborted) throw buildError(stage)
    },
    async race<T>(promise: Promise<T>, stage: ReportStage | (() => ReportStage)): Promise<T> {
      const resolveStage = () => (typeof stage === 'function' ? stage() : stage)
      if (controller.signal.aborted) {
        // 避免丢弃的慢 Promise 后续 reject 触发未处理异常。
        promise.catch(() => {})
        throw buildError(resolveStage())
      }
      promise.catch(() => {})
      return await new Promise<T>((resolve, reject) => {
        let settled = false
        const onAbort = () => {
          if (settled) return
          settled = true
          reject(buildError(resolveStage()))
        }
        controller.signal.addEventListener('abort', onAbort, { once: true })
        promise.then(
          (value) => {
            if (settled) return
            settled = true
            controller.signal.removeEventListener('abort', onAbort)
            resolve(value)
          },
          (error: unknown) => {
            if (settled) return
            settled = true
            controller.signal.removeEventListener('abort', onAbort)
            reject(error)
          },
        )
      })
    },
    dispose(): void {
      if (timer !== null) clearTimeout(timer)
      if (external) external.removeEventListener('abort', onExternalAbort)
    },
  }
}
