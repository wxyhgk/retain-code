import { useThreadsStore } from '@renderer/stores/threads'
import { userText } from './user-text'

/** What the reply `agentIds` answered, and the user's message it answered. */
export function exchange(sessionId: string, agentIds: readonly string[]) {
  const state = useThreadsStore.getState().replicas[sessionId]?.state
  if (!state) return null
  const answer = agentIds
    .map((id) => {
      const entry = state.byId[id]
      return entry?.kind === 'agent' ? entry.markdown.trim() : ''
    })
    .filter(Boolean)
    .join('\n\n')
  const before = state.order.slice(0, state.order.indexOf(agentIds[0]!))
  // Not what another session reported, which a reply may follow as well.
  const asked = before.findLast((id) => {
    const entry = state.byId[id]
    return entry?.kind === 'user' && !entry.from
  })
  const question = asked ? state.byId[asked] : undefined
  return answer
    ? { answer, question: question?.kind === 'user' ? userText(question.content).trim() : '' }
    : null
}
