// A file's edits merged with another writer's, by lines: what it was when the edits began, what
// the user has and what is on disk now. After RetainNote's three-way merge, itself after ArcMD's
// (MIT, https://github.com/Ciao1019/ArcMD); changes that touch clash here, as they do in diff3,
// because one line of code often depends on the next.

import { diffLinesMyers } from './diff-hunks'

export interface LineMerge {
  lines: string[]
  /** The places only the disk changed, which are in `lines`. */
  taken: number
  /** The places both changed, each its own way; `lines` has the user's text there. */
  clashes: number
}

/** Lines `from` up to `to` became `lines`. */
export interface LineHunk {
  from: number
  to: number
  lines: string[]
}

/** What turns `before` into `after`, in order; null when they are too far apart to compare. */
export function lineHunks(before: readonly string[], after: readonly string[]): LineHunk[] | null {
  const ops = diffLinesMyers(before, after)
  if (!ops) return null
  const hunks: LineHunk[] = []
  let at = 0
  let open: LineHunk | null = null
  for (const { type, line } of ops) {
    if (type === 'equal') {
      open = null
      at++
      continue
    }
    if (!open) hunks.push((open = { from: at, to: at, lines: [] }))
    if (type === 'delete') open.to = ++at
    else open.lines.push(line)
  }
  return hunks
}

/** The lines `from` up to `to` as one side has them, after the hunks of its within. */
function sideOf(base: readonly string[], hunks: LineHunk[], from: number, to: number): string[] {
  const out: string[] = []
  let at = from
  for (const hunk of hunks) {
    out.push(...base.slice(at, hunk.from), ...hunk.lines)
    at = hunk.to
  }
  return [...out, ...base.slice(at, to)]
}

const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((line, i) => line === b[i])

/** Merges `mine` and `theirs`, both made from `base`; null when one is too far from it. */
export function mergeLines(
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
): LineMerge | null {
  const ours = lineHunks(base, mine)
  const others = lineHunks(base, theirs)
  if (!ours || !others) return null
  const lines: string[] = []
  let taken = 0
  let clashes = 0
  let at = 0
  let i = 0
  let j = 0
  while (i < ours.length || j < others.length) {
    const from = Math.min(ours[i]?.from ?? Infinity, others[j]?.from ?? Infinity)
    const [i0, j0] = [i, j]
    let to = from
    // Takes in every hunk that overlaps or touches what the place covers so far.
    for (;;) {
      if (i < ours.length && ours[i]!.from <= to) to = Math.max(to, ours[i++]!.to)
      else if (j < others.length && others[j]!.from <= to) to = Math.max(to, others[j++]!.to)
      else break
    }
    const my = sideOf(base, ours.slice(i0, i), from, to)
    const their = sideOf(base, others.slice(j0, j), from, to)
    lines.push(...base.slice(at, from))
    if (i === i0) {
      lines.push(...their)
      taken++
    } else {
      lines.push(...my)
      if (j > j0 && !same(my, their)) clashes++
    }
    at = to
  }
  lines.push(...base.slice(at))
  return { lines, taken, clashes }
}
