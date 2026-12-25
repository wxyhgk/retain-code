import { UserMultiple02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { Button } from '@renderer/components/ui/button'
import { basename } from '@renderer/lib/format'
import { openShareDialog, useShareOf } from '@renderer/stores/guest-shares'
import { usePeopleOf } from '@renderer/stores/presence'

/**
 * In the top bar of a session guests can reach, by itself or with its whole project; a click
 * manages it. It counts who is here until their own marks stand beside it.
 */
export function ShareMark({ session, title }: { session: SessionSummary; title: string }) {
  const { t } = useTranslation('share')
  const projectPath = session.projectOwner ?? session.projectPath
  const own = useShareOf({ kind: 'session', sessionId: session.id })
  const whole = useShareOf({ kind: 'project', projectPath })
  const people = usePeopleOf(session)
  const target = (own ?? whole)?.target
  if (!target) return null
  const name = target.kind === 'session' ? title : basename(projectPath)
  const here = [own, whole].flatMap((share) => share?.guests.filter(({ online }) => online) ?? [])
  const label = [t('title', { name }), ...here.map((guest) => guest.name)].join(' · ')
  return (
    <Button
      variant="ghost"
      size="sm"
      className="app-region-no-drag gap-1 px-1.5 text-secondary"
      aria-label={label}
      title={label}
      onClick={() => openShareDialog({ target, name })}
    >
      <HugeiconsIcon
        icon={UserMultiple02Icon}
        strokeWidth={1.9}
        aria-hidden
        className="size-3.75"
      />
      {people.length === 0 && <span className="tabular">{here.length}</span>}
    </Button>
  )
}
