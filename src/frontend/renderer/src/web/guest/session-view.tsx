// The session a guest watches: its entries, what waits, and the field to write in for one who may.

import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { MAX_GUEST_TEXT } from '@shared/guest'
import { Button } from '@renderer/components/ui/button'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@renderer/components/ui/message-scroller'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { useGuestViewStore } from '@renderer/stores/guest-view'
import { whyOf, type GuestClient } from './client'
import { EntryRow } from './entries'

const COLUMN = 'mx-auto w-full max-w-[calc(46rem*var(--ui-scale))] px-4'

/** The bar over the page: what shows, what it is doing, and whether the host is reached. */
export function GuestHeader({
  client,
  title,
  children,
}: {
  client: GuestClient
  title: string
  children?: ReactNode
}) {
  const { t } = useTranslation('share')
  const connected = useGuestViewStore((s) => s.connected)
  const status = useGuestViewStore((s) => s.view?.state.status)
  const line = !connected
    ? t('guest.reconnecting')
    : status && status !== 'idle'
      ? t(`guest.status.${status}`)
      : null
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
      {children}
      <h1 className="min-w-0 truncate font-medium" dir="auto" title={title}>
        {title}
      </h1>
      <span className="min-w-0 flex-1 truncate text-small text-tertiary" aria-live="polite">
        {line}
      </span>
      <Button variant="ghost" size="sm" onClick={() => void client.leave()}>
        {t('guest.leave')}
      </Button>
    </header>
  )
}

export function SessionView({ client }: { client: GuestClient }) {
  const { t } = useTranslation('share')
  const title = useGuestViewStore((s) => s.view?.state.title)
  return (
    <main className="flex h-dvh flex-col bg-app text-primary">
      <GuestHeader client={client} title={title || t('untitled')} />
      <SessionBody client={client} />
    </main>
  )
}

export function SessionBody({ client }: { client: GuestClient }) {
  const { t } = useTranslation('share')
  const sessionId = useGuestViewStore((s) => s.sessionId)
  const loaded = useGuestViewStore((s) => s.view !== null)
  const failed = useGuestViewStore((s) => s.failed)
  if (!loaded) {
    return (
      <Centered>
        {failed ? (
          <>
            <p>{t('guest.failed')}</p>
            <Button variant="outline" size="sm" onClick={() => client.retry()}>
              {t('guest.retry')}
            </Button>
          </>
        ) : (
          <Spinner aria-label={t('guest.loading')} />
        )}
      </Centered>
    )
  }
  return (
    <>
      <Entries key={sessionId} client={client} />
      <Foot key={`foot:${sessionId}`} client={client} />
    </>
  )
}

export function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-small text-secondary">
      {children}
    </div>
  )
}

function Entries({ client }: { client: GuestClient }) {
  const { t } = useTranslation('share')
  const entries = useGuestViewStore((s) => s.view?.entries)
  const older = useGuestViewStore((s) => s.view?.older ?? null)
  const [loading, setLoading] = useState(false)
  if (!entries?.length) return <Centered>{t('guest.noEntries')}</Centered>
  const more = (): void => {
    setLoading(true)
    client
      .older()
      .catch(() => {})
      .finally(() => setLoading(false))
  }
  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="end">
      <MessageScroller className="min-h-0 flex-1">
        <MessageScrollerViewport preserveScrollOnPrepend>
          <MessageScrollerContent className={`${COLUMN} gap-4 py-6`}>
            {older !== null && (
              <Button
                variant="ghost"
                size="sm"
                className="self-center"
                disabled={loading}
                onClick={more}
              >
                {t(loading ? 'guest.loading' : 'guest.older')}
              </Button>
            )}
            {entries.map((entry) => (
              <MessageScrollerItem key={entry.id} messageId={entry.id}>
                <EntryRow client={client} entry={entry} />
              </MessageScrollerItem>
            ))}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton aria-label={t('guest.latest')} />
      </MessageScroller>
    </MessageScrollerProvider>
  )
}

/** Under the entries: the messages that wait, then the field, or that this guest only watches. */
function Foot({ client }: { client: GuestClient }) {
  const { t } = useTranslation('share')
  const sessionId = useGuestViewStore((s) => s.sessionId)
  const queued = useGuestViewStore((s) => s.view?.state.queued)
  const held = useGuestViewStore((s) => s.view?.state.held)
  const maySend = useGuestViewStore((s) => s.welcome?.rights.send === true)
  const waiting = [
    ...(queued ?? []).map(({ text }) => ({ text, label: t('guest.queued') })),
    ...(held ?? []).map(({ text }) => ({ text, label: t('guest.held') })),
  ]
  return (
    <footer className={`${COLUMN} flex shrink-0 flex-col gap-2 pt-2 pb-4`}>
      {waiting.length > 0 && (
        <ul className="flex max-h-32 flex-col gap-1 overflow-y-auto text-small">
          {waiting.map(({ text, label }, index) => (
            <li key={index} className="flex min-w-0 items-baseline gap-3">
              <span className="min-w-0 flex-1 truncate" dir="auto" title={text}>
                {text}
              </span>
              <span className="shrink-0 text-tertiary">{label}</span>
            </li>
          ))}
        </ul>
      )}
      {maySend ? (
        <Composer
          send={async (text, requestId) => {
            if (sessionId) await client.request('guest.send', { sessionId, text, requestId })
          }}
        />
      ) : (
        <p className="text-center text-small text-tertiary">{t('guest.watching')}</p>
      )}
    </footer>
  )
}

/** The field a guest writes in. A message that did not go stays in it. */
export function Composer({
  autoFocus = false,
  send,
}: {
  autoFocus?: boolean
  send(text: string, requestId: string): Promise<void>
}) {
  const { t } = useTranslation('share')
  const connected = useGuestViewStore((s) => s.connected)
  const [text, setText] = useState('')
  // One id for a message until it is taken, so a try whose answer was lost sends it once.
  const [requestId, setRequestId] = useState(newId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ready = connected && !busy && text.trim() !== ''

  const submit = async (): Promise<void> => {
    if (!ready) return
    setBusy(true)
    setError(null)
    try {
      await send(text.trim(), requestId)
      setText('')
      setRequestId(newId())
    } catch (caught) {
      setError(t('guest.sendFailed', { why: t(`guest.why.${whyOf(caught)}`) }))
    } finally {
      setBusy(false)
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    const { isComposing, keyCode } = event.nativeEvent
    if (event.key !== 'Enter' || event.shiftKey || isComposing || keyCode === 229) return
    event.preventDefault()
    void submit()
  }

  return (
    <div className="flex flex-col gap-2">
      {error && (
        <p role="alert" className="text-small wrap-anywhere text-danger">
          {error}
        </p>
      )}
      <div className="flex items-end gap-2">
        <Textarea
          value={text}
          rows={1}
          dir="auto"
          autoFocus={autoFocus}
          maxLength={MAX_GUEST_TEXT}
          placeholder={t('guest.placeholder')}
          aria-label={t('guest.placeholder')}
          className="max-h-48 min-h-(--button-height) flex-1 resize-none"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <Button disabled={!ready} onClick={() => void submit()}>
          {t('guest.send')}
        </Button>
      </div>
    </div>
  )
}

// `crypto.randomUUID` is missing on a page a host serves over plain HTTP.
function newId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}
