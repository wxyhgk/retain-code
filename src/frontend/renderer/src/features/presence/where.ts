// Where someone is, in plain words.

import type { TFunction } from 'i18next'
import type { PresencePerson, PresenceSpot } from '@shared/presence'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'

/** A long path keeps its end, which says more. */
const PATH_LENGTH = 40

function shortPath(path: string): string {
  if (path.length <= PATH_LENGTH) return path
  const parts = path.split('/')
  let kept = parts.pop() ?? path
  while (parts.length > 0 && kept.length + parts.at(-1)!.length + 3 <= PATH_LENGTH) {
    kept = `${parts.pop()}/${kept}`
  }
  return `…/${kept}`
}

function spotWords(t: TFunction<'share'>, spot: PresenceSpot | null): string {
  switch (spot?.kind) {
    case 'thread':
      return t(spot.at ? 'presence.at.earlier' : 'presence.at.latest')
    case 'file': {
      const path = shortPath(spot.path)
      return spot.line === null
        ? t('presence.at.file', { path })
        : t('presence.at.line', { path, line: spot.line })
    }
    case 'diff':
      return t('presence.at.diff', { path: shortPath(spot.path) })
    case 'changes':
      return spot.path === null
        ? t('presence.at.changes')
        : t('presence.at.diff', { path: shortPath(spot.path) })
    case 'discussion':
      return t('presence.at.discussion')
    case undefined:
      return t('presence.at.session')
  }
}

/** For the reader of the session `here`: someone in another is said to be in that one. */
export function whereIs(t: TFunction<'share'>, person: PresencePerson, here: string): string {
  const { place, away } = person
  // An agent reads through its tools and is at no place anyone could follow it to.
  if (person.agent) return t('agentGuest')
  if (!place) return t(away ? 'presence.away' : 'presence.at.none')
  const other = useSessionsStore.getState().byId[place.sessionId]
  const words =
    place.sessionId === here
      ? spotWords(t, place.spot)
      : t('presence.at.elsewhere', { title: other ? sessionTitle(other) : t('presence.at.other') })
  return away ? `${t('presence.away')} · ${words}` : words
}
