// A change as the lines git would print, from the texts before and after.

import { diffLinesMyers, type DiffLineOp } from '@shared/diff-hunks'
import type { DiffHunk } from '@shared/thread'

const CONTEXT = 3

/** The lines of a text; the end of the last one makes no further line. */
const linesOf = (text: string): string[] =>
  text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/)

export function diffText(
  path: string,
  oldText: string | null,
  newText: string | null,
  hunks?: readonly DiffHunk[],
): string {
  const head = `--- ${oldText === null ? '/dev/null' : path}\n+++ ${newText === null ? '/dev/null' : path}`
  const parts = hunks ?? [
    { oldText: oldText ?? '', newText: newText ?? '', oldStart: 1, newStart: 1 },
  ]
  return [head, ...parts.flatMap(hunkText)].join('\n')
}

function hunkText(hunk: Pick<DiffHunk, 'oldText' | 'newText' | 'oldStart' | 'newStart'>): string[] {
  const before = linesOf(hunk.oldText)
  const after = linesOf(hunk.newText)
  const ops: DiffLineOp[] = diffLinesMyers(before, after) ?? [
    ...before.map((line) => ({ type: 'delete' as const, line })),
    ...after.map((line) => ({ type: 'insert' as const, line })),
  ]
  const out: string[] = []
  let oldLine = hunk.oldStart
  let newLine = hunk.newStart
  let shownTo = -2
  const changed = ops.flatMap((op, at) => (op.type === 'equal' ? [] : [at]))
  const near = new Set<number>()
  for (const at of changed) {
    for (let i = at - CONTEXT; i <= at + CONTEXT; i++) near.add(i)
  }
  ops.forEach((op, at) => {
    if (near.has(at)) {
      if (shownTo !== at - 1) out.push(`@@ -${oldLine} +${newLine} @@`)
      shownTo = at
      out.push(`${op.type === 'equal' ? ' ' : op.type === 'delete' ? '-' : '+'}${op.line}`)
    }
    if (op.type !== 'insert') oldLine++
    if (op.type !== 'delete') newLine++
  })
  return out
}
