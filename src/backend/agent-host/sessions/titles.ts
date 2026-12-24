// The titles of a host's sessions: the one Kettu writes after the first message, the one an agent
// lists or sends, its localization, a manual regeneration, and renames by the user or an agent.
// What each may replace is decided here: a user's rename stays over everything, a given title over
// written ones, and a title that another change overtook is dropped.

import { mkdir } from 'node:fs/promises'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { harnessOf, type AgentId, type UserContent } from '@shared/thread'
import { isReservedCodexTitle } from '../codex/mapper'
import { HostError, notFound } from '../errors'
import {
  formatHiddenLightTargetError,
  formatLightFallbackFrom,
  HiddenLightExecutionError,
  HiddenLightTargetError,
  inspectLightAgent,
  SESSION_TITLE_ERROR_KEYS,
  type LightTarget,
  type PinnedLightFallback,
} from '../small-model/light-model'
import { t } from '../i18n'
import { logText } from '../localized-error'
import { SUMMARY_RETRY_MS } from '../small-model/outline-titles'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import {
  expectsNonLatinScript,
  fallbackTitle,
  listedTitle,
  localizeSessionTitle,
  regenerateSessionTitle,
  sanitizedTitle,
  sanitizeSessionTitleConstraints,
  shouldLocalizeUpstreamTitle,
  titleConversationContext,
  titleMessageText,
  writeSessionTitle,
  writeStepTitle,
} from '../small-model/session-titles'
import { firstUserMessage, modelOf, titleWithoutAhead } from '../session-updates'
import type { SessionRecord } from '../storage'
import type { SessionCore } from './core'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionParts } from './parts'
import { workDir } from './records'
import {
  workflowStepFallbackTitle,
  isWorkflowStepSystemPromptTitle,
} from '@shared/workflow-step-title'

/**
 * Resolves a session's stored or live title while protecting workflow step sessions from ever
 * exposing raw internal system prompt text or an empty title when a task/step fallback exists.
 */
export function effectiveRecordTitle(
  record: Pick<SessionRecord, 'origin' | 'task' | 'title'>,
  rawTitle: string | null = record.title,
): string | null {
  const cleaned = sanitizedTitle(rawTitle)
  if (
    record.origin === 'task' &&
    record.task &&
    !record.task.titleLocked &&
    (cleaned === null || isWorkflowStepSystemPromptTitle(cleaned))
  ) {
    return record.task.generatedTitle?.trim() || workflowStepFallbackTitle(record.task)
  }
  return cleaned
}

/** Whether `title` is Codex's internal `/root` multi-agent node name and must never title a session. */
export function isIgnoredCodexTitle(agentId: AgentId, title: string | null | undefined): boolean {
  return harnessOf(agentId) === 'codex' && typeof title === 'string' && isReservedCodexTitle(title)
}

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
  private readonly regenerating = new Map<
    string,
    Promise<{ title: string; agent?: string; fallbackFrom?: string }>
  >()
  /** Monotonic per-session counter bumped on explicit title mutations to prevent stale AI overwrites. */
  private readonly mutations = new Map<string, number>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botChatAutoTitleEligible'
      | 'diagnostics'
      | 'onBotChatTitleChanged'
      | 'reportsDir'
      | 'settings'
      | 'task'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'upstreamTitles' | 'lightTasks'>,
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
    kettu: boolean | undefined,
  ): void {
    if (
      live.record.titleSource === undefined &&
      language !== undefined &&
      live.titleLanguage === null
    ) {
      live.titleLanguage = language
    }
    if (live.thread.session.title === null && kettu !== true && live.record.origin !== 'task') {
      const title = fallbackTitle(content)
      if (title) {
        this.core.update(live, { title })
        // The message a written title comes from, which the turn that starts now sends.
        if (live.record.titleSource === undefined) {
          live.titlePrompt = content
          live.titleLanguage = language ?? live.titleLanguage ?? null
        }
      }
    } else if (
      live.record.origin === 'bot_main' &&
      first &&
      live.titlePrompt === null &&
      this.canAutoTitleBotMain(live.record, { ignoreSetting: true })
    ) {
      // Bot 个人对话在创建时已写入首条消息原文作为占位标题；仍记录首条真实用户消息供首轮结束后自动生成短标题。
      if (titleMessageText(content).trim() !== '') {
        live.titlePrompt = content
        live.titleLanguage = language ?? live.titleLanguage ?? null
      }
    }
  }

  /** The agent sent the session a title, or took it back with null, which leaves `fallback`. */
  agentTitled(live: Live, title: string | null, fallback: () => string | null): void {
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
        this.maybeLocalizeUpstreamTitle(live, title, live.titleLanguage)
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
    if (
      this.deps.botChatAutoTitleEligible &&
      !this.deps.botChatAutoTitleEligible(record.id, record.bot?.botId)
    ) {
      return false
    }
    return true
  }

  /** 将 `bot_main` 会话自动生成或同步到的标题清理后通知 `BotManager` 回写 `chat.title`。 */
  private notifyBotChatTitle(
    sessionId: string,
    rawTitle: string,
    source: 'auto' | 'regenerate',
  ): void {
    const clean = sanitizedTitle(rawTitle)?.trim()
    if (!clean) return
    this.deps.onBotChatTitleChanged?.(sessionId, clean, source)
  }

  /**
   * Starts a written title for the message that gave the session its first title, when a turn of
   * it starts (or ends for an eligible personal `bot_main` chat): once, and again on a later turn
   * only after the last try failed 5 minutes ago.
   */
  maybeWriteTitle(live: Live): void {
    const message = live.titlePrompt
    if (this.core.stopped || !message || live.titleWriting) return
    if (!this.deps.settings().sessionTitles) return
    const eligible =
      live.record.origin === 'user'
        ? live.record.titleSource === undefined && live.record.customTitle === undefined
        : live.record.origin === 'bot_main' && this.canAutoTitleBotMain(live.record)
    if (!eligible) return
    if (titleMessageText(message).trim() === '') return
    if (live.titleFailedAt !== null && this.core.now() - live.titleFailedAt < SUMMARY_RETRY_MS) {
      return
    }
    live.titleWriting = true
    const startSeq = this.mutations.get(live.id) ?? 0
    void this.writeTitle(live, message, live.titleLanguage, startSeq)
  }

  /** Asks the lightweight model's hidden session for a title and applies it, unless another came meanwhile. */
  private async writeTitle(
    live: Live,
    message: UserContent[],
    language: string | null,
    startSeq: number,
  ): Promise<void> {
    const { agentId } = live.record
    try {
      const runtime = await this.deps.agents.ensureReady(agentId)
      if (this.core.stopped) return
      // Only an agent that titles none has Kettu pay for one; keep titleLanguage so an incoming
      // upstream English title can still be localized into the sending client's UI language.
      if (runtime.init.capabilities.ownTitles !== null) {
        live.titlePrompt = null
        return
      }
      const { value: title } = await this.parts.lightTasks.runLightTask({
        preferredAgentId: agentId,
        preferredModel: modelOf(live.thread.session.config),
        preferredProvider: live.record.provider ?? null,
        inspect: (id) => {
          const info = inspectLightAgent(this.deps.agents, id)
          if (info !== null && id === agentId) {
            return { ...info, runtimeHiddenSessions: runtime.connection.hiddenSessions }
          }
          return info
        },
        ensureReady: (id) =>
          id === agentId ? Promise.resolve(runtime) : this.deps.agents.ensureReady(id),
        run: async (writer, chosen, providerLaunch) => {
          if (this.core.stopped) return null
          return this.askTitle(writer, chosen.model, message, language, providerLaunch)
        },
      })
      if (this.core.stopped || title === null) return
      this.applyWrittenTitle(live, title, startSeq)
    } catch (error) {
      live.titleFailedAt = this.core.now()
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : agentId
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.deps.diagnostics.log(
        'warn',
        `${this.deps.agents.name(failedId)}: could not title session ${live.id}: ${logText(cause)}`,
      )
    } finally {
      live.titleWriting = false
    }
  }

  private async askTitle(
    writer: Parameters<typeof writeSessionTitle>[0],
    model: LightTarget['model'],
    message: UserContent[],
    language?: string | null,
    providerLaunch?: SessionProviderLaunchSpec,
  ): Promise<string> {
    await mkdir(this.deps.reportsDir, { recursive: true })
    const constraints = this.sessionTitleConstraints()
    return writeSessionTitle(writer, {
      dir: this.deps.reportsDir,
      model,
      message,
      language: language ?? this.hostTitleLanguage(),
      ...(constraints ? { constraints } : {}),
      log: (line) => this.deps.diagnostics.log('warn', line),
      ...(providerLaunch ? { providerLaunch } : {}),
    })
  }

  /** A title a hidden session wrote, under the user's and over the cut first line. */
  private applyWrittenTitle(live: Live, title: string, startSeq: number): void {
    if ((this.mutations.get(live.id) ?? 0) !== startSeq) return
    const current = this.core.live.get(live.id)
    const record = current?.record ?? this.core.records.get(live.id)
    if (!record || record.customTitle !== undefined || record.titleSource !== undefined) return
    if (record.origin === 'bot_main' && !this.canAutoTitleBotMain(record)) return
    this.commitWrittenTitle(live, current, record, title)
  }

  private commitWrittenTitle(
    live: Live,
    current: Live | undefined,
    record: SessionRecord,
    title: string,
  ): void {
    record.titleSource = 'written'
    if (current) {
      current.titlePrompt = null
      current.titleLanguage = null
      this.core.update(current, { title })
      this.core.persist(current)
      this.core.touch(current.id)
    } else {
      record.title = title
      this.core.saveRecord(live.id)
    }
    if (record.origin === 'bot_main') {
      this.notifyBotChatTitle(live.id, title, 'auto')
    }
    this.parts.upstreamTitles.syncUpstreamTitle(live.id, title)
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
      this.maybeLocalizeUpstreamTitle(live, title, live.titleLanguage)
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
   * On-demand asynchronous localization for an English upstream title pushed or listed by an
   * own-titling agent when the target UI language is non-English. Runs at most once per live
   * session and never overrides user or explicit given titles.
   */
  private maybeLocalizeUpstreamTitle(
    live: Live,
    upstreamTitle: string,
    clientLanguage: string | null,
  ): void {
    if (this.core.stopped || live.replaying || live.titleLocalizationAttempted) return
    const settings = this.deps.settings()
    if (!settings.sessionTitles) return
    if (!(settings.localizeUpstreamTitles ?? DEFAULT_SETTINGS.general.localizeUpstreamTitles))
      return
    const eligible =
      live.record.origin === 'user'
        ? live.record.customTitle === undefined && live.record.titleSource === 'agent'
        : live.record.origin === 'bot_main' &&
          this.canAutoTitleBotMain(live.record, { titleSource: 'agent' })
    if (!eligible) return
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (!runtime || runtime.init.capabilities.ownTitles === null) return
    const language = clientLanguage ?? this.hostTitleLanguage()
    if (!shouldLocalizeUpstreamTitle(upstreamTitle, language)) return
    live.titleLocalizationAttempted = true
    const startSeq = this.mutations.get(live.id) ?? 0
    void this.localizeUpstreamTitle(live, upstreamTitle, language, startSeq)
  }

  /** Asks the configured lightweight model to localize an upstream title, keeping it on failure. */
  private async localizeUpstreamTitle(
    live: Live,
    upstreamTitle: string,
    language: string,
    startSeq: number,
  ): Promise<void> {
    const { agentId } = live.record
    try {
      const { value: localized } = await this.parts.lightTasks.runLightTask({
        preferredAgentId: agentId,
        preferredModel: modelOf(live.thread.session.config),
        preferredProvider: live.record.provider ?? null,
        run: async (writer, chosen, providerLaunch) => {
          if (this.core.stopped) return null
          await mkdir(this.deps.reportsDir, { recursive: true })
          const constraints = this.sessionTitleConstraints()
          return localizeSessionTitle(writer, {
            dir: this.deps.reportsDir,
            model: chosen.model,
            title: upstreamTitle,
            language,
            ...(constraints ? { constraints } : {}),
            log: (line) => this.deps.diagnostics.log('warn', line),
            ...(providerLaunch ? { providerLaunch } : {}),
          })
        },
      })
      if (this.core.stopped || localized === null) return
      const cleaned = titleWithoutAhead(localized).trim()
      if (!cleaned) return
      if (cleaned.toLowerCase() === upstreamTitle.trim().toLowerCase()) return
      if (expectsNonLatinScript(language) && shouldLocalizeUpstreamTitle(cleaned, language)) return
      this.applyLocalizedTitle(live, cleaned, startSeq)
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        this.deps.diagnostics.log(
          'warn',
          `Could not localize title of session ${live.id}: ${error.kind}`,
        )
        return
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : agentId
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.deps.diagnostics.log(
        'warn',
        `${this.deps.agents.name(failedId)}: could not localize title of session ${live.id}: ${logText(cause)}`,
      )
    }
  }

  /** Applies a localized display title over an upstream agent title, under user and given titles. */
  private applyLocalizedTitle(live: Live, title: string, startSeq: number): void {
    if ((this.mutations.get(live.id) ?? 0) !== startSeq) return
    const current = this.core.live.get(live.id)
    const record = current?.record ?? this.core.records.get(live.id)
    if (!record || record.customTitle !== undefined || record.titleSource !== 'agent') return
    if (
      record.origin === 'bot_main' &&
      !this.canAutoTitleBotMain(record, { titleSource: 'agent' })
    ) {
      return
    }
    this.commitWrittenTitle(live, current, record, title)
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
    const existing = this.regenerating.get(sessionId)
    if (existing) return existing
    const run = this.runRegenerateTitle(sessionId, language).finally(() => {
      if (this.regenerating.get(sessionId) === run) {
        this.regenerating.delete(sessionId)
      }
    })
    this.regenerating.set(sessionId, run)
    return run
  }

  private async runRegenerateTitle(
    sessionId: string,
    language?: string,
  ): Promise<{ title: string; agent?: string; fallbackFrom?: string }> {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.recordOf(sessionId)
    // Awaited only when it has to be read: a rename right after this call must count as a later one.
    const read = this.parts.lightTasks.titleEntries(record, live)
    const entries = Array.isArray(read) ? read : await read
    const fallbackTitle =
      record.customTitle ??
      effectiveRecordTitle(record, live ? live.thread.session.title : record.title)
    const context = titleConversationContext(entries, {
      title: fallbackTitle,
      description: record.description,
    })
    if (context === '') {
      throw new HostError('conflict', t('session.title.noContent'))
    }
    const sessionModel = live
      ? (modelOf(live.thread.session.config) ?? record.model ?? null)
      : (record.model ?? null)
    const startSeq = this.mutations.get(sessionId) ?? 0
    let rawTitle: string
    let usedAgentId: AgentId
    let fallback: PinnedLightFallback | null
    try {
      const result = await this.parts.lightTasks.runLightTask({
        preferredAgentId: record.agentId,
        preferredModel: sessionModel,
        preferredProvider: record.provider ?? null,
        run: async (writer, chosen, providerLaunch) => {
          if (this.core.stopped) throw new HostError('agent_error', t('session.title.noAgent'))
          await mkdir(this.deps.reportsDir, { recursive: true })
          const constraints = this.sessionTitleConstraints()
          return regenerateSessionTitle(writer, {
            dir: this.deps.reportsDir,
            model: chosen.model,
            context,
            language: language ?? this.hostTitleLanguage(),
            ...(constraints ? { constraints } : {}),
            log: (line) => this.deps.diagnostics.log('warn', line),
            ...(providerLaunch ? { providerLaunch } : {}),
          })
        },
      })
      rawTitle = result.value
      usedAgentId = result.target.agentId
      fallback = result.fallback
    } catch (error) {
      if (error instanceof HostError) throw error
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, SESSION_TITLE_ERROR_KEYS, (id) =>
            this.deps.agents.name(id),
          ),
        )
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = failedId ? this.deps.agents.name(failedId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.deps.diagnostics.log(
        'warn',
        `${agent}: could not regenerate title of session ${sessionId}: ${logText(cause)}`,
      )
      throw new HostError('agent_error', t('session.title.failed', { agent, reason }))
    }
    const agent = this.deps.agents.name(usedAgentId)
    const cleaned = titleWithoutAhead(rawTitle).trim()
    if (!cleaned) {
      const reason = t('light.noTitle')
      this.deps.diagnostics.log(
        'warn',
        `${agent}: could not regenerate title of session ${sessionId}: its reply held no title`,
      )
      throw new HostError('agent_error', t('session.title.failed', { agent, reason }))
    }
    const currentLive = this.core.live.get(sessionId)
    const currentRecord = currentLive?.record ?? this.core.records.get(sessionId)
    if (!currentRecord) throw notFound(t('session.notFound'))
    // Preserve an explicit rename that happened after regeneration started instead of overwriting it.
    if ((this.mutations.get(sessionId) ?? 0) !== startSeq) {
      return { title: this.core.title(sessionId) ?? cleaned }
    }
    this.bumpTitleMutation(sessionId)
    delete currentRecord.customTitle
    currentRecord.titleSource = 'written'
    if (currentLive) {
      currentLive.titlePrompt = null
      currentLive.titleLanguage = null
      currentLive.titleLocalizationAttempted = true
      this.core.update(currentLive, { title: cleaned })
      this.core.persist(currentLive)
      this.core.touch(sessionId)
    } else {
      currentRecord.title = cleaned
      this.core.saveRecord(sessionId)
    }
    this.parts.upstreamTitles.syncUpstreamTitle(sessionId, cleaned)
    return {
      title: cleaned,
      ...(fallback
        ? {
            agent,
            fallbackFrom: formatLightFallbackFrom(fallback, usedAgentId, (id) =>
              this.deps.agents.name(id),
            ),
          }
        : {}),
    }
  }

  /** Uses the same title writer for a requirement and falls back to its source session. */
  async titleTask(
    sessionId: string | null,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<string | null> {
    const live = sessionId ? this.core.live.get(sessionId) : undefined
    const source = sessionId ? (live?.record ?? this.core.records.get(sessionId)) : undefined
    const message: UserContent[] = [{ type: 'text', text }]
    const firstLine = fallbackTitle(message)
    function usableTitle(title: string | null): string | null {
      return listedTitle(listedTitle(title, text), firstLine)
    }
    const preferredAgentId =
      source?.agentId ?? preferred?.agentId ?? this.deps.settings().defaultAgent
    const preferredModel = source
      ? live
        ? (modelOf(live.thread.session.config) ?? source.model ?? null)
        : (source.model ?? null)
      : (preferred?.model ?? null)
    const preferredProvider = source?.provider ?? null
    if (this.deps.settings().sessionTitles && firstLine && (source || preferredAgentId)) {
      try {
        const { value: title } = await this.parts.lightTasks.runLightTask({
          preferredAgentId,
          preferredModel,
          preferredProvider,
          run: async (writer, chosen, providerLaunch) =>
            usableTitle(
              await this.askTitle(writer, chosen.model, message, language ?? null, providerLaunch),
            ),
        })
        if (title) return title
      } catch (error) {
        const cause = error instanceof HiddenLightExecutionError ? error.cause : error
        this.deps.diagnostics.log('warn', `Could not title a task: ${logText(cause)}`)
      }
    }
    return sessionId ? usableTitle(this.core.title(sessionId) ?? null) : null
  }

  /** Generates a concise dynamic step title suffix (6-14 CJK chars / 2-5 English words) without prefix. */
  async titleStep(params: {
    sessionId?: string | null
    agentId: AgentId
    model?: string | null
    stepName: string
    summary: string
    language?: string
  }): Promise<string | null> {
    if (!this.deps.settings().sessionTitles) return null
    const summary = params.summary.trim()
    if (!summary) return null
    const live = params.sessionId ? this.core.live.get(params.sessionId) : undefined
    const source = params.sessionId
      ? (live?.record ?? this.core.records.get(params.sessionId))
      : undefined
    const preferredAgentId = source?.agentId ?? params.agentId
    const preferredModel = source
      ? live
        ? (modelOf(live.thread.session.config) ?? source.model ?? null)
        : (source.model ?? null)
      : (params.model ?? null)
    const preferredProvider = source?.provider ?? null
    try {
      const { value } = await this.parts.lightTasks.runLightTask({
        preferredAgentId,
        preferredModel,
        preferredProvider,
        run: async (writer, chosen, providerLaunch) => {
          await mkdir(this.deps.reportsDir, { recursive: true })
          return writeStepTitle(writer, {
            dir: this.deps.reportsDir,
            model: chosen.model,
            stepName: params.stepName,
            summary,
            language: params.language ?? this.hostTitleLanguage(),
            log: (line) => this.deps.diagnostics.log('warn', line),
            ...(providerLaunch ? { providerLaunch } : {}),
          })
        },
      })
      const rawCleaned =
        value
          ?.replace(/^\[[^\]]{1,40}\]\s*/, '')
          .trim()
          .slice(0, 60) || null
      const cleaned = rawCleaned && !isWorkflowStepSystemPromptTitle(rawCleaned) ? rawCleaned : null
      if (cleaned) return cleaned
      this.ensureWorkflowStepFallbackTitle(params.sessionId, params.stepName)
      return null
    } catch (error) {
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.deps.diagnostics.log('warn', `Could not title a workflow step: ${logText(cause)}`)
      this.ensureWorkflowStepFallbackTitle(params.sessionId, params.stepName)
      return null
    }
  }

  /**
   * Ensures a workflow step session keeps a human-readable task/workflow + step fallback title
   * when automatic step titling fails or returns invalid output, never leaving raw system prompt
   * text or null on the session record.
   */
  private ensureWorkflowStepFallbackTitle(
    sessionId: string | null | undefined,
    stepName?: string,
  ): void {
    if (!sessionId) return
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (
      !record ||
      record.origin !== 'task' ||
      !record.task ||
      record.customTitle !== undefined ||
      record.task.titleLocked
    ) {
      return
    }
    const currentTitle = live ? live.thread.session.title : record.title
    if (currentTitle !== null && !isWorkflowStepSystemPromptTitle(currentTitle)) return
    const fallback =
      record.task.generatedTitle?.trim() ||
      workflowStepFallbackTitle({
        ...record.task,
        stepName: record.task.stepName ?? stepName ?? null,
      })
    if (fallback === currentTitle) return
    record.title = fallback
    const stored = this.core.records.get(sessionId)
    if (stored && stored !== record) stored.title = fallback
    if (live && live.thread.session.title !== fallback) {
      this.core.update(live, { title: fallback })
    }
    if (this.core.records.has(sessionId)) this.core.saveIndex(sessionId)
    this.core.touch(sessionId)
    if (fallback) this.parts.upstreamTitles.syncUpstreamTitle(sessionId, fallback)
  }

  /** Sets or clears the user's custom title and syncs it upstream where supported. */
  rename(sessionId: string, title: string | null): void {
    const record = this.core.recordOf(sessionId)
    const hadCustomTitle = record.customTitle !== undefined
    const previousTaskTitle = record.origin === 'task' ? record.title : null
    this.bumpTitleMutation(sessionId)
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
      const restored = effectiveRecordTitle(record, live ? live.thread.session.title : record.title)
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
    this.bumpTitleMutation(sessionId)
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

  private bumpTitleMutation(sessionId: string): number {
    const next = (this.mutations.get(sessionId) ?? 0) + 1
    this.mutations.set(sessionId, next)
    return next
  }

  private hostTitleLanguage(): string {
    return this.deps.settings().locale ?? 'en'
  }

  private sessionTitleConstraints(): string {
    return sanitizeSessionTitleConstraints(this.deps.settings().sessionTitleConstraints)
  }
}
