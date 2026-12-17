import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { signInFailure, type AccountClient } from '@shared/account-api'
import { changePassword } from '@shared/account-password'
import { BrandIcon } from '@renderer/components/brand'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { ChangePasswordForm } from '@renderer/features/account/password-form'
import { currentLocale } from '@renderer/lib/i18n'
import type { HostedAccount } from './account'

/**
 * The account page of a self-hosted service, where the app's "Manage account" and "Manage devices"
 * lead: every sign-in of the account, each with a way to end it, and the password.
 */
export function AccountPage({ account, email }: { account: HostedAccount; email: string }) {
  const { t } = useTranslation('web')
  const { t: ts } = useTranslation('settings')
  const [clients, setClients] = useState<AccountClient[] | 'failed' | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [passwordChanges, setPasswordChanges] = useState(0)
  const [result, setResult] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null)

  const load = useCallback(async (): Promise<AccountClient[] | 'failed'> => {
    const token = await account.accessToken()
    if (!token || !account.service) return 'failed'
    return account.service.clients(token).catch(() => 'failed' as const)
  }, [account])

  useEffect(() => {
    let shown = true
    void load().then((next) => {
      if (shown) setClients(next)
    })
    return () => {
      shown = false
    }
  }, [load])

  const run = async (name: string, work: (token: string) => Promise<void>): Promise<void> => {
    setBusy(name)
    setResult(null)
    try {
      const token = await account.accessToken()
      if (!token) return
      await work(token)
      setClients(await load())
    } catch (error) {
      const failure = signInFailure(error)
      setResult({
        tone: 'warning',
        text: ts(`account.failures.${failure === 'local' ? 'service' : failure}`),
      })
    } finally {
      setBusy(null)
    }
  }

  const { service } = account
  return (
    <main className="flex min-h-dvh justify-center bg-app px-5 py-10 text-primary">
      <div className="flex w-full max-w-md flex-col gap-8">
        <div className="flex flex-col items-start gap-4">
          <BrandIcon size={48} />
          <h1 className="text-xl font-semibold">{t('hosted.manage.title')}</h1>
          <p className="text-sm text-secondary">{t('hosted.manage.signedInAs', { email })}</p>
          <div className="flex flex-wrap gap-2">
            <a href="/" className={buttonVariants({ variant: 'default' })}>
              {t('hosted.manage.open')}
            </a>
            <Button
              variant="ghost"
              disabled={busy !== null}
              onClick={() => void account.signOut().then(() => location.reload())}
            >
              {ts('account.signOut')}
            </Button>
          </div>
        </div>

        {result && (
          <Alert variant={result.tone === 'warning' ? 'warning' : 'default'}>
            <AlertDescription>{result.text}</AlertDescription>
          </Alert>
        )}

        <Section title={t('hosted.manage.devices')} hint={t('hosted.manage.devicesHint')}>
          {clients === null ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : clients === 'failed' ? (
            <p className="text-sm text-secondary">{t('hosted.manage.devicesFailed')}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {clients.map((client) => (
                <li
                  key={client.id}
                  className="flex items-center justify-between gap-3 rounded-xl bg-card px-4 py-3 shadow-card"
                >
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate text-sm font-medium">{client.name}</span>
                    <span className="truncate text-xs text-secondary">
                      {client.current
                        ? t('hosted.manage.current')
                        : [
                            client.os,
                            t('hosted.manage.used', {
                              date: new Intl.DateTimeFormat(currentLocale(), {
                                dateStyle: 'medium',
                              }).format(client.lastUsedAt),
                            }),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                    </span>
                  </div>
                  {!client.current && service && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      aria-label={t('hosted.manage.endNamed', { name: client.name })}
                      onClick={() =>
                        void run(client.id, (token) => service.endClient(token, client.id))
                      }
                    >
                      {t('hosted.manage.end')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>

        {service && (
          <Section title={ts('account.password.change')} hint={ts('account.password.changeHint')}>
            <ChangePasswordForm
              key={passwordChanges}
              email={email}
              busy={busy === 'password'}
              onSubmit={(password, newPassword) =>
                void run('password', async (token) => {
                  await changePassword(service, token, { email, password, newPassword })
                  setResult({ tone: 'success', text: ts('account.password.changed') })
                  setPasswordChanges((count) => count + 1)
                })
              }
            />
          </Section>
        )}
      </div>
    </main>
  )
}

function Section({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="text-sm text-secondary">{hint}</p>
      </div>
      {children}
    </section>
  )
}
