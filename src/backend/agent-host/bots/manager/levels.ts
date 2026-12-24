// The access levels Bot work starts at: from the chat, the caller, the folder and the session the
// request came from.

import { realpath } from 'node:fs/promises'
import {
  type AgentId,
  harnessOf,
  isFullAccessMode,
  isUnrestrictedSandboxMode,
} from '@shared/agents'
import {
  type BotEntry,
  entryCeiling,
  grantLevelForTarget,
  isOwnerBotSource,
  maxGrantLevel,
  minGrantLevel,
  scopeOfLevel,
  grantLevelOfModeRank,
  effectiveBotRequestLevel,
} from '@shared/bot-grants'
import {
  type Bot,
  type BotAvatar,
  type BotChat,
  botChatCeiling,
  botChatLevel,
  botChatOfSession,
  botChats,
  botDefaultChat,
  type BotGrantLevel,
  type BotRequest,
  type BotRequestSource,
  type BotSessionRef,
  isBotOutsideChat,
  shouldBotChatInheritAgentStartMode,
  botRequestChatSession,
} from '@shared/bots'
import {
  isRankedHarness,
  type ModeRank,
  normalizeModeAlias,
  permissionModeRank,
} from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import type { PermissionScope } from '@shared/routines'
import { canonicalizePath, samePath } from '../../../../common/node/paths'
import { startModeIn } from '../../agent-config/agent-options'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { FromSession } from '@shared/thread'
import type { BotManagerDeps } from '../manager-deps'
import { cleanText } from '../chat-text'
import { WORKSPACE_SCOPED_HARNESSES } from '../grants'
import { pluginOfStarter } from '@shared/plugin-caller'
import { EXTERNAL_ACCESS_WAIT_MS, OWNER_ACCESS_WAIT_MS } from '../manager-timings'

export class BotLevels {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'platform' | 'sessions' | 'settings'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'grants' | 'handoffs' | 'mainTurns' | 'queries' | 'queue'
    >,
  ) {}

  /**
   * The scope Kettu answers a chat's requests within when its session starts or reloads, from the
   * chat's level; null where the agent asks for itself or the chat is at full access.
   */
  mainSessionScope(botId: string, agentId?: AgentId, sessionId?: string): PermissionScope | null {
    const bot = this.core.bots.get(botId)
    if (!bot) return null
    const resolvedAgent = agentId ?? bot.agentId
    if (!WORKSPACE_SCOPED_HARNESSES.has(harnessOf(resolvedAgent))) return null
    const level = this.parts.chats.chatLevelOf(bot, sessionId)
    if (level === 'full') return null
    return scopeOfLevel(level)
  }

  /** 安全读取会话当前或持久化的权限模式等级；会话不存在或桥接未提供时返回 null。 */
  safeStarterRank(sessionId: string | null | undefined): ModeRank | null {
    if (!sessionId || !this.deps.sessions.starterRank) return null
    try {
      return this.deps.sessions.starterRank(sessionId) ?? null
    } catch {
      return null
    }
  }

  /** The level of a plugin's job: how far its own sessions may go; reading for anything else. */
  async pluginLevel(starterId: string, agentId: AgentId): Promise<BotGrantLevel> {
    const plugin = pluginOfStarter(starterId)
    if (plugin === null) return 'read'
    return grantLevelOfModeRank((await this.deps.sessions.pluginCeiling?.(plugin, agentId)) ?? 1)
  }

  /**
   * Resolves the grant level implied by the agent's global default start mode when a personal Bot
   * chat inherits `settings.startModes[bot.agentId]` (unopened chat with no explicit chat level).
   */
  inheritedAgentStartLevel(
    bot: Bot,
    chat: Pick<BotChat, 'kind' | 'level' | 'channel'> | null | undefined,
  ): BotGrantLevel | null {
    if (!shouldBotChatInheritAgentStartMode(bot, chat)) return null
    const settings = this.deps.settings()
    if (!settings?.startModes) return null
    const raw = startModeIn(settings, bot.agentId)
    if (!raw) return null
    const harness = harnessOf(bot.agentId)
    const normalized = isRankedHarness(harness) ? normalizeModeAlias(harness, raw) : raw
    if (isFullAccessMode(normalized) || isUnrestrictedSandboxMode(normalized)) return 'full'
    if (isRankedHarness(harness)) {
      const startRank = permissionModeRank(harness, normalized)
      return startRank !== null ? grantLevelOfModeRank(startRank) : null
    }
    return null
  }

  /**
   * Resolves a Bot chat's baseline permission level in its own workspace:
   * - Uses the live/persisted native mode rank when the chat session exists;
   * - Otherwise falls back to the inherited agent default start mode (when eligible), then the
   *   configured chat/Bot level;
   * - Never exceeds the chat's entry ceiling (`botChatCeiling`).
   */
  workspaceBaseLevel(bot: Bot, chatSessionId: string | null | undefined): BotGrantLevel {
    const resolvedChat =
      botChatOfSession(bot, chatSessionId) ?? botDefaultChat(bot) ?? botChats(bot)[0]
    const ceiling = botChatCeiling(bot, resolvedChat)
    const sessionId = chatSessionId ?? resolvedChat?.sessionId ?? bot.mainSessionId
    if (sessionId && resolvedChat && isBotOutsideChat(resolvedChat)) {
      const turn = this.deps.sessions.turnLevel?.(sessionId)
      if (turn !== 'own') return minGrantLevel(turn ?? 'read', ceiling)
    }
    const rank = this.safeStarterRank(sessionId)
    const level =
      rank !== null
        ? grantLevelOfModeRank(rank)
        : (this.inheritedAgentStartLevel(bot, resolvedChat) ?? botChatLevel(bot, resolvedChat))
    return minGrantLevel(level, ceiling)
  }

  /** The level a Bot session uses SSH servers at: a chat's own level, or its work's. */
  sshSessionLevel(
    bot: Bot,
    ref: BotSessionRef,
    sessionId: string | undefined,
    standing: boolean,
  ): BotGrantLevel {
    const turn = standing ? null : this.parts.queries.narrowTurn(sessionId)
    if (ref.role === 'main')
      return minGrantLevel(this.parts.chats.chatLevelOf(bot, sessionId), turn)
    const request = ref.requestId ? this.core.requests.get(ref.requestId) : undefined
    return request ? minGrantLevel(effectiveBotRequestLevel(request), turn) : 'read'
  }

  /** The local work in this Bot's own folder that runs in the session, if any. */
  folderRequestOf(sessionId: string, botId?: string): BotRequest | undefined {
    for (const request of this.core.requests.values()) {
      if (
        request.workspace &&
        request.targetHostId === null &&
        request.sessionId === sessionId &&
        (botId === undefined || request.botId === botId)
      ) {
        return request
      }
    }
    return undefined
  }

  /** Whether the session is a Bot work session in the Bot's own folder rather than a project. */
  isFolderWorkSession(sessionId: string): boolean {
    return this.folderRequestOf(sessionId) !== undefined
  }

  /** The level work in the Bot's own folder was given; null for any other session. */
  folderWorkLevel(sessionId: string, botId: string): BotGrantLevel | null {
    const folder = this.folderRequestOf(sessionId, botId)
    return folder
      ? minGrantLevel(effectiveBotRequestLevel(folder), this.parts.queries.narrowTurn(sessionId))
      : null
  }

  /**
   * The level a grant card from work in the Bot's own folder asks for: no wider than that work.
   * Owner-initiated folder work (including owner-origin `handoff_to_bot`) preserves its caller cap
   * when Strict permissions is off; routine, external, and Strict-permissions callers stay capped
   * at `commands`.
   */
  folderDispatchLevel(sessionId: string): BotGrantLevel {
    const folder = this.folderRequestOf(sessionId)
    if (!folder) return 'read'
    const folderLevel = minGrantLevel(
      effectiveBotRequestLevel(folder),
      this.parts.queries.narrowTurn(sessionId),
    )
    const strict = this.deps.settings().strictPermissions === true
    if (strict || this.parts.queue.isRequestFromOutside(folder)) {
      return minGrantLevel('commands', folderLevel)
    }
    if (folder.source.kind === 'routine' || folder.handoffOrigin === 'routine') {
      return minGrantLevel('commands', folderLevel)
    }
    if (folder.source.kind === 'handoff') {
      const handoff = this.parts.handoffs.handoffOfSource(folder.source)
      if (handoff?.origin === 'owner') {
        return minGrantLevel(folderLevel, handoff.callerLevel)
      }
      return minGrantLevel('commands', folderLevel)
    }
    if (isOwnerBotSource(folder.source.kind)) {
      return folderLevel
    }
    return minGrantLevel('commands', folderLevel)
  }

  /**
   * The level a grant card from a chat asks for: no wider than the chat's own level or active
   * entry ceiling. Owner chats and owner-origin `@Bot` handoffs preserve their caller cap when
   * Strict permissions is off; routine, external, and Strict-permissions callers stay capped at
   * `commands`.
   */
  mainDispatchLevel(botId: string, sessionId?: string): BotGrantLevel {
    const bot = this.core.bots.get(botId)
    if (!bot) return 'read'
    const source: BotRequestSource | undefined = sessionId ? { kind: 'main', sessionId } : undefined
    const fromMainChat = this.isMainChatSource(bot, source)
    const entry = this.parts.handoffs.entryOf(bot, source, fromMainChat)
    const ceiling = entryCeiling(entry)
    const chatLevel = minGrantLevel(
      this.workspaceBaseLevel(bot, sessionId),
      this.parts.queries.narrowTurn(sessionId),
    )
    const isOwnerOrigin =
      entry.kind === 'owner' || (entry.kind === 'handoff' && entry.origin === 'owner')
    const strict = this.deps.settings().strictPermissions === true
    if (isOwnerOrigin && !strict) {
      return minGrantLevel(ceiling, chatLevel)
    }
    return minGrantLevel('commands', ceiling, chatLevel)
  }

  /** The Bot's name and avatar, which head the message it writes into the user's session. */
  senderOf(botId: string): { name: string; avatar: BotAvatar } | null {
    const bot = this.core.bots.get(botId)
    return bot ? { name: bot.name, avatar: bot.avatar } : null
  }

  /** Resolves authoritative `FromSession` metadata for prompts attributed to a Bot's work session. */
  workFrom(botRef: BotSessionRef, level?: BotGrantLevel): FromSession | null {
    const bot = this.core.bots.get(botRef.botId)
    if (!bot) return null
    const request = botRef.requestId ? this.core.requests.get(botRef.requestId) : undefined
    const resolvedLevel: BotGrantLevel =
      level ?? (request ? effectiveBotRequestLevel(request) : 'commands')
    return this.buildWorkFrom(bot, request, resolvedLevel, botRef.sourceKind)
  }

  buildWorkFrom(
    bot: Bot,
    request: BotRequest | undefined,
    level: BotGrantLevel,
    sourceKind?: BotRequestSource['kind'],
  ): FromSession {
    const isHandoff = request?.source.kind === 'handoff' || sourceKind === 'handoff'
    const chatSessionId = isHandoff
      ? ''
      : ((request ? botRequestChatSession(bot, request) : bot.mainSessionId) ?? '')
    const chat = chatSessionId ? botChatOfSession(bot, chatSessionId) : null
    const title =
      cleanText(chat?.title) ??
      (chatSessionId ? cleanText(this.deps.sessions.sessionTitle?.(chatSessionId)) : null) ??
      bot.name
    return {
      sessionId: chatSessionId,
      title,
      report: false,
      bot: {
        id: bot.id,
        name: bot.name,
        avatar: bot.avatar,
        level,
      },
      ...this.outsideMark(request),
      ...(request ? this.parts.queries.askerOf(request) : {}),
    }
  }

  /** Marks what is sent about work that someone else's text opened, on any computer. */
  outsideMark(...requests: (BotRequest | undefined)[]): { outside?: true } {
    return requests.some((request) => request && this.parts.queue.isRequestFromOutside(request))
      ? { outside: true }
      : {}
  }

  /**
   * The level a Bot's session reaches the user's own sessions in a project at: the Bot's grant for
   * it (one-time grants included), no wider than where the caller's work came from; null when no
   * grant covers it. `sessionId` is the caller, the main chat or one of the Bot's work sessions.
   */
  userSessionLevel(
    botId: string,
    sessionId: string,
    ref: BotSessionRef | null,
    target: { hostId: string | null; projectPath: string; platform?: Platform },
  ): BotGrantLevel | null {
    const bot = this.core.bots.get(botId)
    if (!bot) return null
    const grant = grantLevelForTarget(
      bot.grants,
      this.parts.grants.getTemporaryGrants(botId, sessionId),
      { hostId: target.hostId, path: target.projectPath, source: 'project' },
      target.platform ?? this.deps.platform,
    )
    if (grant === null) return null
    if (ref?.role === 'work') {
      const request = ref.requestId ? this.core.requests.get(ref.requestId) : undefined
      const level = request ? effectiveBotRequestLevel(request) : 'read'
      return minGrantLevel(grant, level, this.parts.queries.narrowTurn(sessionId))
    }
    const outside = this.outsideChatOf(bot, sessionId)
    if (outside) {
      const turn = this.parts.queries.outsideTurnLevel(sessionId)
      return minGrantLevel(grant, turn, botChatCeiling(bot, outside))
    }
    const fromMainChat = this.isMainChatSource(bot, { kind: 'main', sessionId })
    const entry = this.parts.handoffs.entryOf(bot, { kind: 'main', sessionId }, fromMainChat)
    const callerLevel = this.ownerCallerLevel(
      entry,
      { kind: 'main', sessionId },
      undefined,
      sessionId,
    )
    const effectiveGrant = callerLevel !== null ? maxGrantLevel(grant, callerLevel) : grant
    return minGrantLevel(
      effectiveGrant,
      entryCeiling(entry),
      this.parts.queries.narrowTurn(sessionId),
    )
  }

  /** How long a grant card waits: work from someone else waits a day, the owner's ten minutes. */
  accessWaitMs(ref: BotSessionRef | null, sessionId?: string): number {
    const external =
      (ref?.role === 'work' && ref.sourceKind !== undefined && !isOwnerBotSource(ref.sourceKind)) ||
      (sessionId !== undefined &&
        this.parts.handoffs.handoffTrailOf(sessionId).origin === 'outside')
    return external ? EXTERNAL_ACCESS_WAIT_MS : OWNER_ACCESS_WAIT_MS
  }

  /** Whether work comes from the main chat rather than another of the Bot's chats. */
  isMainChatSource(bot: Bot, source: BotRequestSource | undefined): boolean {
    const sessionId = source?.sessionId
    if (!sessionId || sessionId === bot.mainSessionId || this.parts.mainTurns.has(sessionId))
      return true
    const kind = botChatOfSession(bot, sessionId)?.kind
    return kind !== 'user' && kind !== 'channel'
  }

  /** The group chat `sessionId` is, whose work is someone else's text; null for any other session. */
  outsideChatOf(bot: Bot, sessionId: string | null | undefined): BotChat | null {
    const chat = botChatOfSession(bot, sessionId)
    return chat && isBotOutsideChat(chat) ? chat : null
  }

  /**
   * 解析主人发起方当前的实时权限级别（用于将个人 Bot 对话的 Full access / Auto / Accept edits
   * 自然带入已授权目标的工作会话与用户会话协作）；外部群聊、外部渠道、Webhook、受限交接与定时任务返回 null。
   */
  ownerCallerLevel(
    entry: BotEntry,
    source: BotRequestSource | undefined,
    parent: BotRequest | undefined,
    callerSessionId: string | null | undefined,
  ): BotGrantLevel | null {
    if (entry.kind !== 'owner') return null
    if (parent) {
      if (this.parts.queue.isRequestFromOutside(parent) || parent.source.kind === 'routine')
        return null
      return effectiveBotRequestLevel(parent)
    }
    if (source?.kind === 'routine') return null
    const callerRank = this.safeStarterRank(callerSessionId)
    return callerRank !== null ? grantLevelOfModeRank(callerRank) : null
  }

  /**
   * Whether `projectPath` on this Home Host points to `botId`'s own workspace directory, which
   * runs via `dispatchToWorkspace` without needing a project or extra-folder grant.
   */
  async isOwnWorkspacePath(
    botId: string,
    targetHostId: string | null,
    projectPath: string,
  ): Promise<boolean> {
    if (targetHostId !== null) return false
    const trimmed = projectPath.trim()
    if (!trimmed) return false
    const ownDir = this.core.storage.workspaceDir(botId)
    const [candidate, ownCanonical] = await Promise.all([
      canonicalizePath(trimmed, this.deps.platform, realpath).catch(() => trimmed),
      canonicalizePath(ownDir, this.deps.platform, realpath).catch(() => ownDir),
    ])
    return (
      samePath(candidate, ownCanonical, this.deps.platform) ||
      samePath(trimmed, ownDir, this.deps.platform)
    )
  }
}
