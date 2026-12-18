import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { SignUpState } from '@shared/account-api'
import { MAX_PASSWORD_CHARS, MIN_PASSWORD_CHARS, normalizeEmail } from '@shared/account-key'
import type { PasswordSignIn } from '@shared/account-password'
import { Button } from '@renderer/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { Spinner } from '@renderer/components/ui/spinner'

type Problem = 'email' | 'password' | 'short' | 'mismatch' | 'code'

/**
 * Signing in to a self-hosted account service with an email address and a password, or making the
 * account there when the service takes new ones. The password stays in this form: only keys made
 * from it leave the computer.
 */
export function PasswordForm({
  signUp,
  busy,
  extra,
  onSubmit,
}: {
  signUp: SignUpState
  busy: boolean
  /** What else the sign-in decides, above its button. */
  extra?: ReactNode
  onSubmit(form: PasswordSignIn): void
}) {
  const { t } = useTranslation('settings')
  const id = useId()
  const [creating, setCreating] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [code, setCode] = useState('')
  const [problem, setProblem] = useState<Problem | null>(null)
  const needsCode = creating && signUp === 'code'

  const check = (): Problem | null => {
    if (!normalizeEmail(email)) return 'email'
    if (!password) return 'password'
    if (!creating) return null
    if (password.length < MIN_PASSWORD_CHARS) return 'short'
    if (password !== again) return 'mismatch'
    return needsCode && !code.trim() ? 'code' : null
  }

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    const found = check()
    setProblem(found)
    if (found) return
    onSubmit({
      email: normalizeEmail(email)!,
      password,
      ...(creating ? { signUp: { code: code.trim() || null } } : {}),
    })
  }

  const errorOf = (...kinds: Problem[]) =>
    problem && kinds.includes(problem) ? (
      <FieldError id={`${id}-${kinds[0]}`}>
        {t(`account.password.problems.${problem}`, { count: MIN_PASSWORD_CHARS })}
      </FieldError>
    ) : null
  const invalid = (...kinds: Problem[]) =>
    problem && kinds.includes(problem)
      ? { 'aria-invalid': true, 'aria-describedby': `${id}-${kinds[0]}` }
      : {}

  return (
    <form className="flex w-full flex-col gap-4" onSubmit={submit} noValidate>
      <Field>
        <FieldLabel htmlFor={`${id}-e`}>{t('account.password.email')}</FieldLabel>
        <Input
          id={`${id}-e`}
          type="email"
          autoFocus
          autoComplete="username"
          spellCheck={false}
          value={email}
          disabled={busy}
          onChange={(event) => setEmail(event.target.value)}
          {...invalid('email')}
        />
        {errorOf('email')}
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-p`}>{t('account.password.password')}</FieldLabel>
        <Input
          id={`${id}-p`}
          type="password"
          autoComplete={creating ? 'new-password' : 'current-password'}
          maxLength={MAX_PASSWORD_CHARS}
          value={password}
          disabled={busy}
          onChange={(event) => setPassword(event.target.value)}
          {...invalid('password', 'short')}
        />
        {errorOf('password', 'short')}
        {creating && <FieldDescription>{t('account.password.noReset')}</FieldDescription>}
      </Field>
      {creating && (
        <Field>
          <FieldLabel htmlFor={`${id}-a`}>{t('account.password.again')}</FieldLabel>
          <Input
            id={`${id}-a`}
            type="password"
            autoComplete="new-password"
            maxLength={MAX_PASSWORD_CHARS}
            value={again}
            disabled={busy}
            onChange={(event) => setAgain(event.target.value)}
            {...invalid('mismatch')}
          />
          {errorOf('mismatch')}
        </Field>
      )}
      {needsCode && (
        <Field>
          <FieldLabel htmlFor={`${id}-c`}>{t('account.password.code')}</FieldLabel>
          <Input
            id={`${id}-c`}
            autoComplete="off"
            spellCheck={false}
            value={code}
            disabled={busy}
            onChange={(event) => setCode(event.target.value)}
            {...invalid('code')}
          />
          {errorOf('code')}
        </Field>
      )}
      {extra}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy}>
          {busy && <Spinner data-icon="inline-start" />}
          {t(creating ? 'account.password.create' : 'account.signIn')}
        </Button>
        {signUp !== 'closed' && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setCreating(!creating)
              setProblem(null)
            }}
          >
            {t(creating ? 'account.password.haveOne' : 'account.password.createInstead')}
          </Button>
        )}
      </div>
    </form>
  )
}

/** Changing the password, which signs out every other device of the account. */
export function ChangePasswordForm({
  email,
  busy,
  onSubmit,
}: {
  email: string
  busy: boolean
  onSubmit(password: string, newPassword: string): void
}) {
  const { t } = useTranslation('settings')
  const id = useId()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [problem, setProblem] = useState<'password' | 'short' | 'mismatch' | null>(null)

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    const found = !current
      ? 'password'
      : next.length < MIN_PASSWORD_CHARS
        ? 'short'
        : next !== again
          ? 'mismatch'
          : null
    setProblem(found)
    if (!found) onSubmit(current, next)
  }

  const fields = [
    ['password', t('account.password.current'), current, setCurrent, 'current-password'],
    ['short', t('account.password.new'), next, setNext, 'new-password'],
    ['mismatch', t('account.password.again'), again, setAgain, 'new-password'],
  ] as const
  return (
    <form className="flex w-full flex-col gap-4" onSubmit={submit} noValidate>
      {/* Password managers file the new password under the account's address. */}
      <input type="email" autoComplete="username" value={email} readOnly hidden />
      {fields.map(([kind, label, value, set, autoComplete]) => (
        <Field key={kind}>
          <FieldLabel htmlFor={`${id}-${kind}`}>{label}</FieldLabel>
          <Input
            id={`${id}-${kind}`}
            type="password"
            autoComplete={autoComplete}
            maxLength={MAX_PASSWORD_CHARS}
            value={value}
            disabled={busy}
            aria-invalid={problem === kind || undefined}
            aria-describedby={problem === kind ? `${id}-${kind}-error` : undefined}
            onChange={(event) => set(event.target.value)}
          />
          {problem === kind && (
            <FieldError id={`${id}-${kind}-error`}>
              {t(`account.password.problems.${kind}`, { count: MIN_PASSWORD_CHARS })}
            </FieldError>
          )}
        </Field>
      ))}
      <div>
        <Button type="submit" disabled={busy}>
          {busy && <Spinner data-icon="inline-start" />}
          {t('account.password.change')}
        </Button>
      </div>
    </form>
  )
}
