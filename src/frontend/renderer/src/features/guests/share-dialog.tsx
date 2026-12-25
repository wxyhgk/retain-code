// The owner's side of sharing: makes an invitation, shows who joined, and gives or takes what each
// may do. Giving a right says first what it means, since a guest who may write or approve comes
// close to using this computer.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  LEAST_RIGHTS,
  newSharePassword,
  type GuestRights,
  type Share,
  type ShareGuest,
} from '@shared/remote/share'
import type { ShareCall } from '@shared/remote/share-control'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage } from '@renderer/lib/host'
import {
  closeShareDialog,
  shareCall,
  useGuestSharesStore,
  useShareOf,
  type MadeInvite,
  type Sharing,
} from '@renderer/stores/guest-shares'
import { useSettingsStore } from '@renderer/stores/settings'

const RIGHTS = ['send', 'approve'] as const

export function ShareDialog() {
  const { sharing, open } = useGuestSharesStore((s) => s)
  if (!sharing) return null
  const { target } = sharing
  const key = target.kind === 'session' ? target.sessionId : target.projectPath
  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeShareDialog()}>
      <DialogContent size="form">
        <ShareForm key={`${key}:${open}`} sharing={sharing} />
      </DialogContent>
    </Dialog>
  )
}

function ShareForm({ sharing }: { sharing: Sharing }) {
  const { t } = useTranslation('share')
  const { target, name } = sharing
  const on = useGuestSharesStore((s) => s.on)
  const share = useShareOf(target)
  const [made, setMade] = useState<MadeInvite | null>(null)
  const [rights, setRights] = useState<GuestRights>(LEAST_RIGHTS)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }
  const call = (what: ShareCall) =>
    run(async () => {
      const { problem } = await shareCall(what)
      if (problem) setError(t(`problem.${problem}`))
    })

  const turnOn = () =>
    run(async () => {
      const { update } = useSettingsStore.getState()
      await update({ remote: { enabled: true, direct: { enabled: true } } })
      await shareCall({ do: 'list' })
    })
  const invite = () =>
    run(async () => {
      const password = newSharePassword()
      const answer = await shareCall({ do: 'invite', target, password, rights })
      if (answer.invite) setMade({ ...answer.invite, password })
      else setError(t(`problem.${answer.problem ?? 'off'}`))
    })
  const stop = (shareId: string) =>
    run(async () => {
      await shareCall({ do: 'stop', shareId })
      setMade(null)
      toast(t('stopped'), undefined, { tone: 'success' })
    })

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('title', { name: name || t('untitled') })}</DialogTitle>
        <DialogDescription>{t(on ? `intro.${target.kind}` : 'off.text')}</DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-4">
        {on && made && <Invitation made={made} />}
        {on && !made && <Joiners rights={rights} busy={busy} change={setRights} />}
        {share && <Guests share={share} busy={busy} call={call} />}
        {error && (
          <p role="alert" className="text-small text-danger">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        {share && (
          <Button
            variant="destructive"
            size="md"
            className="mr-auto"
            disabled={busy}
            onClick={() => void stop(share.id)}
          >
            {t('stop')}
          </Button>
        )}
        <Button variant="ghost" size="md" onClick={closeShareDialog}>
          {t('close')}
        </Button>
        {on ? (
          <Button
            variant={made ? 'outline' : 'default'}
            size="md"
            disabled={busy}
            // What the next people may do is chosen first, as for the ones before.
            onClick={() => (made ? setMade(null) : void invite())}
          >
            {t(busy && !made ? 'inviting' : share ? 'inviteAgain' : 'invite')}
          </Button>
        ) : (
          <Button size="md" disabled={busy} onClick={() => void turnOn()}>
            {t('off.turnOn')}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}

/** What the people who join by the next invitation may do; each can be given other rights later. */
function Joiners({
  rights,
  busy,
  change,
}: {
  rights: GuestRights
  busy: boolean
  change: (rights: GuestRights) => void
}) {
  const { t } = useTranslation('share')
  return (
    <div
      role="group"
      aria-label={t('joiners')}
      className="flex min-w-0 flex-col gap-2 rounded-lg bg-subtle p-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-small">
        <span className="min-w-24 flex-1 font-medium">{t('joiners')}</span>
        {RIGHTS.map((right) => (
          <label key={right} className="flex shrink-0 items-center gap-2">
            {t(right)}
            <Switch
              size="sm"
              checked={rights[right]}
              disabled={busy}
              onCheckedChange={(next) => change({ ...rights, [right]: next })}
            />
          </label>
        ))}
      </div>
      {rights.send && <p className="text-small text-secondary">{t('joinSendMeans')}</p>}
      {rights.approve && <p className="text-small text-secondary">{t('joinApproveMeans')}</p>}
    </div>
  )
}

/** The links and the password of the invitation just made, each copied on its own. */
function Invitation({ made }: { made: MadeInvite }) {
  const { t } = useTranslation('share')
  // A server with a certificate is one others reach from anywhere, this network included.
  const local = made.anywhere?.startsWith('https:') ? [] : made.local
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {made.anywhere && (
        <Secret label={t('made.anywhere')} copy={t('copyLink')} text={made.anywhere} />
      )}
      {local.map((link, index) => (
        <Secret
          key={link}
          label={index === 0 ? t('made.network') : null}
          copy={t('copyLink')}
          text={link}
        />
      ))}
      <Secret label={t('made.password')} copy={t('copyPassword')} text={made.password} />
      <p className="text-small text-tertiary">{t('made.apart')}</p>
    </div>
  )
}

function Secret({ label, copy, text }: { label: string | null; copy: string; text: string }) {
  const { t } = useTranslation('share')
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label && <span className="text-hint font-medium text-secondary">{label}</span>}
      <div className="flex min-w-0 items-center gap-2 rounded-lg bg-subtle py-1 pr-1 pl-3">
        <span className="min-w-0 flex-1 truncate font-mono text-small select-text">{text}</span>
        <Button
          variant="ghost"
          size="sm"
          aria-label={copy}
          onClick={() => void copyOrTell(text, () => setCopied(true))}
          onBlur={() => setCopied(false)}
        >
          {t(copied ? 'copied' : 'copy')}
        </Button>
      </div>
    </div>
  )
}

type Asked = { guestId: string; right: keyof GuestRights }

function Guests({
  share,
  busy,
  call,
}: {
  share: Share
  busy: boolean
  call: (what: ShareCall) => Promise<void>
}) {
  const { t } = useTranslation('share')
  const [asked, setAsked] = useState<Asked | null>(null)
  const set = (guest: ShareGuest, right: keyof GuestRights, value: boolean) => {
    setAsked(null)
    const rights = { ...guest.rights, [right]: value }
    void call({ do: 'rights', shareId: share.id, guestId: guest.id, rights })
  }
  if (share.guests.length === 0) {
    return <p className="text-small text-tertiary">{t('noGuests')}</p>
  }
  return (
    <ul className="flex max-h-72 min-w-0 flex-col overflow-y-auto" aria-label={t('guests')}>
      {share.guests.map((guest) => (
        <li key={guest.id} className="flex min-w-0 flex-col gap-2 border-t py-2.5 first:border-t-0">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
            <span className="flex min-w-24 flex-1 items-baseline gap-2">
              <b className="min-w-0 truncate font-medium" dir="auto" title={guest.name}>
                {guest.name}
              </b>
              <span className="shrink-0 text-small text-tertiary">
                {t(guest.online ? 'online' : 'offline')}
              </span>
            </span>
            {RIGHTS.map((right) => (
              <label key={right} className="flex shrink-0 items-center gap-2 text-small">
                {t(right)}
                <Switch
                  size="sm"
                  checked={guest.rights[right]}
                  disabled={busy}
                  aria-label={t(`${right}Name`, { name: guest.name })}
                  onCheckedChange={(next) =>
                    next ? setAsked({ guestId: guest.id, right }) : set(guest, right, false)
                  }
                />
              </label>
            ))}
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-label={t('removeName', { name: guest.name })}
              onClick={() => void call({ do: 'remove', shareId: share.id, guestId: guest.id })}
            >
              {t('remove')}
            </Button>
          </div>
          {asked?.guestId === guest.id && (
            <div role="alert" className="flex min-w-0 flex-col gap-2 rounded-lg bg-subtle p-3">
              <p className="text-small wrap-anywhere text-secondary">
                {t(`${asked.right}Means`, { name: guest.name })}
              </p>
              <span className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => setAsked(null)}>
                  {t('cancel')}
                </Button>
                <Button size="sm" disabled={busy} onClick={() => set(guest, asked.right, true)}>
                  {t('allow')}
                </Button>
              </span>
            </div>
          )}
        </li>
      ))}
    </ul>
  )
}
