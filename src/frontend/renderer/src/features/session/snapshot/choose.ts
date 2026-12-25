import type { SnapshotTurn } from '@shared/snapshot'

/** The chosen turns with `index` turned over, or with all from `from` to it made as `from` is. */
export function choose(
  turns: readonly SnapshotTurn[],
  chosen: ReadonlySet<string>,
  index: number,
  from: number | null,
): Set<string> {
  const next = new Set(chosen)
  const on = from === null ? !chosen.has(turns[index]!.id) : chosen.has(turns[from]!.id)
  const [first, last] =
    from === null ? [index, index] : [Math.min(from, index), Math.max(from, index)]
  for (const { id } of turns.slice(first, last + 1)) {
    if (on) next.add(id)
    else next.delete(id)
  }
  return next
}
