import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useReducedMotionConfig } from 'motion/react'
import {
  clampMarkdownMatchIndex,
  extractSingleLinePrefill,
  stepMarkdownMatch,
} from '@shared/markdown-find'
import { onAppEvent } from '@renderer/app/events'
import { FindBar } from './find-bar'
import { NO_MATCHES, type FindSummary } from './find-summary'
import { FindFolds } from './markdown-find-folds'
import {
  buildDomMarkdownFindIndex,
  buildDomMarkdownFindMatches,
  clearFileFindMarks,
  setFileFindMarks,
  type DomMarkdownFindIndex,
} from './markdown-find-marks'

/** Top clearance (px) so a scrolled match sits cleanly below the floating find bar. */
const TOP_EDGE = 56
/** Bottom clearance (px) inside the preview viewport. */
const BOTTOM_EDGE = 36
/** Debounce delay (ms) for DOM mutations (e.g. async Shiki syntax highlighting) while open. */
const MUTATION_REFRESH_MS = 120

/** The selection in the tree `root` is in; the document's own stops at a shadow root. */
function selectionIn(root: Node | null): Selection | null {
  const tree = root?.getRootNode()
  if (tree instanceof ShadowRoot && 'getSelection' in tree) {
    return (tree as ShadowRoot & { getSelection(): Selection | null }).getSelection()
  }
  return window.getSelection()
}

/**
 * Finding in a preview whose text is in the page: the Markdown reader's, or a Word document's in
 * its shadow root. Opened solely via `Mod+F`, reusing `@shared/search-fold` and dedicated CSS
 * Custom Highlight registry names (`file-find-match` / `file-find-current`) with cached text
 * indexing.
 */
export function MarkdownFindBar({
  readerKey,
  contentKey,
  viewportRef,
  contentRef,
}: {
  readerKey: string
  contentKey: string
  viewportRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLElement | null>
}) {
  const reduce = useReducedMotionConfig()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [summary, setSummary] = useState<FindSummary>(NO_MATCHES)
  const inputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const ownerRef = useRef({})
  const indexRef = useRef<DomMarkdownFindIndex | null>(null)
  const rangesRef = useRef<Range[]>([])
  const activeIndexRef = useRef(-1)
  const [folds] = useState(() => new FindFolds())
  const openRef = useRef(false)
  const queryRef = useRef('')
  const lastReaderKeyRef = useRef(readerKey)

  const focusInput = useCallback(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [])

  const scrollRangeIntoView = useCallback(
    (range: Range | undefined, behavior: 'smooth' | 'instant') => {
      const viewport = viewportRef.current
      if (!viewport || !range) return
      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) return
      const box = viewport.getBoundingClientRect()
      const shownDown = rect.top >= box.top + TOP_EDGE && rect.bottom <= box.bottom - BOTTOM_EDGE
      // Only a Word page zoomed past the pane is wider than it.
      const shownAcross = rect.left >= box.left && rect.right <= box.right
      if (shownDown && shownAcross) return
      const middle = (rect.left + rect.right) / 2 - box.left - box.width / 2
      viewport.scrollTo({
        top: shownDown
          ? viewport.scrollTop
          : Math.max(0, viewport.scrollTop + rect.top - box.top - box.height / 3),
        left: shownAcross ? viewport.scrollLeft : viewport.scrollLeft + middle,
        behavior: reduce || behavior === 'instant' ? 'instant' : 'smooth',
      })
    },
    [viewportRef, reduce],
  )

  const runSearch = useCallback(
    (
      nextQuery: string,
      options: { resetCursor: boolean; scroll: boolean; rebuildIndex?: boolean },
    ) => {
      const root = contentRef.current
      if (!openRef.current || !root || nextQuery.length === 0) {
        rangesRef.current = []
        activeIndexRef.current = -1
        clearFileFindMarks(ownerRef.current)
        folds.restore()
        setSummary(NO_MATCHES)
        return
      }
      if (options.rebuildIndex || !indexRef.current) {
        indexRef.current = buildDomMarkdownFindIndex(root)
      }
      const result = buildDomMarkdownFindMatches(indexRef.current, nextQuery)
      rangesRef.current = result.ranges
      const nextIndex = options.resetCursor
        ? result.ranges.length > 0
          ? 0
          : -1
        : clampMarkdownMatchIndex(activeIndexRef.current, result.ranges.length)
      activeIndexRef.current = nextIndex
      setSummary({ total: result.ranges.length, activeIndex: nextIndex, more: result.capped })
      setFileFindMarks(ownerRef.current, result.ranges, nextIndex)
      folds.show(result.ranges[nextIndex] ?? null, root, !options.scroll)
      if (options.scroll && nextIndex >= 0) {
        scrollRangeIntoView(result.ranges[nextIndex], 'instant')
      }
    },
    [contentRef, folds, scrollRangeIntoView],
  )

  const close = useCallback(() => {
    openRef.current = false
    queryRef.current = ''
    clearFileFindMarks(ownerRef.current)
    folds.restore()
    indexRef.current = null
    rangesRef.current = []
    activeIndexRef.current = -1
    setOpen(false)
    setQuery('')
    setSummary(NO_MATCHES)
    const viewport = viewportRef.current
    const prior = previousFocusRef.current
    previousFocusRef.current = null
    if (prior?.isConnected && viewport?.contains(prior)) {
      prior.focus({ preventScroll: true })
    } else {
      viewport?.focus({ preventScroll: true })
    }
  }, [folds, viewportRef])

  // Open or refocus on Mod+F routed to this MarkdownReader instance.
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'find-in-file' || event.target !== readerKey) return
        const wasOpen = openRef.current
        if (!wasOpen) {
          const active = document.activeElement
          previousFocusRef.current = active instanceof HTMLElement ? active : null
        }
        let nextQuery = queryRef.current
        const root = contentRef.current
        const selection = selectionIn(root)
        if (root && selection && !selection.isCollapsed && root.contains(selection.anchorNode)) {
          const prefill = extractSingleLinePrefill(selection.toString())
          if (prefill !== null) nextQuery = prefill
        }
        const queryChanged = nextQuery !== queryRef.current
        queryRef.current = nextQuery
        openRef.current = true
        setQuery(nextQuery)
        setOpen(true)
        requestAnimationFrame(() => {
          focusInput()
          if (!wasOpen || queryChanged) {
            runSearch(nextQuery, {
              resetCursor: true,
              scroll: nextQuery.length > 0,
              rebuildIndex: !wasOpen,
            })
          }
        })
      }),
    [readerKey, contentRef, focusInput, runSearch],
  )

  // Clear stale highlights immediately and re-index on next frame after TipTap commits new content.
  useEffect(() => {
    const tabChanged = lastReaderKeyRef.current !== readerKey
    lastReaderKeyRef.current = readerKey
    indexRef.current = null
    rangesRef.current = []
    clearFileFindMarks(ownerRef.current)
    if (tabChanged) activeIndexRef.current = -1
    if (!openRef.current) return
    const frame = requestAnimationFrame(() => {
      runSearch(queryRef.current, {
        resetCursor: tabChanged,
        scroll: tabChanged,
        rebuildIndex: true,
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [readerKey, contentKey, runSearch])

  // Keep index fresh when async syntax highlighting or HTML block hydration updates `.kd-doc`.
  useEffect(() => {
    if (!open) return
    const root = contentRef.current
    if (!root) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const observer = new MutationObserver(() => {
      indexRef.current = null
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        runSearch(queryRef.current, { resetCursor: false, scroll: false, rebuildIndex: true })
      }, MUTATION_REFRESH_MS)
    })
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return () => {
      if (timer) clearTimeout(timer)
      observer.disconnect()
    }
  }, [open, contentRef, readerKey, runSearch])

  // A fold the user opens or closes while finding is theirs from then on.
  useEffect(() => {
    if (!open) return
    const root = contentRef.current
    root?.addEventListener('click', folds.onClick)
    return () => root?.removeEventListener('click', folds.onClick)
  }, [open, contentRef, readerKey, folds])

  // Clear highlights on unmount (switching to Edit mode, closing tab, or closing panel).
  useEffect(() => {
    const owner = ownerRef.current
    return () => {
      openRef.current = false
      clearFileFindMarks(owner)
    }
  }, [])

  const step = useCallback(
    (direction: 1 | -1) => {
      const ranges = rangesRef.current
      if (ranges.length === 0) return
      const nextIndex = stepMarkdownMatch(activeIndexRef.current, ranges.length, direction)
      if (nextIndex < 0) return
      activeIndexRef.current = nextIndex
      setSummary((prev) => ({ ...prev, activeIndex: nextIndex }))
      setFileFindMarks(ownerRef.current, ranges, nextIndex)
      if (contentRef.current) folds.show(ranges[nextIndex] ?? null, contentRef.current)
      scrollRangeIntoView(ranges[nextIndex], 'smooth')
    },
    [contentRef, folds, scrollRangeIntoView],
  )

  if (!open) return null
  return (
    <FindBar
      inputRef={inputRef}
      query={query}
      summary={summary}
      onQuery={(next) => {
        queryRef.current = next
        setQuery(next)
        runSearch(next, { resetCursor: true, scroll: true })
      }}
      onStep={step}
      onClose={close}
    />
  )
}
