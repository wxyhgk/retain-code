// Small helpers the parts of the Bot manager share: ids, text, days, queues and the errors a change
// of a Bot raises.

import { randomBytes } from 'node:crypto'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import type { BotChangeFailReason } from '@shared/bots'
import { PRODUCT_NAME } from '@shared/product'
import type { HostSettings } from '@shared/settings'
import { HostError, invalidParams } from '../../errors'

/** The most characters of what someone outside asked that a notice keeps. */
export const ASKED_CHARS = 280

export function makeId(prefix: 'bot' | 'req' | 'ho' | 'chat' | 'reply' | 'paused'): string {
  return `${prefix}-${randomBytes(6).toString('hex')}`
}

export function cleanText(text: string | null | undefined): string | null {
  const trimmed = (text ?? '').trim()
  return trimmed.length > 0 ? trimmed : null
}

export function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  )
}

/** Verifies that the chosen agent is enabled and supports HTTP MCP required by Bots. */
export function assertBotAgentUsable(
  agentId: AgentId,
  agents: readonly AgentStatus[],
  settings: HostSettings,
): void {
  if (settings.disabledAgents.includes(agentId)) {
    throw botChangeError(
      'agent_unusable',
      invalidParams(`Agent ${agentId} is disabled in Settings.`),
    )
  }
  if (settings.mcp.kettu.off.includes(agentId)) {
    throw botChangeError(
      'agent_unusable',
      invalidParams(
        `${PRODUCT_NAME} MCP server is turned off for ${agentId}. Enable it to run a Bot.`,
      ),
    )
  }
  const status = agents.find((a) => a.id === agentId)
  if (status && status.capabilities.mcpHttp === false) {
    throw botChangeError(
      'agent_unusable',
      invalidParams(`Agent ${status.name} does not support MCP over HTTP required by Bots.`),
    )
  }
}

/** Tags a refused Bot change with why, so a change card can say it in the user's language. */
export function botChangeError(reason: BotChangeFailReason, error: HostError): HostError {
  return new HostError(error.code, error.message, { reason })
}

/** Whether an error is a Bot's full line turning work down. */
export function isQueueFull(error: unknown): error is HostError {
  return (
    error instanceof HostError &&
    typeof error.data === 'object' &&
    error.data !== null &&
    (error.data as { reason?: unknown }).reason === 'queue_full'
  )
}

/** A map's entries as a plain object for the runtime file, each value picked as it is kept. */
export function byKey<T, U>(map: Map<string, T>, pick: (value: T) => U): Record<string, U> {
  return Object.fromEntries([...map.entries()].map(([key, value]) => [key, pick(value)]))
}
