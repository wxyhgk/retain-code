// How the worktrees page and its dialog name a worktree and say what it takes.

import type { useTranslation } from 'react-i18next'
import { basename, storageBytes } from '@renderer/lib/format'
import { sizeOf, type WorktreeItem } from './worktrees-model'

type Translate = ReturnType<typeof useTranslation<['settings', 'common']>>['t']

/** What they take: the sum so far while some are measured, and "at least" when one cannot be. */
export function sizeText(items: readonly WorktreeItem[], t: Translate): string {
  const { bytes, whole } = sizeOf(items)
  if (whole) return storageBytes(bytes)
  if (bytes === 0 || items.some((item) => item.bytes === undefined)) return t('worktrees.measuring')
  return t('worktrees.atLeast', { size: storageBytes(bytes) })
}

export function worktreeTitle({ folder }: WorktreeItem, t: Translate): string {
  if (folder.task) return folder.task.title
  const [session] = folder.sessions
  if (session) return session.title ?? t('common:untitledSession')
  return basename(folder.path)
}
