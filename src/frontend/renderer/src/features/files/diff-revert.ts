// Taking back single changes of a file's uncommitted diff, as rejecting them in a review.

import type { ChangeContent, FileDiffMetadata, SelectedLineRange } from '@pierre/diffs'
import { toast, undoToast } from '@renderer/components/ui/toast'
import { errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { refreshFiles, showOpenDiff, type DiffTarget } from '@renderer/stores/files'
import { parseRootFileTabId } from './multi-root'
import { nameOf } from './paths'

/** The runs of changed lines a diff draws, in order. */
export function changesIn(diff: FileDiffMetadata): ChangeContent[] {
  return diff.hunks.flatMap((hunk) => hunk.hunkContent.filter((part) => part.type === 'change'))
}

/** The lines of a change as a selection: its new ones, or the removed ones when it has none. */
export function changeRange(change: ChangeContent): SelectedLineRange {
  const added = change.additions > 0
  const side = added ? ('additions' as const) : ('deletions' as const)
  const start = (added ? change.additionLineIndex : change.deletionLineIndex) + 1
  const count = added ? change.additions : change.deletions
  return { start, side, end: start + count - 1, endSide: side }
}

/** The changes a selection of lines touches. */
export function changesAt(
  diff: FileDiffMetadata,
  range: SelectedLineRange | null,
): ChangeContent[] {
  if (!range) return []
  const changes = changesIn(diff)
  // How many changes lie wholly above a line, and whether the line is in the next one.
  const place = (line: number, side: SelectedLineRange['side']) => {
    const bounds = (change: ChangeContent): [number, number] =>
      side === 'deletions'
        ? [change.deletionLineIndex, change.deletions]
        : [change.additionLineIndex, change.additions]
    const above = changes.filter((change) => {
      const [from, count] = bounds(change)
      return from + count < line
    }).length
    const next = changes[above]
    const within = !!next && bounds(next)[0] < line && bounds(next)[1] > 0
    return { above, within }
  }
  const ends = [place(range.start, range.side), place(range.end, range.endSide ?? range.side)]
  ends.sort((a, b) => a.above - b.above || Number(a.within) - Number(b.within))
  const [first, last] = [ends[0]!, ends[1]!]
  return changes.slice(first.above, last.above + (last.within ? 1 : 0))
}

/** The new text with `changes` as they were before. */
function without(diff: FileDiffMetadata, changes: readonly ChangeContent[]): string {
  const out: string[] = []
  let at = 0
  for (const change of changes) {
    const { additionLineIndex: from, deletionLineIndex: old } = change
    out.push(...diff.additionLines.slice(at, from))
    out.push(...diff.deletionLines.slice(old, old + change.deletions))
    at = from + change.additions
  }
  return [...out, ...diff.additionLines.slice(at)].join('')
}

async function replaceText(
  projectPath: string,
  target: DiffTarget & { projectFile: string },
  from: string,
  to: string,
): Promise<void> {
  const { root, path } = parseRootFileTabId(projectPath, target.projectFile)
  const now = await host('files.read', { projectPath: root, path })
  if (now.kind !== 'text' || !now.editable || now.text !== from) {
    throw new Error(i18n.t('files:diff.changedSince'))
  }
  await host('files.write', { projectPath: root, path, text: to, version: now.version })
}

/** Takes `changes` of the working tree's file back, with an undo. */
export async function revertChanges(
  projectPath: string,
  target: DiffTarget & { projectFile: string },
  diff: FileDiffMetadata,
  changes: readonly ChangeContent[],
): Promise<void> {
  const from = diff.additionLines.join('')
  const to = without(diff, changes)
  const replace = (before: string, after: string): Promise<boolean> =>
    replaceText(projectPath, target, before, after)
      .then(
        () => true,
        (error: unknown) => (toast(errorMessage(error), undefined, { tone: 'warning' }), false),
      )
      .finally(() => {
        // An open copy of the file takes the new text, or merges it with its unsaved edits.
        refreshFiles(projectPath)
        showOpenDiff(projectPath, target)
      })
  if (!(await replace(from, to))) return
  undoToast(
    {
      title: i18n.t('files:diff.reverted', {
        count: changes.length,
        name: nameOf(target.projectFile),
      }),
    },
    { label: i18n.t('files:diff.undo'), onClick: () => void replace(to, from) },
  )
}
