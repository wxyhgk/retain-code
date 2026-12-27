// One session's row on the Sessions page: its agent, title, project and time, and under the
// pointer the one thing most often done to it.

import { memo, type MouseEvent } from 'react'
import { Archive03Icon, PinIcon, Undo02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { TurnDots } from '@renderer/features/session'
import { Glyph } from '@renderer/features/shell'
import { SessionTitleField, useHostLabel } from '@renderer/features/sidebar'
import { compactAgo } from '@renderer/lib/format'

export interface SessionLineProps {
  summary: SessionSummary
  title: string
  hostId: string | null
  /** The project's name, left out where the list is one project's. */
  project: string | null
  /** Whether the computer's name follows the project's, as with several of them. */
  hostNamed: boolean
  at: number
  now: number
  picked: boolean
  picking: boolean
  renaming?: boolean
  onRenamed?: () => void
  onPress: (event: MouseEvent, summary: SessionSummary) => void
  /** Archives the session, or restores an archived one. */
  onTool: (summary: SessionSummary) => void
}

export const SessionLine = memo(function SessionLine({
  summary,
  title,
  hostId,
  project,
  hostNamed,
  at,
  now,
  picked,
  picking,
  renaming = false,
  onRenamed,
  onPress,
  onTool,
}: SessionLineProps) {
  const { t } = useTranslation('sidebar')
  const host = useHostLabel(hostId)
  const where = [project, hostNamed ? host : null].filter(Boolean).join(' · ')
  const tool = summary.archivedAt ? t('manager.restore') : t('row.archive')
  const waiting = summary.attention === 'permission'
  return (
    <div
      className="kettu-sm-row"
      data-session={summary.id}
      data-picked={picked || undefined}
      data-picking={picking || undefined}
    >
      {!renaming && (
        <button
          type="button"
          className="kettu-sm-row__hit"
          aria-label={t('manager.open', { title })}
          aria-pressed={picking ? picked : undefined}
          onClick={(event) => onPress(event, summary)}
        />
      )}
      <AgentMark agent={summary.agentId} size={16} hostId={hostId} />
      <span className="kettu-sm-row__title">
        {renaming && onRenamed ? (
          <SessionTitleField summary={summary} caretAt={null} onDone={onRenamed} />
        ) : (
          <span className="truncate" title={title}>
            {title}
          </span>
        )}
        {summary.pinnedAt !== null && (
          <Glyph icon={PinIcon} size={12} className="shrink-0 text-tertiary" />
        )}
      </span>
      <span className="kettu-sm-row__project">{where}</span>
      <span className="kettu-sm-row__when">
        {waiting ? (
          <span className="kettu-sm-row__waiting" role="img" aria-label={t('activity.waiting')} />
        ) : summary.status === 'running' ? (
          <TurnDots phase="working" />
        ) : (
          compactAgo(at, now)
        )}
      </span>
      {!picking && !renaming && (
        <Button
          variant="ghost"
          size="icon-xs"
          className="kettu-sm-row__tool"
          aria-label={tool}
          title={tool}
          onClick={() => onTool(summary)}
        >
          <Glyph icon={summary.archivedAt ? Undo02Icon : Archive03Icon} size={14} />
        </Button>
      )}
    </div>
  )
})
