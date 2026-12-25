// Makes a read-only snapshot of a session: the owner chooses the turns, sees the finished page, and
// then saves it as a file or puts it behind a link. Nothing leaves before it was shown.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { safeName } from '@shared/file-name'
import { newSharePassword } from '@shared/remote/share'
import type { SnapshotTurn } from '@shared/snapshot'
import { newSnapshotSecret, sealSnapshot, type SnapshotLinks } from '@shared/snapshot-link'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { exportWith } from '@renderer/features/artifacts/menu-entries'
import { bytes } from '@renderer/lib/format'
import { gzip } from '@renderer/lib/gzip'
import { errorMessage, host } from '@renderer/lib/host'
import { sessionTitle } from '@renderer/stores/sessions'
import { closeSnapshotDialog, useSnapshotsStore } from '@renderer/stores/snapshots'
import type { SnapshotFile } from './build'
import { LinkList, LinkOptions, MadeLink, Rows, Section, SwitchRow, type LinkChoice } from './links'
import { TurnList } from './turn-list'

const MAX_FILE_NAME = 120

export function SnapshotDialog() {
  const summary = useSnapshotsStore((s) => s.summary)
  const open = useSnapshotsStore((s) => s.open)
  if (!summary) return null
  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeSnapshotDialog()}>
      <DialogContent size="wide">
        <SnapshotForm key={`${summary.id}:${open}`} summary={summary} />
      </DialogContent>
    </Dialog>
  )
}

function useTurns(sessionId: string) {
  const [turns, setTurns] = useState<readonly SnapshotTurn[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tried, setTried] = useState(0)
  useEffect(() => {
    let current = true
    host('snapshots.turns', { sessionId }).then(
      (answer) => current && setTurns(answer.turns),
      (caught: unknown) => current && setError(errorMessage(caught)),
    )
    return () => {
      current = false
    }
  }, [sessionId, tried])
  const retry = () => {
    setError(null)
    setTried((n) => n + 1)
  }
  return { turns, error, retry }
}

function SnapshotForm({ summary }: { summary: SessionSummary }) {
  const { t } = useTranslation('share')
  const { turns, error: unread, retry } = useTurns(summary.id)
  // Null until the owner changes it: all of them.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null)
  const [tools, setTools] = useState(false)
  const [changes, setChanges] = useState(true)
  const [done, setDone] = useState<number | null>(null)
  const [file, setFile] = useState<SnapshotFile | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [links, setLinks] = useState<SnapshotLinks | null>(null)
  const making = useRef<AbortController | null>(null)

  const readLinks = useCallback(
    () => window.kettu.snapshots.links().then(setLinks, () => setLinks({ state: 'offline' })),
    [],
  )
  useEffect(() => {
    void readLinks()
    return () => making.current?.abort()
  }, [readLinks])

  const chosen = picked ?? new Set(turns?.map(({ id }) => id))
  const name = sessionTitle(summary) || t('untitled')

  const make = async (): Promise<void> => {
    if (!turns) return
    const controller = new AbortController()
    making.current = controller
    setError(null)
    setDone(0)
    try {
      const { buildSnapshot } = await import('./build')
      const wanted = turns.flatMap(({ id }) => (chosen.has(id) ? [id] : []))
      const choice = { turns: wanted, tools, changes }
      const made = await buildSnapshot(summary, choice, controller.signal, setDone)
      if (!controller.signal.aborted) setFile(made)
    } catch (caught) {
      if (!controller.signal.aborted) setError(errorMessage(caught))
    } finally {
      if (making.current === controller) setDone(null)
    }
  }
  const remove = async (id: string): Promise<void> => {
    const gone = await window.kettu.snapshots.remove(id).catch(() => false)
    toast(t(gone ? 'snapshot.removed' : 'snapshot.removeFailed'), undefined, {
      tone: gone ? 'success' : 'warning',
    })
    await readLinks()
  }

  if (file) {
    return <Preview file={file} links={links} published={readLinks} back={() => setFile(null)} />
  }
  const busy = done !== null
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('snapshot.title', { name })}</DialogTitle>
        <DialogDescription>{t('snapshot.intro')}</DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-4">
        {unread !== null ? (
          <div role="alert" className="flex min-w-0 items-center gap-3 rounded-lg bg-subtle p-3">
            <p className="min-w-0 flex-1 text-small text-danger">
              {t('snapshot.failed', { error: unread })}
            </p>
            <Button variant="outline" size="sm" onClick={retry}>
              {t('snapshot.retry')}
            </Button>
          </div>
        ) : turns === null ? (
          <div role="status" aria-label={t('snapshot.loading')} className="flex flex-col gap-2">
            {[0, 1, 2].map((row) => (
              <Skeleton key={row} className="h-12 rounded-lg" />
            ))}
          </div>
        ) : turns.length === 0 ? (
          <p className="rounded-lg bg-subtle px-3 py-2.5 text-small text-tertiary">
            {t('snapshot.empty')}
          </p>
        ) : (
          <Section
            title={t('snapshot.chosen', { count: chosen.size, total: turns.length })}
            end={
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy || chosen.size === turns.length}
                  onClick={() => setPicked(null)}
                >
                  {t('snapshot.all')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy || chosen.size === 0}
                  onClick={() => setPicked(new Set())}
                >
                  {t('snapshot.none')}
                </Button>
              </>
            }
          >
            <TurnList turns={turns} chosen={chosen} disabled={busy} change={setPicked} />
          </Section>
        )}
        <Rows>
          <SwitchRow
            title={t('snapshot.tools')}
            text={t('snapshot.toolsMeans')}
            on={tools}
            disabled={busy}
            change={setTools}
          />
          <SwitchRow
            title={t('snapshot.changes')}
            text={t('snapshot.changesMeans')}
            on={changes}
            disabled={busy}
            change={setChanges}
          />
        </Rows>
        {links?.state === 'ready' && links.links.length > 0 && (
          <LinkList links={links.links} remove={remove} />
        )}
        {links && links.state !== 'ready' && <LinksOff state={links.state} />}
        {error && (
          <p role="alert" className="text-small text-danger">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button
          variant="ghost"
          size="md"
          onClick={() => {
            if (!busy) return closeSnapshotDialog()
            making.current?.abort()
            setDone(null)
          }}
        >
          {t('snapshot.cancel')}
        </Button>
        <Button size="md" disabled={busy || chosen.size === 0} onClick={() => void make()}>
          {busy && <Spinner data-icon="inline-start" />}
          {busy ? t('snapshot.making', { done, total: chosen.size }) : t('snapshot.preview')}
        </Button>
      </DialogFooter>
    </>
  )
}

function LinksOff({ state }: { state: Exclude<SnapshotLinks['state'], 'ready'> }) {
  const { t } = useTranslation('share')
  return <p className="text-small text-pretty text-tertiary">{t(`snapshot.off.${state}`)}</p>
}

/** The finished page as others will see it, and what can be done with it. */
function Preview({
  file,
  links,
  published,
  back,
}: {
  file: SnapshotFile
  links: SnapshotLinks | null
  published: () => Promise<void>
  back: () => void
}) {
  const { t } = useTranslation('share')
  const [choice, setChoice] = useState<LinkChoice>({ days: 7, password: false })
  const [busy, setBusy] = useState(false)
  const [made, setMade] = useState<{ link: string; password: string | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { title, html, hidden } = file

  const save = (): void => {
    const fileName = `${safeName(Array.from(title).slice(0, MAX_FILE_NAME).join(''), 'snapshot')}.html`
    exportWith(
      title,
      async () => window.kettu.dialogs.exportFile(fileName, new TextEncoder().encode(html).buffer),
      {
        exporting: t('snapshot.save'),
        exported: t('snapshot.saved'),
        failed: (reason) => reason,
      },
    )
  }
  const publish = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const password = choice.password ? newSharePassword() : null
      const secret = newSnapshotSecret()
      const sealed = await sealSnapshot(await gzip(html), secret, password)
      const { days } = choice
      const upload = { ...secret, password, title, days, sealed }
      const answer = await window.kettu.snapshots.publish(upload)
      if (answer.ok) {
        setMade({ link: answer.link, password })
        void published()
      } else {
        const { reason } = answer
        const known = reason === 'too-large' || reason === 'full' || reason === 'failed'
        setError(known ? t(`snapshot.problem.${reason}`) : t(`snapshot.off.${reason}`))
      }
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          {t('snapshot.check', { size: bytes(new Blob([html]).size) })}{' '}
          {hidden > 0 ? t('snapshot.hidden', { count: hidden }) : t('snapshot.hiddenNone')}
        </DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-4">
        <iframe
          // It has no origin and may do nothing at all, not even open a link.
          sandbox=""
          referrerPolicy="no-referrer"
          title={title}
          srcDoc={html}
          className="h-[min(26rem,45vh)] w-full rounded-lg border bg-app"
        />
        {made ? (
          <MadeLink {...made} />
        ) : links?.state === 'ready' ? (
          <LinkOptions choice={choice} busy={busy} change={setChoice} />
        ) : (
          links && <LinksOff state={links.state} />
        )}
        {error && (
          <p role="alert" className="text-small text-pretty text-danger">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button variant="ghost" size="md" className="mr-auto" disabled={busy} onClick={back}>
          {t('snapshot.back')}
        </Button>
        <Button
          variant={links?.state === 'ready' ? 'outline' : 'default'}
          size="md"
          disabled={busy}
          onClick={save}
        >
          {t('snapshot.save')}
        </Button>
        {made ? (
          <Button size="md" onClick={closeSnapshotDialog}>
            {t('snapshot.close')}
          </Button>
        ) : (
          links?.state === 'ready' && (
            <Button size="md" disabled={busy} onClick={() => void publish()}>
              {busy && <Spinner data-icon="inline-start" />}
              {t(busy ? 'snapshot.publishing' : 'snapshot.link')}
            </Button>
          )
        )}
      </DialogFooter>
    </>
  )
}
