// The timers the session's agent set to be woken here, in the composer's tray, each with a button
// that cancels it. Takes no room while there are none.

import { memo, useEffect, useState } from 'react'
import {
  AlarmClockIcon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { AgentTimer } from '@shared/agent-timers'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { loadAgentTimers, useAgentTimers } from '@renderer/stores/agent-timers'

const timeOf = (at: number): string => (daysBefore(at) === 0 ? clockTime(at) : monthDayTime(at))

export const AgentTimersBar = memo(function AgentTimersBar({
  sessionId,
  hostId,
  open,
  onOpenChange,
}: {
  sessionId: string
  hostId: string | null
  open: boolean
  onOpenChange(open: boolean): void
}) {
  const { t } = useTranslation('session')
  const timers = useAgentTimers(sessionId)
  const [cancelling, setCancelling] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const canExpand = timers.length > 1
  const next = timers[0]

  useEffect(() => {
    void loadAgentTimers(hostId, sessionId)
  }, [hostId, sessionId])

  useEffect(() => {
    if (open && !canExpand) onOpenChange(false)
  }, [open, canExpand, onOpenChange])

  if (!next) return null

  const cancel = async (timer: AgentTimer): Promise<void> => {
    setError(null)
    setCancelling(timer.id)
    try {
      await hostAt(hostId, 'timers.cancel', { sessionId, id: timer.id })
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setCancelling(null)
    }
  }

  const mark = (
    <span className="ks-row__mark" aria-hidden>
      <HugeiconsIcon icon={AlarmClockIcon} strokeWidth={1.9} className="size-3.75" />
    </span>
  )
  const failure = error && (
    <>
      <i aria-hidden>·</i>
      <span role="alert" className="ks-row__error">
        {error}
      </span>
    </>
  )
  const text = (timer: AgentTimer) => (
    <>
      <b>{t('agentTimers.wakesAt', { time: timeOf(timer.at) })}</b>
      <i aria-hidden>·</i>
      <span className="ks-row__sub">{timer.note}</span>
    </>
  )
  const cancelButton = (timer: AgentTimer) => (
    <button
      type="button"
      className="ks-tray-btn ks-tray-btn--danger"
      aria-label={t('agentTimers.cancelAt', { time: timeOf(timer.at) })}
      disabled={cancelling !== null}
      onClick={() => void cancel(timer)}
    >
      <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} className="size-3" aria-hidden />
      {t('agentTimers.cancel')}
    </button>
  )

  if (!open || !canExpand) {
    return (
      <div
        className="ks-tray__section"
        data-section="agent-timers"
        role="region"
        aria-label={t('agentTimers.label')}
      >
        <div className="ks-row" data-tone="neutral">
          {mark}
          <span className="ks-row__text" title={next.note}>
            {text(next)}
            {failure}
          </span>
          <div className="ks-row__end">
            {canExpand ? (
              <button
                type="button"
                className="ks-more"
                aria-expanded={false}
                onClick={() => onOpenChange(true)}
              >
                {t('agentTimers.showAll', { count: timers.length })}
                <HugeiconsIcon
                  icon={ArrowUp01Icon}
                  strokeWidth={2}
                  className="size-3"
                  aria-hidden
                />
              </button>
            ) : (
              cancelButton(next)
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className="ks-tray__section"
      data-section="agent-timers"
      role="group"
      aria-label={t('agentTimers.label')}
    >
      <div className="ks-row ks-row--head">
        {mark}
        <span className="ks-row__text">
          <b>{t('agentTimers.label')}</b>
          {failure}
        </span>
        <div className="ks-row__end">
          <button
            type="button"
            className="ks-more"
            aria-expanded
            data-tray-collapse=""
            onClick={() => onOpenChange(false)}
          >
            {t('agentTimers.hide')}
            <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={2} className="size-3" aria-hidden />
          </button>
        </div>
      </div>
      <div className="ks-agent-timers-list" role="list">
        {timers.map((timer) => (
          <div key={timer.id} role="listitem" className="ks-row" data-item="">
            {mark}
            <span className="ks-row__text" title={timer.note}>
              {text(timer)}
            </span>
            <div className="ks-row__end">{cancelButton(timer)}</div>
          </div>
        ))}
      </div>
    </div>
  )
})
