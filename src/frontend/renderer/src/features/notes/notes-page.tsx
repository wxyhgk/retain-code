// The Notes page: the user's RetainNote, whole, over the main area. Its server is found or
// started when the page opens; the first time, the user says which folder RetainNote is in.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/affect/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Glyph, PanelButton, TopBar } from '@renderer/features/shell'
import { NoDrag } from '@renderer/features/shell/no-drag'
import { errorMessage } from '@renderer/lib/host'
import type { NotesOpened, NotesPageState } from '@shared/notes'
import { NOTES_ICON } from './icon'
import { NotesView } from './notes-view'
import './notes.css'

function Message({
  title,
  hint,
  busy,
  children,
}: {
  title: string
  hint?: ReactNode
  busy?: boolean
  children?: ReactNode
}) {
  return (
    <div className="k-notes__message" role={busy ? 'status' : undefined}>
      {busy ? (
        <Spinner className="size-5" aria-hidden role="presentation" />
      ) : (
        <span className="k-notes__tile">
          <Glyph icon={NOTES_ICON} size={24} />
        </span>
      )}
      <h2>{title}</h2>
      {hint && <div className="k-notes__hint">{hint}</div>}
      {children && <div className="k-notes__actions">{children}</div>}
    </div>
  )
}

export default function NotesPage() {
  const { t } = useTranslation('notes')
  // Null while RetainNote's server is looked for or starts.
  const [opened, setOpened] = useState<NotesOpened | null>(null)
  const [page, setPage] = useState<NotesPageState>('loading')
  const [loads, setLoads] = useState(0)
  const asked = useRef(0)

  const open = useCallback((reload: boolean) => {
    const id = ++asked.current
    void window.kettu.notes
      .open()
      .catch((error: unknown): NotesOpened => ({ failure: 'failed', message: errorMessage(error) }))
      .then((result) => {
        if (asked.current !== id) return
        setOpened(result)
        if (reload) setLoads((n) => n + 1)
      })
  }, [])

  useEffect(() => {
    open(false)
  }, [open])
  useEffect(() => window.kettu.notes.onState(setPage), [])

  const retry = (): void => {
    setOpened(null)
    setPage('loading')
    open(true)
  }
  const choose = (): void => {
    void window.kettu.notes
      .chooseFolder()
      .then((choice) => {
        if ('folder' in choice) retry()
        else if (choice.failure === 'not_retainnote') {
          toast(t('wrongFolder'), undefined, { tone: 'warning' })
        }
      })
      .catch((error: unknown) => toast(errorMessage(error)))
  }

  const url = opened && 'url' in opened ? opened.url : null
  return (
    <div className="k-notes">
      <TopBar className="k-notes__bar">
        <Glyph icon={NOTES_ICON} size={16} />
        <h1 className="k-notes__name">{t('title')}</h1>
        <span className="k-notes__gap" />
        {url && (
          <NoDrag>
            <PanelButton label={t('reload')} onClick={retry}>
              <Glyph icon={RefreshIcon} size={15} />
            </PanelButton>
          </NoDrag>
        )}
      </TopBar>
      <div className="k-notes__body">
        {url && <NotesView url={url} loads={loads} />}
        <Trouble opened={opened} page={page} onRetry={retry} onChoose={choose} />
      </div>
    </div>
  )
}

/** What stands in for the notes while they do not show. */
function Trouble({
  opened,
  page,
  onRetry,
  onChoose,
}: {
  opened: NotesOpened | null
  page: NotesPageState
  onRetry: () => void
  onChoose: () => void
}) {
  const { t } = useTranslation('notes')
  if (opened === null) return <Message busy title={t('starting')} />
  const chooseAgain = (
    <Button variant="secondary" onClick={onChoose}>
      {t('chooseOther')}
    </Button>
  )
  if ('url' in opened) {
    if (page === 'ready') return null
    if (page === 'loading') return <Message busy title={t('loading')} />
    return (
      <Message title={t('pageFailed')} hint={t('pageFailedHint')}>
        <Button onClick={onRetry}>{t('retry')}</Button>
      </Message>
    )
  }
  switch (opened.failure) {
    case 'no_folder':
      return (
        <Message title={t('setUp')} hint={t('setUpHint')}>
          <Button onClick={onChoose}>{t('choose')}</Button>
        </Message>
      )
    case 'not_retainnote':
      return (
        <Message title={t('gone')} hint={t('goneHint')}>
          <Button onClick={onChoose}>{t('choose')}</Button>
        </Message>
      )
    default:
      return (
        <Message
          title={t('failed')}
          hint={
            opened.message ? <pre className="k-notes__log">{opened.message}</pre> : t('failedHint')
          }
        >
          {chooseAgain}
          <Button onClick={onRetry}>{t('retry')}</Button>
        </Message>
      )
  }
}
