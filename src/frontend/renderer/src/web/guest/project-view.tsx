// A shared project: its sessions and files beside what is open of them. On a narrow window the
// list and what it opened take turns.

import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { GuestFile } from '@shared/guest'
import { GlideList } from '@renderer/components/glide-list'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { cn } from '@renderer/lib/utils'
import { useGuestViewStore } from '@renderer/stores/guest-view'
import type { GuestClient } from './client'
import { Centered, Composer, GuestHeader, SessionBody } from './session-view'

type Open = { kind: 'session' } | { kind: 'new' } | { kind: 'file'; path: string } | null

const ROW =
  'relative flex min-h-row w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left focus-ring aria-current:bg-selected'

export function ProjectView({ client }: { client: GuestClient }) {
  const { t } = useTranslation('share')
  const [tab, setTab] = useState<'sessions' | 'files'>('sessions')
  const [open, setOpen] = useState<Open>(null)
  const sessionId = useGuestViewStore((s) => s.sessionId)
  const title = useGuestViewStore((s) => s.view?.state.title)
  const maySend = useGuestViewStore((s) => s.welcome?.rights.send === true)
  // The session left the project, or the right to start one was taken back.
  const shown =
    (open?.kind === 'session' && !sessionId) || (open?.kind === 'new' && !maySend) ? null : open

  const heading =
    shown?.kind === 'session'
      ? title || t('untitled')
      : shown?.kind === 'new'
        ? t('guest.newSession')
        : (shown?.path ?? t(`guest.${tab}`))

  return (
    <main className="flex h-dvh flex-col bg-app text-primary">
      <GuestHeader client={client} title={heading}>
        {shown && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="sm:hidden"
            aria-label={t('guest.back')}
            onClick={() => setOpen(null)}
          >
            <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={1.9} aria-hidden />
          </Button>
        )}
      </GuestHeader>
      <div className="flex min-h-0 flex-1">
        <nav
          className={cn(
            'min-h-0 w-full shrink-0 flex-col gap-2 p-2 sm:flex sm:w-64 sm:border-r',
            shown ? 'hidden' : 'flex',
          )}
        >
          <SegmentedControl
            value={tab}
            aria-label={t(`guest.${tab}`)}
            segments={[
              { value: 'sessions', label: t('guest.sessions') },
              { value: 'files', label: t('guest.files') },
            ]}
            onChange={setTab}
          />
          {tab === 'files' ? (
            <Files
              client={client}
              current={shown?.kind === 'file' ? shown.path : null}
              onOpen={(path) => setOpen({ kind: 'file', path })}
            />
          ) : (
            <Sessions
              current={shown?.kind === 'session' ? sessionId : null}
              onOpen={(id) => {
                client.watch(id)
                setOpen({ kind: 'session' })
              }}
              onNew={maySend ? () => setOpen({ kind: 'new' }) : null}
            />
          )}
        </nav>
        <section
          className={cn('min-h-0 min-w-0 flex-1 flex-col sm:flex', shown ? 'flex' : 'hidden')}
        >
          {shown?.kind === 'session' && <SessionBody client={client} />}
          {shown?.kind === 'file' && (
            <FileText key={shown.path} client={client} path={shown.path} />
          )}
          {shown?.kind === 'new' && (
            <div className="mx-auto flex w-full max-w-[calc(46rem*var(--ui-scale))] flex-1 flex-col justify-end p-4">
              <Composer
                autoFocus
                send={async (text, requestId) => {
                  const started = await client.request('guest.start', { text, requestId })
                  client.watch(started.sessionId)
                  setOpen({ kind: 'session' })
                }}
              />
            </div>
          )}
        </section>
      </div>
    </main>
  )
}

function Sessions({
  current,
  onOpen,
  onNew,
}: {
  current: string | null
  onOpen(id: string): void
  onNew: (() => void) | null
}) {
  const { t } = useTranslation('share')
  const sessions = useGuestViewStore((s) => s.sessions)
  return (
    <GlideList rows="[data-row]" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {onNew && (
        <button type="button" data-row="" className={ROW} onClick={onNew}>
          <span className="truncate">{t('guest.newSession')}</span>
        </button>
      )}
      {sessions?.length === 0 && <Centered>{t('guest.noSessions')}</Centered>}
      {sessions?.map(({ id, title, status }) => (
        <button
          key={id}
          type="button"
          data-row=""
          className={ROW}
          aria-current={id === current || undefined}
          onClick={() => onOpen(id)}
        >
          <span className="min-w-0 flex-1 truncate" dir="auto" title={title}>
            {title || t('untitled')}
          </span>
          {status !== 'idle' && (
            <span
              className={cn(
                'shrink-0 text-small',
                status === 'asking'
                  ? 'text-attention'
                  : status === 'failed'
                    ? 'text-danger'
                    : 'text-tertiary',
              )}
            >
              {t(`guest.status.${status}`)}
            </span>
          )}
        </button>
      ))}
    </GlideList>
  )
}

/** What a request answered, asked again for another one and on `retry`. */
function useAnswer<T>(ask: () => Promise<T>): { value: T | null; failed: boolean; retry(): void } {
  const [answer, setAnswer] = useState<{ of: unknown; value: T | null } | null>(null)
  const [tries, setTries] = useState(0)
  useEffect(() => {
    let stale = false
    ask().then(
      (value) => !stale && setAnswer({ of: ask, value }),
      () => !stale && setAnswer({ of: ask, value: null }),
    )
    return () => {
      stale = true
    }
  }, [ask, tries])
  const current = answer?.of === ask ? answer : null
  return {
    value: current?.value ?? null,
    failed: current !== null && current.value === null,
    retry: () => {
      setAnswer(null)
      setTries(tries + 1)
    },
  }
}

function Waiting({ failed, retry }: { failed: boolean; retry(): void }) {
  const { t } = useTranslation('share')
  return (
    <Centered>
      {failed ? (
        <>
          <p>{t('guest.failed')}</p>
          <Button variant="outline" size="sm" onClick={retry}>
            {t('guest.retry')}
          </Button>
        </>
      ) : (
        <Spinner aria-label={t('guest.loading')} />
      )}
    </Centered>
  )
}

function Files({
  client,
  current,
  onOpen,
}: {
  client: GuestClient
  current: string | null
  onOpen(path: string): void
}) {
  const { t } = useTranslation('share')
  const [folder, setFolder] = useState('')
  const ask = useCallback(() => client.request('guest.files', { path: folder }), [client, folder])
  const { value: files, failed, retry } = useAnswer<GuestFile[]>(ask)
  const at = (name: string): string => (folder ? `${folder}/${name}` : name)
  return (
    <GlideList rows="[data-row]" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {folder && (
        <button
          type="button"
          data-row=""
          className={cn(ROW, 'text-secondary')}
          aria-label={t('guest.back')}
          onClick={() => setFolder(folder.slice(0, Math.max(0, folder.lastIndexOf('/'))))}
        >
          <HugeiconsIcon
            icon={ArrowLeft01Icon}
            strokeWidth={1.9}
            aria-hidden
            className="size-4 shrink-0"
          />
          <span className="min-w-0 truncate" title={folder}>
            {folder}
          </span>
        </button>
      )}
      {!files && <Waiting failed={failed} retry={retry} />}
      {files?.length === 0 && <Centered>{t('guest.emptyFolder')}</Centered>}
      {files?.map((file) => (
        <button
          key={file.name}
          type="button"
          data-row=""
          className={ROW}
          aria-current={at(file.name) === current || undefined}
          onClick={() => (file.folder ? setFolder(at(file.name)) : onOpen(at(file.name)))}
        >
          <span className="min-w-0 truncate" title={file.name}>
            {file.name}
            {file.folder && '/'}
          </span>
        </button>
      ))}
    </GlideList>
  )
}

function FileText({ client, path }: { client: GuestClient; path: string }) {
  const { t } = useTranslation('share')
  const ask = useCallback(() => client.request('guest.file', { path }), [client, path])
  const { value: file, failed, retry } = useAnswer(ask)
  if (!file) return <Waiting failed={failed} retry={retry} />
  if (file.text === null) return <Centered>{t('guest.noText')}</Centered>
  return (
    <pre
      tabIndex={0}
      className="min-h-0 flex-1 overflow-auto p-4 font-mono text-small whitespace-pre select-text"
    >
      {file.text}
    </pre>
  )
}
