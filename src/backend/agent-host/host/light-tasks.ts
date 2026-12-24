// The small tasks Kettu asks an agent on its own account, in a hidden session: commit messages,
// pull request drafts, workflows, problem reports, thought translations and pages' questions.

import type { HostParams, HostResult, AgentOptions } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import { redactLogText } from '@shared/log/process-log'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { CapabilityError } from '../artifacts/runtime/dispatcher'
import type { SampleAgent, SampleQuestion } from '../artifacts/runtime/sample-capability'
import { writeCommitMessage } from '../small-model/commit-message'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import {
  COMMIT_MESSAGE_ERROR_KEYS,
  formatHiddenLightTargetError,
  formatLightFallbackFrom,
  HiddenLightExecutionError,
  HiddenLightTargetError,
  inspectLightAgent,
  PULL_REQUEST_DRAFT_ERROR_KEYS,
  REPORT_DRAFT_ERROR_KEYS,
  runHiddenLightTask,
  supportsHiddenCandidate,
  THOUGHT_TRANSLATION_ERROR_KEYS,
  type LightAgentCandidateInfo,
  type LightTarget,
  MARKET_LISTING_ERROR_KEYS,
  LISTING_TRANSLATION_ERROR_KEYS,
  type HiddenLightErrorKeys,
} from '../small-model/light-model'
import { logText } from '../localized-error'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { writePullRequestDraft } from '../small-model/pull-request-draft'
import { reportDraftPrompt, writeReportDraft } from '../small-model/report-draft'
import {
  runThoughtTranslationWithFallback,
  listingTranslationPrompt,
  translationFailureLog,
} from '../small-model/thought-translation'
import { writePlannedWorkflow } from '../workflow/planner'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'
import { hasUsableBoundProvider } from '@shared/agent-providers'
import { mergeProviderToolOptions } from '../providers/tool-options'
import { QUESTION_HARNESSES } from './helpers'
import { writeListing } from '../marketplace/listing-writer'

export class HostLightTasks {
  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'agents' | 'git' | 'mcpRouter' | 'providers' | 'workflows'
    >,
  ) {}

  /**
   * The agent that answers the questions of a page of `project`, null for No project: the agent
   * new sessions start with, else the one its latest session used, when that agent can answer
   * without tools.
   */
  async sampleAgent(project: string | null): Promise<SampleAgent | null> {
    const agentId = this.preferredAgent(project)
    if (agentId === null || !QUESTION_HARNESSES.has(harnessOf(agentId))) return null
    return { id: agentId, name: this.core.agents.name(agentId) }
  }

  /**
   * The agent Kettu asks on its own account about `project`, null for No project: the agent new
   * sessions start with, else the one its latest session used; null when it is gone or off.
   */
  preferredAgent(project: string | null): AgentId | null {
    let agentId = this.core.settings.defaultAgent
    if (agentId === null) {
      const sessions =
        project === null ? this.core.sessions.list() : this.core.sessions.list(project)
      agentId = sessions.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.agentId ?? null
    }
    if (agentId === null || !this.core.agents.has(agentId) || this.core.agents.isDisabled(agentId))
      return null
    return agentId
  }

  /** Inspects an agent's usability, version, and hidden-session capability for lightweight tasks. */
  private inspectLightAgent(agentId: AgentId): LightAgentCandidateInfo | null {
    return inspectLightAgent(this.core.agents, agentId)
  }

  /** Ordered fallback candidates for a project: extra hints, latest session agent, then host agents. */
  lightCandidates(project: string | null, extra?: readonly (AgentId | null)[]): AgentId[] {
    const ordered: AgentId[] = []
    if (extra) {
      for (const id of extra) {
        if (id !== null) ordered.push(id)
      }
    }
    const sessions = project === null ? this.core.sessions.list() : this.core.sessions.list(project)
    const latest = sessions.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.agentId ?? null
    if (latest !== null) ordered.push(latest)
    ordered.push(...this.core.agents.ids())
    return ordered
  }

  /** Whether `agentId` currently has at least one routable bound Model API provider. */
  hasUsableBoundProviderFor(agentId: AgentId): boolean {
    if (!this.parts.providers.agentProviders) return false
    return hasUsableBoundProvider(
      agentId,
      this.parts.providers.agentProviders.getConfig(agentId),
      this.parts.providers.providers.list(),
    )
  }

  /**
   * Returns `AgentOptions` for session tools, routine tools, and `sessions.toolCatalog`,
   * combining cached native options with routable bound Model API provider models while hiding
   * disabled/signed-out official sources.
   */
  toolAgentOptions(agentId: AgentId): AgentOptions | null {
    const cached = this.parts.agents.agentOptions.withConfig(agentId)
    if (!this.parts.providers.agentProviders) return cached
    const status = this.core.agents.has(agentId) ? this.core.agents.status(agentId) : null
    return mergeProviderToolOptions({
      agentId,
      cached,
      config: this.parts.providers.agentProviders.getConfig(agentId),
      providers: this.parts.providers.providers.list(),
      officialSignedOut: status?.signIn === 'required',
    })
  }

  /** Runs a host lightweight task with any Kettu model provider configured for `target.agentId`. */
  runLightWithProvider<T>(
    target: LightTarget,
    preferredAgentId: AgentId | null,
    preferredProvider: { providerId: string; model?: string | null } | null,
    execute: (providerLaunch: SessionProviderLaunchSpec | undefined) => Promise<T>,
  ): Promise<T> {
    const status = this.core.agents.status(target.agentId)
    const missingOfficialSignIn = status.signIn === 'required' || status.account?.kind === 'none'
    return this.parts.providers.agentProviders.runLightTaskWithProvider(
      {
        agentId: target.agentId,
        model: target.model,
        preferredProvider: target.agentId === preferredAgentId ? preferredProvider : null,
        missingOfficialSignIn,
      },
      execute,
    )
  }

  /**
   * Generates a Git commit message for the given paths, automatically falling back across
   * hidden-capable lightweight agents when a pinned target is unavailable or fails to start.
   */
  async commitMessage(projectPath: string, paths: string[]): Promise<string> {
    const context = await this.parts.git.gitProjectCall(projectPath, (g, p) =>
      g.commitContext(p, paths),
    )
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    try {
      const { value } = await runHiddenLightTask({
        setting: this.core.settings.lightModel,
        preferredAgentId: this.preferredAgent(projectPath),
        candidates: this.lightCandidates(projectPath),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        ensureReady: (agentId) => this.core.agents.ensureReady(agentId),
        agentName: (agentId) => this.core.agents.name(agentId),
        log: (line) => this.core.diagnostics.log('warn', line),
        run: async (runtime, target) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(target, null, null, (providerLaunch) =>
            writeCommitMessage(runtime, {
              dir,
              context,
              model: target.model,
              log: (line) => this.core.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      return value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, COMMIT_MESSAGE_ERROR_KEYS, (id) =>
            this.core.agents.name(id),
          ),
        )
      }
      const agentId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = agentId ? this.core.agents.name(agentId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.core.diagnostics.log(
        'warn',
        `${agent}: could not write a commit message: ${logText(cause)}`,
      )
      throw new HostError('agent_error', t('git.commitMessageFailed', { agent, reason }))
    }
  }

  /** The publish page's listing text, written by the lightweight model from the folder's files. */
  async writeListingText(
    request: HostParams<'market.writeListing'>,
  ): Promise<HostResult<'market.writeListing'>> {
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    try {
      const { value } = await runHiddenLightTask({
        setting: this.core.settings.lightModel,
        preferredAgentId: this.preferredAgent(null),
        candidates: this.lightCandidates(null),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        ensureReady: (agentId) => this.core.agents.ensureReady(agentId),
        agentName: (agentId) => this.core.agents.name(agentId),
        log: (line) => this.core.diagnostics.log('warn', line),
        run: async (runtime, target) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(target, null, null, (providerLaunch) =>
            writeListing(runtime, {
              dir,
              request,
              model: target.model,
              log: (line) => this.core.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      return value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, MARKET_LISTING_ERROR_KEYS, (id) =>
            this.core.agents.name(id),
          ),
        )
      }
      const agentId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = agentId ? this.core.agents.name(agentId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.core.diagnostics.log('warn', `${agent}: could not write listing text: ${logText(cause)}`)
      throw new HostError('agent_error', t('marketPublish.writeFailed', { agent, reason }))
    }
  }

  /** Generates or refines a `format: 2` workflow YAML in place using a hidden lightweight session. */
  async planWorkflow(params: HostParams<'workflows.plan'>): Promise<HostResult<'workflows.plan'>> {
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    const preferredAgentId =
      params.agentId ??
      (params.projectPath
        ? this.preferredAgent(params.projectPath)
        : this.core.settings.defaultAgent)
    const candidates = this.lightCandidates(
      params.projectPath ?? null,
      preferredAgentId ? [preferredAgentId] : undefined,
    )
    const controller = new AbortController()
    const planId = params.planId
    if (planId) {
      this.parts.workflows.planStarted(planId, controller)
    }
    try {
      const { value } = await runHiddenLightTask({
        setting: this.core.settings.lightModel,
        preferredAgentId,
        candidates,
        inspect: (agentId) => this.inspectLightAgent(agentId),
        ensureReady: (agentId) => this.core.agents.ensureReady(agentId),
        agentName: (agentId) => this.core.agents.name(agentId),
        log: (line) => this.core.diagnostics.log('warn', line),
        run: async (runtime, chosen) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(chosen, null, null, (providerLaunch) =>
            writePlannedWorkflow(runtime, {
              dir,
              model: chosen.model,
              prompt: params.prompt,
              ...(params.currentYaml ? { currentYaml: params.currentYaml } : {}),
              ...(params.history ? { history: params.history } : {}),
              ...(params.prefs ? { prefs: params.prefs } : {}),
              ...(params.language ? { language: params.language } : {}),
              signal: controller.signal,
              log: (line) => this.core.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      return value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, REPORT_DRAFT_ERROR_KEYS, (id) =>
            this.core.agents.name(id),
          ),
        )
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = failedId ? this.core.agents.name(failedId) : 'Agent'
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.core.diagnostics.log('warn', `${agent}: could not plan workflow: ${logText(cause)}`)
      throw new HostError('agent_error', `${agent}: ${reason}`)
    } finally {
      if (planId) this.parts.workflows.planEnded(planId, controller)
    }
  }

  /**
   * Drafts a Pull Request title and body for the current branch, automatically falling back across
   * hidden-capable lightweight agents when a pinned target is unavailable or fails to start.
   */
  async pullRequestDraft(
    projectPath: string,
    base: string,
  ): Promise<{ title: string; body: string; agent?: string; fallbackFrom?: string }> {
    const context = await this.parts.git.gitProjectCall(projectPath, (g, p) =>
      g.pullRequestContext(p, base),
    )
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    try {
      const { target, value, fallback } = await runHiddenLightTask({
        setting: this.core.settings.lightModel,
        preferredAgentId: this.preferredAgent(projectPath),
        candidates: this.lightCandidates(projectPath),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        ensureReady: (agentId) => this.core.agents.ensureReady(agentId),
        agentName: (agentId) => this.core.agents.name(agentId),
        log: (line) => this.core.diagnostics.log('warn', line),
        run: async (runtime, chosen) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(chosen, null, null, (providerLaunch) =>
            writePullRequestDraft(runtime, {
              dir,
              context,
              model: chosen.model,
              log: (line) => this.core.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      const agentName = (id: AgentId): string => this.core.agents.name(id)
      return fallback
        ? {
            ...value,
            agent: agentName(target.agentId),
            fallbackFrom: formatLightFallbackFrom(fallback, target.agentId, agentName),
          }
        : value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, PULL_REQUEST_DRAFT_ERROR_KEYS, (id) =>
            this.core.agents.name(id),
          ),
        )
      }
      const agentId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = agentId ? this.core.agents.name(agentId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.core.diagnostics.log(
        'warn',
        `${agent}: could not write a pull request: ${logText(cause)}`,
      )
      throw new HostError('agent_error', t('git.draftFailed', { agent, reason }))
    }
  }

  /**
   * Drafts a problem report description, preferring the report's related agent and automatically
   * falling back when a pinned or preferred lightweight target is unavailable or fails to start.
   */
  async draftReport(
    params: HostParams<'agents.draftReport'>,
  ): Promise<{ draft: string | null; agent: string | null; fallbackFrom?: string }> {
    const session =
      params.sessionId !== null && this.core.sessions.has(params.sessionId)
        ? this.core.sessions.summary(params.sessionId)
        : null
    const about = session?.agentId ?? params.agentId
    const known = about !== null && this.core.agents.has(about)
    const prompt = reportDraftPrompt(
      {
        origin: params.origin,
        language: params.language,
        agent: known ? this.core.agents.name(about) : null,
        error: params.error,
        log: this.core.diagnostics.logEntries(),
        events: known ? this.core.diagnostics.agentEvents(about) : [],
        now: Date.now(),
      },
      redactLogText,
    )
    if (prompt === null) return { draft: null, agent: null }
    const reportProject = session && !session.scratch ? session.projectPath : null
    const preferred = this.preferredAgent(reportProject)
    const agentId = known && !this.core.agents.isDisabled(about) ? about : preferred
    // Keep the session's model only when the final target matches the session's own agent.
    const model = session && session.agentId === agentId ? session.model : null
    const preferredProvider =
      session && session.agentId === agentId ? (session.provider ?? null) : null
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    try {
      const {
        target,
        value: draft,
        fallback,
      } = await runHiddenLightTask({
        setting: this.core.settings.lightModel,
        preferredAgentId: agentId,
        preferredModel: model,
        candidates: this.lightCandidates(reportProject, [preferred]),
        inspect: (id) => this.inspectLightAgent(id),
        ensureReady: (id) => this.core.agents.ensureReady(id),
        agentName: (id) => this.core.agents.name(id),
        log: (line) => this.core.diagnostics.log('info', line),
        run: async (runtime, chosen) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(chosen, agentId, preferredProvider, (providerLaunch) =>
            writeReportDraft(runtime, {
              dir,
              prompt,
              model: chosen.model,
              log: (line) => this.core.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      const agentName = (id: AgentId): string => this.core.agents.name(id)
      return {
        draft,
        agent: agentName(target.agentId),
        ...(fallback
          ? { fallbackFrom: formatLightFallbackFrom(fallback, target.agentId, agentName) }
          : {}),
      }
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, REPORT_DRAFT_ERROR_KEYS, (id) =>
            this.core.agents.name(id),
          ),
        )
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = failedId ? this.core.agents.name(failedId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      // Log at info level so a report-draft failure is not sampled as a new fault in later reports.
      this.core.diagnostics.log(
        'info',
        `${agent}: could not draft a problem report: ${logText(cause)}`,
      )
      throw new HostError('agent_error', t('report.draftFailed', { agent, reason }))
    }
  }

  /**
   * Translates a displayed thinking summary for a session using the dedicated thinking translation
   * model (or falling back to the lightweight task model) without modifying the stored thread
   * entry. Concurrent identical requests share one run, and an automatic one runs only once.
   */
  translateThought(
    params: HostParams<'sessions.translateThought'>,
  ): Promise<{ translation: string; agent: string; model: string | null; fallbackFrom?: string }> {
    if (!this.core.sessions.has(params.sessionId)) {
      return Promise.reject(notFound(t('session.notFound')))
    }
    const digest = createHash('sha256').update(params.text).digest('hex')
    const key = `${params.sessionId}\0${params.entryId}\0${params.language}\0${digest}`
    return this.parts.mcpRouter.thoughtTranslations.run(key, params.auto === true, () =>
      this.runThoughtTranslation(params),
    )
  }

  private async runThoughtTranslation(
    params: HostParams<'sessions.translateThought'>,
  ): Promise<{ translation: string; agent: string; model: string | null; fallbackFrom?: string }> {
    const session = this.core.sessions.summary(params.sessionId)
    const project = session.scratch ? null : session.projectPath
    const preferred = this.preferredAgent(project)
    const lightAgents = this.core.sessions.lightAgents()
    const override =
      this.core.settings.thinkingTranslationModel ??
      DEFAULT_SETTINGS.general.thinkingTranslationModel
    const overrideInfo =
      override.mode === 'pinned' ? this.inspectLightAgent(override.agentId) : null
    const overrideAvailable =
      overrideInfo !== null && overrideInfo.usable && supportsHiddenCandidate(overrideInfo)
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    let activeAgentId: AgentId | null = null
    try {
      const result = await runThoughtTranslationWithFallback({
        lightModel: this.core.settings.lightModel,
        thinkingTranslationModel: override,
        thinkingTranslationAgentAvailable: overrideAvailable,
        sessionAgentId: session.agentId,
        sessionAgentAvailable: this.inspectLightAgent(session.agentId)?.usable ?? false,
        sessionModel: session.model,
        preferredAgentId: preferred,
        fallbackLightAgentId: lightAgents[0]?.agentId ?? null,
        fallbackCandidates: this.lightCandidates(project, [
          preferred,
          ...lightAgents.map((candidate) => candidate.agentId),
        ]),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        dir,
        text: params.text,
        language: params.language,
        ensureReady: async (agentId) => {
          activeAgentId = agentId
          await mkdir(dir, { recursive: true })
          return this.core.agents.ensureReady(agentId)
        },
        runWithProvider: (target, execute) =>
          this.runLightWithProvider(target, session.agentId, session.provider ?? null, execute),
        agentName: (agentId) => this.core.agents.name(agentId),
        log: (line) => this.core.diagnostics.log('warn', line),
      })
      return {
        translation: result.translation,
        agent: result.agent,
        model: result.model,
        ...(result.fallbackFrom ? { fallbackFrom: result.fallbackFrom } : {}),
      }
    } catch (error) {
      throw this.translationFailure(error, {
        what: 'a thinking summary',
        text: params.text,
        activeAgentId,
        keys: THOUGHT_TRANSLATION_ERROR_KEYS,
        failed: 'thought.translateFailed',
        targetCode: params.auto ? 'unavailable' : 'agent_error',
      })
    }
  }

  /**
   * Translates a Marketplace listing's description into `language` with the lightweight model,
   * for its page only: nothing is stored. Concurrent identical requests share one run.
   */
  translateListing(
    params: HostParams<'market.translateListing'>,
  ): Promise<{ translation: string }> {
    const digest = createHash('sha256').update(params.text).digest('hex')
    const key = `listing\0${params.language}\0${digest}`
    const existing = this.parts.mcpRouter.inFlightListingTranslations.get(key)
    if (existing) return existing
    const run = this.runListingTranslation(params).finally(() => {
      if (this.parts.mcpRouter.inFlightListingTranslations.get(key) === run) {
        this.parts.mcpRouter.inFlightListingTranslations.delete(key)
      }
    })
    this.parts.mcpRouter.inFlightListingTranslations.set(key, run)
    return run
  }

  private async runListingTranslation(
    params: HostParams<'market.translateListing'>,
  ): Promise<{ translation: string }> {
    const preferred = this.preferredAgent(null)
    const lightAgents = this.core.sessions.lightAgents()
    const anchorAgent = preferred ?? lightAgents[0]?.agentId ?? null
    if (anchorAgent === null) {
      throw this.translationFailure(new HiddenLightTargetError('no-agent'), {
        what: 'a listing',
        text: params.text,
        activeAgentId: null,
        keys: LISTING_TRANSLATION_ERROR_KEYS,
        failed: 'thought.listingFailed',
        targetCode: 'unavailable',
      })
    }
    const override =
      this.core.settings.thinkingTranslationModel ??
      DEFAULT_SETTINGS.general.thinkingTranslationModel
    const overrideInfo =
      override.mode === 'pinned' ? this.inspectLightAgent(override.agentId) : null
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    let activeAgentId: AgentId | null = null
    try {
      const result = await runThoughtTranslationWithFallback({
        lightModel: this.core.settings.lightModel,
        thinkingTranslationModel: override,
        thinkingTranslationAgentAvailable:
          overrideInfo !== null && overrideInfo.usable && supportsHiddenCandidate(overrideInfo),
        sessionAgentId: anchorAgent,
        sessionAgentAvailable: this.inspectLightAgent(anchorAgent)?.usable ?? false,
        sessionModel: null,
        preferredAgentId: preferred,
        fallbackLightAgentId: lightAgents[0]?.agentId ?? null,
        fallbackCandidates: this.lightCandidates(null, [
          preferred,
          ...lightAgents.map((candidate) => candidate.agentId),
        ]),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        dir,
        text: params.text,
        language: params.language,
        prompt: listingTranslationPrompt,
        ensureReady: async (agentId) => {
          activeAgentId = agentId
          await mkdir(dir, { recursive: true })
          return this.core.agents.ensureReady(agentId)
        },
        runWithProvider: (target, execute) =>
          this.runLightWithProvider(target, null, null, execute),
        agentName: (agentId) => this.core.agents.name(agentId),
        log: (line) => this.core.diagnostics.log('warn', line),
      })
      return { translation: result.translation }
    } catch (error) {
      throw this.translationFailure(error, {
        what: 'a listing',
        text: params.text,
        activeAgentId,
        keys: LISTING_TRANSLATION_ERROR_KEYS,
        failed: 'thought.listingFailed',
        targetCode: 'unavailable',
      })
    }
  }

  /** Logs why a translation failed, and gives the error its caller is told. */
  private translationFailure(
    error: unknown,
    input: {
      what: string
      text: string
      activeAgentId: AgentId | null
      keys: HiddenLightErrorKeys
      failed: 'thought.translateFailed' | 'thought.listingFailed'
      /** The code when no agent or model can translate at all. */
      targetCode: 'agent_error' | 'unavailable'
    },
  ): HostError {
    const agentName = (id: AgentId): string => this.core.agents.name(id)
    this.core.diagnostics.log('warn', translationFailureLog(error, { ...input, agentName }))
    if (error instanceof HostError) return error
    if (error instanceof HiddenLightTargetError) {
      return new HostError(
        input.targetCode,
        formatHiddenLightTargetError(error, input.keys, agentName),
      )
    }
    const failedId =
      error instanceof HiddenLightExecutionError ? error.agentId : input.activeAgentId
    const cause = error instanceof HiddenLightExecutionError ? error.cause : error
    const agent = failedId ? agentName(failedId) : ''
    const reason = cause instanceof Error ? cause.message : String(cause)
    return new HostError('agent_error', t(input.failed, { agent, reason }))
  }

  /** A page's question to the agent, in a hidden session with no tools in the reports' folder. */
  async answerQuestion(agent: SampleAgent, question: SampleQuestion): Promise<string> {
    const runtime = await this.core.agents.ensureReady(agent.id as AgentId)
    const { connection } = runtime
    if (!connection.answerQuestion) {
      throw new CapabilityError('unsupported', `${agent.name} cannot answer without tools.`)
    }
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    await mkdir(dir, { recursive: true })
    return connection.answerQuestion(dir, question.prompt, question.onText, question.signal)
  }
}
