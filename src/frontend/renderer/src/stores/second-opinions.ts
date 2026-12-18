import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { readJson, writeJson } from '@renderer/lib/storage'

// The sessions that other agents were asked about a reply in, so the reply can show their answers
// beside its own. Kept on this device: a session's summary does not say which reply it is about.

const KEY = 'kettu.second-opinions'

/** How many asks are kept; the oldest is forgotten past it. */
const MAX_KEPT = 200

interface Ask {
  sessionId: string
  /** The reply's last message. */
  entryId: string
  childIds: string[]
}

function isAsk(value: unknown): value is Ask {
  const ask = value as Partial<Ask> | null
  return (
    typeof ask === 'object' &&
    typeof ask?.sessionId === 'string' &&
    typeof ask.entryId === 'string' &&
    Array.isArray(ask.childIds) &&
    ask.childIds.every((id) => typeof id === 'string')
  )
}

function load(): Ask[] {
  const kept = readJson<unknown>(KEY, [])
  return Array.isArray(kept) ? kept.filter(isAsk) : []
}

const useSecondOpinions = create<{ asks: readonly Ask[] }>()(() => ({ asks: load() }))

export function rememberOpinions(ask: Ask): void {
  if (ask.childIds.length === 0) return
  const asks = [...useSecondOpinions.getState().asks, ask].slice(-MAX_KEPT)
  useSecondOpinions.setState({ asks })
  writeJson(KEY, asks)
}

/** The sessions asked about the reply that ends in `entryId`, in the order they were asked. */
export function useOpinionIds(sessionId: string, entryId: string): string[] {
  return useSecondOpinions(
    useShallow((s) =>
      s.asks.flatMap((ask) =>
        ask.entryId === entryId && ask.sessionId === sessionId ? ask.childIds : [],
      ),
    ),
  )
}
