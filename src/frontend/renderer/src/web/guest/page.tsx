import { useState, type FormEvent } from 'react'
import { AlertCircleIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { GuestProblem } from '@shared/guest'
import { MAX_GUEST_NAME, MAX_SHARE_PASSWORD, normalizeGuestName } from '@shared/remote/share'
import { BrandIcon } from '@renderer/components/brand'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Field, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { Spinner } from '@renderer/components/ui/spinner'
import { useGuestViewStore } from '@renderer/stores/guest-view'
import type { GuestClient } from './client'
import { ProjectView } from './project-view'
import { SessionView } from './session-view'

/** What a new password cannot mend: the invitation itself is over. */
const OVER: readonly GuestProblem[] = ['ended', 'removed']

/** `client` is null for a link that is not whole. */
export function GuestPage({ client }: { client: GuestClient | null }) {
  const phase = useGuestViewStore((s) => s.phase)
  const kind = useGuestViewStore((s) => s.welcome?.kind)
  if (!client || phase !== 'in') return <Invitation client={client} />
  return kind === 'project' ? <ProjectView client={client} /> : <SessionView client={client} />
}

function Invitation({ client }: { client: GuestClient | null }) {
  const { t } = useTranslation('share')
  const joining = useGuestViewStore((s) => s.phase === 'joining')
  const problem = useGuestViewStore((s) => s.problem)
  const [name, setName] = useState(client?.name ?? '')
  const [password, setPassword] = useState('')
  const over = !client || (problem !== null && OVER.includes(problem))
  const given = normalizeGuestName(name)

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (joining || !given || password === '') return
    void client?.join(given, password)
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-app px-5 py-10 text-primary">
      <div className="flex w-full max-w-[calc(24rem*var(--ui-scale))] flex-col gap-6">
        <div className="flex flex-col items-start gap-4">
          <BrandIcon size={48} />
          <h1 className="text-xl font-semibold">{t('guest.title')}</h1>
          {!over && <p className="text-sm text-secondary">{t('guest.intro')}</p>}
        </div>
        {(problem || !client) && (
          <Alert variant="warning">
            <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
            <AlertDescription>
              {t(client && problem ? `guest.problem.${problem}` : 'guest.badLink')}
            </AlertDescription>
          </Alert>
        )}
        {!over && (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <Field>
              <FieldLabel htmlFor="guest-name">{t('guest.name')}</FieldLabel>
              <Input
                id="guest-name"
                value={name}
                maxLength={MAX_GUEST_NAME}
                autoComplete="nickname"
                autoFocus={name === ''}
                disabled={joining}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="guest-password">{t('guest.password')}</FieldLabel>
              <Input
                id="guest-password"
                type="password"
                value={password}
                maxLength={MAX_SHARE_PASSWORD}
                autoComplete="off"
                autoFocus={name !== ''}
                disabled={joining}
                onChange={(event) => setPassword(event.target.value)}
              />
            </Field>
            <Button type="submit" disabled={joining || !given || password === ''}>
              {joining && <Spinner data-icon="inline-start" />}
              {t(joining ? 'guest.joining' : 'guest.join')}
            </Button>
          </form>
        )}
      </div>
    </main>
  )
}
