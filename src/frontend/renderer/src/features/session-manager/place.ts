// Where the Sessions page was left, kept while the window is open, so opening a session and going
// back returns to the same list.

import { create } from 'zustand'
import { readJson, writeJson } from '@renderer/lib/storage'

export const SORTS = ['activity', 'created', 'title'] as const
export type Sort = (typeof SORTS)[number]

const SORT_KEY = 'kettu.session-manager.sort'

/** Which sessions the page lists. A null project is a computer's No project. */
export type Place =
  | { kind: 'all' | 'quiet' | 'archived' }
  | { kind: 'project'; path: string }
  | { kind: 'group'; hostId: string | null; id: string }
  | { kind: 'no-project'; hostId: string | null }

interface PlaceStore {
  place: Place
  query: string
  sort: Sort
}

const saved = readJson<unknown>(SORT_KEY, 'activity')

export const usePlaceStore = create<PlaceStore>()(() => ({
  place: { kind: 'all' },
  query: '',
  sort: SORTS.find((sort) => sort === saved) ?? 'activity',
}))

export function setSort(sort: Sort): void {
  writeJson(SORT_KEY, sort)
  usePlaceStore.setState({ sort })
}

export function placeKey(place: Place): string {
  switch (place.kind) {
    case 'project':
      return `project:${place.path}`
    case 'group':
      return `group:${place.hostId ?? ''}:${place.id}`
    case 'no-project':
      return `no-project:${place.hostId ?? ''}`
    default:
      return place.kind
  }
}
