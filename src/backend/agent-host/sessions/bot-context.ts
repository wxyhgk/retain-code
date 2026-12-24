// What a Bot's sessions tell their agent about the Bot, when the main chat has to be told again,
// and what a user's message says of the Bots it mentions.

import {
  buildBotMentionGuidance,
  extractBotMentionHandles,
  type BotMentionGuidanceMode,
  type BotMentionTarget,
} from '@shared/bots'
import type { UserContent } from '@shared/thread'
import type { PromptBlock } from '../connection'
import type { SessionRecord } from '../storage'
import type { SessionCore } from './core'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionParts } from './parts'
import { opensWithSlash } from './prompt-queue'
import { hasActiveWorktree } from './worktree-records'
import { sanitizeLegacyBotWorkContext } from '../bots/delivery'

export class BotContext {
  /** Bot main sessions whose role/target config changed and need refreshed hidden wire context once. */
  readonly dirtyBotContextSessions = new Set<string>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botMainContext'
      | 'botMentionTargets'
      | 'botWorkContext'
      | 'diagnostics'
      | 'settings'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'botSessions' | 'promptPrefixes'>,
  ) {}

  /**
   * Marks a Bot main session so its next turn injects refreshed hidden Bot context on the wire.
   * When the session has not sent any turn yet, also clears its frozen prompt prefix so a
   * reconnect or reload before turn 1 rebuilds and re-freezes the latest Bot context.
   */
  markBotContextDirty(sessionId: string): void {
    this.dirtyBotContextSessions.add(sessionId)
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (
      record &&
      record.origin === 'bot_main' &&
      !this.parts.botSessions.isNonEmptyBotMain(record) &&
      this.parts.promptPrefixes.clearPromptPrefix(record) &&
      this.core.records.get(record.id) === record
    ) {
      this.core.saveIndex(record.id)
    }
  }

  /** Whether the session's next prompt has to carry its Bot context again. */
  needsBotContext(sessionId: string): boolean {
    return this.dirtyBotContextSessions.has(sessionId)
  }

  /** Whether a Bot's main chat needs its context again with `wire`, steered into a running turn. */
  steerNeedsBotContext(live: Live, wire: readonly PromptBlock[]): boolean {
    return (
      live.record.origin === 'bot_main' && !opensWithSlash(wire) && this.needsBotContext(live.id)
    )
  }

  /** The session's agent has the current Bot context: its next prompt needs none. */
  botContextSent(sessionId: string): void {
    this.dirtyBotContextSessions.delete(sessionId)
  }

  forget(sessionId: string): void {
    this.dirtyBotContextSessions.delete(sessionId)
  }

  /** Reads the hidden Bot block for a Bot's chat or work session, if any. */
  async botMainContextFor(sessionId: string, record: SessionRecord): Promise<string | null> {
    const botId = record.bot?.botId
    if (!botId) return null
    if (record.origin === 'bot_work' && !hasActiveWorktree(record.worktree)) {
      return null
    }
    const remoteFallback = (): string | null =>
      record.origin === 'bot_work' && record.bot?.homeHostId && record.botContext
        ? sanitizeLegacyBotWorkContext(record.botContext, {
            botName: record.bot.botName,
            botHandle: record.bot.botHandle,
            branch: record.branch,
          })
        : null
    if (record.origin === 'bot_main') {
      const read = this.deps.botMainContext
      if (!read) return null
      const chatId = this.core.live.get(sessionId)?.botChatId
      try {
        const text = await read(botId, sessionId, chatId ? { chatId } : undefined)
        return text && text.trim() ? text : null
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `Could not read Bot context for ${sessionId}: ${(error as Error).message}`,
        )
        return null
      }
    }
    if (record.origin !== 'bot_work') return null
    const read = this.deps.botWorkContext
    if (!read) {
      return remoteFallback()
    }
    try {
      const text = await read(botId, sessionId)
      if (text && text.trim()) return text
      // Work a Bot on another computer sent: its home told it how to deliver when it started.
      return remoteFallback()
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read Bot context for ${sessionId}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /**
   * 同步提取需要解析的句中 Bot 候选 handle；非普通顶层用户会话、非用户消息或无 `@handle` 时
   * 直接返回 null，避免引入多余的 Promise/microtask 开销。
   */
  mentionedBotHandlesFor(
    live: Live,
    shown: readonly UserContent[],
    isUserMessage: boolean,
  ): string[] | null {
    if (!this.deps.botMentionTargets || !isUserMessage) return null
    const { origin, parentId, startedBy, remoteStartedBy } = live.record
    // 仅针对普通顶层用户会话；bot_main/bot_work/routine/task/subagent 及派生子会话不注入。
    if (origin !== 'user' || parentId || startedBy || remoteStartedBy) return null
    const text = shown.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
    const handles = extractBotMentionHandles(text)
    return handles.length > 0 ? handles : null
  }

  /**
   * 为普通顶层用户会话中句中提及真实可见 Bot 的消息构造仅走线缆（wire-only）的
   * `<kettu-bot-mention>` 隐藏引导块；无命中时返回 null，避免额外 token 开销。
   */
  async botMentionGuidanceFor(live: Live, handles: readonly string[]): Promise<string | null> {
    const lookup = this.deps.botMentionTargets
    if (!lookup || handles.length === 0) return null
    let targets: BotMentionTarget[]
    try {
      targets = await lookup(live.id, handles)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not resolve mentioned Bots for ${live.id}: ${(error as Error).message}`,
      )
      return null
    }
    if (targets.length === 0) return null
    const allowAgentHandoff = this.deps.settings().bots?.allowAgentHandoff !== false
    const runtime = this.deps.agents.runtime(live.record.agentId)
    const mcpAvailable = runtime
      ? runtime.init.capabilities.mcpHttp !== false && runtime.kettu !== false
      : true
    const mode: BotMentionGuidanceMode = !allowAgentHandoff
      ? 'disabled_by_setting'
      : mcpAvailable
        ? 'enabled'
        : 'mcp_unavailable'
    return buildBotMentionGuidance(targets, mode)
  }
}
