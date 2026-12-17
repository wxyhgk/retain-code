import type { ThreadEntry, ThreadState } from '@shared/thread'
import { useThreadsStore } from '@renderer/stores/threads'
import { foldable } from '../reply-fold'

// By a reply's last message, which a change replaces, so each version is measured once.
const foldables = new WeakMap<ThreadEntry, boolean>()

/** What each of a reply's messages says. */
export function repliesOf(
  state: ThreadState | null | undefined,
  agentIds: readonly string[],
): string[] {
  return agentIds.flatMap((id) => {
    const entry = state?.byId[id]
    return entry?.kind === 'agent' ? [entry.markdown] : []
  })
}

/** Whether a finished reply is long enough to be offered folded. */
export function useFoldable(sessionId: string, agentIds: readonly string[]): boolean {
  return useThreadsStore((s) => {
    const state = s.replicas[sessionId]?.state
    const last = state?.byId[agentIds.at(-1) ?? '']
    if (last?.kind !== 'agent' || last.streaming) return false
    let known = foldables.get(last)
    if (known === undefined) foldables.set(last, (known = foldable(repliesOf(state, agentIds))))
    return known
  })
}
