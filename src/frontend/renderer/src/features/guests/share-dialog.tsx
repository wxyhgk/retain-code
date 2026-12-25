// The owner's side of sharing: makes an invitation, shows who joined, and gives or takes what each
// may do. Giving a right says first what it means, since a guest who may write or approve comes
// close to using this computer.

import { useState, type ReactNode } from 'react'
import { ArrowDown01Icon, Copy01Icon, Tick02Icon, UserIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  LEAST_RIGHTS,
  newSharePassword,
  type GuestRights,
  type Share,
  type ShareGuest,
} from '@shared/remote/share'
import type { ShareCall } from '@shared/remote/share-control'
import { Avatar, AvatarFallback } from '@renderer/components/ui/avatar'
import { Button } from '@renderer/components/ui/button'
import { Cells } from '@renderer/components/ui/cells'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { InputGroup, InputGroupInput } from '@renderer/components/ui/input-group'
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
import { AgentDialog } from './agent-dialog'
import { useSettingsStore } from '@renderer/stores/settings'

const RIGHTS = ['send', 'direct', 'approve', 'take'] as const

/** Sending directly is a way of sending, so it comes and goes with that right. */
function withRight(rights: GuestRights, right: (typeof RIGHTS)[number], on: boolean): GuestRights {
  const next = { ...rights, [right]: on }
  return { ...next, direct: next.send && next.direct }
}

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
    <Section title={t('joiners')}>
      <div className="flex min-w-0 flex-col rounded-lg bg-subtle px-3">
        {RIGHTS.map((right) => (
          <label
            key={right}
            className="flex min-w-0 items-center gap-4 border-t py-2.5 first:border-t-0"
          >
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui font-medium">{t(right)}</span>
              <span className="text-small text-pretty text-secondary">{t(`${right}Means`)}</span>
            </span>
            <Switch
              className="shrink-0"
              checked={rights[right]}
              disabled={busy || (right === 'direct' && !rights.send)}
              onCheckedChange={(next) => change(withRight(rights, right, next))}
            />
          </label>
        ))}
      </div>
    </Section>
  )
}

/** The links and the password of the invitation just made, each copied on its own. */
function Invitation({ made }: { made: MadeInvite }) {
  const { t } = useTranslation('share')
  // A server with a certificate is one others reach from anywhere, this network included.
  const local = made.anywhere?.startsWith('https:') ? [] : made.local
  const link = made.anywhere ?? made.local[0]
  const [agent, setAgent] = useState(false)
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {made.anywhere && (
        <Secret label={t('made.anywhere')} copy={t('copyLink')} text={made.anywhere} />
      )}
      {local.length > 0 && (
        <Section title={t('made.network')}>
          {local.map((link) => (
            <Secret key={link} label={null} copy={t('copyLink')} text={link} />
          ))}
        </Section>
      )}
      <Secret label={t('made.password')} copy={t('copyPassword')} text={made.password} />
      <p className="text-small text-tertiary">{t('made.apart')}</p>
      {link && (
        <>
          <Button variant="outline" size="md" className="self-start" onClick={() => setAgent(true)}>
            {t('agent.addTheirs')}
          </Button>
          <AgentDialog link={link} open={agent} onOpenChange={setAgent} />
        </>
      )}
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-small font-medium text-secondary">{title}</h3>
      {children}
    </section>
  )
}

function Secret({ label, copy, text }: { label: string | null; copy: string; text: string }) {
  const { t } = useTranslation('share')
  const [copied, setCopied] = useState(false)
  const row = (
    <div className="flex min-w-0 items-center gap-2">
      <InputGroup className="min-w-0 flex-1">
        <InputGroupInput
          readOnly
          dir="ltr"
          className="font-mono text-small text-ellipsis"
          aria-label={label ?? t('made.network')}
          value={text}
          onFocus={(event) => event.currentTarget.select()}
        />
      </InputGroup>
      <Button
        variant="outline"
        size="md"
        className="shrink-0"
        aria-label={copy}
        onClick={() => void copyOrTell(text, () => setCopied(true))}
        onBlur={() => setCopied(false)}
      >
        <HugeiconsIcon icon={copied ? Tick02Icon : Copy01Icon} strokeWidth={1.9} aria-hidden />
        {t(copied ? 'copied' : 'copy')}
      </Button>
    </div>
  )
  return label ? <Section title={label}>{row}</Section> : row
}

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
  return (
    <Section title={t('guests')}>
      {share.guests.length === 0 ? (
        <p className="rounded-lg bg-subtle px-3 py-2.5 text-small text-tertiary">{t('noGuests')}</p>
      ) : (
        <ul className="flex max-h-72 min-w-0 flex-col overflow-y-auto rounded-lg bg-subtle px-3">
          {share.guests.map((guest) => (
            <GuestRow key={guest.id} guest={guest} shareId={share.id} busy={busy} call={call} />
          ))}
        </ul>
      )}
    </Section>
  )
}

/** Someone who joined: who they are, whether they look now, and a menu of what they may do. */
function GuestRow({
  guest,
  shareId,
  busy,
  call,
}: {
  guest: ShareGuest
  shareId: string
  busy: boolean
  call: (what: ShareCall) => Promise<void>
}) {
  const { t } = useTranslation('share')
  const { send, direct, approve, take } = guest.rights
  // The host gives an agent neither of the two.
  const rights = guest.agent
    ? RIGHTS.filter((right) => right === 'send' || right === 'direct')
    : RIGHTS
  const sends = direct ? 'direct' : send ? 'send' : null
  const may = sends
    ? approve
      ? (`${sends}Approve` as const)
      : sends
    : approve
      ? 'approve'
      : take
        ? null
        : 'watch'
  const all = [may && t(`may.${may}`), take && t('may.take')].filter(Boolean).join(' · ')
  return (
    <li className="border-t first:border-t-0">
      <Cells
        className="min-h-12 gap-x-3 py-2"
        keep={['start', 'end']}
        start={
          <Avatar className="size-7">
            <AvatarFallback className="bg-selected text-small text-secondary">
              <HugeiconsIcon icon={UserIcon} strokeWidth={1.9} className="size-3.5" aria-hidden />
            </AvatarFallback>
          </Avatar>
        }
        center={
          <span className="flex min-w-0 flex-col">
            <b className="min-w-0 truncate text-ui font-medium" dir="auto" title={guest.name}>
              {guest.name}
            </b>
            <span className={guest.online ? 'text-small text-success' : 'text-small text-tertiary'}>
              {guest.agent && `${t('agentGuest')} · `}
              {t(guest.online ? 'online' : 'offline')}
            </span>
          </span>
        }
        end={
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={t('rightsName', { name: guest.name })}
                />
              }
            >
              {all}
              <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={1.9} aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              {rights.map((right) => (
                <DropdownMenuCheckboxItem
                  key={right}
                  checked={guest.rights[right]}
                  disabled={right === 'direct' && !send}
                  closeOnClick={false}
                  onCheckedChange={(next) =>
                    void call({
                      do: 'rights',
                      shareId,
                      guestId: guest.id,
                      rights: withRight(guest.rights, right, next),
                    })
                  }
                >
                  <span className="flex min-w-0 flex-col gap-0.5 py-1">
                    <span>{t(right)}</span>
                    <span className="text-small text-pretty text-secondary">
                      {t(`${right}Means`)}
                    </span>
                  </span>
                </DropdownMenuCheckboxItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onClick={() => void call({ do: 'remove', shareId, guestId: guest.id })}
              >
                {t('remove')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
    </li>
  )
}
