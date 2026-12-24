// What starting a session passes between the parts that take part in it.

import type { AgentId, ConfigOption } from '@shared/thread'
import type { Bot, BotGrantLevel } from '@shared/bots'
import type { SessionProviders } from './providers'
import type {
  SelectedLimitBackupAccount,
  PreSendAccountSwitchReason,
} from '@shared/limit-account-fallback'
import type { LastTurnLimit } from '@shared/agent-host'
import type { PluginRoute } from '../plugin-runtime/hooks'

/** Input shared by `prepareBotMainSession` and `createBotMainSession`. */
export interface BotMainSessionPrepareParams {
  bot: Bot
  workspaceDir: string
  workspaceScoped: boolean
  /** Bot chat id (`BotChat.id`) so initial `<kettu-bot-context>` resolves before `chat.sessionId` binds. */
  chatId?: string
  level?: BotGrantLevel
  inheritAgentMode?: boolean
  mode?: string | null
  outside?: true
  autoTitle?: boolean
}

/** A session that starts on another account than the one asked for, and why. */
export interface CreateSwitch {
  fromAgentId: AgentId
  fromName: string
  backup: SelectedLimitBackupAccount
  why:
    { reason: PreSendAccountSwitchReason; limit: LastTurnLimit | null; preSend: true } | PluginRoute
}

/** Resolved launch parameters for a Bot main/sibling chat, shared by prepare and create/adopt. */
export interface BotMainLaunchPlan {
  effectiveLevel: BotGrantLevel
  explicitMode: string | null
  initialNativeMode: string | null
  autoTitle: boolean
  resolvedProvider: ReturnType<SessionProviders['resolveInitialProvider']>
  startValues: Record<string, string | boolean>
  explicitStartCategories: Set<ConfigOption['category']>
  skipRememberKeys: Set<string>
  startsFullAccess: boolean
  key: string
}
