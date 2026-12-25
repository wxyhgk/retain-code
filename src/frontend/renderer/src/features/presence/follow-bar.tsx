import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { personColor, usePresenceStore } from '@renderer/stores/presence'
import { stopFollowing } from './follow'

/** Under the top bar while the window follows someone. */
export function FollowBar() {
  const { t } = useTranslation('share')
  const following = usePresenceStore((s) => s.following)
  if (!following) return null
  const { id, name, lost } = following
  return (
    <div className="follow-bar" style={{ '--person': personColor(id) } as CSSProperties}>
      <span aria-hidden className="follow-bar__dot" />
      <span role="status" className="min-w-0 truncate">
        {t(lost ? 'presence.waiting' : 'presence.following', { name })}
      </span>
      <Button
        variant="ghost"
        size="sm"
        className="h-6 shrink-0 px-2"
        aria-label={t('presence.stopName', { name })}
        onClick={stopFollowing}
      >
        {t('presence.stop')}
      </Button>
    </div>
  )
}
