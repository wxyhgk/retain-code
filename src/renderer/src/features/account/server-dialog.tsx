import { useEffect, useId, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { SignInFailure } from '@shared/account'
import type { PasswordSignIn } from '@shared/account-password'
import type { AccountServerCheck } from '@shared/account-server'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Field, FieldDescription, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { Spinner } from '@renderer/components/ui/spinner'
import { closeServerDialog, useAccountStore } from '@renderer/stores/account'
import { PasswordForm } from './password-form'

type Found = Extract<AccountServerCheck, { state: 'ok' }>
type Problem =
  | { kind: 'server'; reason: Extract<AccountServerCheck, { state: 'failed' }>['reason'] }
  | { kind: 'sign-in'; failure: SignInFailure }

/** Signing in to a self-hosted account service: its address first, then the password. */
export function AccountServerDialog() {
  const open = useAccountStore((s) => s.serverDialog)
  return (
    <Dialog
      protected
      surface="sign-in"
      open={open}
      onOpenChange={(next) => {
        if (!next) closeServerDialog()
      }}
    >
      {open && <ServerDialogBody />}
    </Dialog>
  )
}

function ServerDialogBody() {
  const { t } = useTranslation('settings')
  const id = useId()
  const server = useAccountStore((s) => s.server)
  const known = server?.own ? server.url : ''
  const [address, setAddress] = useState(known)
  const [found, setFound] = useState<Found | null>(null)
  const [busy, setBusy] = useState(known !== '')
  const [letIn, setLetIn] = useState(true)
  const [problem, setProblem] = useState<Problem | null>(null)

  const take = (result: AccountServerCheck): void => {
    if (result.state === 'ok') setFound(result)
    else setProblem({ kind: 'server', reason: result.reason })
    setBusy(false)
  }

  // The server in use needs no typing: its form shows at once.
  useEffect(() => {
    if (!known) return
    let shown = true
    void window.kettu.account.server?.check(known).then((result) => {
      if (shown) take(result)
    })
    return () => {
      shown = false
    }
  }, [known])

  const check = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy || !address.trim()) return
    setBusy(true)
    setProblem(null)
    const result = await window.kettu.account.server!.check(address)
    take(result)
  }

  const signIn = async (form: PasswordSignIn): Promise<void> => {
    if (!found) return
    setBusy(true)
    setProblem(null)
    try {
      const result = await window.kettu.account.server!.signIn(found.url, form, letIn)
      if (result.state === 'failed') return setProblem({ kind: 'sign-in', failure: result.failure })
      closeServerDialog()
      if (result.state === 'restart') await window.kettu.account.server!.restart()
    } catch (error) {
      console.error('Could not sign in with a password', error)
      setProblem({ kind: 'sign-in', failure: 'service' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{t('account.server.title')}</DialogTitle>
        <DialogDescription>
          {found
            ? t('account.server.at', { server: new URL(found.url).host })
            : t('account.server.intro')}
        </DialogDescription>
      </DialogHeader>

      {problem && (
        <Alert variant="warning">
          <AlertDescription>
            {problem.kind === 'server'
              ? t(`account.server.problems.${problem.reason}`)
              : t(`account.failures.${problem.failure === 'local' ? 'service' : problem.failure}`)}
          </AlertDescription>
        </Alert>
      )}

      {found ? (
        <>
          <PasswordForm
            signUp={found.signUp}
            busy={busy}
            onSubmit={(form) => void signIn(form)}
            extra={
              <label className="flex items-start gap-2.5 text-sm" htmlFor={`${id}-let`}>
                <Checkbox
                  id={`${id}-let`}
                  checked={letIn}
                  disabled={busy}
                  onCheckedChange={(next) => setLetIn(next === true)}
                />
                <span className="flex flex-col gap-0.5">
                  <span>{t('account.server.letIn')}</span>
                  <span className="text-xs text-secondary">{t('account.server.letInHint')}</span>
                </span>
              </label>
            }
          />
          {found.url !== server?.url && (
            <p className="text-xs text-secondary">{t('account.server.restarts')}</p>
          )}
        </>
      ) : (
        <form className="flex flex-col gap-4" onSubmit={(event) => void check(event)}>
          <Field>
            <FieldLabel htmlFor={`${id}-address`}>{t('account.server.address')}</FieldLabel>
            <Input
              id={`${id}-address`}
              autoFocus
              autoComplete="url"
              spellCheck={false}
              placeholder="https://kettu.example.com"
              value={address}
              disabled={busy || server?.fixed === true}
              onChange={(event) => setAddress(event.target.value)}
            />
            <FieldDescription className="text-xs">
              {t('account.server.addressHint')}
            </FieldDescription>
          </Field>
          <div>
            <Button type="submit" disabled={busy || !address.trim()}>
              {busy && <Spinner data-icon="inline-start" />}
              {t('account.server.continue')}
            </Button>
          </div>
        </form>
      )}
    </DialogContent>
  )
}
