import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { ThreadPlace } from '@shared/presence'
import { PersonMark } from '@renderer/components/person-mark'
import { scrollGlide } from '@renderer/lib/scroll-glide'
import {
  FOLLOW_BAR_PX,
  personColor,
  personName,
  useLedTo,
  useThreadReaders,
  type ThreadReader,
} from '@renderer/stores/presence'
import { registerThread } from '@renderer/stores/reading-places'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { useJumpToMessage } from './outline/use-jump'
import type { ThreadJumps } from './thread-jumps'
import { itemWith, placeIn, topOf } from './thread-place'

interface Props {
  sessionId: string
  viewport: RefObject<HTMLElement | null>
  content: RefObject<HTMLElement | null>
  jumps: ThreadJumps
  /** Follows the thread's end again. */
  toEnd: () => void
}

/**
 * The thread among several people: it says where its reader is, goes along with the one this window
 * follows, and marks where the others read. Inside the thread's column, which its marks lie over.
 */
export function ThreadPeople(props: Props) {
  const { sessionId, viewport, content } = props
  useEffect(
    () =>
      registerThread(sessionId, () => {
        const view = viewport.current
        const column = content.current
        return view && column && view.clientHeight > 0 ? placeIn(view, column) : undefined
      }),
    [sessionId, viewport, content],
  )
  const led = useLedTo(sessionId)
  const readers = useThreadReaders(sessionId)
  return (
    <>
      {led !== '' && <GoAlong {...props} led={led} />}
      {readers !== '' && <Marks readers={readers} content={content} />}
    </>
  )
}

function GoAlong({ sessionId, viewport, content, jumps, toEnd, led }: Props & { led: string }) {
  const { jumpTo } = useJumpToMessage(sessionId, viewport, content, jumps)
  const glide = useMemo(() => scrollGlide(() => viewport.current), [viewport])
  const latest = useRef({ jumpTo, jumps, toEnd })
  useEffect(() => {
    latest.current = { jumpTo, jumps, toEnd }
  })
  /** The message the thread was last taken to; '' at its end. */
  const shown = useRef<string | null>(null)
  useEffect(() => () => glide.stop(), [glide])
  useEffect(() => {
    const place = JSON.parse(led) as ThreadPlace | null
    const { jumpTo, jumps, toEnd } = latest.current
    if (!place) {
      glide.stop()
      if (shown.current !== '') toEnd()
      shown.current = ''
      return
    }
    let live = true
    const glideThere = (): void => {
      glide.to(() => {
        const view = viewport.current
        const item = content.current && itemWith(content.current, place.entryId)
        if (!view || !item) return null
        const by = topOf(item, place) - view.getBoundingClientRect().top - FOLLOW_BAR_PX
        const most = view.scrollHeight - view.clientHeight - view.scrollTop
        return Math.max(-view.scrollTop, Math.min(by, most))
      }, prefersReducedMotion())
    }
    const go = async (): Promise<void> => {
      if (shown.current !== place.entryId) {
        // Lets go of the thread's end, and renders the message where it is not yet.
        const near = content.current && itemWith(content.current, place.entryId)
        if (!near && !(await jumpTo({ entryId: place.entryId, pos: null }, { instant: true }))) {
          return
        }
        if (near) await jumps.reveal(place.entryId)
        if (!live) return
        shown.current = place.entryId
      }
      glideThere()
    }
    void go()
    return () => {
      live = false
    }
  }, [led, glide, viewport, content])
  return null
}

interface Mark extends ThreadReader {
  top: number
  row: number
}

function Marks({ readers, content }: { readers: string; content: RefObject<HTMLElement | null> }) {
  const [marks, setMarks] = useState<Mark[]>([])
  useEffect(() => {
    const column = content.current
    if (!column) return
    const people = JSON.parse(readers) as ThreadReader[]
    let frame = 0
    const place = (): void => {
      frame = 0
      const origin = column.getBoundingClientRect().top
      const next: Mark[] = []
      for (const person of people) {
        const item = itemWith(column, person.at.entryId)
        if (!item) continue
        const top = Math.round(topOf(item, person.at) - origin)
        const row = next.filter((other) => Math.abs(other.top - top) < 18).length
        next.push({ ...person, top, row })
      }
      setMarks(next)
    }
    const schedule = (): void => {
      if (!frame) frame = requestAnimationFrame(place)
    }
    schedule()
    // Everything above a place that changes its height moves it, and the column with it.
    const sizes = new ResizeObserver(schedule)
    sizes.observe(column)
    return () => {
      cancelAnimationFrame(frame)
      sizes.disconnect()
    }
  }, [readers, content])
  return (
    <div className="person-marks">
      {marks.map(({ id, role, name, top, row }) => (
        <PersonMark
          key={id}
          name={personName({ role, name })}
          color={personColor(id)}
          top={top}
          row={row}
        />
      ))}
    </div>
  )
}
