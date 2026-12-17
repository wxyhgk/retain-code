import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { toast } from '@renderer/components/ui/toast'
import { PaneSpinner } from '@renderer/features/shell/panel-button'
import { errorMessage, host } from '@renderer/lib/host'
import { refreshFiles } from '@renderer/stores/files'
import type { MergedFileSearch } from './multi-root'
import { nameOf } from './paths'

/** Above the lines a search found: whether case matters, and replacing the text in all of them. */
export function ReplaceBar({
  projectPath,
  query,
  matchCase,
  onMatchCase,
  result,
  onReplaced,
}: {
  projectPath: string
  query: string
  matchCase: boolean
  onMatchCase: (matchCase: boolean) => void
  /** What the search found, or null while it runs. */
  result: MergedFileSearch | null
  onReplaced: () => void
}) {
  const { t } = useTranslation(['files', 'common'])
  const [replacement, setReplacement] = useState('')
  const [asking, setAsking] = useState(false)
  const [replacing, setReplacing] = useState(false)

  const byRoot = new Map<string, Set<string>>()
  for (const { root, path } of result?.matches ?? []) {
    byRoot.set(root.path, (byRoot.get(root.path) ?? new Set()).add(path))
  }
  const files = [...byRoot.values()].reduce((sum, paths) => sum + paths.size, 0)
  const ready = !replacing && files > 0 && !result?.truncated && replacement !== query

  const replace = async (): Promise<void> => {
    setAsking(false)
    setReplacing(true)
    let [replaced, changed] = [0, 0]
    const failed: string[] = []
    try {
      for (const [root, paths] of byRoot) {
        const done = await host('files.replace', {
          projectPath: root,
          paths: [...paths],
          query,
          replacement,
          matchCase,
        })
        replaced += done.replaced
        changed += done.files
        failed.push(...done.failed)
      }
      toast(
        t('replace.done', { count: replaced, files: t('replace.files', { count: changed }) }),
        undefined,
        failed.length > 0
          ? {
              tone: 'warning',
              description: t('replace.failed', {
                names: failed.slice(0, 5).map(nameOf).join(', '),
              }),
            }
          : {},
      )
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setReplacing(false)
      for (const root of byRoot.keys()) refreshFiles(root)
      refreshFiles(projectPath)
      onReplaced()
    }
  }

  return (
    <form
      className="kp-replace"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready) setAsking(true)
      }}
    >
      <div className="kp-find kp-find--rail">
        <input
          value={replacement}
          onChange={(event) => setReplacement(event.target.value)}
          placeholder={t('replace.placeholder')}
          aria-label={t('replace.placeholder')}
          spellCheck={false}
        />
        <div className="kp-find__modes">
          <button
            type="button"
            className="kp-find__mode"
            aria-pressed={matchCase}
            aria-label={t('replace.matchCase')}
            title={t('replace.matchCase')}
            onClick={() => onMatchCase(!matchCase)}
          >
            Aa
          </button>
        </div>
      </div>
      <button
        type="submit"
        className="kp-replace__all"
        disabled={!ready}
        title={result?.truncated ? t('replace.tooMany') : undefined}
      >
        {replacing ? <PaneSpinner /> : t('replace.all')}
      </button>
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent className="sm:max-w-[400px]">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('replace.ask', { count: files })}</AlertDialogTitle>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {replacement
                ? t('replace.change', { query, replacement, versions: t('replace.versions') })
                : t('replace.remove', { query, versions: t('replace.versions') })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void replace()}>{t('replace.all')}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  )
}
