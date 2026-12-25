import { useState, type FormEvent } from 'react'
import { AlertCircleIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { MAX_SHARE_PASSWORD } from '@shared/remote/share'
import { BrandIcon } from '@renderer/components/brand'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Field, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { Spinner } from '@renderer/components/ui/spinner'
import { downloadFile } from '../media'

export type SnapshotFound =
  | { state: 'open'; html: string }
  /** `open` resolves to null for a wrong password. */
  | { state: 'locked'; open: (password: string) => Promise<string | null> }
  | { state: 'bad-link' | 'gone' | 'offline' }

export function SnapshotPage({ found, retry }: { found: SnapshotFound; retry: () => void }) {
  const [html, setHtml] = useState(found.state === 'open' ? found.html : null)
  return html === null ? (
    <Closed found={found} retry={retry} opened={setHtml} />
  ) : (
    <Opened html={html} />
  )
}

function Opened({ html }: { html: string }) {
  const { t } = useTranslation('share')
  return (
    <main className="flex h-dvh flex-col bg-app text-primary">
      <div className="flex shrink-0 items-center gap-3 border-b px-4 py-2">
        <BrandIcon size={20} />
        <h1 className="min-w-0 flex-1 truncate text-small text-secondary">
          {t('snapshot.view.title')}
        </h1>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => downloadFile(new Blob([html], { type: 'text/html' }), 'snapshot.html')}
        >
          {t('snapshot.view.download')}
        </Button>
      </div>
      <iframe
        // It has no origin, runs nothing and reaches nothing of this page; its links open in a tab
        // of their own, which is all it may do.
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        title={t('snapshot.view.title')}
        srcDoc={html}
        className="min-h-0 w-full flex-1"
      />
    </main>
  )
}

function Closed({
  found,
  retry,
  opened,
}: {
  found: SnapshotFound
  retry: () => void
  opened: (html: string) => void
}) {
  const { t } = useTranslation('share')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [wrong, setWrong] = useState(false)

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (found.state !== 'locked' || busy || password.trim() === '') return
    setBusy(true)
    setWrong(false)
    void found
      .open(password)
      .catch(() => null)
      .then((html) => {
        if (html !== null) return opened(html)
        setWrong(true)
        setBusy(false)
      })
  }

  const { state } = found
  const problem = state === 'locked' ? (wrong ? 'wrong' : null) : state === 'open' ? null : state
  return (
    <main className="flex min-h-dvh items-center justify-center bg-app px-5 py-10 text-primary">
      <div className="flex w-full max-w-[calc(24rem*var(--ui-scale))] flex-col gap-6">
        <div className="flex flex-col items-start gap-4">
          <BrandIcon size={48} />
          <h1 className="text-xl font-semibold">{t('snapshot.view.title')}</h1>
          {state === 'locked' && (
            <p className="text-sm text-secondary">{t('snapshot.view.locked')}</p>
          )}
        </div>
        {problem && (
          <Alert variant="warning">
            <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
            <AlertDescription>{t(`snapshot.view.${problem}`)}</AlertDescription>
          </Alert>
        )}
        {state === 'offline' && (
          <Button variant="outline" onClick={retry}>
            {t('snapshot.view.retry')}
          </Button>
        )}
        {state === 'locked' && (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <Field>
              <FieldLabel htmlFor="snapshot-password">{t('snapshot.view.password')}</FieldLabel>
              <Input
                id="snapshot-password"
                type="password"
                value={password}
                maxLength={MAX_SHARE_PASSWORD}
                autoComplete="off"
                autoFocus
                disabled={busy}
                onChange={(event) => setPassword(event.target.value)}
              />
            </Field>
            <Button type="submit" disabled={busy || password.trim() === ''}>
              {busy && <Spinner data-icon="inline-start" />}
              {t(busy ? 'snapshot.view.opening' : 'snapshot.view.open')}
            </Button>
          </form>
        )}
      </div>
    </main>
  )
}
