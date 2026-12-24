// Where RetainNote's page goes: main draws it over this frame, so the frame tells main where it
// is, and shows a still of the page while a menu or dialog of the app has to lie over it.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { nextLoopFrame } from '@renderer/lib/beat'
import { covers, observeOverlayGeometry } from '@renderer/features/browser'
import { isShellResizing, observeShellResize } from '@renderer/features/shell'
import { useOpenOverlays } from '@renderer/stores/overlays'
import { useSettingsStore } from '@renderer/stores/settings'
import type { NotesBounds } from '@shared/notes'

function boundsOf(element: Element, zoom: number): NotesBounds | null {
  const rect = element.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return null
  const radius = parseFloat(getComputedStyle(element).borderBottomLeftRadius) || 0
  return {
    x: Math.max(0, Math.round(rect.left * zoom)),
    y: Math.max(0, Math.round(rect.top * zoom)),
    width: Math.round(rect.width * zoom),
    height: Math.round(rect.height * zoom),
    radius: Math.round(radius * zoom),
  }
}

/** `loads` counts the times the page was asked for anew, each of which loads it again. */
export function NotesView({ url, loads }: { url: string; loads: number }) {
  const frame = useRef<HTMLDivElement>(null)
  const sent = useRef('')
  const loaded = useRef(0)
  const zoom = useSettingsStore((s) => s.settings.appearance.zoom)
  const overlays = useOpenOverlays()
  const hasOverlays = Object.keys(overlays).length > 0
  const [still, setStill] = useState<string | null>(null)
  // The latest wish: the still comes later, and what covered the page may be gone by then.
  const covered = useRef(false)

  const place = useCallback(() => {
    const bounds = frame.current && boundsOf(frame.current, zoom)
    const text = JSON.stringify(bounds)
    if (!bounds || text === sent.current) return
    sent.current = text
    void window.kettu.notes.setBounds(bounds).catch(() => {})
  }, [zoom])

  const cover = useCallback(() => {
    if (!frame.current || isShellResizing(frame.current)) return
    const now = covers(frame.current)
    if (now === covered.current) return
    covered.current = now
    if (!now) {
      // The page shows before its still goes, or the frame would flash empty.
      void window.kettu.notes
        .thaw()
        .catch(() => {})
        .then(() => {
          if (!covered.current) setStill(null)
        })
      return
    }
    void window.kettu.notes
      .freeze()
      .then((image) => {
        if (covered.current) setStill(image)
        else void window.kettu.notes.thaw()
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    const bounds = frame.current && boundsOf(frame.current, zoom)
    if (!bounds) return
    const reload = loads !== loaded.current
    loaded.current = loads
    sent.current = JSON.stringify(bounds)
    void window.kettu.notes.show(url, bounds, reload).catch((error: unknown) => {
      console.error('Could not show RetainNote', error)
    })
    // Zooming moves the frame, which `place` reports.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, loads])

  useEffect(
    () => () => {
      covered.current = false
      void window.kettu.notes.hide().catch(() => {})
    },
    [],
  )

  useLayoutEffect(() => {
    const element = frame.current
    if (!element) return
    const moved = (): void => {
      place()
      cover()
    }
    moved()
    const observer = new ResizeObserver(moved)
    observer.observe(element)
    // The sidebar's width moves the frame, too, even where it does not resize it.
    const main = element.closest('.ui-as-main')
    if (main) observer.observe(main)
    window.addEventListener('resize', moved)
    let endFollow = (): void => {}
    const follow = (): void => {
      place()
      endFollow = nextLoopFrame(follow)
    }
    const stopResize = observeShellResize(element, (resizing) => {
      endFollow()
      if (resizing) follow()
      else moved()
    })
    return () => {
      endFollow()
      stopResize()
      observer.disconnect()
      window.removeEventListener('resize', moved)
    }
  }, [place, cover])

  useEffect(() => {
    const check = requestAnimationFrame(cover)
    const stop = hasOverlays ? observeOverlayGeometry(cover) : undefined
    return () => {
      cancelAnimationFrame(check)
      stop?.()
    }
  }, [cover, overlays, hasOverlays])

  return (
    <div ref={frame} className="k-notes__view">
      {still && <img src={still} alt="" aria-hidden className="k-notes__still" />}
    </div>
  )
}
