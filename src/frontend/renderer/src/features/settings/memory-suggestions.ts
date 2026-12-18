// Which suggestions to tidy Kettu's own memory Settings > Memory shows, and those dismissed here.

import { useMemo } from 'react'
import { create } from 'zustand'
import type { MemoryEntry, MemoryScope } from '@shared/memory'
import { memoryUpkeep, type MemoryUpkeep, type MemoryUpkeepEntry } from '@shared/memory-upkeep'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useClock } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import type { ProjectMemoryItem } from './memory-data'
import { memoryItemKey } from './memory-items'

const KEY = 'kettu.memory-upkeep-hidden'
/** How many dismissed suggestions are remembered; the oldest is forgotten past it. */
const MAX_HIDDEN = 500
/** Suggestions shown at once; the next ones follow as these are settled. */
const SHOWN = 4
const DAY = 86_400_000

function load(): string[] {
  const kept = readJson<unknown>(KEY, [])
  return Array.isArray(kept) ? kept.filter((id) => typeof id === 'string') : []
}

const useHidden = create<{ hidden: string[] }>()(() => ({ hidden: load() }))

/** Leaves a suggestion out until one of its entries changes. */
export function dismissSuggestion(id: string): void {
  const next = [...useHidden.getState().hidden, id].slice(-MAX_HIDDEN)
  useHidden.setState({ hidden: next })
  writeJson(KEY, next)
}

export interface MemorySuggestion extends MemoryUpkeep<MemoryUpkeepEntry> {
  /** Changes when one of its entries does, so a dismissed one is judged afresh. */
  id: string
}

/** The Settings item of an entry's page. */
export const suggestedItem = ({ project, entry }: MemoryUpkeepEntry): string => {
  const scope: MemoryScope = project === null ? { layer: 'global' } : { layer: 'project', project }
  return memoryItemKey(scope, entry.id)
}

/** What to suggest for the listed entries; pass null for a layer Kettu does not keep itself. */
export function useMemorySuggestions(
  global: readonly MemoryEntry[] | null,
  projects: readonly ProjectMemoryItem[] | null,
): { shown: MemorySuggestion[]; count: number } {
  const { hostId } = useHostScope()
  const hidden = useHidden((s) => s.hidden)
  const day = useClock((now) => Math.floor(now / DAY))
  return useMemo(() => {
    const entries: MemoryUpkeepEntry[] = [
      ...(global ?? []).map((entry) => ({ project: null, entry })),
      ...(projects ?? []).map(({ project, entry }) => ({ project: project.path, entry })),
    ]
    const open = memoryUpkeep(entries, day * DAY)
      .map((found) => ({
        ...found,
        id: [
          hostId ?? '',
          found.kind,
          ...found.entries.map((item) => `${suggestedItem(item)}@${item.entry.updatedAt}`),
        ].join(' '),
      }))
      .filter(({ id }) => !hidden.includes(id))
    return { shown: open.slice(0, SHOWN), count: open.length }
  }, [global, projects, hidden, day, hostId])
}
