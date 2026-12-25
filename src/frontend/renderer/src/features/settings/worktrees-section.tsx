import { useMemo, useState } from 'react'
import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  Folder01Icon,
  GitBranchIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { WORKTREE_UNUSED_DAYS } from '@shared/worktree-cleanup'
import { Icon } from '@renderer/components/affect/app-shell'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { commitsAtStake, toastRemoval } from '@renderer/features/worktrees'
import { basename, fullTime, mediumAgo, storageBytes } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { useHostScope } from '@renderer/stores/host-scope'
import { findProjectForPath, useProjectsStore } from '@renderer/stores/projects'
import { IconAction, Pill, SetButton } from './controls'
import { EmptyCard, Notice } from './rows'
import { attachWorktreesGlide } from './settings-glide'
import { DeleteWorktreesDialog } from './worktrees-delete-dialog'
import { sizeText, worktreeTitle } from './worktrees-text'
import {
  canPick,
  sizeOf,
  useWorktrees,
  verdictOf,
  WORKTREE_VERDICTS,
  type WorktreeItem,
} from './worktrees-model'

/**
 * Settings > Storage > Worktrees: every worktree on the computer by whether it can go, with its
 * size. A click picks one, and nothing is deleted before the dialog says what goes with it.
 */
export function WorktreesSection() {
  const { hostId } = useHostScope()
  return <WorktreesBody key={hostId ?? 'local'} hostId={hostId} />
}

function WorktreesBody({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation(['settings', 'common'])
  const view = useWorktrees(hostId)
  const { items, phase, leaving } = view
  const now = useNow()
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [asking, setAsking] = useState<WorktreeItem[] | null>(null)

  const groups = useMemo(
    () =>
      WORKTREE_VERDICTS.map((verdict) => ({
        verdict,
        items: items.filter((item) => verdictOf(item, now) === verdict),
      })).filter((group) => group.items.length > 0),
    [items, now],
  )
  const picked = items.filter((item) => selected.has(item.folder.path) && canPick(item))

  if (phase === 'unsupported') {
    return <EmptyCard title={t('worktrees.tooOld')} hint={t('worktrees.tooOldHint')} />
  }
  if (phase === 'failed') {
    return (
      <Notice
        variant="error"
        title={t('worktrees.failed')}
        action={<SetButton onClick={view.reload}>{t('common:actions.retry')}</SetButton>}
      >
        {view.error}
      </Notice>
    )
  }
  if (phase === 'loading') return <LoadingRows checked={view.checked} total={items.length} />
  if (items.length === 0) {
    return <EmptyCard title={t('worktrees.emptyTitle')} hint={t('worktrees.emptyHint')} />
  }

  const pick = (paths: readonly string[], on: boolean) =>
    setSelected((before) => {
      const next = new Set(before)
      for (const path of paths) {
        if (on) next.add(path)
        else next.delete(path)
      }
      return next
    })

  const remove = async (chosen: WorktreeItem[], branches: boolean) => {
    setAsking(null)
    const { removed, stayed, saved } = await view.remove(chosen, branches)
    setSelected(new Set())
    if (removed.length > 0) {
      toastRemoval({
        text: t('worktrees.done', {
          count: removed.length,
          size: storageBytes(sizeOf(removed).bytes),
        }),
        ...(saved.length > 0 ? { saved } : {}),
      })
    }
    if (stayed) toast(t('worktrees.stayed', stayed))
  }

  return (
    <div className="k-ar">
      <div className="k-ar-gh">
        <span className="k-ar-gh__count k-num">
          {t('worktrees.summary', { count: items.length, size: sizeText(items, t) })}
        </span>
        <span className="k-ar-sp" />
        <SetButton
          variant="ghost"
          size="sm"
          disabled={leaving !== null}
          icon={<Icon icon={RefreshIcon} size={14} />}
          onClick={() => {
            setSelected(new Set())
            view.reload()
          }}
        >
          {t('worktrees.refresh')}
        </SetButton>
      </div>

      {groups.map(({ verdict, items: inGroup }) => {
        const paths = inGroup.filter(canPick).map((item) => item.folder.path)
        const all = paths.length > 0 && paths.every((path) => selected.has(path))
        return (
          <section
            key={verdict}
            className="k-ar-proj-sec"
            aria-label={t(`worktrees.groups.${verdict}`)}
          >
            <div className="k-ar-gh">
              <h2 className="k-ar-gh__title">{t(`worktrees.groups.${verdict}`)}</h2>
              <span className="k-ar-gh__count k-num">{inGroup.length}</span>
              <span className="k-ar-sp" />
              {paths.length > 1 && leaving === null && (
                <button type="button" className="k-ar-link" onClick={() => pick(paths, !all)}>
                  {t(all ? 'worktrees.selectNone' : 'worktrees.selectAll')}
                </button>
              )}
            </div>
            <div ref={attachWorktreesGlide} className="k-ar-rows">
              {inGroup.map((item) => (
                <WorktreeRow
                  key={item.folder.path}
                  item={item}
                  now={now}
                  selected={selected.has(item.folder.path)}
                  onToggle={
                    canPick(item) && leaving === null
                      ? () => pick([item.folder.path], !selected.has(item.folder.path))
                      : null
                  }
                />
              ))}
            </div>
            <p className="ui-sg-hint">
              {t(`worktrees.groupHints.${verdict}`, { days: WORKTREE_UNUSED_DAYS })}
            </p>
          </section>
        )
      })}

      {(picked.length > 0 || leaving) && (
        <div className="k-ar-selbar" role="region" aria-label={t('worktrees.selectionBar')}>
          {leaving ? (
            <>
              <Spinner />
              <span className="k-ar-selbar__n k-num">{t('worktrees.progress', leaving)}</span>
            </>
          ) : (
            <>
              <span className="k-ar-selbar__n k-num">
                {t('worktrees.selected', { count: picked.length, size: sizeText(picked, t) })}
              </span>
              <span className="k-ar-selbar__sep" aria-hidden="true" />
              <SetButton
                size="sm"
                variant="secondary"
                className="k-ar-selbar__del"
                icon={<Icon icon={Delete02Icon} size={14} />}
                onClick={() => setAsking(picked)}
              >
                {t('worktrees.delete')}
              </SetButton>
              <IconAction
                label={t('worktrees.clearSelection')}
                icon={Cancel01Icon}
                onClick={() => setSelected(new Set())}
              />
            </>
          )}
        </div>
      )}

      <DeleteWorktreesDialog
        items={asking}
        onCancel={() => setAsking(null)}
        onConfirm={(chosen, branches) => void remove(chosen, branches)}
      />
    </div>
  )
}

function WorktreeRow({
  item,
  now,
  selected,
  onToggle,
}: {
  item: WorktreeItem
  now: number
  selected: boolean
  onToggle: (() => void) | null
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { folder, bytes, leaving } = item
  const project = useProjectsStore((s) => findProjectForPath(s.projects, folder.projectPath)?.name)
  const projectName = project ?? basename(hostPath(folder.projectPath))
  const title = worktreeTitle(item, t)
  const more = folder.sessions.length - 1
  // A folder without a session goes by its name, which its branch mostly repeats.
  const branch = basename(folder.branch) === title ? '' : folder.branch
  return (
    <div
      className={cn('k-ar-row', selected && 'is-sel', leaving && 'is-leaving')}
      data-worktree-row={folder.path}
      title={folder.path}
    >
      {onToggle && (
        <button
          type="button"
          className="k-ar-hit"
          aria-pressed={selected}
          aria-label={t('worktrees.toggleRow', { title })}
          onClick={onToggle}
        />
      )}
      <span className={cn('k-ar-lead', selected && 'is-on')} aria-hidden="true">
        {leaving ? (
          <Spinner />
        ) : (
          <Icon
            icon={
              selected
                ? CheckmarkCircle02Icon
                : folder.sessions.length > 0 || folder.task
                  ? GitBranchIcon
                  : Folder01Icon
            }
            size={16}
          />
        )}
      </span>
      <span className="k-ar-title">{title}</span>
      {more > 0 && (
        <span className="k-ar-kids k-num">{t('worktrees.moreSessions', { count: more })}</span>
      )}
      <Why item={item} />
      <span className="k-ar-sp" />
      {branch !== '' && (
        <span className="k-ar-br">
          <span className="k-ar-br__t">{branch}</span>
        </span>
      )}
      <span className="k-ar-pj">{projectName}</span>
      {folder.usedAt !== null && (
        <span
          className="k-ar-when k-num"
          title={t('worktrees.usedAt', { when: fullTime(folder.usedAt) })}
        >
          {mediumAgo(folder.usedAt, now)}
        </span>
      )}
      {bytes === undefined ? (
        <Skeleton className="h-3 w-12 shrink-0" />
      ) : (
        <span className="k-ar-when k-ar-size k-num">
          {bytes === null ? t('worktrees.noSize') : storageBytes(bytes)}
        </span>
      )}
    </div>
  )
}

/** The one thing that says most about whether it can go. */
function Why({ item: { folder, checked, leaving } }: { item: WorktreeItem }) {
  const { t } = useTranslation('settings')
  if (leaving) return <Pill>{t('worktrees.leaving')}</Pill>
  if (folder.busy) return <Pill tone="primary">{t('worktrees.why.busy')}</Pill>
  if (folder.bot) return <Pill>{t('worktrees.why.bot')}</Pill>
  if (!checked) return <Pill tone="warning">{t('worktrees.why.unchecked')}</Pill>
  const { state, unchanged } = checked
  if (state.uncommitted > 0) {
    return (
      <Pill tone="warning">{t('worktrees.why.uncommitted', { count: state.uncommitted })}</Pill>
    )
  }
  const stake = commitsAtStake(state)
  const commits =
    stake.lost.count + stake.onBranch + stake.elsewhere.reduce((sum, { count }) => sum + count, 0)
  if (commits > 0) {
    return <Pill tone="warning">{t('worktrees.why.commits', { count: commits })}</Pill>
  }
  if (stake.unknown) return <Pill tone="warning">{t('worktrees.why.unknown')}</Pill>
  if (unchanged) return <Pill>{t('worktrees.why.unchanged')}</Pill>
  if (state.merged) {
    return <Pill>{t('worktrees.why.merged', { base: folder.base || 'main' })}</Pill>
  }
  return <Pill>{t('worktrees.why.pushed')}</Pill>
}

function LoadingRows({ checked, total }: { checked: number; total: number }) {
  const { t } = useTranslation('settings')
  return (
    <div className="k-ar" aria-busy="true">
      <div className="k-ar-gh">
        <span className="k-ar-gh__count k-num" role="status">
          {total > 0 ? t('worktrees.checking', { done: checked, total }) : t('worktrees.loading')}
        </span>
      </div>
      <div className="k-ar-rows">
        {[45, 60, 35, 52].map((width) => (
          <div key={width} className="k-ar-row">
            <Skeleton className="size-4 shrink-0" />
            <Skeleton className="h-3.5" style={{ width: `${width}%` }} />
            <span className="k-ar-sp" />
            <Skeleton className="h-3 w-12 shrink-0" />
          </div>
        ))}
      </div>
    </div>
  )
}
