// The state every part of the session manager shares: the records of the index, the live sessions,
// and the writes and events that follow a change to them.

import type { PlanProgress, SessionSummary } from '@shared/agent-host'
import { botSessionTitle } from '@shared/bots'
import { effectiveEffortOf } from '@shared/effort'
import { firstLine } from '@shared/outline'
import { latestPlanWithLinks } from '@shared/plan-subagents'
import type { PluginHookEvent } from '@shared/plugins'
import { addTurnCacheSample } from '@shared/prompt-cache'
import { FORK_SUGGESTION_CONTEXT_LIMIT } from '@shared/prompt-suggestions'
import {
  coalescePatches,
  harnessOf,
  stripToolOutputMeta,
  type AgentId,
  type Patch,
  type PatchBatch,
  type SessionView,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import { ReplayKeeper } from '../artifacts/entries'
import { isReservedCodexTitle } from '../codex/mapper'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import { planModeOn } from '../next-message'
import { sanitizedTitle } from '../session-titles'
import { modelOf } from '../session-updates'
import type { JsonFileSaveOptions, SessionRecord, SessionsFile } from '../storage'
import { changesStored } from '../threads/model'
import { isTakeoverCarry } from './carry'
import { SESSION_TIMINGS, type SessionManagerDeps, type SessionTimings } from './deps'
import type { Live, TurnSender } from './live'
import { agentValues, isSyntheticOnlyConfig } from './option-values'
import { workDir } from './records'
import { CONTINUE_AFTER_RESET_MS, knownUsed } from './thread-entries'
import type { SessionParts } from './parts'

/** 会话列表增量同步保留的最大删除墓碑数；客户端落后超出该窗口时自动回退全量同步。 */
/** 判断补丁是否属于可按低频合批的纯流式文本/输出增量。 */
function isStreamOnlyPatch(patch: Patch): boolean {
  return patch.op === 'entry.appendText' || patch.op === 'entry.appendOutput'
}

/**
 * 计算待发队列的推送节流模式与间隔：纯流式增量对齐前端 32ms 步进，其余变更维持 `flushMs` 即时响应。
 * `from` 之前的补丁已知全部是流式增量，不再重复扫描。
 */
function patchFlushPolicy(
  patches: readonly Patch[],
  timings: Pick<SessionTimings, 'flushMs' | 'streamFlushMs'>,
  from = 0,
): { mode: 'normal' | 'stream'; intervalMs: number } {
  let streamOnly = timings.streamFlushMs > timings.flushMs && patches.length > 0
  for (let i = from; streamOnly && i < patches.length; i++) {
    streamOnly = isStreamOnlyPatch(patches[i]!)
  }
  return streamOnly
    ? { mode: 'stream', intervalMs: timings.streamFlushMs }
    : { mode: 'normal', intervalMs: timings.flushMs }
}

/** How soon after the host starts a continuation that is already due goes, so startup stays fast. */
const CONTINUE_AFTER_START_MS = 10_000

/** The latest plan's progress in the current turn; null without one, or for an empty plan. */
function planProgress({ order, byId }: ThreadState): PlanProgress | null {
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    // A non-steered user prompt starts a new turn; never leak a prior turn's plan into it.
    if (entry.kind === 'user' && !entry.steered) return null
    if (entry.kind !== 'plan') continue
    const { items } = entry
    if (items.length === 0) return null
    const index = items.findIndex((item) => item.status === 'in_progress')
    let lastDoneIndex = -1
    for (let j = items.length - 1; j >= 0; j--) {
      if (items[j]!.status === 'completed') {
        lastDoneIndex = j
        break
      }
    }
    return {
      done: items.filter((item) => item.status === 'completed').length,
      total: items.length,
      current: index === -1 ? null : { index, text: firstLine(items[index]!.content) },
      ...(lastDoneIndex === -1
        ? {}
        : {
            lastCompleted: { index: lastDoneIndex, text: firstLine(items[lastDoneIndex]!.content) },
          }),
    }
  }
  return null
}

/** 仅由当前会话自身 MCP 工具主动发起的交互卡片条目类型，命中时视为本轮存在真实活动。 */
const INTERACTIVE_MCP_ACTIVITY_ENTRY_KINDS = new Set<ThreadEntry['kind']>([
  'artifact',
  'genui',
  'decision',
  'browser_origin',
  'control_ask',
  'device_access',
  'surface_access',
  'computer_app',
  'computer_setup',
  'file_access',
  'problem_report',
  'market_publish',
  'settings_change',
  'routine_change',
  'mcp_change',
  'extension_change',
  'bot_target_access',
  'bot_change',
  'bot_ssh_access',
  'ssh_access',
  'ssh_exec',
])

/**
 * The record of the session whose page a browser call drives: a subagent's own record has no
 * page, so the call uses the top-level session it runs under, which does.
 */
function sessionWithPage<T extends Pick<SessionRecord, 'id' | 'origin' | 'parentId'>>(
  record: T,
  find: (id: string) => T | undefined,
): T {
  let current = record
  const seen = new Set<string>()
  while (current.origin === 'subagent' && current.parentId !== null && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = find(current.parentId)
    if (!parent) break
    current = parent
  }
  return current
}

export function sameSummaryValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!sameSummaryValue(a[i], b[i])) return false
    }
    return true
  }
  if (Array.isArray(b)) return false
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  let countA = 0
  for (const key in recA) {
    if (!Object.hasOwn(recA, key) || recA[key] === undefined) continue
    countA++
    if (!sameSummaryValue(recA[key], recB[key])) return false
  }
  let countB = 0
  for (const key in recB) {
    if (!Object.hasOwn(recB, key) || recB[key] === undefined) continue
    countB++
  }
  return countA === countB
}

/** Decouples fields that may be mutated in place on a record or live session before caching. */
export function snapshotSummaryForDiff(summary: SessionSummary): SessionSummary {
  if (
    !summary.lastTurn &&
    !summary.bot &&
    !summary.routine &&
    !summary.task &&
    !summary.cache &&
    !summary.activity &&
    !summary.prepared
  ) {
    return summary
  }
  return {
    ...summary,
    ...(summary.lastTurn
      ? {
          lastTurn: {
            ...summary.lastTurn,
            ...(summary.lastTurn.limit ? { limit: { ...summary.lastTurn.limit } } : {}),
          },
        }
      : {}),
    ...(summary.bot ? { bot: { ...summary.bot } } : {}),
    ...(summary.routine ? { routine: { ...summary.routine } } : {}),
    ...(summary.task ? { task: { ...summary.task } } : {}),
    ...(summary.cache ? { cache: { ...summary.cache } } : {}),
    ...(summary.activity ? { activity: { ...summary.activity } } : {}),
    ...(summary.prepared ? { prepared: structuredClone(summary.prepared) } : {}),
  }
}

export class SessionCore {
  readonly records = new Map<string, SessionRecord>()
  /** 按会话 ID 缓存单条记录的紧凑 JSON，避免大索引每次落盘对数千条记录重复 JSON.stringify。 */
  readonly serializedRecords = new Map<string, string>()
  /** 自上次落盘序列化以来发生变更的会话 ID。 */
  readonly dirtySerializedIds = new Set<string>()
  /** 为 true 时在下次序列化前清空片段缓存并全量重建（用于批量修改或未指明脏 ID 的兜底路径）。 */
  private dirtyAllSerialized = true
  readonly live = new Map<string, Live>()
  /** 按 parentId 维护的增量反向索引，将 children()/descendants() 从 O(N) 全表扫描降为 O(子节点数)。 */
  readonly childrenByParent = new Map<string, Set<string>>()
  /** 按 startedBy 维护的增量反向索引，服务于 cascadeDescendants() 与 startedBy() 查询。 */
  readonly childrenByStarter = new Map<string, Set<string>>()
  /** 记录每个已索引会话上一次登记的 parentId/startedBy，用于字段变更或删除时精准摘除旧边。 */
  private readonly indexedLinks = new Map<
    string,
    { parentId: string | null; startedBy: string | null }
  >()
  readonly timings: SessionTimings
  readonly now: () => number
  /** Non-archived persisted records with waitingDecisions, avoiding full `records` scans. */
  readonly waitingDecisionRecords = new Set<string>()
  /** Incremental live running session ids counted in `busyCounts.running`. */
  readonly runningSessionIds = new Set<string>()
  /** Incremental live + cold-decision waiting session ids counted in `busyCounts.waiting`. */
  readonly waitingSessionIds = new Set<string>()
  /** Live sessions with time-bounded `bot-target:` origin waits that may expire with `now()`. */
  readonly botTargetWaitIds = new Set<string>()
  /** Set once the host shuts down: the last checkpoints are written and no more follow. */
  stopped = false
  /** The sessions in the index at launch: the only ones `removeEmpty` may remove. */
  readonly atLaunch = new Set<string>()
  /** When `removeEmpty` ran, kept in the index; null before that. */
  emptySessionsRemovedAt: number | null = null
  /** Server-authoritative identity of this host for cross-host scope checks. */
  readonly hostId: string

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botChatName'
      | 'botWorkSuperseded'
      | 'events'
      | 'file'
      | 'hostId'
      | 'now'
      | 'plugins'
      | 'projectHooks'
      | 'projectMcp'
      | 'returned'
      | 'runningSessions'
      | 'scratch'
      | 'settings'
      | 'timings'
    >,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'botAccess'
      | 'checkpoints'
      | 'limits'
      | 'plans'
      | 'prepared'
      | 'promptPrefixes'
      | 'recovery'
      | 'release'
      | 'summaries'
      | 'viewers'
      | 'waits'
    >,
  ) {
    this.hostId = deps.hostId ?? 'local'
    const baseTimings = { ...SESSION_TIMINGS, ...deps.timings }
    // 兼容仅覆盖 `flushMs` 的测试/配置（如 `{ flushMs: 0 }`），未显式指定 `streamFlushMs` 时跟随 `flushMs`。
    if (deps.timings?.flushMs !== undefined && deps.timings.streamFlushMs === undefined) {
      baseTimings.streamFlushMs = deps.timings.flushMs
    }
    this.timings = baseTimings
    this.now = deps.now ?? Date.now
  }

  async load(): Promise<void> {
    const file = await this.deps.file.load()
    let hasListed = false
    const repairedCodexRootIds: string[] = []
    for (const record of file.sessions) {
      if (
        harnessOf(record.agentId) === 'codex' &&
        record.origin !== 'subagent' &&
        record.customTitle === undefined &&
        record.titleSource !== 'given' &&
        isReservedCodexTitle(record.title)
      ) {
        record.title = null
        delete record.titleSource
        repairedCodexRootIds.push(record.id)
      }
      this.records.set(record.id, record)
      if (record.scratch === true) {
        this.deps.scratch.remember?.(record.projectPath)
      }
      this.indexRecordLinks(record)
      this.atLaunch.add(record.id)
      if (this.parts.summaries.isListedOrigin(record.origin)) hasListed = true
    }
    if (repairedCodexRootIds.length > 0) this.saveIndex(repairedCodexRootIds)
    if (hasListed) {
      if (this.parts.summaries.listRev === 0) this.parts.summaries.listRev = 1
      for (const record of file.sessions) {
        if (this.parts.summaries.isListedOrigin(record.origin))
          this.parts.summaries.summaryRevs.set(record.id, this.parts.summaries.listRev)
      }
    }
    this.emptySessionsRemovedAt = file.emptySessionsRemovedAt ?? null
    await this.parts.promptPrefixes.migrateAndSweepPromptPrefixes()
    this.parts.recovery.previousRunning = this.deps.runningSessions
      ? await this.deps.runningSessions.load()
      : null
    this.parts.prepared.returned = (await this.deps.returned.load()).messages
    await this.deps.projectMcp?.load()
    await this.deps.projectHooks?.load()
    // A limit that reset while Kettu was closed still carries its sessions on, once.
    if (this.deps.settings().continueAfterLimit) {
      for (const record of this.records.values()) {
        const at = record.lastTurn?.reason === 'limit' ? record.lastTurn.continuesAt : undefined
        if (typeof at !== 'number') continue
        if (record.origin === 'bot_work' && this.deps.botWorkSuperseded?.(record.id)) {
          this.parts.limits.dropContinue(record.id)
          continue
        }
        this.parts.limits.scheduleContinue(
          record.id,
          Math.max(at + CONTINUE_AFTER_RESET_MS, this.now() + CONTINUE_AFTER_START_MS),
        )
      }
    }
  }

  findByAcp(agentId: AgentId, acpSessionId: string): SessionRecord | undefined {
    for (const live of this.live.values()) {
      if (live.record.agentId === agentId && live.record.acpSessionId === acpSessionId)
        return live.record
    }
    for (const record of this.records.values()) {
      if (record.agentId === agentId && record.acpSessionId === acpSessionId) return record
    }
    return undefined
  }

  /** Whether a session lists the agent's own session as an earlier agent's, which it may take back. */
  takenEarlier(agentId: AgentId, acpSessionId: string): boolean {
    const holds = (record: SessionRecord): boolean =>
      record.earlier?.some(
        (item) => item.agentId === agentId && item.acpSessionId === acpSessionId,
      ) === true
    for (const live of this.live.values()) if (holds(live.record)) return true
    for (const record of this.records.values()) if (holds(record)) return true
    return false
  }

  recordOf(sessionId: string): SessionRecord {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record) throw notFound(t('session.notFound'))
    return record
  }

  has(sessionId: string): boolean {
    return this.live.has(sessionId) || this.records.has(sessionId)
  }

  /** The titles of a project's sessions, which a fork's title is chosen to differ from. */
  titlesIn(projectPath: string): Set<string> {
    const titles = new Set<string>()
    for (const id of new Set([...this.records.keys(), ...this.live.keys()])) {
      const record = this.live.get(id)?.record ?? this.records.get(id)
      if (record?.projectPath !== projectPath || record.origin === 'subagent') continue
      const title = this.title(id)
      if (title) titles.add(title)
    }
    return titles
  }

  /** The session's title, null for one without a title yet, undefined for one not in the index. */
  title(sessionId: string): string | null | undefined {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.records.get(sessionId)
    if (!record) return undefined
    return record.customTitle ?? sanitizedTitle(live ? live.thread.session.title : record.title)
  }

  /**
   * The session in memory attached through `connection` whose agent session is `id`, or the one
   * the agent's subagent `id` runs under.
   */
  sessionOf(connection: object, id: string): string | null {
    for (const live of this.live.values()) {
      if (live.connection !== connection || !live.connection) continue
      if (live.record.acpSessionId === live.connection.rootOf(id)) return live.id
    }
    return null
  }

  /** Whether the agent's session `id` is a subagent of a session attached through `connection`. */
  isSubagentCall(connection: object, id: string): boolean {
    for (const live of this.live.values()) {
      if (live.connection !== connection || !live.connection) continue
      const root = live.connection.rootOf(id)
      if (live.record.acpSessionId === root) return root !== id
    }
    return false
  }

  /** The session's running turn, for telling it from a later one; null between turns. */
  runningTurn(sessionId: string): object | null {
    const turn = this.live.get(sessionId)?.turn
    return turn && !turn.ended ? turn : null
  }

  /**
   * The session whose page a browser call drives: its own, or for a subagent the top-level
   * session it runs under, which has the page. Null for a session Kettu does not hold.
   */
  browserSession(sessionId: string): string | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record) return null
    return sessionWithPage(record, (id) => this.live.get(id)?.record ?? this.records.get(id)).id
  }

  /** Who sent the session's latest turn, which its browser calls go to; null for none in memory. */
  browserSender(sessionId: string): TurnSender | null {
    return this.live.get(sessionId)?.sender ?? null
  }

  /** The project of the session whose page a browser call drives, or null when it has none. */
  sessionProject(sessionId: string): string | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    return record?.projectPath ?? null
  }

  /** 返回会话归属的主项目路径（优先 `projectOwner`，否则回退 `projectPath`）。 */
  sessionProjectOwner(sessionId: string): string | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    return record?.projectOwner ?? record?.projectPath ?? null
  }

  /** Keeps the cold waiting-decisions index synced for a record. */
  syncRecordWaitingDecision(record: SessionRecord): void {
    if (
      this.records.has(record.id) &&
      record.archivedAt === undefined &&
      (record.waitingDecisions?.length ?? 0) > 0
    ) {
      this.waitingDecisionRecords.add(record.id)
    } else {
      this.waitingDecisionRecords.delete(record.id)
    }
  }

  /** Incrementally updates `runningSessionIds` / `waitingSessionIds` for a single session. */
  syncSessionBusy(sessionId: string, now?: number): void {
    const live = this.live.get(sessionId)
    if (live) {
      const { status, waitingBackground } = live.thread.session
      const isRunning =
        status === 'awaiting_permission' || (status === 'running' && !waitingBackground)
      if (isRunning) this.runningSessionIds.add(sessionId)
      else this.runningSessionIds.delete(sessionId)
      let hasBotTargetOrigin = false
      if (live.origins.size > 0) {
        for (const requestId of live.origins.keys()) {
          if (requestId.startsWith('bot-target:')) {
            hasBotTargetOrigin = true
            break
          }
        }
      }
      if (hasBotTargetOrigin) this.botTargetWaitIds.add(sessionId)
      else this.botTargetWaitIds.delete(sessionId)
      const ts = hasBotTargetOrigin ? (now ?? this.now()) : 0
      const liveWaiting =
        live.record.origin === 'bot_work'
          ? this.parts.botAccess.directWaitingCountOf(live, ts)
          : this.parts.botAccess.waitingCountOf(live, ts)
      if (liveWaiting > 0) this.waitingSessionIds.add(sessionId)
      else this.waitingSessionIds.delete(sessionId)
      return
    }
    this.runningSessionIds.delete(sessionId)
    this.botTargetWaitIds.delete(sessionId)
    const record = this.records.get(sessionId)
    if (record && record.archivedAt === undefined && (record.waitingDecisions?.length ?? 0) > 0) {
      this.waitingSessionIds.add(sessionId)
    } else {
      this.waitingSessionIds.delete(sessionId)
    }
  }

  /** 同步维护某条会话记录在 parentId/startedBy 反向索引中的边。 */
  indexRecordLinks(record: SessionRecord): void {
    this.syncRecordWaitingDecision(record)
    this.syncSessionBusy(record.id)
    const nextParent = record.parentId ?? null
    const nextStarter = record.startedBy ?? null
    const prev = this.indexedLinks.get(record.id)
    if (prev && prev.parentId === nextParent && prev.startedBy === nextStarter) return
    if (prev) {
      if (prev.parentId !== null) {
        const set = this.childrenByParent.get(prev.parentId)
        if (set) {
          set.delete(record.id)
          if (set.size === 0) this.childrenByParent.delete(prev.parentId)
        }
      }
      if (prev.startedBy !== null) {
        const set = this.childrenByStarter.get(prev.startedBy)
        if (set) {
          set.delete(record.id)
          if (set.size === 0) this.childrenByStarter.delete(prev.startedBy)
        }
      }
    }
    if (nextParent === null && nextStarter === null) {
      this.indexedLinks.delete(record.id)
      return
    }
    this.indexedLinks.set(record.id, { parentId: nextParent, startedBy: nextStarter })
    if (nextParent !== null) {
      let set = this.childrenByParent.get(nextParent)
      if (!set) {
        set = new Set()
        this.childrenByParent.set(nextParent, set)
      }
      set.add(record.id)
    }
    if (nextStarter !== null) {
      let set = this.childrenByStarter.get(nextStarter)
      if (!set) {
        set = new Set()
        this.childrenByStarter.set(nextStarter, set)
      }
      set.add(record.id)
    }
  }

  /** 会话从 live 或 records 移除时清理反向索引；若另一侧仍持有该会话则以残留记录为准重索引。 */
  unindexRecordLinks(sessionId: string): void {
    const remaining = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (remaining) {
      this.indexRecordLinks(remaining)
      return
    }
    this.waitingDecisionRecords.delete(sessionId)
    this.runningSessionIds.delete(sessionId)
    this.waitingSessionIds.delete(sessionId)
    this.botTargetWaitIds.delete(sessionId)
    const prev = this.indexedLinks.get(sessionId)
    if (!prev) return
    this.indexedLinks.delete(sessionId)
    if (prev.parentId !== null) {
      const set = this.childrenByParent.get(prev.parentId)
      if (set) {
        set.delete(sessionId)
        if (set.size === 0) this.childrenByParent.delete(prev.parentId)
      }
    }
    if (prev.startedBy !== null) {
      const set = this.childrenByStarter.get(prev.startedBy)
      if (set) {
        set.delete(sessionId)
        if (set.size === 0) this.childrenByStarter.delete(prev.startedBy)
      }
    }
  }

  /** 读取带脏标记缓存的计划进度，避免流式/高频 summary 每次倒扫全量 thread.order。 */
  planProgressOf(live: Live): PlanProgress | null {
    if (live.planProgressDirty) {
      live.cachedPlanProgress = planProgress(live.thread)
      live.planProgressDirty = false
    }
    return live.cachedPlanProgress
  }

  children(parentId: string): SessionRecord[] {
    const childIds = this.childrenByParent.get(parentId)
    if (!childIds || childIds.size === 0) return []
    const out: SessionRecord[] = []
    for (const id of childIds) {
      const record = this.live.get(id)?.record ?? this.records.get(id)
      if (record && record.parentId === parentId) out.push(record)
    }
    return out
  }

  /** Every sub-session below `sessionId`, deepest first. */
  descendants(sessionId: string, origin?: SessionRecord['origin']): SessionRecord[] {
    const out: SessionRecord[] = []
    const visit = (id: string): void => {
      for (const child of this.children(id)) {
        if (origin && child.origin !== origin) continue
        visit(child.id)
        out.push(child)
      }
    }
    visit(sessionId)
    return out
  }

  *allRecords(): IterableIterator<SessionRecord> {
    yield* this.records.values()
    for (const live of this.live.values()) yield live.record
  }

  /** The folder a session works in, for the tools that read its files; null when unknown. */
  sessionFolder(sessionId: string): string | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    return record ? workDir(record) : null
  }

  /** Sends the summary to every port if it changed, after the session's pending patches. */
  touch(sessionId: string): void {
    if (!this.has(sessionId)) return
    if (this.records.has(sessionId)) this.dirtySerializedIds.add(sessionId)
    const summary = this.parts.summaries.summary(sessionId)
    const live = this.live.get(sessionId)
    if (live) live.stillShown = summary.stillRunning ?? null
    const prev = this.parts.summaries.lastSummaries.get(sessionId)
    if (!prev || !sameSummaryValue(prev, summary)) {
      if (live) this.flushPatches(live)
      this.parts.summaries.lastSummaries.set(sessionId, snapshotSummaryForDiff(summary))
      this.parts.activity.updateBusy(sessionId)
      if (live?.prepared) {
        this.deps.events.summary(summary, [live.prepared.portId])
      } else {
        const rev = this.parts.summaries.recordSummaryRevision(summary)
        this.deps.events.summary(summary, undefined, rev)
      }
    }
    this.parts.activity.propagateBusy(sessionId)
    // 子代理权限数等变动时，若其祖先会话承载活跃 Swarm，联动刷新根会话的聚合摘要。
    if (summary.origin === 'subagent') {
      const rootLive = live ? this.rootOf(live) : this.parts.activity.swarmRootLiveOf(sessionId)
      if (rootLive && rootLive.id !== sessionId && rootLive.thread.session.swarm) {
        this.touch(rootLive.id)
      }
    }
  }

  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean {
    let plan = false
    let activity = false
    let becameNonEmpty = false
    for (const rawPatch of patches) {
      let patch = rawPatch
      if (
        patch.op === 'session.update' &&
        'lastRequest' in patch.changes &&
        !('turnCache' in patch.changes)
      ) {
        const nextReq = patch.changes.lastRequest
        if (nextReq === null || nextReq === undefined) {
          patch = { ...patch, changes: { ...patch.changes, turnCache: null } }
        } else {
          const nextTurnCache = addTurnCacheSample(
            live.thread.session.turnCache,
            nextReq,
            live.thread.session.turnStartedAt,
          )
          if (nextTurnCache) {
            patch = { ...patch, changes: { ...patch.changes, turnCache: nextTurnCache } }
          }
        }
      }
      if (patch.op === 'thread.reset') {
        const keeper = new ReplayKeeper(live.thread)
        live.keeper = keeper.empty ? null : keeper
        live.pendingWorkflowResults = []
        live.replayWorkflowResults = this.parts.plans.snapshotWorkflowToolResults(live.thread)
        live.replayPlanItems = latestPlanWithLinks(live.thread)
      }
      if (!live.replaying && live.pendingWorkflowResults.length > 0) {
        patch = this.parts.plans.enrichWorkflowToolPatch(live, patch)
      } else if (live.replaying && live.replayWorkflowResults !== null) {
        patch = this.parts.plans.restoreReplayedWorkflowToolPatch(live, patch)
      }
      const { keeper } = live
      if (keeper && patch.op === 'entry.add') {
        for (const entry of keeper.before(patch.entry)) {
          const kept = this.parts.plans.applyWithPlanLinks(live, {
            op: 'entry.add',
            entry: this.parts.botAccess.normalizeReplayedEntry(live, entry),
          })
          plan ||= kept.changedPlan
        }
      }
      const hadMessages = live.record.hasMessages === true
      const applied = this.parts.plans.applyWithPlanLinks(live, patch)
      if (!applied.applied) continue
      if (
        !live.replaying &&
        live.turn &&
        !live.turn.ended &&
        patch.op === 'entry.add' &&
        INTERACTIVE_MCP_ACTIVITY_ENTRY_KINDS.has(patch.entry.kind)
      ) {
        this.parts.waits.noteTurnStreamActivity(live.turn)
      }
      if (!hadMessages && live.record.hasMessages === true) becameNonEmpty = true
      plan ||= applied.changedPlan
      activity = live.activity.follow(live.thread, patch, this.now()) || activity
      if (keeper && patch.op === 'entry.add') {
        for (const entry of keeper.after(patch.entry)) {
          const kept = this.parts.plans.applyWithPlanLinks(live, {
            op: 'entry.add',
            entry: this.parts.botAccess.normalizeReplayedEntry(live, entry),
          })
          plan ||= kept.changedPlan
        }
      }
    }
    if (
      live.record.startedBy !== undefined &&
      patches.some((patch) => patch.op === 'session.update' && patch.changes.usage)
    ) {
      this.parts.plans.checkTokenLimit(live)
    }
    if (becameNonEmpty && live.saved) this.persist(live)
    this.scheduleFlush(live)
    this.parts.checkpoints.scheduleCheckpoint(live)
    // A replay ends with a summary of its own, which carries the plan it brought back.
    const shouldTouch = (plan || activity || becameNonEmpty) && !live.replaying
    if (shouldTouch && !options?.deferTouch) this.touch(live.id)
    return shouldTouch
  }

  /** A replay ended: the kept entries it never came back to go at its end. */
  restoreKept(live: Live): void {
    const { keeper } = live
    live.replayWorkflowResults = null
    live.replayPlanItems = null
    if (!keeper) return
    live.keeper = null
    this.emit(
      live,
      keeper.rest().map((entry) => ({
        op: 'entry.add',
        entry: this.parts.botAccess.normalizeReplayedEntry(live, entry),
      })),
    )
  }

  /** Notes what a patch changed for the next checkpoint. */
  track(live: Live, patch: Patch): void {
    switch (patch.op) {
      case 'entry.add':
        if (!live.positions.has(patch.entry.id)) live.positions.set(patch.entry.id, live.nextPos++)
        live.dirty.add(patch.entry.id)
        live.emptyReplay = false
        break
      case 'entry.appendText':
      case 'entry.appendOutput':
      case 'entry.update':
        live.dirty.add(patch.id)
        break
      case 'session.update':
        if (changesStored(patch.changes)) live.sessionDirty = true
        if ('lastRequest' in patch.changes) {
          const next = patch.changes.lastRequest
          if (next === null || next === undefined) live.lastCompletedRequest = null
          else if (next.output !== null) live.lastCompletedRequest = next
        }
        break
      case 'thread.reset':
        live.positions.clear()
        live.nextPos = 0
        live.dirty.clear()
        live.rewrite = true
        live.windowFrom = 0
        live.lateLoads.clear()
        break
      case 'thread.truncate': {
        // The cut entries keep their positions in `setAside`; the next ones are numbered after them.
        // Those the window left in the store before the cut keep theirs.
        const at = live.positions.get(patch.id) ?? 0
        for (const [id, pos] of [...live.positions]) {
          if (pos < at || id in live.thread.byId) continue
          live.positions.delete(id)
          live.dirty.delete(id)
        }
        break
      }
    }
  }

  update(live: Live, changes: Partial<SessionView>): void {
    if (changes.error) live.errorSeen = this.parts.viewers.inFront(live.id)
    // 轮次执行期间若出现报错或进入等待审批，立即取消本轮结束保持已读的预约。
    if (changes.error || changes.status === 'awaiting_permission') {
      if (live.turn) live.turn.markReadOnEnd = false
    }
    if (
      changes.status === 'awaiting_permission' &&
      !live.replaying &&
      live.turn &&
      !live.turn.ended
    ) {
      this.parts.waits.noteTurnStreamActivity(live.turn)
    }
    let next = changes
    if (
      changes.status === 'awaiting_permission' &&
      live.thread.session.waitingBackground &&
      !('waitingBackground' in changes)
    ) {
      const now = this.now()
      if (live.turn && !live.turn.ended) {
        live.turn.segmentStartedAt = now
        live.turn.settledByWait = false
        live.turn.notifiedByWait = false
        live.turn.waitingTurnEndId = null
        live.turn.hadOutput = false
      }
      next = {
        ...changes,
        waitingBackground: false,
        ...(!('turnStartedAt' in changes) && live.turn && !live.turn.ended
          ? {
              turnStartedAt: now,
              turnStartUsed: knownUsed(live.thread.session.usage),
            }
          : {}),
      }
    }
    if (!('suggestionSkippedReason' in next) && live.thread.session.suggestionSkippedReason) {
      const clearForSuggestion = 'suggestion' in next
      const clearForUsage =
        live.thread.session.suggestionSkippedReason === 'context_limit' &&
        'usage' in next &&
        (!next.usage ||
          next.usage.pending === true ||
          next.usage.used < FORK_SUGGESTION_CONTEXT_LIMIT)
      const clearForPlanMode =
        'config' in next && Array.isArray(next.config) && planModeOn(next.config)
      if (clearForSuggestion || clearForUsage || clearForPlanMode) {
        next = { ...next, suggestionSkippedReason: null }
      }
    }
    let effortChanged = false
    if (
      'config' in next &&
      Array.isArray(next.config) &&
      !isTakeoverCarry(live.record.carry) &&
      next.config.length > 0 &&
      !isSyntheticOnlyConfig(next.config)
    ) {
      const nextEffort = effectiveEffortOf(next.config)
      const prevEffort = live.record.effort ?? null
      if (nextEffort !== prevEffort) {
        if (nextEffort !== null) live.record.effort = nextEffort
        else delete live.record.effort
        effortChanged = true
      }
    }
    this.emit(live, [{ op: 'session.update', changes: next }])
    if ('status' in next || 'background' in next || 'waitingBackground' in next) {
      this.parts.release.refreshRelease(live)
      this.parts.recovery.handleUpdateAutoResumeStatusChange(live)
    }
    // New session shows a prepared session through its summary, not its patches.
    if (live.prepared && ('config' in next || 'status' in next || 'commands' in next))
      this.touch(live.id)
    else if (effortChanged && live.saved && !live.replaying) {
      this.persist(live)
      this.touch(live.id)
    }
  }

  private scheduleFlush(live: Live): void {
    if (live.queue.length === 0) return
    if (live.timer && live.timerMode === 'normal') return
    const seen = live.timer ? live.streamOnlyUpTo : 0
    const { mode, intervalMs } = patchFlushPolicy(live.queue, this.timings, seen)
    live.streamOnlyUpTo = live.queue.length
    if (live.timer) {
      // 若当前挂起的是 32ms 流式定时器，而队列新混入了结构/状态/权限补丁，则立刻升档按 flushMs 重排。
      if (live.timerMode === mode) return
      clearTimeout(live.timer)
      live.timer = null
      live.timerMode = null
    }
    const wait = Math.max(0, live.lastFlushAt + intervalMs - this.now())
    live.timerMode = mode
    live.timer = setTimeout(() => {
      live.timer = null
      live.timerMode = null
      this.flushPatches(live)
    }, wait)
  }

  /** Every flush is one batch with the next `seq`, whether or not a port watches. */
  flushPatches(live: Live): void {
    if (live.timer) {
      clearTimeout(live.timer)
      live.timer = null
      live.timerMode = null
    }
    if (live.queue.length === 0) return
    const patches = coalescePatches(live.queue)
    live.queue = []
    live.seq++
    live.lastFlushAt = this.now()
    const ports = this.parts.viewers.watchers.get(live.id)
    if (ports && ports.size > 0) {
      const batch: PatchBatch = { sessionId: live.id, seq: live.seq, patches }
      let cachedLegacy: PatchBatch | null = null
      const legacy = patches.some((patch) => patch.op === 'entry.appendOutput')
        ? () => (cachedLegacy ??= this.downgradeOutputPatches(live, batch))
        : undefined
      this.deps.events.patches(batch, [...ports], legacy)
    }
  }

  /** 将批次内的 `entry.appendOutput` 透明降级为当前完整内容的 `entry.update`，兼容未协商新能力的旧设备。 */
  private downgradeOutputPatches(live: Live, batch: PatchBatch): PatchBatch {
    const downgraded: Patch[] = []
    for (const patch of batch.patches) {
      if (patch.op !== 'entry.appendOutput') {
        downgraded.push(patch)
        continue
      }
      const entry = live.thread.byId[patch.id]
      if (entry?.kind !== 'tool') continue
      downgraded.push({
        op: 'entry.update',
        id: patch.id,
        changes: { content: stripToolOutputMeta(entry.content) },
      })
    }
    return { ...batch, patches: coalescePatches(downgraded) }
  }

  nextId(live: Live, prefix = 'e'): string {
    return `${prefix}:${++live.counter}`
  }

  hasChanges(live: Live): boolean {
    return (
      live.rewrite ||
      live.sessionDirty ||
      live.dirty.size > 0 ||
      live.blobs.size > 0 ||
      live.cutAt !== null ||
      live.setAsideDirty
    )
  }

  /** 局部增量序列化 `sessions.json`，仅对脏记录执行 `JSON.stringify`，输出与全量序列化逐字节等价。 */
  serializeSessionsFile(data: SessionsFile): string {
    if (this.dirtyAllSerialized) {
      this.serializedRecords.clear()
      this.dirtySerializedIds.clear()
      this.dirtyAllSerialized = false
    }
    const parts: string[] = new Array(data.sessions.length)
    for (let i = 0; i < data.sessions.length; i++) {
      const record = data.sessions[i]!
      let json = this.dirtySerializedIds.has(record.id)
        ? undefined
        : this.serializedRecords.get(record.id)
      if (json === undefined) {
        json = JSON.stringify(record)
        this.serializedRecords.set(record.id, json)
        this.dirtySerializedIds.delete(record.id)
      }
      parts[i] = json
    }
    if (this.serializedRecords.size > data.sessions.length) {
      const active = new Set<string>()
      for (const record of data.sessions) active.add(record.id)
      for (const id of this.serializedRecords.keys()) {
        if (!active.has(id)) this.serializedRecords.delete(id)
      }
    }
    const tail =
      data.emptySessionsRemovedAt === undefined
        ? ''
        : `,"emptySessionsRemovedAt":${JSON.stringify(data.emptySessionsRemovedAt)}`
    return `{"version":${data.version},"sessions":[${parts.join(',')}]${tail}}`
  }

  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void {
    if (dirtyIds === undefined) {
      this.dirtyAllSerialized = true
    } else if (typeof dirtyIds === 'string') {
      this.dirtySerializedIds.add(dirtyIds)
    } else {
      for (const id of dirtyIds) this.dirtySerializedIds.add(id)
    }
    // JsonFile serializes when it writes, so the latest records go out without copies here.
    this.deps.file.save(
      {
        version: 1,
        sessions: [...this.records.values()],
        ...(this.emptySessionsRemovedAt === null
          ? {}
          : { emptySessionsRemovedAt: this.emptySessionsRemovedAt }),
      },
      options,
    )
  }

  persist(live: Live): void {
    if (!live.saved || live.removing || !this.records.has(live.id)) return
    const session = live.thread.session
    live.record.title = session.title
    live.record.updatedAt = session.updatedAt
    if (session.queue.length > 0) live.record.queue = session.queue
    else delete live.record.queue
    if (live.pendingInterSession.length > 0) {
      live.record.pendingInterSession = live.pendingInterSession
    } else {
      delete live.record.pendingInterSession
    }
    // Until the stored thread is read, the view has neither, and the record keeps what it had.
    if (session.usage?.cache) live.record.cache = session.usage.cache
    else if (session.usage?.pending) delete live.record.cache
    if (live.record.provider) {
      live.record.model = live.record.provider.model
    } else {
      const model = modelOf(session.config)
      if (model !== null) live.record.model = model
    }
    if (
      !isTakeoverCarry(live.record.carry) &&
      session.config.length > 0 &&
      !isSyntheticOnlyConfig(session.config)
    ) {
      live.record.config = agentValues(session.config)
      const effort = effectiveEffortOf(session.config)
      if (effort !== null) live.record.effort = effort
      else delete live.record.effort
    }
    this.records.set(live.id, live.record)
    this.indexRecordLinks(live.record)
    this.saveIndex(live.id)
  }

  save(live: Live): void {
    const added = !this.records.has(live.id)
    live.saved = true
    this.records.set(live.id, live.record)
    this.indexRecordLinks(live.record)
    this.persist(live)
    if (added) {
      this.writeIndexNow()
      this.tellPlugins(live, 'session.started')
    }
    this.parts.recovery.syncRunningSnapshot()
    this.parts.checkpoints.scheduleCheckpoint(live)
  }

  /**
   * Tells the plugins of an event in a session the user works in, which no routine, workflow step
   * or subagent is. `content` reaches only a plugin that may read the conversation.
   */
  tellPlugins(
    live: Live,
    event: PluginHookEvent,
    payload?: Record<string, unknown>,
    content?: Record<string, unknown>,
  ): void {
    const plugins = this.deps.plugins
    if (!plugins?.wants(event) || live.replaying || live.record.origin !== 'user') return
    plugins.emit(event, this.parts.summaries.summary(live.id), payload, content)
  }

  /** For a session new to the index, which a host that dies within the debounce would lose. */
  writeIndexNow(): void {
    void this.deps.file.flushWritten()
  }

  /** The session a subagent's work belongs to, which is released with its subagents. */
  rootOf(live: Live): Live | null {
    let current = live
    while (current.record.origin === 'subagent' && current.record.parentId) {
      const parent = this.live.get(current.record.parentId)
      if (!parent) return null
      current = parent
    }
    return current
  }

  titleOf(live: Live): string {
    const bot = live.record.bot
    // A Bot's chat reads as its chat, "Dev · Main chat"; work sessions keep their own titles.
    const chat = bot?.role === 'main' ? (this.deps.botChatName?.(bot.botId, live.id) ?? null) : null
    return botSessionTitle(
      bot,
      chat?.main
        ? t('bot.mainChat')
        : (chat?.title ??
            live.record.customTitle ??
            live.thread.session.title ??
            this.deps.agents.name(live.record.agentId)),
    )
  }

  /** Archived itself, or below a parent that is: a sub-session leaves with its tree. */
  isArchived(record: SessionRecord): boolean {
    let current: SessionRecord | undefined = record
    const seen = new Set<string>()
    while (current && !seen.has(current.id)) {
      if (current.archivedAt !== undefined) return true
      seen.add(current.id)
      current =
        current.parentId === null
          ? undefined
          : (this.live.get(current.parentId)?.record ?? this.records.get(current.parentId))
    }
    return false
  }

  topLevel(sessionId: string): SessionRecord {
    const record = this.recordOf(sessionId)
    if (record.parentId !== null) throw new HostError('restricted', t('session.topLevelOnly'))
    return record
  }

  saveRecord(sessionId: string): void {
    if (this.records.has(sessionId)) this.saveIndex(sessionId)
    this.touch(sessionId)
  }
}
