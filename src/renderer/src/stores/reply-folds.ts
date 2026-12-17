import { create } from 'zustand'
import type { FoldLevel } from '@renderer/features/session/reply-fold'

// How far the reader folded each reply, by message, until the window closes. A message never folded
// is not listed.

export const useReplyFolds = create<{ levels: Readonly<Record<string, FoldLevel>> }>()(() => ({
  levels: {},
}))

const keyOf = (sessionId: string, entryId: string): string => `${sessionId}/${entryId}`

/** The level a message is read at, or that of the first folded one of several. */
export function useFoldLevel(sessionId: string, entryIds: string | readonly string[]): FoldLevel {
  return useReplyFolds((s) => {
    for (const id of typeof entryIds === 'string' ? [entryIds] : entryIds) {
      const level = s.levels[keyOf(sessionId, id)]
      if (level) return level
    }
    return 'full'
  })
}

/** Folds a reply's messages to `level`, or shows them whole. */
export function foldMessages(
  sessionId: string,
  entryIds: readonly string[],
  level: FoldLevel,
): void {
  const levels = { ...useReplyFolds.getState().levels }
  const changed = entryIds
    .map((entryId) => keyOf(sessionId, entryId))
    .filter((key) => (levels[key] ?? 'full') !== level)
  if (changed.length === 0) return
  for (const key of changed) {
    if (level === 'full') delete levels[key]
    else levels[key] = level
  }
  useReplyFolds.setState({ levels })
}
