// Text helpers for the Files pane's editor that need no editor, so they stay out of its chunk.

import { lineHunks, type LineHunk } from '@shared/text-merge'

export type LineBreak = '\n' | '\r\n' | '\r'

/** The line break a file uses, by its first one; LF when it has none. */
export function lineBreakOf(text: string): LineBreak {
  const at = text.search(/[\r\n]/)
  if (at < 0 || text[at] === '\n') return '\n'
  return text[at + 1] === '\n' ? '\r\n' : '\r'
}

/** A change in document positions, where every line break counts as one character. */
export interface LineChange {
  from: number
  to: number
  /** The inserted text as lines, so no line break in it is ambiguous. */
  insert: string[]
}

/**
 * The changes that turn `before` into `after`, both as lines, so a reload keeps the cursor, the
 * folds and the marks on every line it does not touch. Texts too far apart change in one piece.
 */
export function lineChanges(before: string[], after: string[]): LineChange[] {
  const hunks = lineHunks(before, after) ?? [wholeHunk(before, after)]
  const starts = [0]
  for (const line of before) starts.push(starts.at(-1)! + line.length + 1)
  const start = (line: number) => starts[line]!
  const end = (line: number) => starts[line + 1]! - 1
  return hunks.map(({ from, to, lines }) => {
    if (to > from && lines.length > 0) return { from: start(from), to: end(to - 1), insert: lines }
    if (to > from) {
      // Whole lines go, with one line break: the one before them, or after them at the start.
      return from > 0
        ? { from: end(from - 1), to: end(to - 1), insert: [''] }
        : { from: 0, to: start(to), insert: [''] }
    }
    return from > 0
      ? { from: end(from - 1), to: end(from - 1), insert: ['', ...lines] }
      : { from: 0, to: 0, insert: [...lines, ''] }
  })
}

/** Everything between the texts' common start and common end. */
function wholeHunk(before: string[], after: string[]): LineHunk {
  const shorter = Math.min(before.length, after.length)
  let head = 0
  while (head < shorter && before[head] === after[head]) head++
  let tail = 0
  while (tail < shorter - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  return { from: head, to: before.length - tail, lines: after.slice(head, after.length - tail) }
}
