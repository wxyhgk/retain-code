// The titles of a host's sessions: the one Kettu writes after the first message, the one an agent
// lists or sends, its localization, a manual regeneration, and renames by the user or an agent.
// What each may replace is decided here: a user's rename stays over everything, a given title over
// written ones, and a title that another change overtook is dropped.

import { type AgentId, type UserContent, threadEntries } from '@shared/thread'
import { SUMMARY_RETRY_MS } from '../small-model/outline-titles'
import {
  fallbackTitle,
  listedTitle,
  sanitizedTitle,
  titleMessageText,
  postTurnTitleContext,
} from '../small-model/session-titles'
import { firstUserMessage } from '../session-updates'
import type { SessionRecord } from '../storage'
import type { SessionCore } from './core'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionParts } from './parts'
import { workflowStepFallbackTitle } from '@shared/workflow-step-title'
import { workDir } from './worktree-records'
import { isIgnoredCodexTitle } from './title-values'

/** What a live session keeps for its title; only `SessionTitles` changes it. */
export interface TitleState {
  /** The message that gave the session its first title, for a written title, and its tries. */
  titlePrompt: UserContent[] | null
  /** UI language (BCP 47 tag) of the client that sent `titlePrompt`, or null to use host locale. */
  titleLanguage: string | null
  titleWriting: boolean
  titleFailedAt: number | null
  /** Whether upstream English title localization has already been attempted for this session. */
  titleLocalizationAttempted: boolean
  /** The second read of an agent's listed title, while it may still be writing it. */
  listedTitleTimer: ReturnType<typeof setTimeout> | null
}

export function newTitleState(): TitleState {
  return {
    titlePrompt: null,
    titleLanguage: null,
    titleWriting: false,
    titleFailedAt: null,
    titleLocalizationAttempted: false,
    listedTitleTimer: null,
  }
}

export class SessionTitles {
  /** In-flight manual AI title regenerations, coalesced per session id. */
  readonly regenerating = new Map<
    string,
    Promise<{ title: string; agent?: string; fallbackFrom?: string }>
  >()
  /** Monotonic per-session counter bumped on explicit title mutations to prevent stale AI overwrites. */
  readonly mutations = new Map<string, number>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botChatAutoTitleEligible'
      | 'diagnostics'
      | 'onBotChatTitleChanged'
      | 'settings'
      | 'task'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'pluginSessions' | 'summaries' | 'titlesUnit' | 'upstreamTitles'
    >,
  ) {}

  /** Keeps the UI language of the client that started the session. */
  setLanguage(live: Live, language: string | undefined): void {
    if (language !== undefined) live.titleLanguage = language
  }

  /**
   * Takes what a prompt added to the thread gives the title: the language, the first line as the
   * first title, and the message a written one comes from. `first` is a person's first message;
   * one Kettu wrote (`kettu`) names no session.
   */
  prompted(
    live: Live,
    content: UserContent[],
    language: string | undefined,
    first: boolean,
    by: { kettu: boolean | undefined; approval: boolean | undefined },
  ): void {
    if (
      live.record.titleSource === undefined &&
      language !== undefined &&
      live.titleLanguage === null
    ) {
      live.titleLanguage = language
    }
    if (live.thread.session.title === null && by.kettu !== true && live.record.origin !== 'task') {
      const title = fallbackTitle(content)
      if (title) {
        this.core.update(live, { title })
      }
      // Record the opening prompt for auto-titling: text prompts start on turn start, while
      // media/attachment-only prompts defer until turn end to use the assistant reply context.
      if (
        live.record.titleSource === undefined &&
        live.record.customTitle === undefined &&
        by.approval !== true &&
        (title !== null || content.some((part) => part.type === 'ref'))
      ) {
        live.titlePrompt = content
        live.titleLanguage = language ?? live.titleLanguage ?? null
      }
    } else if (
      live.record.origin === 'bot_main' &&
      first &&
      live.titlePrompt === null &&
      this.canAutoTitleBotMain(live.record, { ignoreSetting: true })
    ) {
      // Bot 个人对话在创建时已写入首条消息原文作为占位标题；仍记录首条真实用户消息供首轮结束后自动生成短标题。
      if (titleMessageText(content).trim() !== '' || content.some((part) => part.type === 'ref')) {
        live.titlePrompt = content
        live.titleLanguage = language ?? live.titleLanguage ?? null
      }
    }
  }

  /** The agent sent the session a title, or took it back with null, which leaves `fallback`. */
  agentTitled(
    live: Live,
    { title, byUser }: { title: string | null; byUser?: true },
    fallback: () => string | null,
  ): void {
    if (title === null) {
      delete live.record.titleSource
      const first = fallback()
      if (first) this.core.update(live, { title: first })
      live.titlePrompt = null
      live.titleLanguage = null
    } else {
      live.record.titleSource = 'agent'
      live.titlePrompt = null
      if (!live.replaying) {
        if (live.record.origin === 'bot_main') {
          this.notifyBotChatTitle(live.id, title, 'auto')
        }
        if (byUser && this.parts.titlesUnit.sessionTitleConstraints() !== '') {
          // The user's own title is never rewritten, nor replaced by a rewrite under way.
          this.parts.titlesUnit.keepUserTitle(live)
        } else {
          this.parts.titlesUnit.maybeLocalizeUpstreamTitle(live, title, live.titleLanguage)
        }
      }
    }
  }

  /** Drops the second read of a listed title, for a session that is let go. */
  cancelListedRead(live: Live): void {
    if (live.listedTitleTimer) clearTimeout(live.listedTitleTimer)
    live.listedTitleTimer = null
  }

  /** Drops what is kept for a session that was deleted. */
  forget(sessionId: string): void {
    this.regenerating.delete(sessionId)
    this.mutations.delete(sessionId)
  }

  /**
   * 判断 `bot_main` 会话当前是否允许自动生成或同步标题：
   * 仅放行未归档、非外部渠道（`bot.sourceKind !== 'channel'`）、未手动重命名（`customTitle === undefined`）、
   * 开启全局「为新会话生成标题」且经 `BotManager` 确认仍为合格个人对话的会话。
   */
  canAutoTitleBotMain(
    record: SessionRecord,
    options?: {
      titleSource?: 'unset' | 'agent' | 'unset-or-agent'
      ignoreSetting?: boolean
    },
  ): boolean {
    if (record.origin !== 'bot_main') return false
    if (!options?.ignoreSetting && !this.deps.settings().sessionTitles) return false
    if (this.core.isArchived(record)) return false
    if (record.bot?.sourceKind === 'channel') return false
    if (record.customTitle !== undefined) return false
    const expectedSource = options?.titleSource ?? 'unset'
    if (expectedSource === 'unset' && record.titleSource !== undefined) return false
    if (expectedSource === 'agent' && record.titleSource !== 'agent') return false
    if (
      expectedSource === 'unset-or-agent' &&
      record.titleSource !== undefined &&
      record.titleSource !== 'agent'
    ) {
      return false
    }
    const live = this.core.live.get(record.id)
    if (
      live?.prepared?.bot?.autoTitle !== true &&
      this.deps.botChatAutoTitleEligible &&
      !this.deps.botChatAutoTitleEligible(record.id, record.bot?.botId)
    ) {
      return false
    }
    return true
  }

  /** 将 `bot_main` 会话自动生成或同步到的标题清理后通知 `BotManager` 回写 `chat.title`。 */
  notifyBotChatTitle(sessionId: string, rawTitle: string, source: 'auto' | 'regenerate'): void {
    const clean = sanitizedTitle(rawTitle)?.trim()
    if (!clean) return
    this.deps.onBotChatTitleChanged?.(sessionId, clean, source)
  }

  /**
   * Whether an own-titling adapter with per-session fallback (`ownTitlesFor`) should defer Kettu's
   * lightweight title writer until the turn settles, letting upstream hooks
   * (`system/session_title_changed`) claim the title first without spawning a redundant hidden
   * session or racing them.
   */
  defersFallbackTitleToTurnEnd(live: Live): boolean {
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (!runtime) return false
    return (
      runtime.init.capabilities.ownTitles !== null &&
      typeof runtime.connection.ownTitlesFor === 'function'
    )
  }

  /**
   * Whether this untitled session opened with a textless (image/media/attachment-only) prompt
   * that must wait until turn completion to summarize from the assistant reply context.
   */
  needsPostTurnTitle(live: Live): boolean {
    return (
      live.titlePrompt !== null &&
      titleMessageText(live.titlePrompt).trim() === '' &&
      live.record.titleSource === undefined &&
      live.record.customTitle === undefined
    )
  }

  /**
   * Starts a written title for the opening message when a turn starts, or after turn completion
   * for personal `bot_main` chats, own-titling fallback sessions, and textless (image/media-only)
   * first messages: once, and again on a later turn only after the last try failed 5 minutes ago.
   */
  maybeWriteTitle(live: Live, options?: { afterTurn?: boolean }): void {
    const message = live.titlePrompt
    if (this.core.stopped || !message || live.titleWriting) return
    if (!this.deps.settings().sessionTitles) return
    const eligible =
      live.record.origin === 'user'
        ? live.record.titleSource === undefined && live.record.customTitle === undefined
        : live.record.origin === 'bot_main' && this.canAutoTitleBotMain(live.record)
    if (!eligible) return
    let source: { kind: 'message'; message: UserContent[] } | { kind: 'context'; context: string }
    if (titleMessageText(message).trim() !== '') {
      source = { kind: 'message', message }
    } else {
      if (!options?.afterTurn) return
      const context = postTurnTitleContext(threadEntries(live.thread))
      if (context === '') return
      source = { kind: 'context', context }
    }
    if (live.titleFailedAt !== null && this.core.now() - live.titleFailedAt < SUMMARY_RETRY_MS) {
      return
    }
    live.titleWriting = true
    const startSeq = this.mutations.get(live.id) ?? 0
    void this.parts.titlesUnit.writeTitle(live, source, live.titleLanguage, startSeq)
  }

  /** Reads the title an agent lists for the session, unless it has a title of its own already. */
  maybeReadListedTitle(live: Live, afterFirstTurn: boolean): void {
    if (
      this.core.stopped ||
      this.core.live.get(live.id) !== live ||
      live.record.titleSource !== undefined
    )
      return
    if (live.record.origin === 'bot_main' && !this.canAutoTitleBotMain(live.record)) return
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (!runtime || runtime.init.capabilities.ownTitles !== 'listed') return
    if (!runtime.init.capabilities.listSessions) return
    void this.readListedTitle(live, afterFirstTurn)
  }

  private async readListedTitle(live: Live, retry: boolean): Promise<void> {
    const { agentId, acpSessionId } = live.record
    const projectPath = workDir(live.record)
    const connection = live.connection
    if (!connection) return
    let title: string | null
    try {
      const listed = await connection.listSessions(projectPath, null)
      const rawListed =
        listed.sessions.find((item) => item.sessionId === acpSessionId)?.title ?? null
      title = isIgnoredCodexTitle(agentId, rawListed)
        ? null
        : listedTitle(rawListed, firstUserMessage(live.thread))
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `${this.deps.agents.name(agentId)}: could not read the title of session ${live.id}: ${(error as Error).message}`,
      )
      return
    }
    if (
      this.core.stopped ||
      this.core.live.get(live.id) !== live ||
      live.record.titleSource !== undefined
    )
      return
    if (live.record.origin === 'bot_main' && !this.canAutoTitleBotMain(live.record)) return
    if (title !== null) {
      live.record.titleSource = 'agent'
      live.titlePrompt = null
      this.core.update(live, { title })
      this.core.persist(live)
      this.core.touch(live.id)
      if (live.record.origin === 'bot_main') {
        this.notifyBotChatTitle(live.id, title, 'auto')
      }
      this.parts.titlesUnit.maybeLocalizeUpstreamTitle(live, title, live.titleLanguage)
      return
    }
    if (!retry) return
    // OpenCode may still be writing it: one more read, while the session stays live.
    live.listedTitleTimer = setTimeout(() => {
      live.listedTitleTimer = null
      this.maybeReadListedTitle(live, false)
    }, this.core.timings.listedTitleRetryMs)
    live.listedTitleTimer.unref?.()
  }

  /**
   * Manually regenerates a session's title with the configured lightweight model from its latest
   * conversation context without inserting any messages into the main thread. Concurrent calls for
   * the same session share one in-flight run.
   */
  regenerateTitle(
    sessionId: string,
    language?: string,
  ): Promise<{ title: string; agent?: string; fallbackFrom?: string }> {
    return this.parts.titlesUnit.regenerateTitle(sessionId, language)
  }

  /** Uses the same title writer for a requirement and falls back to its source session. */
  titleTask(
    sessionId: string | null,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<string | null> {
    return this.parts.titlesUnit.titleTask(sessionId, text, language, preferred)
  }

  /** Generates a concise dynamic step title suffix (6-14 CJK chars / 2-5 English words) without prefix. */
  titleStep(params: {
    sessionId?: string | null
    agentId: AgentId
    model?: string | null
    stepName: string
    summary: string
    language?: string
  }): Promise<string | null> {
    return this.parts.titlesUnit.titleStep(params)
  }

  /** Sets or clears the user's custom title and syncs it upstream where supported. */
  rename(sessionId: string, title: string | null): void {
    const record = this.core.recordOf(sessionId)
    const hadCustomTitle = record.customTitle !== undefined
    this.parts.pluginSessions.keep(sessionId, this.parts.summaries.lastSummaries.has(sessionId))
    const previousTaskTitle = record.origin === 'task' ? record.title : null
    this.parts.titlesUnit.bumpTitleMutation(sessionId)
    const value = title?.trim().replace(/\s+/g, ' ') || null
    if (value === null) delete record.customTitle
    else record.customTitle = value
    if (record.origin === 'task' && record.task) {
      record.task = {
        ...record.task,
        generatedTitle: value,
        ...(value !== null ? { titleLocked: true } : {}),
      }
      if (value === null) {
        delete record.task.titleLocked
        record.title = workflowStepFallbackTitle(record.task)
      }
    }
    const stored = this.core.records.get(sessionId)
    if (stored && stored !== record) {
      if (value === null) delete stored.customTitle
      else stored.customTitle = value
      if (record.origin === 'task' && record.task) {
        stored.task = { ...record.task }
        if (value === null) stored.title = record.title
      }
    }
    const live = this.core.live.get(sessionId)
    if (live) {
      if (value !== null) {
        live.titlePrompt = null
        live.titleLanguage = null
      } else if (
        record.origin === 'task' &&
        record.task &&
        live.thread.session.title !== record.title
      ) {
        this.core.update(live, { title: record.title })
      }
    }
    if (this.core.records.get(sessionId)) this.core.saveIndex(sessionId)
    this.core.touch(sessionId)
    if (record.origin === 'task' && record.task) {
      this.deps.task?.current?.stepRenamed?.(sessionId, value)
    }
    if (value !== null) {
      this.parts.upstreamTitles.syncUpstreamTitle(sessionId, value)
    } else if (hadCustomTitle || (record.origin === 'task' && record.title !== previousTaskTitle)) {
      const restored = this.core.effectiveRecordTitle(
        record,
        live ? live.thread.session.title : record.title,
      )
      if (restored) this.parts.upstreamTitles.syncUpstreamTitle(sessionId, restored)
    }
  }

  /**
   * Sets an agent-given title, which stays over generated ones. For another session, a user's
   * `customTitle` still wins; when a session renames itself (`ownSession: true`), it updates
   * `customTitle` directly and flushes the index so the rename persists immediately and cannot be
   * clobbered by in-flight or late title updates.
   */
  renameByAgent(sessionId: string, title: string, options?: { ownSession?: boolean }): void {
    const value = title.trim().replace(/\s+/g, ' ')
    if (!value) return
    if (options?.ownSession) {
      this.rename(sessionId, value)
      if (this.core.records.get(sessionId)) this.core.writeIndexNow()
      return
    }
    const record = this.core.recordOf(sessionId)
    if (record.customTitle !== undefined) return
    this.parts.titlesUnit.bumpTitleMutation(sessionId)
    record.titleSource = 'given'
    const live = this.core.live.get(sessionId)
    if (live) {
      live.titlePrompt = null
      live.titleLanguage = null
      this.core.update(live, { title: value })
      this.core.persist(live)
      this.core.touch(sessionId)
      this.parts.upstreamTitles.syncUpstreamTitle(sessionId, value)
      return
    }
    record.title = value
    this.core.saveRecord(sessionId)
    this.parts.upstreamTitles.syncUpstreamTitle(sessionId, value)
  }
}
