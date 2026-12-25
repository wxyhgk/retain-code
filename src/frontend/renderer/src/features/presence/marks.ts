// Marks where the others read in the file this window shows.

import { sessionHost } from '@renderer/lib/host'
import { peopleOf, personColor, personName, usePresenceStore } from '@renderer/stores/presence'
import { onReadingPlace, type FileLines, type LineMark } from '@renderer/stores/reading-places'
import { useViewStore } from '@renderer/stores/view'
import { sessionInFront, shownLines } from './spots'

let marked: { lines: FileLines; key: string } | null = null
let frame = 0

function mark(): void {
  frame = 0
  const sessionId = sessionInFront()
  const state = usePresenceStore.getState()
  const people = sessionId === null ? [] : peopleOf(state, sessionHost(sessionId))
  const shown = people.length > 0 ? shownLines() : null
  const marks: LineMark[] = []
  for (const person of shown ? people : []) {
    const spot = person.place?.spot
    const line = spot?.kind === 'file' ? (spot.line ?? spot.top) : null
    if (spot?.kind !== 'file' || line === null) continue
    // One who follows is where the followed is, whose first line needs no mark behind them.
    if (person.following !== null) continue
    if (state.following?.id === person.id && line === spot.top) continue
    if (spot.projectPath !== shown!.projectPath || spot.path !== shown!.path) continue
    marks.push({ id: person.id, name: personName(person), color: personColor(person.id), line })
  }
  if (marked && marked.lines !== shown?.lines) marked = null
  const key = JSON.stringify(marks)
  if (!shown || (marked?.key ?? '[]') === key) return
  marked = { lines: shown.lines, key }
  shown.lines.mark(marks)
}

const schedule = (): void => {
  if (!frame) frame = requestAnimationFrame(mark)
}

export function initMarks(): void {
  let anyone = false
  usePresenceStore.subscribe((state, before) => {
    if (state.byHost === before.byHost && state.following === before.following) return
    anyone = Object.keys(state.byHost).length > 0
    schedule()
  })
  const changed = (): void => {
    if (anyone) schedule()
  }
  useViewStore.subscribe(changed)
  onReadingPlace(changed)
}
