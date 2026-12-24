// Small tasks for the lightweight model and the agents it falls back to, what titles are written
// from, the manager's calls that set titles, and the task details a workflow step's session shows.

import { threadEntries, type AgentId, type ThreadEntry } from '@shared/thread'
import {
  inspectLightAgent,
  runHiddenLightTask,
  type LightTask,
  type RunHiddenLightTaskResult,
} from '../small-model/light-model'
import type { SessionRecord } from '../storage'
import type { ThreadStore } from '../threads/store'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { SessionTitles } from './titles'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import {
  workflowStepFallbackTitle,
  isWorkflowStepSystemPromptTitle,
} from '@shared/workflow-step-title'

export class SessionLightTasks {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agentProviders' | 'agents' | 'diagnostics' | 'settings' | 'threads'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'upstreamTitles' | 'checkpoints' | 'titles'>,
  ) {}

  /** Ordered fallback candidates when the preferred or pinned lightweight agent is unavailable. */
  private lightFallbackCandidates(): AgentId[] {
    const ordered: AgentId[] = []
    const defaultAgent = this.deps.settings().defaultAgent
    if (defaultAgent) ordered.push(defaultAgent)
    if (typeof this.deps.agents.ids === 'function') {
      ordered.push(...this.deps.agents.ids())
    }
    return ordered
  }

  /** Runs a hidden lightweight task with unified pinned-target validation and automatic fallback. */
  runLightTask<T>(options: LightTask<T>): Promise<RunHiddenLightTaskResult<T>> {
    return runHiddenLightTask({
      setting: this.deps.settings().lightModel,
      preferredAgentId: options.preferredAgentId,
      preferredModel: options.preferredModel ?? null,
      candidates: this.lightFallbackCandidates(),
      inspect: options.inspect ?? ((agentId) => inspectLightAgent(this.deps.agents, agentId)),
      ensureReady: options.ensureReady ?? ((agentId) => this.deps.agents.ensureReady(agentId)),
      agentName: (agentId) => this.deps.agents.name(agentId),
      log: (line) => this.deps.diagnostics.log('warn', line),
      run: (runtime, target) => {
        const agentProviders = this.deps.agentProviders
        if (!agentProviders) return options.run(runtime, target, undefined)
        const status = this.deps.agents.status?.(target.agentId)
        const missingOfficialSignIn =
          status?.signIn === 'required' || status?.account?.kind === 'none'
        const preferredProvider =
          target.agentId === options.preferredAgentId ? (options.preferredProvider ?? null) : null
        return agentProviders.runLightTaskWithProvider(
          {
            agentId: target.agentId,
            model: target.model,
            preferredProvider,
            missingOfficialSignIn,
          },
          (providerLaunch) => options.run(runtime, target, providerLaunch),
        )
      },
    })
  }

  /** Updates structured workflow step metadata on a step session without overwriting a user-locked title. */
  updateTaskMeta(
    sessionId: string,
    patch: Partial<
      Pick<
        NonNullable<SessionRecord['task']>,
        'taskTitle' | 'generatedTitle' | 'titleLocked' | 'round'
      >
    >,
  ): void {
    const live = this.core.live.get(sessionId)
    const record = live?.record ?? this.core.records.get(sessionId)
    if (!record || !record.task) return
    const prevFallback = workflowStepFallbackTitle(record.task)
    const nextTask = { ...record.task }
    if (patch.taskTitle !== undefined) nextTask.taskTitle = patch.taskTitle
    if (patch.round !== undefined) nextTask.round = patch.round
    if (patch.titleLocked !== undefined) {
      if (patch.titleLocked) nextTask.titleLocked = true
      else delete nextTask.titleLocked
    }
    if (patch.generatedTitle !== undefined) {
      nextTask.generatedTitle = patch.generatedTitle
    }
    record.origin = 'task'
    record.task = nextTask
    const currentTitle = live ? live.thread.session.title : record.title
    const hasStalePromptTitle = isWorkflowStepSystemPromptTitle(currentTitle)
    const hasFallbackOrEmptyTitle =
      currentTitle === null || currentTitle === prevFallback || hasStalePromptTitle
    const canUpdateTitle =
      !nextTask.titleLocked &&
      record.customTitle === undefined &&
      (patch.generatedTitle !== undefined ||
        (patch.taskTitle !== undefined && hasFallbackOrEmptyTitle) ||
        hasStalePromptTitle)
    const nextTitle = nextTask.generatedTitle?.trim() || workflowStepFallbackTitle(nextTask)
    if (canUpdateTitle) {
      record.title = nextTitle
      if (live && live.thread.session.title !== nextTitle) {
        this.core.update(live, { title: nextTitle })
      }
    }
    const stored = this.core.records.get(sessionId)
    if (stored && stored !== record) {
      stored.origin = 'task'
      stored.task = { ...nextTask }
      if (canUpdateTitle) stored.title = nextTitle
    }
    if (this.core.records.has(sessionId)) this.core.saveIndex(sessionId)
    this.core.touch(sessionId)
    if (canUpdateTitle && nextTitle && nextTitle !== currentTitle) {
      this.parts.upstreamTitles.syncUpstreamTitle(sessionId, nextTitle)
    }
  }

  /** A title for a requirement, else the title of its source session. */
  titleTask(
    sessionId: string | null,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<string | null> {
    return this.parts.titles.titleTask(sessionId, text, language, preferred)
  }

  /** A short title for a workflow's step, or null when none could be written. */
  titleStep(params: Parameters<SessionTitles['titleStep']>[0]): Promise<string | null> {
    return this.parts.titles.titleStep(params)
  }

  /** Writes a session's title anew from its latest conversation. */
  regenerateTitle(
    sessionId: string,
    language?: string,
  ): Promise<{ title: string; agent?: string; fallbackFrom?: string }> {
    return this.parts.titles.regenerateTitle(sessionId, language)
  }

  /** The entries a title is written from: the live thread when it holds them all, else the stored. */
  titleEntries(
    record: SessionRecord,
    live: Live | undefined,
  ): ThreadEntry[] | Promise<ThreadEntry[]> {
    if (live && this.parts.checkpoints.leftOut(live) === 0) {
      this.core.flushPatches(live)
      return threadEntries(live.thread)
    }
    if (!this.deps.threads || !record.acpSessionId) return []
    return this.storedTitleEntries(this.deps.threads, record, live)
  }

  private async storedTitleEntries(
    threads: ThreadStore,
    record: SessionRecord,
    live: Live | undefined,
  ): Promise<ThreadEntry[]> {
    // The first turns of a window are read from the store, with what it holds written first.
    if (live) await this.parts.checkpoints.flushed(live)
    if (typeof threads.titleEntries === 'function') {
      const stored = await threads.titleEntries(record.id).catch(() => null)
      return stored && this.parts.checkpoints.isCurrent(record, stored.head) ? stored.entries : []
    }
    const stored = await this.parts.checkpoints.readThread(record)
    return stored ? stored.entries.map((item) => item.entry) : []
  }

  /** A title of the user's own, kept in the index only, since ACP has no rename. */
  rename(sessionId: string, title: string | null): void {
    this.parts.titles.rename(sessionId, title)
  }
}
