import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Clock01Icon,
  LinkSquare02Icon,
  PencilEdit02Icon,
  SentIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  summarizePendingInterSessionContent,
  type PendingInterSessionTask,
  type SessionView,
} from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { useClock } from '@renderer/lib/use-now'
import { useUiScale } from '@renderer/lib/ui-scale'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'
import { reportTime, useSender } from './entries/session-report'
import { rowGlide } from '@renderer/lib/row-glide'
import { editInterSession, sendInterSessionNow, takeInterSession } from './inter-session-actions'
import { TurnDots } from './turn-dots'
import { TrayMore } from './tray-more'

const glideTasks = rowGlide('.ks-isq__item')

/** Up to this many waiting tasks, each row wraps to two lines; past it, one line each. */
const ROOMY_MAX = 5
/** Height of a compact one-line row in pixels. */
const BASE_COMPACT_ROW = 32
/** Maximum compact rows visible at once before scrolling. */
const COMPACT_SHOWN = 8

const dayStart = (now: number): number => new Date(now).setHours(0, 0, 0, 0)

function useRunningTaskSummary(sessionId: string, active: boolean): string | null {
  return useThreadsStore((s) => {
    if (!active) return null
    const state = s.replicas[sessionId]?.state
    if (!state) return null
    for (let i = state.order.length - 1; i >= 0; i--) {
      const entry = state.byId[state.order[i]!]
      if (!entry || entry.kind !== 'user' || entry.steered) continue
      const summary = summarizePendingInterSessionContent(entry.content)
      if (summary) return summary
    }
    return null
  })
}

function formatSource(task: PendingInterSessionTask, liveTitle: string | null): string | null {
  const base = liveTitle?.trim() || task.sourceLabel?.trim() || null
  if (!base) return task.sourceHostName?.trim() || null
  return task.sourceHostName ? `${task.sourceHostName} \u00b7 ${base}` : base
}

/**
 * Queue strip for incoming inter-session tasks (for example tasks sent from a parent/main session
 * while this sub-session is still running). Kept separate from the user's own composer queue; the
 * user can send one now, take it into the composer or drop it.
 */
export function InterSessionQueueStack({
  session,
  open,
  onOpenChange,
  maxListHeight = null,
  readOnly = false,
}: {
  session: SessionView
  /** Whether the tray shows this queue expanded. */
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The session takes no message of the user's, so its waiting tasks take no action either. */
  readOnly?: boolean
  /** Maximum height for the open task list so the tray stays within half the session area. */
  maxListHeight?: number | null
}) {
  const { t } = useTranslation('session')
  const tasks = session.pendingInterSession ?? []
  const n = tasks.length
  const root = useRef<HTMLDivElement>(null)
  const running =
    (session.status === 'running' && session.waitingBackground !== true) ||
    session.status === 'awaiting_permission'
  const runningSummary = useRunningTaskSummary(session.id, open && running)
  const today = useClock(dayStart)
  const first = tasks[0]
  const firstSender = useSender(first?.sourceSessionId ?? '')

  // Hand focus back to the composer when the last waiting task starts or clears.
  useLayoutEffect(
    () => () => {
      if (root.current?.contains(document.activeElement)) {
        emitAppEvent({ kind: 'focus-composer' })
      }
    },
    [],
  )

  if (n === 0 || !first) return null

  const firstSummary = first.summary || t('interSessionQueue.emptySummary')
  const firstSource = formatSource(first, firstSender?.title ?? null)
  const firstTime = reportTime(first.enqueuedAt, today)
  const collapsedTitle = [
    t('interSessionQueue.header', { count: n }),
    `#${first.order} ${firstSummary}`,
    firstSource ? t('interSessionQueue.fromSource', { source: firstSource }) : null,
    firstTime?.title ?? null,
  ]
    .filter(Boolean)
    .join(' \u00b7 ')

  if (!open) {
    return (
      <div
        ref={root}
        className="ks-tray__section"
        data-section="inter-session-queue"
        role="region"
        aria-label={t('interSessionQueue.label', { count: n })}
      >
        <button
          type="button"
          className="ks-row ks-isq__trigger"
          aria-expanded={false}
          onClick={() => onOpenChange(true)}
        >
          <span className="ks-row__mark ks-isq__mark" aria-hidden>
            <Glyph icon={Clock01Icon} size={15} />
          </span>
          <span className="ks-row__text" title={collapsedTitle}>
            <b>{t('interSessionQueue.header', { count: n })}</b>
          </span>
          <span className="ks-row__end">
            <span className="ks-more ks-isq__toggle" aria-hidden>
              <Glyph icon={ArrowUp01Icon} size={12} />
            </span>
          </span>
        </button>
      </div>
    )
  }

  return (
    <div
      ref={root}
      className="ks-tray__section"
      data-section="inter-session-queue"
      role="region"
      aria-label={t('interSessionQueue.label', { count: n })}
    >
      <div className="ks-row ks-row--head">
        <span className="ks-row__mark ks-isq__mark" aria-hidden>
          <Glyph icon={Clock01Icon} size={15} />
        </span>
        <span className="ks-row__text">
          <b>{t('interSessionQueue.header', { count: n })}</b>
          <i aria-hidden>{'\u00b7'}</i>
          <span className="ks-row__sub">
            {t(
              running ? 'interSessionQueue.headerRunningNote' : 'interSessionQueue.headerIdleNote',
            )}
          </span>
        </span>
        <div className="ks-row__end">
          <TrayMore open label={t('interSessionQueue.hide')} onClick={() => onOpenChange(false)} />
        </div>
      </div>
      <div className="ks-qlist ks-isq__card">
        {running && (
          <div className="ks-isq__running" role="status">
            <span className="ks-isq__running-mark" aria-hidden>
              <TurnDots
                phase="working"
                still={session.status === 'awaiting_permission'}
                slower={1.5}
                className="ks-row__dots"
              />
            </span>
            <div className="ks-isq__running-body">
              <span className="ks-isq__running-label">{t('interSessionQueue.runningNow')}</span>
              <span
                className="ks-isq__running-text"
                title={runningSummary ?? t('interSessionQueue.runningFallback')}
              >
                {runningSummary ?? t('interSessionQueue.runningFallback')}
              </span>
            </div>
          </div>
        )}
        <InterSessionTaskList
          sessionId={readOnly ? null : session.id}
          tasks={tasks}
          today={today}
          maxHeight={maxListHeight}
        />
      </div>
    </div>
  )
}

function InterSessionTaskList({
  sessionId,
  tasks,
  today,
  maxHeight,
}: {
  /** The session the tasks wait in, or null where they take no action. */
  sessionId: string | null
  tasks: readonly PendingInterSessionTask[]
  today: number
  maxHeight: number | null
}) {
  const { t } = useTranslation('session')
  const scroller = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(0)
  const [hidden, setHidden] = useState({ above: 0, below: 0 })
  const scale = useUiScale()
  const compactRow = BASE_COMPACT_ROW * scale
  const n = tasks.length
  const compact = n > ROOMY_MAX
  const limit = compact
    ? Math.max(2, Math.min(COMPACT_SHOWN, Math.floor((maxHeight ?? Infinity) / compactRow))) *
      compactRow
    : maxHeight === null
      ? undefined
      : Math.max(3 * compactRow, maxHeight)
  const focused = Math.min(active, n - 1)

  const measure = () => {
    const el = scroller.current
    if (!el) return
    const row = compact ? compactRow : 48 * scale
    const above = Math.max(0, Math.round(el.scrollTop / row) || 0)
    const below = Math.max(
      0,
      Math.round((el.scrollHeight - el.clientHeight - el.scrollTop) / row) || 0,
    )
    setHidden((prev) => (prev.above === above && prev.below === below ? prev : { above, below }))
  }
  useLayoutEffect(measure)
  useLayoutEffect(() => glideTasks(scroller.current), [])

  const rows = () =>
    Array.from(scroller.current?.querySelectorAll<HTMLElement>('.ks-isq__item') ?? [])
  const moveTo = (index: number) => {
    const next = Math.max(0, Math.min(n - 1, index))
    setActive(next)
    const el = rows()[next]
    el?.focus({ preventScroll: true })
    el?.scrollIntoView({ block: 'nearest' })
  }
  const page = Math.max(1, Math.floor((limit ?? n * compactRow) / compactRow) - 1)
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('.ks-isq__item')
    if (!row || row !== event.target) return
    const at = rows().indexOf(row)
    const to =
      event.key === 'ArrowDown'
        ? at + 1
        : event.key === 'ArrowUp'
          ? at - 1
          : event.key === 'PageDown'
            ? at + page
            : event.key === 'PageUp'
              ? at - page
              : event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? n - 1
                  : null
    if (to === null) return
    event.preventDefault()
    moveTo(to)
  }
  const scrollToEnd = (end: 'top' | 'bottom') => {
    const el = scroller.current
    if (!el) return
    el.scrollTo({
      top: end === 'top' ? 0 : el.scrollHeight,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
  }
  const fade =
    hidden.above > 0 && hidden.below > 0
      ? 'both'
      : hidden.above > 0
        ? 'top'
        : hidden.below > 0
          ? 'bottom'
          : undefined

  return (
    <div className="ks-isq__list" data-compact={compact ? '' : undefined}>
      <div
        ref={scroller}
        className="ks-qlist__in"
        role="list"
        data-fade={fade}
        style={limit === undefined ? undefined : { maxHeight: limit }}
        onScroll={measure}
        onKeyDown={onKeyDown}
      >
        {tasks.map((task, index) => (
          <InterSessionTaskRow
            key={task.id}
            sessionId={sessionId}
            task={task}
            index={index}
            today={today}
            compact={compact}
            tabbable={index === focused}
            onFocus={() => setActive(index)}
          />
        ))}
      </div>
      {hidden.above > 0 && (
        <button
          type="button"
          className="ks-qpill"
          data-at="top"
          tabIndex={-1}
          onClick={() => scrollToEnd('top')}
        >
          <Glyph icon={ArrowUp01Icon} size={12} />
          {t('interSessionQueue.above', { count: hidden.above })}
        </button>
      )}
      {hidden.below > 0 && (
        <button
          type="button"
          className="ks-qpill"
          data-at="bottom"
          tabIndex={-1}
          onClick={() => scrollToEnd('bottom')}
        >
          {t('interSessionQueue.below', { count: hidden.below })}
          <Glyph icon={ArrowDown01Icon} size={12} />
        </button>
      )}
    </div>
  )
}

function InterSessionTaskRow({
  sessionId,
  task,
  index,
  today,
  compact,
  tabbable,
  onFocus,
}: {
  sessionId: string | null
  task: PendingInterSessionTask
  index: number
  today: number
  compact: boolean
  tabbable: boolean
  onFocus: () => void
}) {
  const { t } = useTranslation('session')
  const sender = useSender(task.sourceSessionId ?? '')
  const source = formatSource(task, sender?.title ?? null)
  const time = reportTime(task.enqueuedAt, today)
  const summary = task.summary || t('interSessionQueue.emptySummary')
  const tooltip = [
    summary,
    source ? t('interSessionQueue.fromSource', { source }) : null,
    time?.title ?? null,
  ]
    .filter(Boolean)
    .join(' \u00b7 ')
  const act = (request: Promise<unknown>) =>
    void request.catch((error: unknown) => toast(errorMessage(error)))

  return (
    <div
      className="ks-isq__item"
      role="listitem"
      tabIndex={tabbable ? 0 : -1}
      onFocus={onFocus}
      data-pending-order={task.order}
    >
      <span className="ks-qi__n" data-next={index === 0 ? '' : undefined} aria-hidden>
        {task.order}
      </span>
      <div className="ks-qi__body">
        <div className="ks-qi__text" title={tooltip}>
          {summary}
        </div>
        {!compact && (source || time) && (
          <div className="ks-qi__meta">
            {source && (
              <span className="ks-qtag">
                <Glyph icon={LinkSquare02Icon} size={12} />
                <span>{t('interSessionQueue.fromSource', { source })}</span>
              </span>
            )}
            {time && (
              <time dateTime={time.iso} title={time.title} className="ks-qtag ks-isq__time">
                {time.label}
              </time>
            )}
          </div>
        )}
      </div>
      {compact && time && (
        <time dateTime={time.iso} title={time.title} className="ks-isq__compact-time">
          {time.label}
        </time>
      )}
      {sessionId !== null && (
        <span className="ks-isq__acts">
          <TaskAction
            label={t('queue.sendNow')}
            onClick={() => act(sendInterSessionNow(sessionId, task.id))}
          >
            <Glyph icon={SentIcon} size={13} />
          </TaskAction>
          <TaskAction
            label={t('queue.edit')}
            onClick={() => act(editInterSession(sessionId, task.id))}
          >
            <Glyph icon={PencilEdit02Icon} size={13} />
          </TaskAction>
          <TaskAction
            label={t('queue.remove')}
            onClick={() => act(takeInterSession(sessionId, task.id))}
          >
            <Glyph icon={Cancel01Icon} size={13} />
          </TaskAction>
        </span>
      )}
    </div>
  )
}

function TaskAction({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<button type="button" className="ks-ibtn" aria-label={label} onClick={onClick} />}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
