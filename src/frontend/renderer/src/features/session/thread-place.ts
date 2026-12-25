// Where in a thread its reader is, in a way another window of another width finds again.

import type { ThreadPlace } from '@shared/presence'
import { blocksOf } from './reading-block'
import { itemAtTop } from './reading-position'

const GROUPS = /^(?:run|group|turn_steps):/

const itemOf = (content: HTMLElement, key: string): HTMLElement | null =>
  content.querySelector<HTMLElement>(`:scope > [data-message-id="${CSS.escape(key)}"]`)

const part = (above: number, height: number): number =>
  height > 0 ? Math.round(Math.min(1, Math.max(0, above / height)) * 1000) / 1000 : 0

/** Null at the thread's end, or with nothing to name at the top. */
export function placeIn(viewport: HTMLElement, content: HTMLElement): ThreadPlace | null {
  const at = itemAtTop(viewport, content, { detached: true })
  let item = at && itemOf(content, at.item)
  // A reply's footer and the like name no message: the end of what is above them does.
  let below = false
  while (item && !namesEntry(item)) {
    item = item.previousElementSibling as HTMLElement | null
    below = true
  }
  if (!item) return null
  const entryId = item.dataset.messageId!.replace(GROUPS, '')
  if (below) return { entryId, block: null, part: 1 }
  const { top } = viewport.getBoundingClientRect()
  const blocks = blocksOf(item)
  for (let i = 0; i < blocks.length; i++) {
    const box = blocks[i]!.getBoundingClientRect()
    if (box.height <= 0 || box.bottom <= top) continue
    // A list's item holds its own paragraphs, of which the last that starts above is meant.
    let inner = i
    while (blocks[inner + 1] && blocks[inner + 1]!.getBoundingClientRect().top <= top) inner++
    const own = blocks[inner]!.getBoundingClientRect()
    if (own.top <= top) return { entryId, block: inner, part: part(top - own.top, own.height) }
    break
  }
  const box = item.getBoundingClientRect()
  return { entryId, block: null, part: part(top - box.top, box.height) }
}

function namesEntry(item: HTMLElement): boolean {
  const key = item.dataset.messageId
  return !!key && !key.startsWith('reply:') && key !== 'status' && key !== 'history-gap'
}

/** The item that holds the entry, when it is rendered. */
export function itemWith(content: HTMLElement, entryId: string): HTMLElement | null {
  const own = itemOf(content, entryId)
  if (own) return own
  for (const kind of ['turn_steps', 'run', 'group']) {
    const group = itemOf(content, `${kind}:${entryId}`)
    if (group) return group
  }
  return (
    content
      .querySelector(`[data-entry-id="${CSS.escape(entryId)}"]`)
      ?.closest<HTMLElement>('[data-message-id]') ?? null
  )
}

/** How far down the page the place is now, in the window's coordinates. */
export function topOf(item: HTMLElement, { block, part }: ThreadPlace): number {
  const at = (block === null ? undefined : blocksOf(item)[block]) ?? item
  const box = at.getBoundingClientRect()
  return box.top + box.height * part
}
