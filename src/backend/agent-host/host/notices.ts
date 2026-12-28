// The notices of a used-up plan window or a failed turn that main shows and pushes to devices and
// plugin channels.

import type { AgentStatus } from '@shared/agent-host'
import type { HostToMain } from '@shared/host-control'
import { writeLog } from '@shared/log/process-log'
import { isNonLimitTurnError, limitsHoldingModel } from '@shared/plan-limits'
import { sessionModel } from '@shared/session-groups'
import type { AgentId } from '@shared/thread'
import type { TaskSummary } from '@shared/workflow'
import { t } from '../i18n'
import { LimitNotices, limitNoticeText, type LimitNotice } from '../agent-config/limit-notices'
import type { RequestFacts } from '../plugin-runtime/hooks'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'
import { needsYouBody } from '../workflow/ask-user'
import { LIMIT_MERGE_MS, LIMIT_FAILED_WITHIN_MS } from './timings'

export class HostNotices {
  private readonly limitNotices = new LimitNotices()
  /** Each agent's session whose turn failed last, which a used-up window's notice may stand for. */
  private readonly lastFailed = new Map<AgentId, { sessionId: string; at: number }>()
  /** The session a used-up window stopped, by the window's key, which its reset opens. */
  private readonly stoppedBy = new Map<string, string>()

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'agents' | 'clients' | 'plugins'>,
  ) {}

  /**
   * A task's notification, which opens the task whether or not any step has a session; devices,
   * which open sessions, get it through its latest step's session.
   */
  taskAttention(task: TaskSummary, kind: 'needs-you' | 'ended'): void {
    const steps = [...task.steps].reverse()
    const step =
      steps.find((s) => s.question) ??
      steps.find((s) => s.state === 'needs_you' || s.state === 'error')
    const sessionId = step?.sessionId ?? steps.find((s) => s.sessionId !== null)?.sessionId
    const title =
      kind === 'needs-you'
        ? t('tasks.needsYou', { title: task.title })
        : task.status === 'cancelled'
          ? t('tasks.cancelled', { title: task.title })
          : task.end === 'done'
            ? t('tasks.done', { title: task.title })
            : t('tasks.dropped', { title: task.title })
    const body =
      kind === 'needs-you'
        ? needsYouBody(task, step)
        : t('tasks.endedBody', { workflow: task.workflowName, steps: task.steps.length })
    this.attend({
      type: 'host:attention',
      kind: kind === 'needs-you' ? 'task-needs-you' : 'task-ended',
      taskId: task.id,
      title,
      body,
      ...(sessionId ? { sessionId, front: this.parts.clients.front(sessionId) } : {}),
    })
  }

  /** What a status changed in the agent's plan limit windows, said as notices. */
  limitsNoticed(status: AgentStatus): void {
    for (const notice of this.limitNotices.observe(status, Date.now())) {
      // A used-up window waits a moment for the turn it stopped to fail, so the two say it once.
      if (notice.level === 'reached') {
        setTimeout(() => this.sendLimitNotice(notice), this.options.limitMergeMs ?? LIMIT_MERGE_MS)
      } else this.sendLimitNotice(notice)
    }
  }

  sessionFailed(sessionId: string): void {
    if (!this.core.sessions.has(sessionId)) return
    this.lastFailed.set(this.core.sessions.summary(sessionId).agentId, {
      sessionId,
      at: Date.now(),
    })
  }

  /** Tells main, which shows the notice and pushes it to devices, then the plugin channels. */
  attend(
    message: Extract<HostToMain, { type: 'host:attention' }>,
    facts?: RequestFacts | null,
    full?: string,
  ): void {
    this.options.send(message)
    try {
      this.parts.plugins.pluginChannels.notice(message, facts, full)
    } catch (error) {
      writeLog(
        'warn',
        'plugins',
        `A notice could not go to the channels: ${(error as Error).message}`,
      )
    }
  }

  private sendLimitNotice(notice: LimitNotice): void {
    const now = Date.now()
    let sessionId: string | undefined
    if (notice.level === 'reached') {
      const failed = this.lastFailed.get(notice.agentId)
      if (
        failed &&
        now - failed.at < LIMIT_FAILED_WITHIN_MS &&
        this.core.sessions.has(failed.sessionId)
      ) {
        const status = this.core.agents.status(notice.agentId)
        const failedSummary = this.core.sessions.summary(failed.sessionId)
        const lastTurn = failedSummary.lastTurn
        const model = sessionModel(
          this.parts.agents.agentOptions.get(notice.agentId) ?? undefined,
          failedSummary.model,
        )
        const candidates = status.limits.some((limit) => limit.window === notice.limit.window)
          ? status.limits
          : [...status.limits, notice.limit]
        const applies =
          failedSummary.status !== 'auth_required' &&
          lastTurn !== null &&
          lastTurn !== undefined &&
          (lastTurn.reason === 'failed' ||
            (lastTurn.reason === 'limit' &&
              lastTurn.limit?.resetsAt == null &&
              lastTurn.continuesAt === undefined &&
              notice.limit.resetsAt !== null)) &&
          !isNonLimitTurnError(lastTurn.error) &&
          limitsHoldingModel(candidates, model).some(
            (limit) => limit.window === notice.limit.window,
          )
        if (applies) {
          sessionId = failed.sessionId
          this.stoppedBy.set(notice.key, sessionId)
          if (this.core.sessions.turnLimited(sessionId, status, notice.limit)) return
        }
      }
    } else if (notice.level === 'reset') {
      sessionId = this.stoppedBy.get(notice.key)
      this.stoppedBy.delete(notice.key)
    }
    const summary =
      sessionId && this.core.sessions.has(sessionId) ? this.core.sessions.summary(sessionId) : null
    const { title, body } = limitNoticeText(
      notice,
      summary?.title ?? null,
      now,
      this.core.settings.usage.limits ?? 'used',
    )
    this.attend({
      type: 'host:attention',
      kind: 'plan-limit',
      agentId: notice.agentId,
      level: notice.level,
      key: notice.key,
      usedPercent: notice.limit.usedPercent,
      ...(summary ? { sessionId: summary.id } : {}),
      title,
      body,
    })
  }
}
