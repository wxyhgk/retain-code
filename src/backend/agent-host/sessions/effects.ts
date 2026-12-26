// What an agent's output does to its session beyond the thread's patches: the mapper's effects,
// such as commands, subagents, background work and images to store, and the lifetime of the prompt
// cache, read from the transcript a moment after a turn.

import {
  harnessOf,
  type AgentId,
  type Patch,
  type SlashCommand,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import { createHash } from 'node:crypto'
import { pathKey } from '../../../common/node/paths'
import {
  readCachedCommandsEntry,
  updateCachedCommandsEntry,
  type CachedAgentCommands,
  stripKettuToolSkills,
} from '../agent-config/agent-options'
import { echoesInternalPrompt } from '../turns/next-message'
import { fallbackTitle } from '../small-model/session-titles'
import type { MapperEffect, MapperOutput } from '../session-updates'
import type { SessionManagerDeps } from './deps'
import type { FinishedTool, Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { workDir } from './worktree-records'
import { compacted } from './session-values'
import { isIgnoredCodexTitle } from './title-values'
import type { SessionRecord } from '../storage'
import type { BotSessionRef } from '@shared/bots'
import { withoutIdleActivity } from './activity-time'
import { hasTurnStreamActivity, usageProgressed } from './thread-activity'
import { thinks, thinkingChange } from './thinking-estimate'
import { latestResponseStep } from '@shared/turn-phase'
import { createAgyAutoCompactState } from '../acp/agy-compact'
import { tellOwnPlan } from './own-plan'

export class SessionEffects {
  /** In-memory slash command cache used when `deps.options` is omitted (e.g. unit tests). */
  private readonly fallbackCommands = new Map<AgentId, CachedAgentCommands>()
  /** Transcript reads waiting to run, by session id. */
  private readonly cacheReads = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'artifactWrite'
      | 'cacheTtl'
      | 'diagnostics'
      | 'git'
      | 'onBotWorkActivity'
      | 'options'
      | 'platform'
      | 'plugins'
      | 'settings'
      | 'toolSkills'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botContext'
      | 'commandLists'
      | 'compact'
      | 'context'
      | 'interSession'
      | 'permissions'
      | 'promptPrefixes'
      | 'providers'
      | 'queue'
      | 'recovery'
      | 'release'
      | 'replays'
      | 'roundBreaks'
      | 'subagents'
      | 'switching'
      | 'titles'
      | 'turns'
      | 'viewers'
      | 'waits'
      | 'failures'
    >,
  ) {}

  cachedCommandsOf(agentId: AgentId, folderKey?: string): SlashCommand[] | null {
    if (this.deps.options) return this.deps.options.commandsOf(agentId, folderKey)
    return readCachedCommandsEntry(this.fallbackCommands, agentId, folderKey)
  }

  recordCachedCommands(
    agentId: AgentId,
    commands: readonly SlashCommand[],
    folderKey?: string,
    options?: { onlyIfMissing?: boolean },
  ): void {
    if (this.deps.options) {
      this.deps.options.commandsSeen(agentId, commands, folderKey, options)
    } else {
      updateCachedCommandsEntry(this.fallbackCommands, agentId, commands, folderKey, options)
    }
  }

  /** Appends Kettu's `read_skill` skills for sessions whose agent does not load skill folders. */
  withToolSkillsForRecord(
    record: SessionRecord,
    commands: readonly SlashCommand[],
  ): SlashCommand[] {
    const skills = this.deps.toolSkills?.(record)
    if (!skills || skills.length === 0) return [...commands]
    const seen = new Set(commands.map((command) => command.name))
    const extra: SlashCommand[] = []
    for (const skill of skills) {
      if (seen.has(skill.name)) continue
      seen.add(skill.name)
      extra.push({
        name: skill.name,
        description: skill.description,
        kind: 'skill',
        source: { kind: 'kettu' },
      })
    }
    return extra.length > 0 ? [...commands, ...extra] : [...commands]
  }

  withToolSkills(live: Live, commands: readonly SlashCommand[]): SlashCommand[] {
    return this.withToolSkillsForRecord(live.record, commands)
  }

  skillGenOf(agentId: AgentId): number {
    return this.core.skillGeneration.get(agentId) ?? 0
  }

  invalidateCommandProbeCache(agentId: AgentId): void {
    this.core.skillGeneration.set(agentId, this.skillGenOf(agentId) + 1)
    for (const [key, entry] of this.core.commandProbeCache) {
      if (entry.agentId === agentId) this.core.commandProbeCache.delete(key)
    }
  }

  /**
   * Lists the agent's slash commands and skills for a folder (such as an uncreated Bot chat's
   * isolated workspace) without allocating a user-facing or prepared session. Reuses any live
   * session or fresh probe cache first, probes via a temporary unlisted session on cold start or
   * after skill changes, and always merges Kettu's dynamic `read_skill` tool skills.
   */
  listCommandsForFolder(params: {
    agentId: AgentId
    projectPath: string
    model?: string | null
    bot?: BotSessionRef
  }): Promise<SlashCommand[]> {
    return this.parts.commandLists.listCommandsForFolder(params)
  }

  applyOutput(live: Live, output: MapperOutput): void {
    if (live.closing) return
    output = this.parts.roundBreaks.divide(live, withoutIdleActivity(live, output))
    const modelBefore =
      live.thread.session.config.find((option) => option.category === 'model')?.value ?? null
    const isCodex = harnessOf(live.record.agentId) === 'codex'
    const keepTitle =
      live.record.customTitle !== undefined ||
      live.record.titleSource === 'given' ||
      live.record.titleSource === 'written' ||
      (live.record.origin === 'bot_main' &&
        !this.parts.titles.canAutoTitleBotMain(live.record, {
          titleSource: 'unset-or-agent',
        }))
    const hasPendingModel = live.pendingModelSwitch !== null
    let observedRawCommands: readonly SlashCommand[] | null = null
    if (!live.replaying) {
      for (const patch of output.patches) {
        if (patch.op === 'session.update' && Array.isArray(patch.changes.commands)) {
          observedRawCommands = patch.changes.commands
        }
      }
    }
    const patches =
      this.deps.toolSkills || keepTitle || hasPendingModel || isCodex
        ? output.patches.flatMap((patch): Patch[] => {
            if (patch.op !== 'session.update') return [patch]
            let changes = patch.changes
            const dropTitle =
              'title' in changes &&
              (keepTitle ||
                isIgnoredCodexTitle(live.record.agentId, changes.title) ||
                (isCodex &&
                  live.record.origin !== 'subagent' &&
                  changes.title === null &&
                  live.thread.session.title !== null))
            if (dropTitle) {
              const rest = { ...changes }
              delete rest.title
              if (Object.keys(rest).length === 0) return []
              changes = rest
            }
            if (this.deps.toolSkills && changes.commands) {
              changes = {
                ...changes,
                commands: this.withToolSkills(live, changes.commands),
              }
            }
            if (hasPendingModel && changes.config) {
              changes = {
                ...changes,
                config: this.parts.switching.withPendingModel(live, changes.config),
              }
            }
            return changes === patch.changes ? [patch] : [{ ...patch, changes }]
          })
        : output.patches
    const finished = this.deps.plugins ? this.finishedTools(live, patches) : []
    const usageBefore = live.thread.session.usage
    const hadUsagePatch =
      !live.replaying &&
      patches.some((patch) => patch.op === 'session.update' && 'usage' in patch.changes)
    const hadConfigPatch =
      !live.replaying &&
      patches.some((patch) => patch.op === 'session.update' && 'config' in patch.changes)
    // 仅包含纯文本/工具流式增量且无副作用的批次不会改变任何 summary 字段，跳过冗余 touch 避免空转与击穿合批。
    let summaryRelevant =
      (output.effects?.length ?? 0) > 0 ||
      hadUsagePatch ||
      hadConfigPatch ||
      patches.some((patch) => patch.op !== 'entry.appendText' && patch.op !== 'entry.appendOutput')
    if (patches.length > 0) {
      const emitTouched = this.core.emit(live, patches, { deferTouch: true })
      if (emitTouched) summaryRelevant = true
      if (live.permissions.size > 0) {
        const touched = new Set<string>()
        for (const patch of patches) {
          if (patch.op === 'entry.update') touched.add(patch.id)
          else if (patch.op === 'entry.add') touched.add(patch.entry.id)
        }
        if (touched.size > 0 && this.parts.permissions.reconcileSettledPermissions(live, touched)) {
          summaryRelevant = true
        }
      }
    }
    const hadStreamOrUsageActivity =
      !live.replaying &&
      live.turn !== null &&
      !live.turn.ended &&
      (hasTurnStreamActivity(live.thread, patches, output.effects) ||
        (hadUsagePatch && usageProgressed(usageBefore, live.thread.session.usage)))
    if (hadStreamOrUsageActivity && live.turn) {
      this.parts.waits.noteTurnStreamActivity(live.turn)
      const cleared = this.parts.waits.noteModelActivity(live, live.turn, {
        deferTouch: true,
        skipBotWorkNotify: true,
        step: thinks(output.effects) ? 'output' : latestResponseStep(live.thread, patches),
      })
      if (cleared) {
        summaryRelevant = true
      }
    }
    if (hadUsagePatch) live.usageVersion++
    if (observedRawCommands !== null) {
      live.commandsObserved = true
      if (
        live.record.origin !== 'subagent' &&
        !live.thread.session.projectConfigSkipped?.settings &&
        observedRawCommands.length > 0
      ) {
        const folderKey = live.record.scratch
          ? undefined
          : pathKey(live.record.projectPath, this.deps.platform)
        this.recordCachedCommands(live.record.agentId, observedRawCommands, folderKey)
        if (folderKey !== undefined) {
          const native = stripKettuToolSkills(observedRawCommands)
          const providerKey = live.record.provider?.providerId ?? ''
          const probeKey = `${live.record.agentId}\0${folderKey}\0${providerKey}`
          this.core.commandProbeCache.set(probeKey, {
            agentId: live.record.agentId,
            commands: native,
            generation: this.skillGenOf(live.record.agentId),
            observedAt: this.core.now(),
          })
        }
      }
    }
    const modelAfter = live.replaying
      ? null
      : (live.thread.session.config.find((option) => option.category === 'model')?.value ?? null)
    const modelChanged =
      !live.replaying && modelBefore !== null && modelAfter !== null && modelAfter !== modelBefore
    const syncedProvider = modelChanged
      ? this.parts.providers.syncProviderModelFromConfig(live, live.thread.session.config)
      : null
    if (hadConfigPatch && live.saved) this.core.persist(live)
    if (
      hadConfigPatch &&
      live.record.origin !== 'subagent' &&
      !live.pendingModelSwitch &&
      !live.record.provider
    ) {
      const model = live.thread.session.config.find((option) => option.category === 'model')
      if (model?.type === 'select' && model.choices && model.choices.length > 0) {
        this.deps.options?.opened(live.record.agentId, live.thread.session.config)
      }
    }
    for (const tool of finished) {
      this.core.tellPlugins(
        live,
        'session.toolFinished',
        { kind: tool.toolKind, status: tool.status },
        { title: tool.title },
      )
    }
    if (modelChanged) {
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
      live.agyAutoCompact = createAgyAutoCompactState()
      this.core.update(live, {
        context: { key: '', breakdown: null, loading: false, error: null },
        ...(syncedProvider ? { provider: syncedProvider } : {}),
      })
      if (syncedProvider && live.saved && !hadConfigPatch) this.core.persist(live)
      summaryRelevant = true
    }
    // A compacted context lost what went ahead of a prompt, so the next prompt sends it again.
    if (!live.replaying && output.patches.some((patch) => compacted(live.thread, patch))) {
      live.compactedSinceBaseline = true
      // 压缩完成后标记 Bot 主对话上下文为脏，确保下一轮自动重新注入角色、记忆目录与活跃工作摘要，防止失忆。
      if (live.record.origin === 'bot_main') {
        this.parts.botContext.markBotContextDirty(live.id)
      }
      // Compaction rebuilds the context prefix, so drop the frozen snapshot to refresh on reconnect.
      if (this.parts.promptPrefixes.clearPromptPrefix(live.record)) {
        this.core.save(live)
      }
      if (live.turn) live.turn.cacheCheck.compacted = true
      const compactedAt = output.patches.findLastIndex((patch) => compacted(live.thread, patch))
      const hasPostCompactionUsage = output.patches
        .slice(compactedAt + 1)
        .some(
          (patch) =>
            patch.op === 'session.update' &&
            Boolean(patch.changes.usage && !patch.changes.usage.pending),
        )
      if (!hasPostCompactionUsage) {
        const previous = live.thread.session.usage
        this.core.update(live, {
          context: { key: '', breakdown: null, loading: false, error: null },
          lastRequest: null,
          ...(previous
            ? {
                usage: {
                  used: 0,
                  size: previous.size,
                  ...(previous.autoCompactWindow !== undefined
                    ? { autoCompactWindow: previous.autoCompactWindow }
                    : {}),
                  cost: previous.cost,
                  tokens: previous.tokens,
                  pending: true,
                },
              }
            : {}),
        })
        live.usageVersion++
      }
      const clearedCache = live.record.cache !== undefined
      if (clearedCache) delete live.record.cache
      const clearedMemory = live.record.memorySentTo !== undefined
      if (clearedMemory) delete live.record.memorySentTo
      if (clearedCache || clearedMemory) this.core.persist(live)
      if (
        live.pendingInterSession.length > 0 &&
        this.parts.interSession.canSteerInterSession(live)
      ) {
        this.parts.interSession.scheduleInterSessionDelivery(live, true)
      }
    }
    for (const effect of output.effects) this.applyEffect(live, effect)
    if (!live.replaying && live.record.origin === 'bot_work' && live.turn && !live.turn.ended) {
      const hasNonWaitActivity =
        hasTurnStreamActivity(
          live.thread,
          patches,
          output.effects.filter(
            (effect) =>
              effect.kind !== 'waitingBackground' &&
              effect.kind !== 'tasks' &&
              effect.kind !== 'interruptibleWait',
          ),
        ) ||
        (hadUsagePatch && usageProgressed(usageBefore, live.thread.session.usage))
      const hasWorkStateEffect = output.effects.some(
        (effect) =>
          (effect.kind === 'waitingBackground' && effect.waiting) ||
          effect.kind === 'tasks' ||
          effect.kind === 'interruptibleWait',
      )
      if (hasNonWaitActivity) {
        this.deps.onBotWorkActivity?.(live.id, 'activity')
      } else if (hasWorkStateEffect || hadStreamOrUsageActivity) {
        this.deps.onBotWorkActivity?.(live.id, 'state')
      }
    }
    if (
      !live.replaying &&
      this.parts.queue.hasQueuedWake(live) &&
      this.parts.waits.canWakeInterruptible(live)
    ) {
      void this.parts.queue.drainInterruptibleWait(live)
    }
    if (
      !live.replaying &&
      output.patches.some(
        (patch) =>
          (patch.op === 'session.update' &&
            ('usage' in patch.changes || 'config' in patch.changes)) ||
          (patch.op === 'entry.add' &&
            ['agent', 'tool', 'compaction'].includes(patch.entry.kind)) ||
          (patch.op === 'entry.update' &&
            ['tool', 'compaction'].includes(live.thread.byId[patch.id]?.kind ?? '')),
      )
    ) {
      live.contextRevision++
      this.parts.context.refreshContext(live, this.core.timings.contextDebounceMs)
    }
    // A replay ends with a summary of its own.
    if (summaryRelevant && !live.replaying) this.core.touch(live.id)
  }

  /** The tool calls these patches finish, as the thread stands before they are applied. */
  private finishedTools(live: Live, patches: readonly Patch[]): FinishedTool[] {
    const done = (tool: ToolEntry): boolean =>
      tool.status === 'completed' || tool.status === 'failed'
    // The entries these patches add or change, as the later ones in the batch find them.
    const current = new Map<string, ToolEntry>()
    const find = (id: string): ToolEntry | undefined => {
      const known = live.thread.byId[id]
      return current.get(id) ?? (known?.kind === 'tool' ? known : undefined)
    }
    const out: FinishedTool[] = []
    for (const patch of patches) {
      if (patch.op === 'entry.add' && patch.entry.kind === 'tool') {
        const before = find(patch.entry.id)
        current.set(patch.entry.id, patch.entry)
        if (done(patch.entry) && !(before && done(before))) out.push(patch.entry as FinishedTool)
      } else if (patch.op === 'entry.update') {
        const before = find(patch.id)
        if (!before) continue
        const next = { ...before, ...patch.changes } as ToolEntry
        current.set(patch.id, next)
        if (done(next) && !done(before)) out.push(next as FinishedTool)
      }
    }
    return out
  }

  private applyEffect(live: Live, effect: MapperEffect): void {
    const { agentId } = live.record
    const folder = workDir(live.record)
    switch (effect.kind) {
      case 'artifactWrite':
        this.deps.artifactWrite?.(live.record.id, effect)
        break
      case 'limit':
      case 'limits-allowed':
      case 'extra-usage':
        tellOwnPlan(this.deps.agents, live, effect)
        break
      case 'title': {
        if (
          live.record.customTitle !== undefined ||
          live.record.titleSource === 'given' ||
          live.record.titleSource === 'written' ||
          isIgnoredCodexTitle(agentId, effect.title) ||
          (harnessOf(agentId) === 'codex' &&
            live.record.origin !== 'subagent' &&
            effect.title === null &&
            live.thread.session.title !== null)
        ) {
          break
        }
        if (
          live.record.origin === 'bot_main' &&
          !this.parts.titles.canAutoTitleBotMain(live.record, {
            titleSource: 'unset-or-agent',
          })
        ) {
          break
        }
        this.parts.titles.agentTitled(live, effect, () => this.firstUserText(live))
        this.parts.replays.record(live)
        break
      }
      case 'titleFallback':
        if (!live.replaying && live.turn === null && live.record.origin !== 'bot_main') {
          this.parts.titles.maybeWriteTitle(live, { afterTurn: true })
        }
        break
      case 'ignored':
        this.deps.diagnostics.ignored(agentId, live.id, `${effect.variant}: ${effect.detail}`)
        break
      case 'tool': {
        const git = this.deps.git()
        if (!git) break
        if (effect.phase === 'started') git.toolCallStarted(folder, live.id, effect.toolCallId)
        else {
          const entry = live.thread.byId[effect.entryId]
          const tool = entry?.kind === 'tool' ? entry : undefined
          git.toolCallEnded(folder, live.id, effect.toolCallId, {
            toolKind: effect.toolKind,
            status: tool?.status ?? 'failed',
            title: tool?.title,
            rawInput: tool?.rawInput,
            output: effect.output,
          })
        }
        break
      }
      case 'subagent':
        this.parts.subagents.applySubagent(live, effect)
        break
      case 'background': {
        const changed = !live.background
        live.background = true
        this.parts.release.refreshRelease(live)
        if (changed && !live.replaying) this.parts.recovery.syncRunningSnapshot()
        if (changed && this.parts.activity.underBot(live.id)) this.core.touch(live.id)
        break
      }
      case 'backgroundRunning': {
        const changed = live.background !== effect.running
        const listedChanged = live.backgroundListed !== effect.listed
        live.background = effect.running
        live.backgroundListed = effect.listed
        this.parts.release.refreshRelease(live)
        if (!live.replaying) this.parts.recovery.syncRunningSnapshot()
        if ((changed || listedChanged) && this.parts.activity.underBot(live.id))
          this.core.touch(live.id)
        break
      }
      case 'scheduled':
        live.scheduled = effect.jobs
        live.scheduledRecurring = effect.recurring ?? 0
        this.parts.release.refreshRelease(live)
        this.parts.recovery.syncRunningSnapshot()
        break
      case 'waitingBackground':
        this.parts.waits.setWaitingBackground(live, effect.waiting)
        break
      case 'modelRetry':
        this.parts.waits.recordModelRetry(live, effect)
        break
      case 'retract':
        this.parts.failures.retract(live, effect.entryIds)
        break
      case 'thinking': {
        const change = thinkingChange(live.thread.session, effect, !!live.turn?.cancelRequested)
        if (change && !live.replaying) this.core.update(live, change)
        break
      }
      case 'interruptibleWait':
        if (effect.active) {
          live.interruptibleWaits.add(effect.id)
          if (live.turn && !live.turn.ended) {
            this.parts.waits.disarmModelWait(live.turn)
            this.parts.waits.setModelWait(live, null)
          }
        } else {
          live.interruptibleWaits.delete(effect.id)
          if (live.interruptibleWaits.size === 0 && live.turn && !live.turn.ended) {
            this.parts.waits.noteModelActivity(live, live.turn)
          }
        }
        break
      case 'tasks':
        this.core.update(live, { background: effect.tasks })
        this.parts.activity.showStillRunning(live)
        this.parts.recovery.syncRunningSnapshot()
        if (this.parts.activity.underBot(live.id)) this.core.touch(live.id)
        break
      case 'suggestion': {
        // One that comes once the next turn started, as a queued message, is about the last one.
        const text = effect.text.trim()
        if (
          live.turn ||
          !text ||
          echoesInternalPrompt(text) ||
          !this.deps.settings().promptSuggestions
        ) {
          break
        }
        this.core.update(live, { suggestion: text })
        break
      }
      case 'agentTurn':
        this.parts.turns.agentTurn(live, effect)
        break
      case 'request':
        if (live.resumeRead) this.parts.release.checkResumeRead(live, effect.cache)
        this.parts.context.refreshContext(live, this.core.timings.contextDebounceMs)
        // A turn's transcript is read as it ends; a request between turns has a read of its own.
        if (live.turn) {
          live.turn.requested = true
          const check = live.turn.cacheCheck
          check.requestCount++
          const reqNow = this.core.now()
          if (!check.knownExpiredBeforeSend && check.knownTtlBeforeSend !== null) {
            const prevAt = check.lastObservedRequestAt ?? check.lastRequestAtBeforeSend
            if (prevAt !== null && reqNow - prevAt >= check.knownTtlBeforeSend) {
              check.expiredMidTurn = true
            }
          }
          check.lastObservedRequestAt = reqNow
        } else {
          this.core.persist(live)
          this.scheduleCacheRead(live)
        }
        break
      case 'contextRefresh':
        if (this.parts.context.contextCurrent(live))
          this.parts.context.refreshContext(live, 0, true)
        break
      case 'replayImage': {
        // A replayed image has no file the host may read, so its bytes come with the replay and
        // stay in the thread store, where a later open finds them.
        const data = Buffer.from(effect.data, 'base64')
        const hash = createHash('sha256').update(data).digest('hex')
        live.blobs.set(hash, { hash, mime: effect.mimeType, data: new Uint8Array(data) })
        const entry = live.thread.byId[effect.entryId]
        if (entry?.kind !== 'user') break
        let changed = false
        const content = entry.content.map((item): UserContent => {
          if (
            item.type !== 'ref' ||
            item.ref.kind !== 'attachment' ||
            item.ref.attachment.id !== effect.attachmentId
          ) {
            return item
          }
          changed = true
          return {
            type: 'ref',
            ref: { kind: 'attachment', attachment: { ...item.ref.attachment, blob: hash } },
          }
        })
        if (changed)
          this.core.emit(live, [{ op: 'entry.update', id: entry.id, changes: { content } }])
        break
      }
    }
  }

  shutdown(): void {
    for (const timer of this.cacheReads.values()) clearTimeout(timer)
    this.cacheReads.clear()
  }

  scheduleCacheRead(live: Live): void {
    if (this.core.stopped || !this.deps.cacheTtl || this.cacheReads.has(live.id)) return
    const timer = setTimeout(() => {
      this.cacheReads.delete(live.id)
      void this.readCacheTtl(live)
    }, this.core.timings.cacheReadMs)
    timer.unref?.()
    this.cacheReads.set(live.id, timer)
  }

  /** Keeps the lifetime already known when the transcript names none. */
  private async readCacheTtl(live: Live): Promise<void> {
    const sessionId = live.id
    const { agentId, acpSessionId, configDir } = live.record
    const prevUsage = live.thread.session.usage
    let ttl: number | null
    try {
      ttl =
        (await this.deps.cacheTtl?.(
          agentId,
          workDir(live.record),
          acpSessionId,
          configDir ?? null,
        )) ?? null
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Session ${sessionId}: could not read the prompt cache: ${(error as Error).message}`,
      )
      return
    }
    if (this.core.stopped || ttl === null) return
    const current = this.core.live.get(sessionId)
    if (current && !current.closing && !current.removing) {
      if (current.record.agentId !== agentId || current.record.acpSessionId !== acpSessionId) {
        return
      }
      const usage = current.thread.session.usage
      if (!usage?.cache || usage.cache.ttl === ttl) return
      this.core.update(current, { usage: { ...usage, cache: { ...usage.cache, ttl } } })
      this.core.persist(current)
      this.core.touch(sessionId)
      if (this.parts.release.holdReason(current) === null)
        this.parts.compact.scheduleIdleCompact(current)
      return
    }
    // 会话在 1s 延迟读取期间因空闲规则（如 over limit）被释放时，仍应把读到的真实 TTL 写回持久记录并通知前端，
    // 避免 1 小时订阅缓存永久停留在 ttl: null 而误显为约 5 分钟。
    if (live.removing || current?.removing) return
    const record = this.core.records.get(sessionId)
    if (!record || record.agentId !== agentId || record.acpSessionId !== acpSessionId) return
    const baseCache = current?.thread.session.usage?.cache ?? record.cache ?? prevUsage?.cache
    if (!baseCache || baseCache.ttl === ttl) return
    const nextCache = { ...baseCache, ttl }
    record.cache = nextCache
    this.core.saveIndex(sessionId)
    if (current === live && current.closing && current.thread.session.usage) {
      this.core.update(current, {
        usage: { ...current.thread.session.usage, cache: nextCache },
      })
    } else if (prevUsage) {
      this.parts.viewers.patchDetached(sessionId, [
        { op: 'session.update', changes: { usage: { ...prevUsage, cache: nextCache } } },
      ])
    }
    this.core.touch(sessionId)
  }

  firstUserText(live: Live): string | null {
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind === 'user' && !entry.kettu) return fallbackTitle(entry.content)
    }
    return null
  }
}
