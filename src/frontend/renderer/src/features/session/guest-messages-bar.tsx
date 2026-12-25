// The messages guests of this shared session wrote, in the composer's tray: the agent goes on by
// itself here, so each waits for the owner to read it and send it on. Takes no room without one.

import { memo, useEffect, useState } from 'react'
import { UserMultiple02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isGuest } from '@renderer/lib/guest'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { useGuestMessages } from '@renderer/stores/guest-messages'
import { SentAttachments } from './entries/user-content'
import { TrayMore } from './tray-more'

export const GuestMessagesBar = memo(function GuestMessagesBar({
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
  const { t } = useTranslation('share')
  const messages = useGuestMessages(hostId, sessionId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const next = messages[0]
  const guest = isGuest()

  useEffect(() => {
    if (open && !next) onOpenChange(false)
  }, [open, next, onOpenChange])

  if (!next) return null

  const answer = async (send: boolean): Promise<void> => {
    setError(null)
    setBusy(true)
    try {
      await hostAt(hostId, 'guests.release', { id: next.id, send })
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const name = next.guestName
  const files = next.attachments ?? []
  const names = files.map((file) => file.name).join(', ')
  return (
    <div
      className="ks-tray__section"
      data-section="guest-messages"
      role="region"
      aria-label={t('held.label')}
    >
      <div className="ks-row" data-tone="neutral">
        <span className="ks-row__mark" aria-hidden>
          <HugeiconsIcon icon={UserMultiple02Icon} strokeWidth={1.9} className="size-3.75" />
        </span>
        <span className="ks-row__text">
          <b dir="auto">{name}</b>
          {next.agent && (
            <>
              <i aria-hidden>·</i>
              <span className="ks-row__sub shrink-0">{t('agentGuest')}</span>
            </>
          )}
          {!open && (
            <>
              <i aria-hidden>·</i>
              <span className="ks-row__sub">{next.text || names}</span>
            </>
          )}
          {error && (
            <>
              <i aria-hidden>·</i>
              <span role="alert" className="ks-row__error">
                {error}
              </span>
            </>
          )}
        </span>
        <div className="ks-row__end">
          <TrayMore
            open={open}
            label={t(open ? 'held.hide' : 'held.read')}
            more={open ? 0 : messages.length - 1}
            onClick={() => onOpenChange(!open)}
          />
          {guest ? (
            <span className="ks-row__sub">{t('guest.held')}</span>
          ) : (
            <>
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--ghost"
                aria-label={t('held.dropName', { name })}
                disabled={busy}
                onClick={() => void answer(false)}
              >
                {t('held.drop')}
              </button>
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--quiet"
                aria-label={t('held.sendName', { name })}
                disabled={busy}
                onClick={() => void answer(true)}
              >
                {t('held.send')}
              </button>
            </>
          )}
        </div>
      </div>
      {open && (
        <div className="flex max-h-48 flex-col items-start gap-2 overflow-y-auto px-3 pb-2">
          {next.text && (
            <p className="text-body wrap-anywhere whitespace-pre-wrap text-secondary" dir="auto">
              {next.text}
            </p>
          )}
          {files.length > 0 && (
            <SentAttachments sessionId={sessionId} entryId={null} attachments={files} />
          )}
        </div>
      )}
    </div>
  )
})
