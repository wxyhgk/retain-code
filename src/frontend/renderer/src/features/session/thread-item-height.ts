import type { CSSProperties } from 'react'

const MAX_STYLE_CACHE = 4096
const estimateStyleCache = new Map<number, CSSProperties>()
const placeholderStyleCache = new Map<number, CSSProperties>()
const estimatedPlaceholderStyleCache = new Map<number, CSSProperties>()

/** An item's height until it first renders. */
export function estimateStyleFor(height: number): CSSProperties {
  const px = Math.max(1, Math.round(height))
  let style = estimateStyleCache.get(px)
  if (!style) {
    if (estimateStyleCache.size >= MAX_STYLE_CACHE) estimateStyleCache.clear()
    style = { containIntrinsicSize: `auto ${px}px` }
    estimateStyleCache.set(px, style)
  }
  return style
}

/** An item's measured height has its spacing in it; an estimate is of its content alone. */
export function placeholderStyleFor(height: number, measured: boolean): CSSProperties {
  const px = Math.max(1, Math.round(height))
  const cache = measured ? placeholderStyleCache : estimatedPlaceholderStyleCache
  let style = cache.get(px)
  if (!style) {
    if (cache.size >= MAX_STYLE_CACHE) cache.clear()
    style = {
      height: px,
      containIntrinsicSize: `auto ${px}px`,
      ...(measured ? {} : { boxSizing: 'content-box' }),
    }
    cache.set(px, style)
  }
  return style
}
