// Following someone: the window goes where they go until its reader takes it back, by scrolling,
// by going somewhere else or with Escape.

import { isSessionOverlayOpen } from '@renderer/features/session'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { sessionHost } from '@renderer/lib/host'
import { scrollGlide } from '@renderer/lib/scroll-glide'
import { leader, peopleOf, personName, usePresenceStore } from '@renderer/stores/presence'
import { changesOf, onReadingPlace } from '@renderer/stores/reading-places'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import type { PresencePerson } from '@shared/presence'
import { regionOf } from './regions'
import { lookAt } from './report'
import { goTo, shownLines, shows, viewKey } from './spots'

/** How long someone may be gone, or between places, before the window stops waiting for them. */
const GONE_MS = 5000
const PLACELESS_MS = 1500

const SCROLL_KEYS = new Set(['ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp', ' '])
/** What a press in the thread or the panel may be on without taking the window back. */
const CONTROLS = 'button, a, summary, input, textarea, select, [role="button"], [aria-haspopup]'

/** When the person came back, whose page then still opens. */
let backAt = -Infinity
let waiting: { timer: ReturnType<typeof setTimeout>; for: 'gone' | 'unseen' } | null = null
/** What the window showed when it last arrived somewhere behind the person. */
let arrived = ''
/** Set while the window is being taken along, whose changes are not the reader's. */
let going = false

const lines = scrollGlide(() => shownLines()?.lines.scroller ?? null)

export function follow(hostId: string | null, person: PresencePerson): void {
  settle()
  arrived = viewKey()
  usePresenceStore.setState({
    following: { hostId, id: person.id, name: personName(person), lost: false },
  })
}

export function stopFollowing(): void {
  settle()
  lines.stop()
  usePresenceStore.setState({ following: null })
}

function settle(): void {
  if (waiting) clearTimeout(waiting.timer)
  waiting = null
}

/** They are gone or cannot be seen: gives them a moment, as for a reload, then says so and stops. */
function wait(why: 'gone' | 'unseen'): void {
  if (waiting?.for === why) return
  settle()
  const timer = setTimeout(
    () => {
      const name = usePresenceStore.getState().following?.name ?? ''
      stopFollowing()
      toast(i18n.t(`share:presence.${why}`, { name }))
    },
    why === 'gone' || performance.now() - backAt < GONE_MS ? GONE_MS : PLACELESS_MS,
  )
  waiting = { timer, for: why }
}

/** Takes the window to where the person is now. */
function goAlong(): void {
  const state = usePresenceStore.getState()
  const { following } = state
  if (!following) return
  const person = peopleOf(state, following.hostId).find(({ id }) => id === following.id)
  if (following.lost === Boolean(person)) {
    if (person) backAt = performance.now()
    usePresenceStore.setState({ following: { ...following, lost: !person } })
    return
  }
  // Nobody is known to be gone while this window's own connection is.
  if (!person) return state.open[following.hostId ?? ''] ? wait('gone') : settle()
  if (!person.place || sessionHost(person.place.sessionId) !== following.hostId) {
    return wait('unseen')
  }
  // They follow this window: the two would only push each other around.
  if (!leader(state)) return settle()
  const { place } = person
  if (!shows(place)) {
    going = true
    const known = goTo(place)
    going = false
    if (!known) return wait('unseen')
  }
  settle()
  arrived = viewKey()
  if (place.spot) lookAt(place.spot.kind !== 'thread')
  alongLines(place.spot)
  if (place.spot?.kind === 'changes' && place.spot.path !== null) {
    const list = changesOf(place.sessionId)
    const { projectPath, path } = place.spot
    if (list?.projectPath === projectPath && list.path !== path) list.open(path)
  }
}

/** The lines of the file they read, once it is on screen here. */
function alongLines(spot: NonNullable<PresencePerson['place']>['spot']): void {
  if (spot?.kind !== 'file' || spot.top === null) return lines.stop()
  const { projectPath, path, top } = spot
  lines.to(() => {
    const here = shownLines()
    return here?.projectPath === projectPath && here.path === path
      ? here.lines.distanceTo(top)
      : null
  }, prefersReducedMotion())
}

const onScroll = (event: Event): void => {
  // With Ctrl held, or by a pinch, it zooms.
  if ((event as WheelEvent).ctrlKey) return
  if (regionOf(event.target)) stopFollowing()
}

const onPress = (event: PointerEvent): void => {
  if (event.button !== 0 || !regionOf(event.target)) return
  if ((event.target as Element).closest(CONTROLS)) return
  stopFollowing()
}

const isField = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  target.closest('input, textarea, select, [contenteditable="true"]') !== null

const onKey = (event: KeyboardEvent): void => {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape') {
    if (isSessionOverlayOpen()) return
    // One Escape does one thing: this one does not also stop the agent.
    event.preventDefault()
    event.stopPropagation()
    stopFollowing()
    return
  }
  const { target } = event
  const inFile = regionOf(target) === 'panel' && !(target as Element).closest('input, textarea')
  if (SCROLL_KEYS.has(event.key) && (inFile || !isField(target)) && !isSessionOverlayOpen()) {
    if (target === document.body || regionOf(target)) stopFollowing()
  }
}

function listen(on: boolean): void {
  const set = (on ? window.addEventListener : window.removeEventListener).bind(window)
  set('wheel', onScroll, { capture: true, passive: true })
  set('touchmove', onScroll, { capture: true, passive: true })
  set('pointerdown', onPress as EventListener, { capture: true, passive: true })
  set('keydown', onKey as EventListener, true)
}

export function initFollow(): void {
  let listening = false
  usePresenceStore.subscribe((state, before) => {
    if (Boolean(state.following) !== listening) listen((listening = !listening))
    if (
      state.following &&
      (state.following !== before.following ||
        state.byHost !== before.byHost ||
        state.open !== before.open)
    ) {
      goAlong()
    }
  })
  useViewStore.subscribe(() => {
    const { following } = usePresenceStore.getState()
    if (!following || going || viewKey() === arrived) return
    const place = leader(usePresenceStore.getState())?.place
    // Late, as when a question about unsaved work was in between.
    if (place && shows(place)) arrived = viewKey()
    else stopFollowing()
  })
  onReadingPlace(() => {
    if (usePresenceStore.getState().following) goAlong()
  })
}
