// What tells one memory entry's content from another's, which the sync compares deleted ones by.

import { createHash } from 'node:crypto'

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function contentKey(entry: { title: string; body: string }): string {
  return `${entry.title}\u0000${entry.body}`
}
