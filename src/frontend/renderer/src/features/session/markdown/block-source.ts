import { useLayoutEffect, type RefObject } from 'react'

/** What a block of a reply was written as, which its element does not hold. */
export interface BlockSource {
  code: string
  language: string
}

const sources = new WeakMap<Element, BlockSource>()

/** The source of the block `element` draws: a folded block's every line, a picture's code. */
export function blockSource(element: Element): BlockSource | null {
  return sources.get(element) ?? null
}

/** Keeps the block's source with the element `ref` holds, for copying a selection over it. */
export function useBlockSource(
  ref: RefObject<HTMLElement | null>,
  code: string,
  language: string,
): void {
  // After every render, since a block draws one element while it is written and another after.
  useLayoutEffect(() => {
    if (ref.current) sources.set(ref.current, { code, language })
  })
}
