// What an agent's output does to its session beyond the thread's patches: the mapper's effects,
// such as commands, subagents, background work and images to store, and the lifetime of the prompt
// cache, read from the transcript a moment after a turn.

import {
  harnessOf,
  type AgentId,
  type Patch,
  type SessionView,
  type SlashCommand,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import { createHash } from 'node:crypto'
import { pathKey } from '../../../common/node/paths'
import {
  readCachedCommandsEntry,
  updateCachedCommandsEntry,
  type CachedAgentCommands,
} from '../agent-config/agent-options'
import { echoesInternalPrompt } from '../turns/next-message'
import { fallbackTitle } from '../small-model/session-titles'
import type { MapperEffect, MapperOutput } from '../session-updates'
import type { SessionManagerDeps } from './deps'
import type { FinishedTool, Live } from './live'
import { workDir } from './records'
import { compacted } from './thread-entries'
import { isIgnoredCodexTitle } from './titles'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import type { TurnWaitState } from '@shared/thread'

/** 计入回合真实流式/工具活动的条目类型（排除用户消息、被动通知卡片与会话元信息）。 */
const TURN_STREAM_ACTIVITY_ENTRY_KINDS = new Set<ThreadEntry['kind']>([
  'agent',
  'thought',
  'tool',
  'plan',
  'compaction',
  'subagent',
  'session_started',
  'artifact',
  'genui',
  'decision',
  'problem_report',
  'bot_handoff',
])

/** 判断一条非 pending 的用量更新是否带来了真实的 token 进展，避免重复元信息掩盖静默卡死。 */
function usageProgressed(before: SessionView['usage'], after: SessionView['usage']): boolean {
  if (!after || after.pending) return false
  const hasRealCount =
    after.used > 0 || (after.tokens?.input ?? 0) > 0 || (after.tokens?.output ?? 0) > 0
  if (!hasRealCount) return false
  if (!before || before.pending) return true
  return (
    after.used !== before.used ||
    after.tokens?.input !== before.tokens?.input ||
    after.tokens?.output !== before.tokens?.output ||
    after.cache?.lastRequestAt !== before.cache?.lastRequestAt
  )
}

/** Whether two optional `TurnWaitState` snapshots carry identical visible fields. */
export function sameTurnWait(
  a: TurnWaitState | null | undefined,
  b: TurnWaitState | null | undefined,
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.since === b.since &&
    a.attempt === b.attempt &&
    a.maxAttempts === b.maxAttempts &&
    a.error === b.error &&
    a.nextRetryAt === b.nextRetryAt
  )
}

const MODEL_WAIT_ENTRY_LOOKBACK = 64

/**
 * Whether the thread tail currently holds an active tool call, in-progress compaction, or
 * blocking user-interaction card that explains silence without waiting on the model.
 */
export function hasBlockingThreadEntryForModelWait(thread: ThreadState): boolean {
  const { order, byId } = thread
  for (let i = order.length - 1; i >= Math.max(0, order.length - MODEL_WAIT_ENTRY_LOOKBACK); i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    if (entry.kind === 'tool') {
      if (entry.status === 'pending' || entry.status === 'in_progress') return true
      continue
    }
    if (entry.kind === 'compaction' && entry.status === 'in_progress') return true
    if (entry.kind === 'control_ask' && entry.outcome === null) return true
    if (entry.kind === 'genui' && entry.status === 'waiting') return true
    if (entry.kind === 'decision' && entry.blocking && entry.status === 'waiting') return true
    if (entry.kind === 'file_access' && entry.source === 'tool' && entry.outcome === null) {
      return true
    }
    if (entry.kind === 'user' || entry.kind === 'turn_end') break
  }
  return false
}

/**
 * 判断一批代理输出是否包含真实流式响应、思考增量、工具调用/输出、请求用量或后台执行进展。
 * 故意忽略无进展的 `session.update`（如 commands/config/title）与普通 `notice`，避免元信息掩盖彻底静默卡死。
 */
function hasTurnStreamActivity(
  thread: Pick<ThreadState, 'byId'>,
  patches: readonly Patch[],
  effects: readonly MapperEffect[],
): boolean {
  for (const patch of patches) {
    if (patch.op === 'entry.add') {
      if (TURN_STREAM_ACTIVITY_ENTRY_KINDS.has(patch.entry.kind)) return true
    } else if (patch.op === 'entry.appendText' && patch.text !== '') {
      const kind = thread.byId[patch.id]?.kind
      if (kind === 'agent' || kind === 'thought') return true
    } else if (patch.op === 'entry.appendOutput' && patch.text !== '') {
      if (thread.byId[patch.id]?.kind === 'tool') return true
    } else if (patch.op === 'entry.update') {
      const kind = thread.byId[patch.id]?.kind
      if (kind !== undefined && TURN_STREAM_ACTIVITY_ENTRY_KINDS.has(kind)) return true
    }
  }
  for (const effect of effects) {
    switch (effect.kind) {
      case 'tool':
      case 'subagent':
      case 'artifactWrite':
      case 'agentTurn':
      case 'background':
      case 'request':
      case 'contextRefresh':
        return true
      case 'backgroundRunning':
        if (effect.running) return true
        break
      case 'tasks':
        if (effect.tasks.length > 0) return true
        break
      case 'scheduled':
        if (effect.jobs > 0) return true
        break
      case 'waitingBackground':
        if (effect.waiting) return true
        break
      case 'interruptibleWait':
        if (effect.active) return true
        break
      default:
        break
    }
  }
  return false
}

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
      | 'context'
      | 'interSession'
      | 'permissions'
      | 'promptPrefixes'
      | 'providers'
      | 'queue'
      | 'recovery'
      | 'release'
      | 'subagents'
      | 'switching'
      | 'titles'
      | 'turns'
      | 'viewers'
      | 'waits'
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
  withToolSkills(live: Live, commands: readonly SlashCommand[]): SlashCommand[] {
    const skills = this.deps.toolSkills?.(live.record)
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

  applyOutput(live: Live, output: MapperOutput): void {
    if (live.closing) return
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
    if (
      !live.replaying &&
      live.turn &&
      !live.turn.ended &&
      (hasTurnStreamActivity(live.thread, patches, output.effects) ||
        (hadUsagePatch && usageProgressed(usageBefore, live.thread.session.usage)))
    ) {
      this.parts.waits.noteTurnStreamActivity(live.turn)
      if (this.parts.waits.noteModelActivity(live, live.turn, { deferTouch: true })) {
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
    if (hadConfigPatch && live.record.origin !== 'subagent' && !live.pendingModelSwitch) {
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
    if (summaryRelevant) this.core.touch(live.id)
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
        if (!live.record.provider) this.deps.agents.setLimit(agentId, effect.limit)
        break
      case 'limits-allowed':
        if (!live.record.provider) this.deps.agents.allowLimits(agentId)
        break
      case 'extra-usage':
        if (!live.record.provider) this.deps.agents.setExtraUsage(agentId, effect.inUse)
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
        this.parts.titles.agentTitled(live, effect.title, () => this.firstUserText(live))
        this.core.persist(live)
        break
      }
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
        if (changed && this.parts.activity.underBot(live.id)) this.core.touch(live.id)
        break
      }
      case 'backgroundRunning': {
        const changed = live.background !== effect.running
        const listedChanged = live.backgroundListed !== effect.listed
        live.background = effect.running
        live.backgroundListed = effect.listed
        this.parts.release.refreshRelease(live)
        this.parts.recovery.syncRunningSnapshot()
        if ((changed || listedChanged) && this.parts.activity.underBot(live.id))
          this.core.touch(live.id)
        break
      }
      case 'scheduled':
        live.scheduled = effect.jobs
        this.parts.release.refreshRelease(live)
        break
      case 'waitingBackground':
        this.parts.waits.setWaitingBackground(live, effect.waiting)
        break
      case 'modelRetry':
        this.parts.waits.recordModelRetry(live, effect)
        break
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
