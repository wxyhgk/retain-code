import { useCallback, useState } from 'react'

/** How far a page's inspector gives way beside the page before it lies over it instead. */
export const INSPECTOR_SQUEEZED = 240

/**
 * Whether the element that takes the returned ref is narrower than `width`, for a page whose panes
 * do not fit side by side there. The window's own width does not say it: the sidebar takes its
 * share of a window that is wide enough.
 */
export function useTight(width: number): [boolean, (element: HTMLElement | null) => void] {
  const [tight, setTight] = useState(false)
  const ref = useCallback(
    (element: HTMLElement | null) => {
      if (!element) return
      const measure = () => {
        // A hidden page has no width, which says nothing.
        if (element.clientWidth > 0) setTight(element.clientWidth < width)
      }
      measure()
      const observer = new ResizeObserver(measure)
      observer.observe(element)
      return () => observer.disconnect()
    },
    [width],
  )
  return [tight, ref]
}
