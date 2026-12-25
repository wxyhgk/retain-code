// Tells each connected host where this window's reader is: only when it changed, a few times a
// second at most, and while nobody else is there, only that the reader is.

import { PRESENCE_REPORT_MS, type PresenceReport } from '@shared/presence'
import { hostAt, sessionHost } from '@renderer/lib/host'
import { leader, peopleOf, setPeopleOpen, usePresenceStore } from '@renderer/stores/presence'
import { onReadingPlace } from '@renderer/stores/reading-places'
import { useViewStore } from '@renderer/stores/view'
import { regionOf } from './regions'
import { placeInFront, shows, viewKey } from './spots'

/** The hosts that take reports, '' for this computer, with what each was told last. */
const told = new Map<string, string>()
let inPanel = false
let timer: ReturnType<typeof setTimeout> | null = null
let last = 0

const idOf = (key: string): string | null => key || null

const ALONE: PresenceReport = { place: null, away: false, following: null }

const accompanied = (key: string): boolean =>
  peopleOf(usePresenceStore.getState(), idOf(key)).length > 0

function reportFor(key: string, place: PresenceReport['place'], away: boolean): PresenceReport {
  const { hidden, following } = usePresenceStore.getState()
  if (!accompanied(key)) return ALONE
  const here = place !== null && (sessionHost(place.sessionId) ?? '') === key
  return {
    place: here && !hidden ? place : null,
    away,
    following: following && (following.hostId ?? '') === key ? following.id : null,
  }
}

/** Behind someone, the reader is where they are, and not a little off as another width puts it. */
function placeNow(): PresenceReport['place'] {
  const theirs = leader(usePresenceStore.getState())?.place
  return theirs && shows(theirs) ? theirs : placeInFront(inPanel)
}

function send(): void {
  timer = null
  last = performance.now()
  const place = [...told.keys()].some(accompanied) ? placeNow() : null
  const away = document.visibilityState === 'hidden'
  for (const [key, before] of told) {
    const report = reportFor(key, place, away)
    const now = JSON.stringify(report)
    if (now === before) continue
    told.set(key, now)
    hostAt(idOf(key), 'presence.report', report).catch(() => {
      // Said again with the next change.
      if (told.get(key) === now) told.set(key, before)
    })
  }
}

/** The window was taken along to the panel, or to the thread beside it. */
export function lookAt(panel: boolean): void {
  inPanel = panel
}

/** Something about the reader's place may have changed. */
export function placeChanged(): void {
  if (timer || told.size === 0) return
  timer = setTimeout(send, Math.max(0, last + PRESENCE_REPORT_MS - performance.now()))
}

export function presenceHostOpened(hostId: string | null): void {
  hostAt(hostId, 'presence.list', undefined).then(
    (people) => {
      told.set(hostId ?? '', '')
      setPeopleOpen(hostId, people)
      placeChanged()
    },
    // A host from before has no such call, and nobody is there.
    () => presenceHostClosed(hostId),
  )
}

export function presenceHostClosed(hostId: string | null): void {
  told.delete(hostId ?? '')
  setPeopleOpen(hostId, null)
}

const anyone = (): boolean => Object.keys(usePresenceStore.getState().byHost).length > 0

const onHand = (event: Event): void => {
  const region = regionOf(event.target)
  if (!region || inPanel === (region === 'panel')) return
  inPanel = region === 'panel'
  placeChanged()
}

/** Scrolls and presses are followed only while somebody is there, so a reader alone pays nothing. */
function listen(on: boolean): void {
  const set = on ? document.addEventListener : document.removeEventListener
  const passive = { capture: true, passive: true }
  set.call(document, 'scroll', placeChanged, passive)
  set.call(document, 'selectionchange', placeChanged, passive)
  for (const name of ['wheel', 'pointerdown', 'touchstart', 'focusin']) {
    set.call(document, name, onHand, passive)
  }
}

export function initReports(): void {
  let listening = false
  let shown = viewKey()
  usePresenceStore.subscribe(() => {
    if (anyone() !== listening) listen((listening = !listening))
    placeChanged()
  })
  useViewStore.subscribe(() => {
    if (!listening) return
    const next = viewKey()
    if (next === shown) return
    const [session, pane, tab] = next.split('\0')
    const before = shown.split('\0')
    // What was just opened is what they look at, and a closed panel leaves the thread.
    if (session !== before[0]) inPanel = false
    else if (pane !== before[1] || tab !== before[2]) inPanel = pane !== ''
    shown = next
    placeChanged()
  })
  onReadingPlace(placeChanged)
  document.addEventListener('visibilitychange', placeChanged)
}
