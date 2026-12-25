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

/** What a new password cannot mend: the invitation itself is over. */
const OVER: readonly GuestProblem[] = ['ended', 'removed']

/** The invitation, as someone opens it: who they are and the password they were given. */
export function JoinPage({
  whole,
  name: initialName,
  problem: initialProblem,
  join,
}: {
  /** Whether the link says all it has to. */
  whole: boolean
  name: string
  problem: GuestProblem | null
  /** Resolves to why it did not work, or to null once the app is on its way. */
  join(name: string, password: string): Promise<GuestProblem | null>
}) {
  const { t } = useTranslation('share')
  const [joining, setJoining] = useState(false)
  const [problem, setProblem] = useState(initialProblem)
  const [name, setName] = useState(initialName)
  const [password, setPassword] = useState('')
  const over = !whole || (problem !== null && OVER.includes(problem))
  const given = normalizeGuestName(name)

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (joining || !given || password === '') return
    setJoining(true)
    setProblem(null)
    void join(given, password).then((why) => {
      if (!why) return
      setProblem(why)
      setJoining(false)
    })
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-app px-5 py-10 text-primary">
      <div className="flex w-full max-w-[calc(24rem*var(--ui-scale))] flex-col gap-6">
        <div className="flex flex-col items-start gap-4">
          <BrandIcon size={48} />
          <h1 className="text-xl font-semibold">{t('guest.title')}</h1>
          {!over && <p className="text-sm text-secondary">{t('guest.intro')}</p>}
        </div>
        {(problem || !whole) && (
          <Alert variant="warning">
            <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
            <AlertDescription>
              {t(whole && problem ? `guest.problem.${problem}` : 'guest.badLink')}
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
                autoFocus={initialName === ''}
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
                autoFocus={initialName !== ''}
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
