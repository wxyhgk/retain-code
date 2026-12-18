// Whether a task an agent hands out is one already handed out, said again.

/** The Dice coefficient from which two tasks count as the same. */
const SAME_TASK = 0.9

/**
 * Alike but for spaces, punctuation and case, or sharing nearly all their pairs of characters.
 * Pairs need no words, so it holds for Chinese and Japanese too.
 */
export function similarTasks(left: string, right: string): boolean {
  const a = plain(left)
  const b = plain(right)
  if (a.length === 0 || b.length === 0) return false
  const total = a.length - 1 + (b.length - 1)
  // The shorter one's pairs are all that can be shared, which rules most out without counting.
  if (total === 0 || (2 * (Math.min(a.length, b.length) - 1)) / total < SAME_TASK) {
    return a.join('') === b.join('')
  }
  const left2 = pairs(a)
  let shared = 0
  for (const [pair, count] of pairs(b)) shared += Math.min(count, left2.get(pair) ?? 0)
  return (2 * shared) / total >= SAME_TASK
}

function plain(text: string): string[] {
  return [...text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')]
}

function pairs(chars: readonly string[]): Map<string, number> {
  const counted = new Map<string, number>()
  for (let i = 0; i < chars.length - 1; i++) {
    const pair = chars[i]! + chars[i + 1]!
    counted.set(pair, (counted.get(pair) ?? 0) + 1)
  }
  return counted
}
