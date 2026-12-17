// What may need tidying in the memory Kettu keeps itself, judged by rule alone: entries that say
// the same, entries that share a title but differ, and project entries nobody touched for long.
// It only points at entries; the user decides what becomes of them.

import type { MemoryEntry } from './memory'

export type MemoryUpkeepKind = 'conflict' | 'duplicate' | 'stale'

/** An entry with the project it belongs to, null for global memory. */
export interface MemoryUpkeepEntry {
  project: string | null
  entry: MemoryEntry
}

export interface MemoryUpkeep<T extends MemoryUpkeepEntry> {
  kind: MemoryUpkeepKind
  /** The one entry, or the two that clash, the one changed longest ago first. */
  entries: [T] | [T, T]
}

/** How long a project entry may stay unchanged; what holds of the user ages less. */
export const STALE_MEMORY_MS = 180 * 24 * 60 * 60_000

/** Share of all words two entries must have in common to count as saying the same. */
const SAME_SHARE = 0.8
/** Shorter entries share words by chance. */
const MIN_WORDS = 8
/** Entries compared by their words; past it only equal titles and texts are found. */
const MAX_COMPARED = 400

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u

const plain = (text: string): string =>
  (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).join(' ')

/** The words, and pairs of characters where a script writes none apart. */
function wordsOf(text: string): Set<string> {
  const words = new Set<string>()
  for (const run of plain(text).split(' ')) {
    if (!CJK.test(run)) {
      if (run !== '') words.add(run)
      continue
    }
    const chars = [...run]
    if (chars.length === 1) words.add(run)
    for (let i = 1; i < chars.length; i++) words.add(`${chars[i - 1]}${chars[i]}`)
  }
  return words
}

function sameWords(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  if (small.size < MIN_WORDS || small.size < large.size * SAME_SHARE) return false
  let shared = 0
  for (const word of small) if (large.has(word)) shared++
  return shared >= (a.size + b.size - shared) * SAME_SHARE
}

const ORDER: readonly MemoryUpkeepKind[] = ['conflict', 'duplicate', 'stale']

/**
 * What to suggest for these entries, the clashes first. Only entries one session can be handed
 * together are compared: two of one project, two global ones, or a global one and a project's.
 * An entry is named once, in the first suggestion that fits it.
 */
export function memoryUpkeep<T extends MemoryUpkeepEntry>(
  entries: readonly T[],
  now: number,
): MemoryUpkeep<T>[] {
  const judged = entries
    .filter((item) => item.entry.readOnly !== true)
    .sort((a, b) => a.entry.updatedAt - b.entry.updatedAt)
    .map((item, index) => ({
      item,
      title: plain(item.entry.title),
      body: plain(item.entry.body),
      words: index < MAX_COMPARED ? wordsOf(`${item.entry.description} ${item.entry.body}`) : null,
    }))
  const named = new Set<T>()
  const found: MemoryUpkeep<T>[] = []
  judged.forEach((a, index) => {
    for (const b of judged.slice(index + 1)) {
      if (named.has(a.item)) break
      const { project } = b.item
      if (named.has(b.item)) continue
      if (a.item.project !== project && a.item.project !== null && project !== null) continue
      const same =
        (a.body !== '' && a.body === b.body) ||
        (a.words !== null && b.words !== null && sameWords(a.words, b.words))
      if (!same && (a.title === '' || a.title !== b.title)) continue
      named.add(a.item).add(b.item)
      found.push({ kind: same ? 'duplicate' : 'conflict', entries: [a.item, b.item] })
    }
  })
  for (const { item } of judged) {
    if (named.has(item) || item.project === null) continue
    if (now - item.entry.updatedAt >= STALE_MEMORY_MS)
      found.push({ kind: 'stale', entries: [item] })
  }
  return found.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
}
