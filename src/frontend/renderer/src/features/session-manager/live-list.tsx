// The sessions of a place on the Sessions page that are not archived, under the times they fall in.

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { observeNearView } from '@renderer/features/session'
import type { ManagedSession } from './model'
import type { Sort } from './place'
import { SessionLine, type SessionLineProps } from './session-line'

/** Rows drawn at first and added each time the end comes near. */
const ROWS_STEP = 100
const DAY_MS = 86_400_000

type Band = 'today' | 'week' | 'earlier'

const timeOf = (row: ManagedSession, sort: Sort): number =>
  sort === 'created' ? row.summary.createdAt : row.summary.updatedAt

function bandOf(at: number, now: number): Band {
  const age = now - at
  return age < DAY_MS ? 'today' : age < 7 * DAY_MS ? 'week' : 'earlier'
}

export function LiveList({
  rows,
  sort,
  now,
  picked,
  showProject,
  hostNamed,
  renaming,
  onRenamed,
  ...handlers
}: Pick<SessionLineProps, 'now' | 'picking' | 'hostNamed' | 'onPress' | 'onTool'> & {
  rows: readonly ManagedSession[]
  sort: Sort
  picked: ReadonlySet<string>
  /** Whether a row names its project, which one project's list leaves out. */
  showProject: boolean
  renaming: string | null
  onRenamed: () => void
}) {
  const { t } = useTranslation('sidebar')
  const [limit, setLimit] = useState(ROWS_STEP)
  const end = useRef<HTMLDivElement>(null)
  const more = rows.length > limit
  useEffect(() => {
    if (!end.current || !more) return
    return observeNearView(end.current, end.current.closest('.kettu-sm__list'), () =>
      setLimit((before) => before + ROWS_STEP),
    )
  }, [more, limit])

  const shown = rows.slice(0, limit)
  const line = (row: ManagedSession) => (
    <SessionLine
      key={row.summary.id}
      summary={row.summary}
      title={row.title}
      hostId={row.hostId}
      project={showProject ? (row.project?.name ?? t('project.noProject')) : null}
      hostNamed={hostNamed}
      at={timeOf(row, sort)}
      now={now}
      picked={picked.has(row.summary.id)}
      renaming={renaming === row.summary.id}
      onRenamed={onRenamed}
      {...handlers}
    />
  )
  return (
    <>
      {sort === 'title'
        ? shown.map(line)
        : (['today', 'week', 'earlier'] as const).map((band) => {
            const inBand = shown.filter((row) => bandOf(timeOf(row, sort), now) === band)
            return (
              inBand.length > 0 && (
                <section key={band} aria-label={t(`manager.bands.${band}`)}>
                  <h2 className="kettu-sm__label">{t(`manager.bands.${band}`)}</h2>
                  {inBand.map(line)}
                </section>
              )
            )
          })}
      {more && <div key={limit} ref={end} />}
    </>
  )
}
