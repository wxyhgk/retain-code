// Asks before worktrees are deleted, with the size of each and what is lost with them.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SAVED_COMMITS_DAYS } from '@shared/git'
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
import {
  DialogList,
  DialogListItem,
  DialogNote,
  DialogOption,
} from '@renderer/components/ui/dialog-parts'
import { commitsAtStake } from '@renderer/features/worktrees'
import { storageBytes } from '@renderer/lib/format'
import { sizeText, worktreeTitle } from './worktrees-text'
import type { WorktreeItem } from './worktrees-model'

export function DeleteWorktreesDialog({
  items,
  onCancel,
  onConfirm,
}: {
  items: WorktreeItem[] | null
  onCancel: () => void
  onConfirm: (items: WorktreeItem[], branches: boolean) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  // The last ones stay drawn while the dialog closes.
  const [shown, setShown] = useState<WorktreeItem[]>([])
  const [branches, setBranches] = useState(true)
  if (items !== null && items !== shown) {
    setShown(items)
    setBranches(true)
  }

  const states = shown.flatMap((item) => (item.checked ? [item.checked.state] : []))
  const files = states.reduce((sum, state) => sum + state.uncommitted, 0)
  const merged = states.filter((state) => state.merged && state.branchExists).length
  const stakes = states.map((state) => commitsAtStake(state))
  const lost = stakes.reduce((sum, stake) => sum + stake.lost.count, 0)
  const kept = stakes.reduce(
    (sum, stake) =>
      sum + stake.onBranch + stake.elsewhere.reduce((inner, { count }) => inner + count, 0),
    0,
  )
  const unknown = stakes.some((stake) => stake.unknown)

  return (
    <AlertDialog
      protected
      surface="confirm"
      open={items !== null}
      onOpenChange={(open) => !open && onCancel()}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('worktrees.confirm.title', { count: shown.length })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t('worktrees.confirm.body', { size: sizeText(shown, t) })}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <DialogList>
          {shown.map((item) => (
            <DialogListItem
              key={item.folder.path}
              meta={
                <span className="k-num">
                  {item.checked && item.checked.state.uncommitted > 0 && (
                    <span className="text-(--button-danger-fg)">
                      {t('worktrees.why.uncommitted', { count: item.checked.state.uncommitted })}
                      {' · '}
                    </span>
                  )}
                  {typeof item.bytes === 'number'
                    ? storageBytes(item.bytes)
                    : t('worktrees.noSize')}
                </span>
              }
            >
              <span title={item.folder.path}>{worktreeTitle(item, t)}</span>
            </DialogListItem>
          ))}
        </DialogList>

        {(files > 0 || lost > 0 || unknown) && (
          <DialogNote tone="danger">
            <div>
              {files > 0 && (
                <span className="block">{t('worktrees.confirm.files', { count: files })}</span>
              )}
              {lost > 0 && (
                <span className="block">
                  {t('worktrees.confirm.lost', { count: lost, days: SAVED_COMMITS_DAYS })}
                </span>
              )}
              {unknown && <span className="block">{t('worktrees.confirm.unknown')}</span>}
            </div>
          </DialogNote>
        )}
        {kept > 0 && (
          <DialogNote tone="info">{t('worktrees.confirm.kept', { count: kept })}</DialogNote>
        )}
        {merged > 0 && (
          <DialogOption
            checked={branches}
            onCheckedChange={setBranches}
            label={t('worktrees.confirm.branches', { count: merged })}
          />
        )}

        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => onConfirm(shown, branches)}>
            {t('worktrees.confirm.action', { count: shown.length })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
