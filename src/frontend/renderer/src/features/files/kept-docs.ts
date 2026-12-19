import { useSyncExternalStore } from 'react'

/**
 * The files a page editor shows, by `projectPath\0path`. A file in one stays mounted, hidden,
 * after the pane shows another, so coming back to it does not start the page again.
 */
let live: ReadonlySet<string> = new Set()
const listeners = new Set<() => void>()

export const liveKey = (projectPath: string, path: string): string => `${projectPath}\0${path}`

/** Marks a file as shown in a page editor until the returned function is called. */
export function holdLiveDoc(key: string): () => void {
  live = new Set(live).add(key)
  listeners.forEach((listener) => listener())
  return () => {
    const next = new Set(live)
    next.delete(key)
    live = next
    listeners.forEach((listener) => listener())
  }
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export const useLiveDocs = (): ReadonlySet<string> => useSyncExternalStore(subscribe, () => live)

/** How many files in page editors stay mounted besides the one shown. */
export const KEPT_DOCS = 3

export interface KeptDocs {
  active: string | null
  /** The mounted files in the order they were first mounted, which never changes: moving an
   * iframe in the document starts its page again. */
  mounted: readonly string[]
  /** The mounted files, the most recently shown first. */
  recent: readonly string[]
}

export const keptDocs = (active: string | null): KeptDocs => ({
  active,
  mounted: active ? [active] : [],
  recent: active ? [active] : [],
})

/**
 * The files to keep mounted once `active` is shown: it, and the last few shown before it that are
 * still open and in a page editor. Returns `prev` itself when nothing changed.
 */
export function nextKeptDocs(
  prev: KeptDocs,
  active: string | null,
  open: ReadonlySet<string>,
  isLive: (id: string) => boolean,
): KeptDocs {
  const recent = [...(active ? [active] : []), ...prev.recent.filter((id) => id !== active)]
    .filter((id) => id === active || (open.has(id) && isLive(id)))
    .slice(0, KEPT_DOCS + (active ? 1 : 0))
  const keep = new Set(recent)
  const mounted = [
    ...prev.mounted.filter((id) => keep.has(id)),
    ...(active && !prev.mounted.includes(active) ? [active] : []),
  ]
  const same = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((id, index) => id === b[index])
  if (prev.active === active && same(prev.mounted, mounted) && same(prev.recent, recent)) {
    return prev
  }
  return { active, mounted, recent }
}
