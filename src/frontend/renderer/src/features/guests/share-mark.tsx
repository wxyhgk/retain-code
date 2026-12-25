import { UserMultiple02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { openShareDialog, useShareOf } from '@renderer/stores/guest-shares'

/** In the top bar of a session shared by itself: how many guests are here now; a click manages it. */
export function ShareMark({ sessionId, title }: { sessionId: string; title: string }) {
  const { t } = useTranslation('share')
  const target = { kind: 'session', sessionId } as const
  const share = useShareOf(target)
  if (!share) return null
  const here = share.guests.filter(({ online }) => online)
  const label = [t('title', { name: title }), ...here.map(({ name }) => name)].join(' · ')
  return (
    <Button
      variant="ghost"
      size="sm"
      className="app-region-no-drag gap-1 px-1.5 text-secondary"
      aria-label={label}
      title={label}
      onClick={() => openShareDialog({ target, name: title })}
    >
      <HugeiconsIcon
        icon={UserMultiple02Icon}
        strokeWidth={1.9}
        aria-hidden
        className="size-3.75"
      />
      <span className="tabular">{here.length}</span>
    </Button>
  )
}
