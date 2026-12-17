import { useEffect, useEffectEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { FileContent, FileVersion } from '@shared/files'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Diff } from '@renderer/features/session/markdown'
import { fullTime, longAgo } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { getBuffer, type OpenFile } from '@renderer/stores/files'
import { nameOf } from './paths'

type TextContent = Extract<FileContent, { kind: 'text' }>

interface Target {
  projectPath: string
  file: OpenFile
  content: TextContent
}

/** What a file said before Kettu saved over it, each against its text now, to bring one back. */
export function FileVersionsDialog({
  open,
  onClose,
  ...target
}: Target & { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex h-[min(85vh,44rem)] w-4xl max-w-[90vw] flex-col gap-3 sm:max-w-[90vw]">
        {open && <Versions {...target} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  )
}

type Loaded<T> = { value: T } | { error: string } | null

/** What `read` answers, asked once. */
function useHostValue<T>(read: () => Promise<T>): Loaded<T> {
  const [loaded, setLoaded] = useState<Loaded<T>>(null)
  const ask = useEffectEvent(read)
  useEffect(() => {
    let gone = false
    ask().then(
      (value) => !gone && setLoaded({ value }),
      (error: unknown) => !gone && setLoaded({ error: errorMessage(error) }),
    )
    return () => {
      gone = true
    }
  }, [])
  return loaded
}

function Versions({ projectPath, file, content, onClose }: Target & { onClose: () => void }) {
  const { t } = useTranslation(['files', 'common'])
  const path = file.relativePath ?? file.path
  const at = { projectPath: file.root ?? projectPath, path }
  const versions = useHostValue<FileVersion[]>(() => host('files.versions', at))
  const [picked, setPicked] = useState<number | null>(null)
  const list = versions && 'value' in versions ? versions.value : []
  const shown = picked ?? list[0]?.at ?? null
  const now = (file.dirty && getBuffer(projectPath, file.path)?.state.sliceDoc()) || content.text

  return (
    <>
      <DialogTitle className="truncate pr-8 text-ui font-medium">
        {t('versions.title', { name: nameOf(path) })}
      </DialogTitle>
      {versions === null ? (
        <Skeleton className="min-h-0 w-full flex-1 rounded-lg" />
      ) : 'error' in versions ? (
        <p className="flex-1 text-ui text-danger">{versions.error}</p>
      ) : shown === null ? (
        <p className="flex flex-1 items-center justify-center px-6 text-center text-ui text-secondary">
          {t('versions.none')}
        </p>
      ) : (
        <div className="flex min-h-0 flex-1 gap-3 max-sm:flex-col">
          <ul
            aria-label={t('versions.list')}
            className="flex shrink-0 gap-0.5 overflow-auto sm:w-44 sm:flex-col"
          >
            {list.map((version) => (
              <li key={version.at}>
                <button
                  type="button"
                  aria-pressed={version.at === shown}
                  title={fullTime(version.at)}
                  className={cn(
                    'w-full rounded-md px-2.5 py-1.5 text-left text-ui whitespace-nowrap hover:bg-muted',
                    version.at === shown && 'bg-muted font-medium',
                  )}
                  onClick={() => setPicked(version.at)}
                >
                  {longAgo(version.at)}
                </button>
              </li>
            ))}
          </ul>
          <Version
            key={shown}
            read={() => host('files.versionText', { ...at, at: shown }).then(({ text }) => text)}
            path={path}
            now={now}
            onRestore={async (text) => {
              const { editBufferText } = await import('./code-editor')
              editBufferText(projectPath, file.path, content, text, path)
              onClose()
            }}
          />
        </div>
      )}
    </>
  )
}

function Version({
  read,
  path,
  now,
  onRestore,
}: {
  read: () => Promise<string>
  path: string
  now: string
  onRestore: (text: string) => void
}) {
  const { t } = useTranslation('files')
  const version = useHostValue(read)
  const text = version && 'value' in version ? version.value : null
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="min-h-0 flex-1 overflow-auto rounded-lg bg-code-block" data-selectable="">
        {version === null ? (
          <Skeleton className="h-full w-full rounded-lg" />
        ) : 'error' in version ? (
          <p className="p-3 text-ui text-danger">{version.error}</p>
        ) : version.value === now ? (
          <p className="p-3 text-ui text-secondary">{t('versions.same')}</p>
        ) : (
          <Diff path={path} oldText={now} newText={version.value} />
        )}
      </div>
      <DialogFooter className="items-center">
        <p className="mr-auto text-meta text-tertiary">{t('versions.hint')}</p>
        <Button
          disabled={text === null || text === now}
          onClick={() => text !== null && onRestore(text)}
        >
          {t('versions.restore')}
        </Button>
      </DialogFooter>
    </div>
  )
}
