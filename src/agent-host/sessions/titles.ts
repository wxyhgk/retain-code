// The titles of a host's sessions: the one Kettu writes after the first message, the one an agent
// lists or sends, its localization, a manual regeneration, and renames by the user or an agent.
// What each may replace is decided here: a user's rename stays over everything, a given title over
// written ones, and a title that another change overtook is dropped. What the session manager lends
// for it is `TitleHost`.

import { mkdir } from 'node:fs/promises'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import {
  harnessOf,
  type AgentId,
  type SessionView,
  type ThreadEntry,
  type ThreadState,
  type UserContent,
} from '@shared/thread'
import type { AgentManager } from '../agents'
import { isReservedCodexTitle } from '../codex/mapper'
import type { AgentConnection } from '../connection'
import type { Diagnostics } from '../diagnostics'
import { HostError, notFound } from '../errors'
import {
  formatHiddenLightTargetError,
  formatLightFallbackFrom,
  HiddenLightExecutionError,
  HiddenLightTargetError,
  inspectLightAgent,
  SESSION_TITLE_ERROR_KEYS,
  type LightTarget,
  type LightTask,
  type PinnedLightFallback,
  type RunHiddenLightTaskResult,
} from '../light-model'
import { t } from '../i18n'
import { logText } from '../localized-error'
import { SUMMARY_RETRY_MS } from '../outline-titles'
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
} from '../session-titles'
import { firstUserMessage, modelOf, titleWithoutAhead } from '../session-updates'
import type { SessionRecord } from '../storage'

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

/** The part of a live session its title is worked out from. */
export interface TitledSession extends TitleState {
  id: string
  record: SessionRecord
  thread: ThreadState
  connection: AgentConnection | null
  replaying: boolean
}

export interface TitleDeps {
  agents: AgentManager
  settings: () => HostSettings
  /** The empty folder the hidden sessions that write titles run in. */
  reportsDir: string
  diagnostics: Diagnostics
  botChatAutoTitleEligible?(sessionId: string, botId?: string): boolean
  onBotChatTitleChanged?(sessionId: string, title: string, source: 'auto' | 'regenerate'): void
}

/** What the session manager does for titles. */
export interface TitleHost<S extends TitledSession> {
  now(): number
  /** Whether the host is shutting down, so no title is started or applied. */
  stopped(): boolean
  listedTitleRetryMs(): number
  live(sessionId: string): S | undefined
  /** The session's record in the index, undefined for one that is not in it. */
  record(sessionId: string): SessionRecord | undefined
  /** The session's record, live or in the index; throws for one that is neither. */
  recordOf(sessionId: string): SessionRecord
  title(sessionId: string): string | null | undefined
  isArchived(record: SessionRecord): boolean
  workDir(record: SessionRecord): string
  /** The session's entries; at once when they are in memory, so nothing comes between. */
  titleEntries(record: SessionRecord, live: S | undefined): ThreadEntry[] | Promise<ThreadEntry[]>
  runLightTask<T>(task: LightTask<T>): Promise<RunHiddenLightTaskResult<T>>
  update(live: S, changes: Partial<SessionView>): void
  persist(live: S): void
  touch(sessionId: string): void
  saveRecord(sessionId: string): void
  saveIndex(sessionId: string): void
  writeIndexNow(): void
  /** A workflow step's session was renamed, or its name taken back with null. */
  stepRenamed(sessionId: string, title: string | null): void
}

export class SessionTitles<S extends TitledSession> {
  /** In-flight manual AI title regenerations, coalesced per session id. */
  private readonly regenerating = new Map<
    string,
    Promise<{ title: string; agent?: string; fallbackFrom?: string }>
  >()
  /** Monotonic per-session counter bumped on explicit title mutations to prevent stale AI overwrites. */
  private readonly mutations = new Map<string, number>()

  constructor(
    private readonly deps: TitleDeps,
    private readonly host: TitleHost<S>,
  ) {}

  /** Keeps the UI language of the client that started the session. */
  setLanguage(live: S, language: string | undefined): void {
    if (language !== undefined) live.titleLanguage = language
  }

  /**
   * Takes what a prompt added to the thread gives the title: the language, the first line as the
   * first title, and the message a written one comes from. `first` is a person's first message.
   */
  prompted(live: S, content: UserContent[], language: string | undefined, first: boolean): void {
    if (
      live.record.titleSource === undefined &&
      language !== undefined &&
      live.titleLanguage === null
    ) {
      live.titleLanguage = language
    }
    if (live.thread.session.title === null) {
      const title = fallbackTitle(content)
      if (title) {
        this.host.update(live, { title })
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
  agentTitled(live: S, title: string | null, fallback: () => string | null): void {
    if (title === null) {
      delete live.record.titleSource
      const first = fallback()
      if (first) this.host.update(live, { title: first })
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
  cancelListedRead(live: S): void {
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
    if (this.host.isArchived(record)) return false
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
  maybeWriteTitle(live: S): void {
    const message = live.titlePrompt
    if (this.host.stopped() || !message || live.titleWriting) return
    if (!this.deps.settings().sessionTitles) return
    const eligible =
      live.record.origin === 'user'
        ? live.record.titleSource === undefined && live.record.customTitle === undefined
        : live.record.origin === 'bot_main' && this.canAutoTitleBotMain(live.record)
    if (!eligible) return
    if (titleMessageText(message).trim() === '') return
    if (live.titleFailedAt !== null && this.host.now() - live.titleFailedAt < SUMMARY_RETRY_MS) {
      return
    }
    live.titleWriting = true
    const startSeq = this.mutations.get(live.id) ?? 0
    void this.writeTitle(live, message, live.titleLanguage, startSeq)
  }

  /** Asks the lightweight model's hidden session for a title and applies it, unless another came meanwhile. */
  private async writeTitle(
    live: S,
    message: UserContent[],
    language: string | null,
    startSeq: number,
  ): Promise<void> {
    const { agentId } = live.record
    try {
      const runtime = await this.deps.agents.ensureReady(agentId)
      if (this.host.stopped()) return
      // Only an agent that titles none has Kettu pay for one; keep titleLanguage so an incoming
      // upstream English title can still be localized into the sending client's UI language.
      if (runtime.init.capabilities.ownTitles !== null) {
        live.titlePrompt = null
        return
      }
      const { value: title } = await this.host.runLightTask({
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
          if (this.host.stopped()) return null
          return this.askTitle(writer, chosen.model, message, language, providerLaunch)
        },
      })
      if (this.host.stopped() || title === null) return
      this.applyWrittenTitle(live, title, startSeq)
    } catch (error) {
      live.titleFailedAt = this.host.now()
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
  private applyWrittenTitle(live: S, title: string, startSeq: number): void {
    if ((this.mutations.get(live.id) ?? 0) !== startSeq) return
    const current = this.host.live(live.id)
    const record = current?.record ?? this.host.record(live.id)
    if (!record || record.customTitle !== undefined || record.titleSource !== undefined) return
    if (record.origin === 'bot_main' && !this.canAutoTitleBotMain(record)) return
    this.commitWrittenTitle(live, current, record, title)
  }

  private commitWrittenTitle(
    live: S,
    current: S | undefined,
    record: SessionRecord,
    title: string,
  ): void {
    record.titleSource = 'written'
    if (current) {
      current.titlePrompt = null
      current.titleLanguage = null
      this.host.update(current, { title })
      this.host.persist(current)
      this.host.touch(current.id)
    } else {
      record.title = title
      this.host.saveRecord(live.id)
    }
    if (record.origin === 'bot_main') {
      this.notifyBotChatTitle(live.id, title, 'auto')
    }
  }

  /** Reads the title an agent lists for the session, unless it has a title of its own already. */
  maybeReadListedTitle(live: S, afterFirstTurn: boolean): void {
    if (
      this.host.stopped() ||
      this.host.live(live.id) !== live ||
      live.record.titleSource !== undefined
    )
      return
    if (live.record.origin === 'bot_main' && !this.canAutoTitleBotMain(live.record)) return
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (!runtime || runtime.init.capabilities.ownTitles !== 'listed') return
    if (!runtime.init.capabilities.listSessions) return
    void this.readListedTitle(live, afterFirstTurn)
  }

  private async readListedTitle(live: S, retry: boolean): Promise<void> {
    const { agentId, acpSessionId } = live.record
    const projectPath = this.host.workDir(live.record)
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
      this.host.stopped() ||
      this.host.live(live.id) !== live ||
      live.record.titleSource !== undefined
    )
      return
    if (live.record.origin === 'bot_main' && !this.canAutoTitleBotMain(live.record)) return
    if (title !== null) {
      live.record.titleSource = 'agent'
      live.titlePrompt = null
      this.host.update(live, { title })
      this.host.persist(live)
      this.host.touch(live.id)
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
    }, this.host.listedTitleRetryMs())
    live.listedTitleTimer.unref?.()
  }

  /**
   * On-demand asynchronous localization for an English upstream title pushed or listed by an
   * own-titling agent when the target UI language is non-English. Runs at most once per live
   * session and never overrides user or explicit given titles.
   */
  private maybeLocalizeUpstreamTitle(
    live: S,
    upstreamTitle: string,
    clientLanguage: string | null,
  ): void {
    if (this.host.stopped() || live.replaying || live.titleLocalizationAttempted) return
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
    live: S,
    upstreamTitle: string,
    language: string,
    startSeq: number,
  ): Promise<void> {
    const { agentId } = live.record
    try {
      const { value: localized } = await this.host.runLightTask({
        preferredAgentId: agentId,
        preferredModel: modelOf(live.thread.session.config),
        preferredProvider: live.record.provider ?? null,
        run: async (writer, chosen, providerLaunch) => {
          if (this.host.stopped()) return null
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
      if (this.host.stopped() || localized === null) return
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
  private applyLocalizedTitle(live: S, title: string, startSeq: number): void {
    if ((this.mutations.get(live.id) ?? 0) !== startSeq) return
    const current = this.host.live(live.id)
    const record = current?.record ?? this.host.record(live.id)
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
    const live = this.host.live(sessionId)
    const record = live?.record ?? this.host.recordOf(sessionId)
    // Awaited only when it has to be read: a rename right after this call must count as a later one.
    const read = this.host.titleEntries(record, live)
    const entries = Array.isArray(read) ? read : await read
    const fallbackTitle =
      record.customTitle ?? sanitizedTitle(live ? live.thread.session.title : record.title)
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
      const result = await this.host.runLightTask({
        preferredAgentId: record.agentId,
        preferredModel: sessionModel,
        preferredProvider: record.provider ?? null,
        run: async (writer, chosen, providerLaunch) => {
          if (this.host.stopped()) throw new HostError('agent_error', t('session.title.noAgent'))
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
    const currentLive = this.host.live(sessionId)
    const currentRecord = currentLive?.record ?? this.host.record(sessionId)
    if (!currentRecord) throw notFound(t('session.notFound'))
    // Preserve an explicit rename that happened after regeneration started instead of overwriting it.
    if ((this.mutations.get(sessionId) ?? 0) !== startSeq) {
      return { title: this.host.title(sessionId) ?? cleaned }
    }
    this.bumpTitleMutation(sessionId)
    delete currentRecord.customTitle
    currentRecord.titleSource = 'written'
    if (currentLive) {
      currentLive.titlePrompt = null
      currentLive.titleLanguage = null
      currentLive.titleLocalizationAttempted = true
      this.host.update(currentLive, { title: cleaned })
      this.host.persist(currentLive)
      this.host.touch(sessionId)
    } else {
      currentRecord.title = cleaned
      this.host.saveRecord(sessionId)
    }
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
    const live = sessionId ? this.host.live(sessionId) : undefined
    const source = sessionId ? (live?.record ?? this.host.record(sessionId)) : undefined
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
        const { value: title } = await this.host.runLightTask({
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
    return sessionId ? usableTitle(this.host.title(sessionId) ?? null) : null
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
    const live = params.sessionId ? this.host.live(params.sessionId) : undefined
    const source = params.sessionId
      ? (live?.record ?? this.host.record(params.sessionId))
      : undefined
    const preferredAgentId = source?.agentId ?? params.agentId
    const preferredModel = source
      ? live
        ? (modelOf(live.thread.session.config) ?? source.model ?? null)
        : (source.model ?? null)
      : (params.model ?? null)
    const preferredProvider = source?.provider ?? null
    try {
      const { value } = await this.host.runLightTask({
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
      const cleaned =
        value
          ?.replace(/^\[[^\]]{1,40}\]\s*/, '')
          .trim()
          .slice(0, 60) || null
      return cleaned
    } catch (error) {
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.deps.diagnostics.log('warn', `Could not title a workflow step: ${logText(cause)}`)
      return null
    }
  }

  /** A title of the user's own, kept in the index only, since ACP has no rename. */
  rename(sessionId: string, title: string | null): void {
    const record = this.host.recordOf(sessionId)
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
      if (value === null) delete record.task.titleLocked
    }
    const stored = this.host.record(sessionId)
    if (stored && stored !== record) {
      if (value === null) delete stored.customTitle
      else stored.customTitle = value
      if (record.origin === 'task' && record.task) {
        stored.task = { ...record.task }
      }
    }
    const live = this.host.live(sessionId)
    if (live && value !== null) {
      live.titlePrompt = null
      live.titleLanguage = null
    }
    if (this.host.record(sessionId)) this.host.saveIndex(sessionId)
    this.host.touch(sessionId)
    if (record.origin === 'task' && record.task) {
      this.host.stepRenamed(sessionId, value)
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
      if (this.host.record(sessionId)) this.host.writeIndexNow()
      return
    }
    const record = this.host.recordOf(sessionId)
    if (record.customTitle !== undefined) return
    this.bumpTitleMutation(sessionId)
    record.titleSource = 'given'
    const live = this.host.live(sessionId)
    if (live) {
      live.titlePrompt = null
      live.titleLanguage = null
      this.host.update(live, { title: value })
      this.host.persist(live)
      this.host.touch(sessionId)
      return
    }
    record.title = value
    this.host.saveRecord(sessionId)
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
