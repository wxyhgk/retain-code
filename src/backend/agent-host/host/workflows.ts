// The workflows: the library, the tasks that run them, PR auto-fix, and the suggestion cards.

import { CONTENT_ENTRIES, CURRENT_FORMATS } from '@shared/artifact-types'
import { githubReferenceOf } from '@shared/git'
import {
  DEFAULT_WORKFLOW_STEP_AGENT,
  type TaskView,
  type WorkflowEntry,
  type WorkflowSettings,
} from '@shared/workflow'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { samePath } from '../../../common/node/paths'
import { AutoFixService } from '../autofix/service'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import {
  finalStepDisplayName,
  formatWorkflowCompletionReport,
  selectFinalTaskRounds,
  workflowCompletionFromSession,
  type FinalStepOutcome,
} from '../workflow/completion-report'
import { TaskEngine } from '../workflow/engine'
import { createTaskGit } from '../workflow/git'
import { optionsOfPick, pickOfOptions, workflowAgents } from '../workflow/host-agents'
import { WorkflowLibrary, workflowsFile } from '../workflow/library'
import { STEP_HARNESSES } from '../workflow/picks'
import { publishWorkflowPrompt } from '../workflow/prompts'
import { suggestionsFile, WorkflowSuggestions } from '../workflow/suggestions'
import { deliveryOf } from '../workflow/views'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { fromDevice } from './helpers'
import { taskWorktreeRemoval } from '../workflow/branch-worktrees'
import { materializeStepAttachment, readMaterializedAttachmentText } from '../files/attachments'
import { classifyProtectedPath } from '@shared/file-access'
import type { FromSession } from '@shared/thread'
import { startTaskOnce } from './sent-once'

export class HostWorkflows {
  /** The user's workflow library. */
  private _workflowLibrary!: WorkflowLibrary
  /** The plans being written, by the id their client gave. */
  private readonly activeWorkflowPlans = new Map<string, AbortController>()
  /** The tasks that run through workflows. */
  private _tasks!: TaskEngine
  /** Automated PR CI / Review monitor and repair orchestrator. */
  private _autofix!: AutoFixService
  /** The cards the workflow tools leave in sessions, their answers and Start. */
  private _workflowSuggestions!: WorkflowSuggestions

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'activity'
      | 'agents'
      | 'artifacts'
      | 'cards'
      | 'fileAccess'
      | 'files'
      | 'git'
      | 'lifecycle'
      | 'lightTasks'
      | 'machine'
      | 'market'
      | 'mcpRouter'
      | 'notices'
      | 'plugins'
      | 'providers'
      | 'remote'
      | 'service'
      | 'settings'
    >,
  ) {}

  /** Keeps a plan being written so its client can cancel it; one of the same id gives way. */
  planStarted(planId: string, controller: AbortController): void {
    this.activeWorkflowPlans.get(planId)?.abort()
    this.activeWorkflowPlans.set(planId, controller)
  }

  planEnded(planId: string, controller: AbortController): void {
    if (this.activeWorkflowPlans.get(planId) === controller) this.activeWorkflowPlans.delete(planId)
  }

  /** Stops every plan being written, as the host shuts down. */
  stopPlans(): void {
    for (const controller of this.activeWorkflowPlans.values()) controller.abort()
    this.activeWorkflowPlans.clear()
  }

  /** Cancels an in-flight `workflows.plan` request by its client `planId`. */
  cancelWorkflowPlan(planId: string): { cancelled: boolean } {
    const controller = this.activeWorkflowPlans.get(planId)
    if (!controller) return { cancelled: false }
    this.activeWorkflowPlans.delete(planId)
    controller.abort()
    return { cancelled: true }
  }

  get workflowLibrary(): WorkflowLibrary {
    return this._workflowLibrary
  }

  get tasks(): TaskEngine {
    return this._tasks
  }

  get autofix(): AutoFixService {
    return this._autofix
  }

  get workflowSuggestions(): WorkflowSuggestions {
    return this._workflowSuggestions
  }

  /** Builds `workflowLibrary`. */
  buildLibrary(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const { net } = this.core
    this._workflowLibrary = new WorkflowLibrary({
      dir: path.join(options.userDataPath, 'workflows'),
      approvedDir: path.join(options.userDataPath, 'workflow-approved'),
      replacedDir: path.join(options.userDataPath, 'workflow-replaced'),
      file: workflowsFile(options.userDataPath, log),
      knownTools: () => ({
        mcp: new Set(
          this.core.settings.marketplace.mcp.flatMap((server) => [server.name, server.id]),
        ),
        skills: new Set(
          this.core.settings.marketplace.skills.flatMap((skill) => [skill.name, skill.id]),
        ),
      }),
      log,
      changed: () => this.core.broadcast({ type: 'workflows.changed' }),
      pluginOn: (pluginId) => this.parts.plugins.plugins.on(pluginId),
      fetch: net,
    })
  }

  /** Builds `tasks`, `autofix` and `workflowSuggestions`. */
  build(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const threads = this.parts.artifacts.threads
    this._tasks = new TaskEngine({
      store: threads
        ? {
            put: (task) => threads.task('put', { task }),
            all: () => threads.task('all', undefined),
            remove: (taskId) => threads.task('remove', { taskId }),
          }
        : { put: async () => null, all: async () => [], remove: async () => null },
      library: this._workflowLibrary,
      sessions: {
        createStep: (params) => this.core.sessions.createStep(params),
        send: (sessionId, text, due, options) =>
          this.core.sessions.sendFromKettu(sessionId, text, due, options),
        cancel: async (sessionId) => {
          await this.core.sessions.cancelContinue(sessionId).catch(() => {})
          await this.core.sessions.cancel(sessionId)
        },
        withdrawPending: (sessionId) => this.core.sessions.withdrawPending(sessionId),
        hasPending: (sessionId) => this.core.sessions.hasPending(sessionId),
        pendingRequests: (sessionId) => this.core.sessions.pendingRequests(sessionId),
        delete: (sessionId) => this.core.sessions.delete(sessionId),
        has: (sessionId) => this.core.sessions.has(sessionId),
        usesStructuredReport: (sessionId) => this.core.sessions.usesStructuredReport(sessionId),
        updateTaskMeta: (sessionId, patch) => this.core.sessions.updateTaskMeta(sessionId, patch),
      },
      titleTask: (sessionId, text, language, preferred) =>
        this.core.sessions.titleTask(sessionId, text, language, preferred),
      titleStep: (params) => this.core.sessions.titleStep(params),
      worktrees: {
        create: (projectPath, request, first) =>
          first
            ? this.core.sessions.createTaskWorktree(projectPath, request, first)
            : this.parts.machine.worktrees.create(projectPath, request),
        ...taskWorktreeRemoval(this.parts.machine.worktrees, this.core.sessions.worktrees),
      },
      git: createTaskGit(this.core.execRunner.exec),
      documents: {
        written: (artifactId, sessionId, since) =>
          this.parts.artifacts.documentWritten(artifactId, sessionId, since),
        openComments: async (artifactId) =>
          (await this.parts.artifacts.artifacts.threads(artifactId))
            .filter((thread) => thread.resolvedAt === null)
            .map((thread) => thread.comments.map((comment) => comment.body).join(' / ')),
        createFromRemote: async ({ projectPath, sessionId, title, content, note }) => {
          const { id, version } = await this.parts.artifacts.artifacts.create({
            project: projectPath,
            sessionId,
            title,
            files: [{ path: CONTENT_ENTRIES.document, data: Buffer.from(content, 'utf8') }],
            pages: 1,
            note: note ?? null,
            type: { name: 'document', format: CURRENT_FORMATS.document },
          })
          return { artifactId: id, version, title }
        },
      },
      resolveProject: (value) => this.core.projects.resolveDirectory(value),
      fromOutside: (sessionId) => this.core.sessions.turnOrigin(sessionId) === 'outside',
      agents: () =>
        workflowAgents({
          statuses: this.core.agents.statuses(),
          options: (agentId) => this.parts.agents.agentOptions.get(agentId),
          catalog: this.core.catalog,
          marketplace: this.core.settings.marketplace,
          customModels: this.core.settings.workflow.customModels,
          customModelTiers: this.core.settings.workflow.customModelTiers,
          agentProviders: (agentId) => this.parts.providers.agentProviders?.getConfig(agentId),
          providers: this.parts.providers.providers.list(),
        }),
      readAgentOptions: async (agentId) => {
        if (this.parts.providers.agentProviders?.isOfficialDisabled(agentId)) return
        if (
          this.parts.agents.agentOptions.known(agentId) &&
          !(await this.core.agents.hasStaleConfigOptions(agentId))
        ) {
          return
        }
        await this.core.agents.readFirstOptions(agentId)
      },
      roleHint: async (ref) => {
        const role = await this.parts.plugins.roles.get(ref)
        return role ? { name: role.title, suggests: role.suggests } : null
      },
      roles: () => this.parts.plugins.roles.list(),
      optionsOf: (pick) => optionsOfPick(this.parts.agents.agentOptions.get(pick.agentId), pick),
      pickOf: (agentId, values) =>
        pickOfOptions(this.parts.agents.agentOptions.get(agentId), agentId, values),
      sourceAgent: (sessionId) => this.core.sessions.sessionAgent(sessionId),
      sourceOptions: (sessionId, agentId) => this.core.sessions.workflowOptions(sessionId, agentId),
      sourcePermission: (sessionId) => this.core.sessions.workflowPermission(sessionId),
      defaultPermission: (agentId) => this.core.sessions.workflowDefaultPermission(agentId),
      events: {
        changed: (task) => {
          this.core.broadcast({ type: 'task.changed', task })
          this.parts.activity.scheduleActivity()
        },
        removed: (taskId) => {
          this.core.broadcast({ type: 'task.removed', taskId })
          this.parts.activity.scheduleActivity()
        },
        attention: (task, kind) => this.parts.notices.taskAttention(task, kind),
        step: (event, info) => {
          this.parts.activity.scheduleActivity()
          const name = event === 'started' ? 'task.stepStarted' : 'task.stepEnded'
          if (!this.parts.plugins.pluginHooks.wants(name)) return
          const step = {
            id: info.stepId,
            name: info.stepName,
            round: info.round,
            agent: info.agentId,
            outcome: info.outcome,
          }
          const { taskId: id, title, workflowName: workflow, projectPath: project } = info
          void this.parts.plugins.pluginData
            .taskEvent({ id, title, workflow, project }, project)
            .then(({ task, extra }) =>
              this.parts.plugins.pluginHooks.emit(name, null, { task, step }, {}, extra),
            )
        },
        ended: (view, written) => {
          this.parts.activity.scheduleActivity()
          void this.taskEnded(view, written)
        },
        sessionBound: (sessionId) => {
          this.parts.activity.scheduleActivity()
          void this.parts.service.artifactService.notifySessionToolsChanged(sessionId)
        },
      },
      agentInbox: {
        resolveOpenForTask: (taskId, sessionIds, options) => {
          this.parts.cards.agentInbox.resolveOpenForTasks([taskId], { ...options, sessionIds })
        },
        resolveOpenForSessions: (sessionIds, options) => {
          this.parts.cards.agentInbox.resolveOpenForSessions(sessionIds, options)
        },
        removeForTask: (taskId) => {
          this.parts.cards.agentInbox.removeForTasks([taskId])
        },
      },
      workingLimit: () =>
        this.parts.lifecycle.folderChange.held ? 0 : this.core.settings.workflow.maxWorkingSteps,
      defaultStepAgent: () =>
        this.core.settings.workflow.defaultStepAgent ?? DEFAULT_WORKFLOW_STEP_AGENT,
      pullRequests: (sessionIds) =>
        sessionIds.flatMap((id) =>
          this.core.sessions.has(id)
            ? (this.core.sessions.summary(id).prs ?? []).map((pr) => pr.url)
            : [],
        ),
      attachments: {
        materialize: (attachmentId) =>
          materializeStepAttachment(this.parts.files.attachments, attachmentId, {
            ...(options.platform === 'darwin' &&
            (options.isDesktopApp === true || options.hasMainBrowser === true)
              ? {
                  copyProtectedPath: async (realPath: string, sentDir: string) => {
                    if (!classifyProtectedPath(realPath, options.homeDir ?? os.homedir())) {
                      return null
                    }
                    const status = await this.parts.fileAccess
                      .probeFileAccess()
                      .catch(() => 'unknown' as const)
                    if (status === 'granted') return null
                    return this.parts.fileAccess.copyProtectedAttachmentViaMain(realPath, sentDir)
                  },
                }
              : {}),
          }),
        release: (ids) => this.parts.files.attachments.release(ids),
        readRemoteText: (attachment, maxBytes) =>
          readMaterializedAttachmentText(
            this.parts.files.attachments,
            attachment,
            maxBytes,
            options.platform,
          ),
      },
      remote: {
        selfHostId: () => os.hostname(),
        selfHostName: () => this.parts.settings.localHostName(),
        call: (call) => this.parts.remote.hostBridgeCall(call),
        onEventsNeeded: (needed) => {
          this.parts.remote.tasksNeedEvents(needed)
        },
      },
      log,
    })
    this.core.taskHooks.current = this._tasks
    this._autofix = new AutoFixService({
      threads,
      git: () => this.parts.git.git,
      exec: this.core.execRunner.exec,
      worktrees: this.parts.machine.worktrees,
      platform: this.options.platform,
      hasActiveSiblingWrites: (projectPath) =>
        this.core.sessions.hasActiveWritesInProject(projectPath),
      maxFailures: () => this.core.settings.git.autoFixMaxFailures,
      runFixTurn: async ({ workPath, prompt, title, signal }) => {
        const defaultId = this.core.settings.defaultAgent
        const statuses = this.core.agents.statuses()
        const isReady = (s: (typeof statuses)[number]) =>
          s.disabled !== true && s.uninstalled !== true && s.registered !== false
        const chosen =
          statuses.find((s) => s.id === defaultId && isReady(s)) ?? statuses.find(isReady)
        if (!chosen) {
          return {
            ok: false,
            sessionId: null,
            error: 'No enabled coding agent available for AutoFix',
          }
        }
        return this.core.sessions.runAutoFixTurn({
          agentId: chosen.id,
          projectPath: workPath,
          title,
          prompt,
          signal,
        })
      },
      events: {
        changed: (watch) => {
          this.core.broadcast({ type: 'autofix.changed', watch })
          this.parts.plugins.pluginHooks.emit('autofix.changed', null, {
            prUrl: watch.prUrl,
            owner: watch.owner,
            repo: watch.repo,
            number: watch.number,
            phase: watch.phase,
            attemptCount: watch.attemptCount,
            failCount: watch.failCount,
            pushedSha: watch.pushedSha,
            haltReason: watch.haltReason,
            summary: watch.summary,
            updatedAt: watch.updatedAt,
          })
        },
      },
      log,
    })
    const taskGit = createTaskGit(this.core.execRunner.exec)
    this._workflowSuggestions = new WorkflowSuggestions({
      file: suggestionsFile(options.userDataPath, log),
      dir: path.join(options.userDataPath, 'workflow-cards'),
      library: this._workflowLibrary,
      market: {
        workflows: () => this.parts.market.marketCommunity.publicWorkflows(),
        text: (listingId, version) =>
          this.parts.market.marketCommunity.workflowText(listingId, version),
        add: (listing, text) => this.parts.market.marketCommunity.addWorkflowVersion(listing, text),
      },
      tools: {
        kept: () => this.core.settings.marketplace,
        connected: (serverId) =>
          this.parts.mcpRouter.marketConnections.view()[serverId]?.state === 'connected',
        resolve: (kind, ref) => this.parts.market.marketTool(kind, ref),
        install: (tool) => this.parts.market.installMarketTool(tool),
      },
      tasks: {
        start: (params, from, given) => this._tasks.start(params, from, given),
        pastRuns: (workflowId) => this._tasks.pastRuns(workflowId),
        draftIds: () => this._tasks.draftIds(),
      },
      sessions: {
        agentOf: (sessionId) => this.core.sessions.sessionAgent(sessionId),
        projectOf: (sessionId) => this.core.sessions.sessionProject(sessionId),
        fromOutside: (sessionId) => this.core.sessions.turnOrigin(sessionId) === 'outside',
        cameThroughChannel: (sessionId) => this.core.sessions.cameThroughChannel(sessionId),
        optionsOf: (sessionId, agentId) => this.core.sessions.workflowOptions(sessionId, agentId),
        tell: (sessionId, text) => this.core.sessions.sendCardAnswer(sessionId, text),
      },
      isRepo: (projectPath) => taskGit.isRepo(projectPath),
      changed: (suggestion) => {
        this.core.broadcast({ type: 'workflows.suggestion', suggestion })
        if (this.core.sessions.has(suggestion.sessionId))
          this.core.sessions.cardsChanged(suggestion.sessionId)
      },
      log,
    })
  }

  /** The workflow settings: suggestions, and which installed agents Auto may pick. */
  workflowSettings(): WorkflowSettings {
    const agents = this.core.agents
      .statuses()
      .filter(
        (status) =>
          status.harnessId !== 'fake-agent' &&
          STEP_HARNESSES.has(status.harnessId) &&
          status.registered !== false,
      )
      .filter((status) => status.disabled !== true && status.uninstalled !== true)
      .map((status) => {
        const apiKey = status.account?.kind === 'api_key' || status.apiKey?.set === true
        return { agentId: status.id, ...this._workflowLibrary.autoPick(status.id, apiKey) }
      })
    return {
      suggest: this._workflowLibrary.suggest,
      agents,
      autoModelPool: this._workflowLibrary.autoModelPool(),
    }
  }

  /** A task that ended tells the conversation it started from what it delivered. */
  private async taskEnded(view: TaskView, written: boolean): Promise<void> {
    const from = view.from
    if (!from) return
    const writtenBy = written
      ? (this.workflowSuggestions.draftAgent(view.workflowId) ??
        this.core.sessions.sessionAgent(from.sessionId))
      : null
    try {
      await this.core.sessions.taskDelivered(
        from.sessionId,
        deliveryOf(view, writtenBy, Date.now()),
      )
    } catch (error) {
      this.core.diagnostics.log(
        'warn',
        `Could not deliver task ${view.id}: ${(error as Error).message}`,
      )
    }
    if (view.status !== 'done' && view.status !== 'dropped') return
    try {
      const finalRounds = selectFinalTaskRounds(view)
      const finalSteps: FinalStepOutcome[] = await Promise.all(
        finalRounds.map(async (round) => {
          let latestReply: string | null = null
          if (round.sessionId) {
            if (round.hostId) {
              try {
                const inspected = await this.parts.remote.dispatcher.inspectRemoteSession(
                  round.hostId,
                  round.sessionId,
                )
                latestReply = inspected.lastReply
              } catch (error) {
                this.core.diagnostics.log(
                  'warn',
                  `Could not inspect remote workflow step ${round.hostId}:${round.sessionId}: ${(error as Error).message}`,
                )
              }
            } else if (this.core.sessions.has(round.sessionId)) {
              await this.core.sessions.waitForTurnIdle(round.sessionId, 15_000).catch(() => {})
              latestReply = await this.core.sessions.lastReply(round.sessionId).catch(() => null)
            }
          }
          const agentName = round.by
            ? this.core.agents.name(round.by.agentId) || round.by.agentId
            : null
          return {
            round,
            stepName: finalStepDisplayName(view, round),
            agentName,
            latestReply,
          }
        }),
      )
      const reportText = formatWorkflowCompletionReport(view, finalSteps)
      const reportFrom: FromSession = {
        ...workflowCompletionFromSession(view, finalSteps, Date.now()),
        ...(this.tasks.fromOutside(view.id) ? { outside: true as const } : {}),
      }
      await this.core.sessions.deliverWorkflowReport(from.sessionId, reportText, reportFrom)
    } catch (error) {
      this.core.diagnostics.log(
        'warn',
        `Could not report workflow completion for task ${view.id}: ${(error as Error).message}`,
      )
    }
  }

  /** Save as my workflow, on a task that ran on a workflow its agent wrote for it and ended done. */
  async saveTaskWorkflow(taskId: string): Promise<WorkflowEntry> {
    const draft = this._tasks.writtenDraft(taskId)
    if (!draft) throw new HostError('conflict', t('tasks.notWritten'))
    return this._workflowSuggestions.saveDraft(draft)
  }

  /** Where a task's workflow is kept while it is published, as the Marketplace tools write it. */
  taskPublishFolder(taskId: string): string {
    return path.join(this.options.userDataPath, 'workflows-to-publish', taskId)
  }

  /**
   * Publish to the Marketplace: the agent of the conversation the task started from gets the
   * task's workflow and is asked to make it general and publish it, handing the text back to the
   * Marketplace tools, so it writes no file of its own.
   */
  async publishTaskWorkflow(taskId: string): Promise<void> {
    const draft = this._tasks.writtenDraft(taskId)
    if (!draft) throw new HostError('conflict', t('tasks.notWritten'))
    const view = this._tasks.get(taskId)
    const sessionId = view.from?.sessionId
    if (!sessionId || !this.core.sessions.has(sessionId)) throw notFound(t('tasks.noOrigin'))
    // The agent's general version is kept when the user asks again.
    const kept = await readFile(
      path.join(this.taskPublishFolder(taskId), 'workflow.yaml'),
      'utf8',
    ).catch(() => null)
    const own = await this._workflowSuggestions.draftText(draft)
    const general = kept !== null && kept !== own
    await this.core.sessions.sendCardAnswer(
      sessionId,
      publishWorkflowPrompt(view, general ? kept : own, general),
    )
    const entry = await this.core.sessions.taskDelivery(sessionId, taskId)
    if (entry) this.core.sessions.taskPublishAsked(sessionId, entry.id)
  }

  handlers(): HandlersOf<`workflows.${string}` | `tasks.${string}` | `autofix.${string}`> {
    const { agents, sessions } = this.core
    return {
      'workflows.list': () => this._workflowLibrary.list(),
      'workflows.read': ({ workflowId }) => this._workflowLibrary.read(workflowId),
      'workflows.add': (source) => this._workflowLibrary.add(source),
      'workflows.save': (params) => this._workflowLibrary.saveUserWorkflow(params),
      'workflows.plan': (params) => this.parts.lightTasks.planWorkflow(params),
      'workflows.cancelPlan': ({ planId }) => this.cancelWorkflowPlan(planId),
      'workflows.update': ({ workflowId }) => this._workflowLibrary.update(workflowId),
      'workflows.approve': ({ workflowId, hash }) =>
        this._workflowLibrary.approve(workflowId, hash),
      'workflows.remove': ({ workflowId }) => this._workflowLibrary.remove(workflowId),
      'workflows.suggestions': ({ sessionId }) => this._workflowSuggestions.forSession(sessionId),
      'workflows.suggestionFile': async ({ id }) => ({
        text: await this._workflowSuggestions.file(id),
      }),
      'workflows.answerSuggestion': async (
        {
          id,
          answer,
          reason,
          agentId,
          options,
          permissionMode,
          stepModel,
          maxRounds,
          maxDurationMinutes,
          worktree,
          language,
        },
        { device },
      ) => {
        const from = fromDevice(device)
        switch (answer) {
          case 'start': {
            const first = {
              ...(agentId ? { agentId } : {}),
              ...(options ? { options } : {}),
              ...(permissionMode ? { permissionMode } : {}),
              ...(stepModel ? { stepModel } : {}),
              ...(maxRounds !== undefined ? { maxRounds } : {}),
              ...(maxDurationMinutes !== undefined ? { maxDurationMinutes } : {}),
              ...(worktree !== undefined ? { worktree } : {}),
              ...(language ? { language } : {}),
            }
            const { view, done } = await this._workflowSuggestions.start(id, first, from)
            void done.catch((error: unknown) =>
              this.core.diagnostics.log(
                'warn',
                `Workflow card ${id} stopped: ${(error as Error).message}`,
              ),
            )
            return view
          }
          case 'decline':
          case 'another':
            return this._workflowSuggestions.decline(id, from, answer === 'another')
          case 'reconsider':
            return this._workflowSuggestions.reconsider(id)
          case 'save':
            return this._workflowSuggestions.save(id, from)
          case 'not_save':
            return this._workflowSuggestions.notSave(id, from)
          case 'revoke':
            return this._workflowSuggestions.revoke(id, 'user', {
              ...(reason !== undefined ? { reason } : {}),
              device: from,
            })
        }
      },
      'workflows.pin': async ({ workflowId, stepId, pick }) => {
        const entry = await this._workflowLibrary.setPin(workflowId, stepId, pick)
        this._tasks.recheck()
        return entry
      },
      'workflows.setEnabled': async ({ workflowId, enabled }) => {
        const entry = await this._workflowLibrary.setEnabled(workflowId, enabled)
        this._tasks.recheck()
        return entry
      },
      'workflows.settings': () => {
        void agents.refreshStaleConfigOptions()
        return this.workflowSettings()
      },
      'workflows.setSettings': (change) => {
        const suggested = this._workflowLibrary.suggest
        this._workflowLibrary.setSettings(change)
        if (this._workflowLibrary.suggest !== suggested) void this.parts.market.ownSkillsChanged()
        this._tasks.recheck()
        return this.workflowSettings()
      },
      'tasks.list': () => this._tasks.list(),
      'tasks.get': ({ taskId }) => this._tasks.get(taskId),
      'tasks.sessions': ({ taskId }) => {
        const ids = new Set(
          this._tasks
            .get(taskId)
            .rounds.flatMap((round) => (!round.hostId && round.sessionId ? [round.sessionId] : [])),
        )
        return [...ids].flatMap((id) => (sessions.has(id) ? [sessions.summary(id)] : []))
      },
      'tasks.start': ({ from, requestId, ...params }) =>
        startTaskOnce(this.core.sessions.sends, this.tasks, requestId, () =>
          this.tasks.start(params, from),
        ),
      'tasks.review': ({ taskId, roundId, approve, note }) =>
        this._tasks.review(taskId, roundId, approve, note ?? null),
      'tasks.answer': ({ taskId, roundId, outcome, note }) =>
        this._tasks.answer(taskId, roundId, outcome, note ?? null),
      'tasks.triggerInput': ({ taskId, ...rest }) => this._tasks.triggerInput(taskId, rest),
      'tasks.completeStep': ({ taskId, ...rest }) => this._tasks.completeStep(taskId, rest),
      'tasks.retriggerStep': ({ taskId, requestId, ...rest }) => {
        const send = () => this.tasks.retriggerStep(taskId, rest)
        return this.core.sessions.sends.onceFor(taskId, requestId, send, () =>
          this.tasks.get(taskId),
        )
      },
      'tasks.retry': ({ taskId, stepId, note }) => this._tasks.retry(taskId, stepId, note ?? null),
      'tasks.clearAsking': ({ taskId, roundId }) => this._tasks.clearAsking(taskId, roundId),
      'tasks.reopenRound': ({ taskId, roundId, note }) =>
        this._tasks.reopenRound(taskId, roundId, note ?? null),
      'tasks.runLocal': ({ taskId, stepId }) => this._tasks.runLocal(taskId, stepId),
      'tasks.extendSendBackLimit': ({ taskId, stepId }) =>
        this._tasks.extendSendBackLimit(taskId, stepId),
      'tasks.extendCircuitBreaker': ({ taskId, addRounds, addDurationMinutes, unlimited, note }) =>
        this._tasks.extendCircuitBreaker(taskId, {
          ...(addRounds !== undefined ? { addRounds } : {}),
          ...(addDurationMinutes !== undefined ? { addDurationMinutes } : {}),
          ...(unlimited !== undefined ? { unlimited } : {}),
          ...(note !== undefined ? { note } : {}),
        }),
      'tasks.ignorePlanLimits': ({ taskId, stepId, note }) =>
        this._tasks.ignorePlanLimits(taskId, stepId ?? null, note ?? null),
      'tasks.setAutoPool': ({ taskId, pool }) => this._tasks.setAutoPool(taskId, pool),
      'tasks.allowSharedReview': ({ taskId, stepId }) =>
        this._tasks.allowSharedReview(taskId, stepId),
      'tasks.cancel': ({ taskId }) => this._tasks.cancel(taskId),
      'tasks.delete': async ({ taskId }) => {
        await this._tasks.delete(taskId)
        this.core.projects.refreshActivity()
      },
      'tasks.note': ({ taskId, text }) => this._tasks.note(taskId, text),
      'tasks.pin': ({ taskId, stepId, pick }) => this._tasks.pinStep(taskId, stepId, pick),
      'tasks.update': async ({ taskId, ...change }) => {
        const view = await this._tasks.update(taskId, change)
        if (change.archived !== undefined) this.core.projects.refreshActivity()
        return view
      },
      'tasks.saveWorkflow': ({ taskId }) => this.saveTaskWorkflow(taskId),
      'tasks.publishWorkflow': ({ taskId }) => this.publishTaskWorkflow(taskId),
      'autofix.toggle': async ({ projectPath, pr, enabled }) => {
        await this.core.env.ready()
        const existing = this._autofix.get(pr.url)
        const wantEnable = enabled ?? !this._autofix.hasActiveWatch(pr.url)
        const canonical = wantEnable
          ? await this.parts.git.gitProject(projectPath)
          : await this.parts.git.gitProject(projectPath).catch((error: unknown) => {
              if (
                existing &&
                samePath(path.resolve(projectPath), existing.projectPath, this.options.platform)
              ) {
                return existing.projectPath
              }
              throw error
            })
        if (wantEnable) {
          if (pr.crossRepository === true) {
            throw new HostError(
              'invalid_params',
              `Cross-repository (fork) pull request #${pr.number} is not supported by AutoFix`,
            )
          }
          const status = await this.parts.git.gitCall((g) => g.status(canonical))
          const github = status.remote?.github
          if (
            !github ||
            github.owner.toLowerCase() !== pr.owner.toLowerCase() ||
            github.repo.toLowerCase() !== pr.repo.toLowerCase()
          ) {
            throw new HostError(
              'invalid_params',
              `Pull request #${pr.number} (${pr.owner}/${pr.repo}) does not match this repository's origin remote`,
            )
          }
        }
        return this._autofix.toggle({ projectPath: canonical, pr, enabled: wantEnable })
      },
      'autofix.retry': async ({ prUrl }) => {
        await this.core.env.ready()
        const existing = this._autofix.get(prUrl)
        if (existing) {
          await this.parts.files.assertOpenFolder(existing.projectPath)
          const parsed = githubReferenceOf(prUrl)
          if (parsed?.kind === 'pull') {
            const status = await this.parts.git.gitCall((g) => g.status(existing.projectPath))
            const github = status.remote?.github
            if (
              !github ||
              github.owner.toLowerCase() !== parsed.owner.toLowerCase() ||
              github.repo.toLowerCase() !== parsed.repo.toLowerCase()
            ) {
              throw new HostError(
                'invalid_params',
                `Pull request #${parsed.number} (${parsed.owner}/${parsed.repo}) does not match this repository's origin remote`,
              )
            }
          }
        }
        return this._autofix.retry({ prUrl })
      },
      'autofix.snapshot': async (params) => {
        if (!params?.projectPath) return this._autofix.snapshot()
        const canonical = await this.parts.git.gitProject(params.projectPath)
        return this._autofix.snapshot(canonical)
      },
      'workflows.keepMine': ({ workflowId, hash }) =>
        this.workflowLibrary.keepMine(workflowId, hash),
      'workflows.undoApprove': ({ workflowId, copyId }) =>
        this.workflowLibrary.undoApprove(workflowId, copyId),
      'tasks.checkRoles': (params) => this.tasks.checkRoles(params),
      'tasks.inspectWorktree': ({ taskId, lane }) => this.tasks.inspectWorktree(taskId, lane),
      'tasks.leftWorktrees': ({ taskId }) => this.tasks.leftWorktrees(taskId),
      'tasks.removeWorktree': ({ taskId, lane, expected }) =>
        this.tasks.removeWorktree(taskId, lane, expected),
    }
  }
}
