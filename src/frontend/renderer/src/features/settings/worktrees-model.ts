// The worktrees page: what each holds and takes, read a few at a time, and their removal.

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  canCleanWorktree,
  isWorktreeInUse,
  type WorktreeFolder,
  type WorktreeFolderState,
} from '@shared/worktree-cleanup'
import type { WorktreeSavedCommits } from '@shared/git'
import { endTerminalsIn, shownState, worktreeAtStake } from '@renderer/features/worktrees'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'

/** How many are looked at together: each asks Git several things. */
const CHECKS_AT_ONCE = 3

export interface WorktreeItem {
  folder: WorktreeFolder
  /** Null until it was looked at, and when it could not be. */
  checked: WorktreeFolderState | null
  /** Undefined while it is measured, null when it cannot be. */
  bytes?: number | null
  leaving?: true
}

export type WorktreeVerdict = 'safe' | 'held' | 'inUse' | 'elsewhere'

export const WORKTREE_VERDICTS: readonly WorktreeVerdict[] = ['safe', 'held', 'inUse', 'elsewhere']

export function verdictOf({ folder, checked }: WorktreeItem, now: number): WorktreeVerdict {
  if (folder.owner === 'other' || folder.bot) return 'elsewhere'
  if (isWorktreeInUse(folder, now)) return 'inUse'
  return checked && !worktreeAtStake(checked.state) ? 'safe' : 'held'
}

export function canPick(item: WorktreeItem): boolean {
  return canCleanWorktree(item.folder) && item.checked !== null && !item.leaving
}

/** What the worktrees take together, and whether each of them could be measured. */
export function sizeOf(items: readonly WorktreeItem[]): { bytes: number; whole: boolean } {
  return {
    bytes: items.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
    whole: items.every((item) => typeof item.bytes === 'number'),
  }
}

export interface WorktreesRemoved {
  removed: WorktreeItem[]
  /** Why the first that stayed did, and how many did. */
  stayed: { count: number; reason: string } | null
  saved: WorktreeSavedCommits[]
}

export interface WorktreesView {
  items: WorktreeItem[]
  /** `unsupported` for a computer whose version knows no list. */
  phase: 'loading' | 'ready' | 'failed' | 'unsupported'
  error: string | null
  checked: number
  leaving: { done: number; total: number } | null
  reload(): void
  remove(items: readonly WorktreeItem[], branches: boolean): Promise<WorktreesRemoved>
}

export function useWorktrees(hostId: string | null): WorktreesView {
  const [items, setItems] = useState<WorktreeItem[]>([])
  const [phase, setPhase] = useState<WorktreesView['phase']>('loading')
  const [error, setError] = useState<string | null>(null)
  const [checked, setChecked] = useState(0)
  const [leaving, setLeaving] = useState<WorktreesView['leaving']>(null)
  const [attempt, setAttempt] = useState(0)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const change = useCallback((path: string, values: Partial<WorktreeItem>) => {
    setItems((all) =>
      all.map((item) => (item.folder.path === path ? { ...item, ...values } : item)),
    )
  }, [])

  useEffect(() => {
    let live = true
    const load = async (): Promise<void> => {
      const folders = await hostAt(hostId, 'worktrees.list', undefined)
      if (!live) return
      // The longest unused first, and in that order for as long as the page is open.
      folders.sort((a, b) => (a.usedAt ?? 0) - (b.usedAt ?? 0))
      setItems(folders.map((folder) => ({ folder, checked: null })))
      for (const { path } of folders) {
        hostAt(hostId, 'worktrees.size', { path }).then(
          ({ bytes }) => live && change(path, { bytes }),
          () => live && change(path, { bytes: null }),
        )
      }
      const waiting = [...folders]
      const look = async (): Promise<void> => {
        for (let next = waiting.shift(); next && live; next = waiting.shift()) {
          const { path } = next
          const state = await hostAt(hostId, 'worktrees.check', { path }).catch(() => null)
          if (!live) return
          change(path, { checked: state })
          setChecked((count) => count + 1)
        }
      }
      await Promise.all(Array.from({ length: CHECKS_AT_ONCE }, look))
      if (live) setPhase('ready')
    }
    load().catch((failure: unknown) => {
      if (!live) return
      setPhase(errorCode(failure) === 'unknown_method' ? 'unsupported' : 'failed')
      setError(errorMessage(failure))
    })
    return () => {
      live = false
    }
  }, [hostId, attempt, change])

  const reload = useCallback(() => {
    setItems([])
    setChecked(0)
    setError(null)
    setPhase('loading')
    setAttempt((count) => count + 1)
  }, [])

  const remove = useCallback(
    async (chosen: readonly WorktreeItem[], branches: boolean): Promise<WorktreesRemoved> => {
      const result: WorktreesRemoved = { removed: [], stayed: null, saved: [] }
      const stay = (reason: string): void => {
        result.stayed = {
          count: (result.stayed?.count ?? 0) + 1,
          reason: result.stayed?.reason ?? reason,
        }
      }
      const gone = new Set<string>()
      for (const { folder } of chosen) change(folder.path, { leaving: true })
      for (const [index, item] of chosen.entries()) {
        const { path, sessions } = item.folder
        if (mounted.current) setLeaving({ done: index + 1, total: chosen.length })
        try {
          await endTerminalsIn(
            onHost(hostId, path),
            sessions.map((session) => session.id),
          )
          const { state } = item.checked!
          const { kept, saved } = await hostAt(hostId, 'worktrees.clean', {
            path,
            branch: branches && state.merged && state.branchExists ? 'delete' : 'keep',
            expected: shownState(state),
          })
          result.saved.push(...(saved ?? []))
          if (kept) stay(kept[0] ?? '')
          else {
            result.removed.push(item)
            gone.add(path)
          }
        } catch (failure) {
          stay(errorMessage(failure))
        }
        if (gone.has(path)) {
          setItems((all) => all.filter(({ folder }) => folder.path !== path))
          continue
        }
        // It is not as it was shown any more, so what the row says is read again.
        const again = await hostAt(hostId, 'worktrees.check', { path }).catch(() => null)
        setItems((all) =>
          all.map((entry) =>
            entry.folder.path === path
              ? { folder: entry.folder, bytes: entry.bytes, checked: again }
              : entry,
          ),
        )
      }
      if (mounted.current) setLeaving(null)
      return result
    },
    [hostId, change],
  )

  return { items, phase, error, checked, leaving, reload, remove }
}
