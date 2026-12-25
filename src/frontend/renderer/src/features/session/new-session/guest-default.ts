// What a guest's New session starts with: the agent and model of the project's latest session. The
// owner's own default is a setting of theirs, which no guest reads.

import { useEffect, useRef } from 'react'
import type { AgentId } from '@shared/thread'
import { isGuest } from '@renderer/lib/guest'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import {
  optionsOn,
  picksOf,
  pickOption,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { useSessionsStore } from '@renderer/stores/sessions'
import { applyDefaultPaneAgent } from '@renderer/stores/view'
import { canStart } from './start-options'

export function useGuestDefault(paneId: string | null, agentId: AgentId | null): void {
  const guest = isGuest()
  // A guest has one project at most, so the latest session they see is one of it.
  const latest = useSessionsStore((s) => {
    if (!guest) return undefined
    const own = Object.values(s.byId).filter(({ parentId }) => parentId === null)
    return own.sort((a, b) => b.updatedAt - a.updatedAt)[0]
  })
  const starts = useAgentsStore((s) => {
    const status = latest && agentsOn(s, null).byId[latest.agentId]
    return !!status && canStart(status)
  })
  const model = useAgentOptionsStore((s) =>
    latest
      ? optionsOn(s, null)[latest.agentId]?.config?.find(({ category }) => category === 'model')
      : undefined,
  )
  const picked = useRef(false)
  useEffect(() => {
    if (paneId && latest && starts && !agentId) applyDefaultPaneAgent(paneId, latest.agentId)
  }, [paneId, latest, starts, agentId])
  useEffect(() => {
    if (picked.current || !latest?.model || !model || agentId !== latest.agentId) return
    picked.current = true
    const picks = picksOf(useAgentOptionsStore.getState(), null, latest.agentId)
    if (picks?.[model.id] === undefined) pickOption(null, latest.agentId, model.id, latest.model)
  }, [latest, model, agentId])
}
