// The timers agents set to be woken in their own sessions, for the sessions shown here.

import { create } from 'zustand'
import type { AgentTimer } from '@shared/agent-timers'
import { hostAt } from '@renderer/lib/host'

interface SessionTimers {
  hostId: string | null
  timers: AgentTimer[]
}

const NONE: AgentTimer[] = []

const useStore = create<{ bySession: Record<string, SessionTimers> }>()(() => ({ bySession: {} }))

export function useAgentTimers(sessionId: string): AgentTimer[] {
  return useStore((s) => s.bySession[sessionId]?.timers ?? NONE)
}

export function receiveAgentTimers(
  hostId: string | null,
  sessionId: string,
  timers: AgentTimer[],
): void {
  useStore.setState((s) => ({
    bySession: { ...s.bySession, [sessionId]: { hostId, timers } },
  }))
}

/** Reads a session's timers; changes after that arrive as events. */
export async function loadAgentTimers(hostId: string | null, sessionId: string): Promise<void> {
  const before = useStore.getState().bySession[sessionId]
  try {
    const timers = await hostAt(hostId, 'timers.list', { sessionId })
    // An event that came meanwhile is newer than this answer.
    if (useStore.getState().bySession[sessionId] !== before) return
    receiveAgentTimers(hostId, sessionId, timers)
  } catch {
    // An older host has no timers, and one that is away is asked again when it is back.
  }
}

/** The host is back, so what its sessions' timers did meanwhile is read again. */
export function agentTimersHostOpened(hostId: string | null): void {
  for (const [sessionId, known] of Object.entries(useStore.getState().bySession)) {
    if (known.hostId === hostId) void loadAgentTimers(hostId, sessionId)
  }
}
