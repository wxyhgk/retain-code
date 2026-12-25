import { Download04Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { guestSeat } from '@renderer/lib/guest'
import { fetchWasCut, openHandoffDialog } from '@renderer/stores/handoff'

/** In a session's top bar on a guest's page, for one who may take it along. */
export function FetchButton({ sessionId, title }: { sessionId: string; title: string }) {
  const { t } = useTranslation('share')
  const allowed = guestSeat()?.rights.take === true
  useEffect(() => {
    if (fetchWasCut() && !allowed)
      toast(t('handoff.fetch.notAllowed'), undefined, { tone: 'warning' })
  }, [allowed, t])
  if (!allowed) return null
  const label = t('handoff.fetch.button')
  return (
    <Button
      variant="ghost"
      size="sm"
      className="app-region-no-drag shrink-0 gap-1.5 px-1.5 text-secondary"
      aria-label={label}
      title={label}
      onClick={() => openHandoffDialog({ kind: 'fetch', sessionId, name: title })}
    >
      <HugeiconsIcon icon={Download04Icon} strokeWidth={1.9} aria-hidden className="size-3.75" />
      <span className="max-sm:hidden">{label}</span>
    </Button>
  )
}
