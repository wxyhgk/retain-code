import { useCallback, useEffect, useRef, useState } from 'react'
import { BoundedMap } from '@renderer/lib/bounded-map'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { useLinkOpener } from '@renderer/features/session/composer/link-opener'
import { useLinkSessionId } from '@renderer/features/session/open-link'
import type { PictureControls } from '@renderer/features/session/media/picture-zoom'
import { MAX_ZOOM, stepZoom } from '@renderer/features/session/media/zoom'
import type { Picture } from './file-preview'
import { Lines } from './file-preview'
import { PreviewFindBar, type FindSource } from './find-bar'
import { NO_MATCHES, type FindSummary } from './find-summary'
import { loadViewerLibrary, openPdf, pdfFailure, pdfjs, type PdfFailure } from './pdf-engine'
import './pdf-viewer.css'

/** The room a fitted page leaves on each side of the pane, as a picture does. */
const FIT_MARGIN = 24
/** A zoom that ends this close to the fit snaps back to it. */
const SNAP = 0.05
/** A wheel or pinch of this many pixels doubles the zoom by `e`. */
const WHEEL_ZOOM = 0.01
/** How often the count follows a search that still reads pages. */
const FIND_PROGRESS_MS = 150

/** Where each PDF was left, so another tab and back finds the page it was on. */
const positions = new BoundedMap<string, number>(100)

export type { PdfFailure }

/**
 * A PDF's pages one under another, drawn by PDF.js's viewer as they scroll into view, with a text
 * layer to select and links to follow. It fits the pane's width, never enlarged, and zooms as a
 * picture does; its zoom and page go to the header through `onPicture`.
 */
export default function PdfStage({
  viewKey,
  path,
  url,
  name,
  onPicture,
  onFailed,
}: {
  /** What a page reached in the document is kept under. */
  viewKey: string
  path: string
  url: string
  name: string
  onPicture: (path: string, picture: Picture | null) => void
  onFailed: (failure: PdfFailure) => void
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const pages = useRef<HTMLDivElement>(null)
  const [ready, setReady] = useState(false)
  const [finder, setFinder] = useState<FindSource | null>(null)
  const [found, setFound] = useState<FindSummary>(NO_MATCHES)
  const focusPages = useCallback(() => scroll.current?.focus({ preventScroll: true }), [])
  const sessionId = useLinkSessionId()
  const links = useLinkOpener(sessionId)
  // The page's handlers outlive a render, so they follow the latest ones.
  const latest = useRef({ open: links.open, onPicture, onFailed })
  useEffect(() => {
    latest.current = { open: links.open, onPicture, onFailed }
  })

  useEffect(() => {
    const container = scroll.current
    const viewerElement = pages.current
    if (!container || !viewerElement) return
    let disposed = false
    let teardown = () => {}
    setReady(false)
    setFinder(null)
    setFound(NO_MATCHES)

    const start = async () => {
      const lost = (error: unknown) => {
        if (!disposed) latest.current.onFailed(pdfFailure(error))
      }
      const [library, opened] = await Promise.all([loadViewerLibrary(), openPdf(url, lost)])
      if (disposed) return opened.close()
      const eventBus = new library.EventBus()
      const linkService = new library.PDFLinkService({ eventBus })
      const findController = new library.PDFFindController({ eventBus, linkService })
      const viewer = new library.PDFViewer({
        container,
        viewer: viewerElement,
        eventBus,
        linkService,
        findController,
        annotationMode: pdfjs.AnnotationMode.ENABLE,
        annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
      })
      linkService.setViewer(viewer)

      let fit = 1
      let atFit = true
      const total = opened.document.numPages

      const report = () => {
        latest.current.onPicture(path, {
          controls,
          zoom: { z: viewer.currentScale, fit },
          pages: { current: viewer.currentPageNumber, total },
        })
      }
      const widthFit = () => {
        const view = viewer.getPageView(0)
        const width = view ? view.viewport.width / viewer.currentScale : 0
        if (!width) return 1
        return Math.max(0.1, Math.min(1, (container.clientWidth - 2 * FIT_MARGIN) / width))
      }
      const zoomTo = (target: number) => {
        const z = Math.min(MAX_ZOOM, Math.max(fit, target))
        atFit = z / fit - 1 < SNAP
        viewer.currentScale = atFit ? fit : z
      }
      const controls: PictureControls = {
        zoomBy: (direction) => zoomTo(stepZoom(viewer.currentScale, direction, fit)),
        fit: () => zoomTo(fit),
        actual: () => zoomTo(1),
        toggle: () => zoomTo(viewer.currentScale > fit ? fit : 1),
      }

      // PDF.js reads the pages' text one after another off this thread, so a match near the view
      // shows before the last page is read; the count says so until then.
      let sought = ''
      let counted = { current: 0, total: 0 }
      let progress: ReturnType<typeof setTimeout> | undefined
      const sayFound = () => {
        clearTimeout(progress)
        progress = undefined
        if (sought === '') return
        let read = 0
        while (read < total && findController.pageMatches?.[read]) read++
        setFound({ total: counted.total, activeIndex: counted.current - 1, more: read < total })
        if (read < total) progress = setTimeout(sayFound, FIND_PROGRESS_MS)
      }
      const seek = (type: '' | 'again', findPrevious = false) =>
        eventBus.dispatch('find', {
          source: container,
          type,
          query: sought,
          caseSensitive: false,
          entireWord: false,
          highlightAll: true,
          matchDiacritics: false,
          findPrevious,
        })
      eventBus.on(
        'updatefindmatchescount',
        ({ matchesCount }: { matchesCount: typeof counted }) => {
          counted = matchesCount
          progress ??= setTimeout(sayFound, FIND_PROGRESS_MS)
        },
      )
      eventBus.on(
        'updatefindcontrolstate',
        ({ state, matchesCount }: { state: number; matchesCount: typeof counted }) => {
          // Until the search starts, the count is still the last one's.
          if (state === library.FindState.PENDING) return
          counted = matchesCount
          sayFound()
        },
      )

      eventBus.on('pagesinit', () => {
        fit = widthFit()
        viewer.currentScale = fit
        const saved = positions.get(viewKey)
        if (saved && saved > 1 && saved <= total) viewer.currentPageNumber = saved
        // Fitting scrolls the first page flush to the top, past the stage's margin.
        else container.scrollTop = 0
        setReady(true)
        setFinder({
          find: (query) => {
            sought = query
            setFound((held) => ({ ...held, more: true }))
            seek('')
          },
          step: (direction) => seek('again', direction < 0),
          clear: () => {
            sought = ''
            clearTimeout(progress)
            progress = undefined
            setFound(NO_MATCHES)
            eventBus.dispatch('findbarclose', { source: container })
          },
        })
        report()
      })
      eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => {
        positions.set(viewKey, pageNumber)
        report()
      })
      eventBus.on('scalechanging', report)
      viewer.setDocument(opened.document)
      linkService.setDocument(opened.document, null)

      const syncFit = () => {
        if (!viewer.pagesCount) return
        fit = widthFit()
        if (atFit || viewer.currentScale < fit) zoomTo(fit)
        else report()
      }
      const resizeDefer = createShellResizeDeferrer(container, syncFit)
      const resized = new ResizeObserver(() => {
        if (resizeDefer.defer()) return
        syncFit()
      })
      resized.observe(container)

      // In-document links jump within it, http(s) links ask first, and any other goes nowhere.
      const onLink = (event: MouseEvent) => {
        const link = (event.target as Element | null)?.closest('a')
        if (!link) return
        const href = link.getAttribute('href') ?? ''
        if (href === '' || href.startsWith('#')) return
        event.preventDefault()
        event.stopPropagation()
        const target = URL.parse(link.href)
        if (target?.protocol === 'https:' || target?.protocol === 'http:') {
          latest.current.open(target.href)
        }
      }
      container.addEventListener('click', onLink, true)

      const onWheel = (event: WheelEvent) => {
        if (!event.ctrlKey && !event.metaKey) return
        event.preventDefault()
        zoomTo(viewer.currentScale * Math.exp(-event.deltaY * WHEEL_ZOOM))
      }
      container.addEventListener('wheel', onWheel, { passive: false })

      teardown = () => {
        clearTimeout(progress)
        resizeDefer.dispose()
        resized.disconnect()
        container.removeEventListener('click', onLink, true)
        container.removeEventListener('wheel', onWheel)
        latest.current.onPicture(path, null)
        viewer.cleanup()
        viewer.setDocument(null)
        opened.close()
      }
    }
    start().catch((error: unknown) => {
      if (!disposed) latest.current.onFailed(pdfFailure(error))
    })
    return () => {
      disposed = true
      teardown()
    }
  }, [path, url, viewKey])

  return (
    <div className="kp-pdf absolute inset-0" data-selectable="" data-file-find={viewKey}>
      <div ref={scroll} tabIndex={0} role="group" aria-label={name} className="kp-pdf__scroll">
        <div ref={pages} className="pdfViewer" />
      </div>
      {!ready && (
        <div className="absolute inset-0 bg-surface">
          <Lines />
        </div>
      )}
      <PreviewFindBar
        target={viewKey}
        source={finder}
        summary={found}
        viewportRef={scroll}
        focusBack={focusPages}
      />
      {links.dialog}
    </div>
  )
}
