// The sub-sessions of an agent's own subagents, from the subagents RFD: made and updated as the
// agent reports them, settled when their parent stops or its process ends, and unloaded from memory
// once they are done and no window watches them.

import {
  harnessOf,
  type AgentId,
  type SessionSnapshot,
  type SessionStatus,
  type SessionView,
  type StopReason,
  type TokenTotals,
  type SessionUsage,
  type TurnUsage,
} from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { isInside } from '../../../common/node/paths'
import type { AgentRuntime } from '../agents'
import { agentEntryBefore } from '../artifacts/entries'
import type { AgentConnection, SessionOptions } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import {
  addTokenTotals,
  isStopReason,
  type MapperEffect,
  type SubagentState,
} from '../session-updates'
import type { SessionRecord } from '../storage'
import { settled, type ImageMode, type PositionedEntry, type ThreadPage } from '../threads/model'
import type { AntigravitySubagentUsageTarget } from '../usage/antigravity-subagents'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { cloneWorktreeRecord, workDir } from './worktree-records'
import { idNumber } from './fork-values'
import { isEmptyStoredThread, hasUnendedThreadEntries } from './stored-entries'
import { isIgnoredCodexTitle } from './title-values'
import { mergePiSubagentUsage } from './summary-diff'
import { usageModelOf } from './usage-values'
import { isSubscriptionAccount } from '@shared/turn-usage'
import { recordRows, buildTurnUsage } from '../usage/record'

export class SessionSubagents {
  /** 正在按需从磁盘恢复到活跃内存的单个历史子代理，按会话 ID 去重。 */
  private readonly preparingSubagents = new Map<string, Promise<void>>()
  /** 子代理异步从 SQLite 恢复期间到达的父会话 subagent 变更，水合完成后按到达顺序重放。 */
  private readonly pendingSubagentEffects = new Map<
    string,
    Array<{ parent: Live; effect: Extract<MapperEffect, { kind: 'subagent' }> }>
  >()
  /** 正在通过独立临时 agy 进程单条回放的未缓存历史子代理，按会话 ID 去重。 */
  private readonly loadingSubagents = new Map<string, Promise<SessionSnapshot | null>>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'botWorkReportsTo'
      | 'diagnostics'
      | 'events'
      | 'onBotWorkActivity'
      | 'platform'
      | 'threads'
      | 'usage'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'attach'
      | 'cancel'
      | 'checkpoints'
      | 'compact'
      | 'connection'
      | 'failures'
      | 'outsideTurns'
      | 'permissions'
      | 'queue'
      | 'recovery'
      | 'release'
      | 'replays'
      | 'rewind'
      | 'summaries'
      | 'threadPages'
      | 'turns'
      | 'viewers'
      | 'worktrees'
    >,
  ) {}

  applySubagent(parent: Live, effect: Extract<MapperEffect, { kind: 'subagent' }>): void {
    const { agentId } = parent.record
    if (effect.sessionId === parent.record.acpSessionId) return
    const now = this.core.now()
    // One a history names is as old as its parent, as far as anything tells.
    const madeAt = parent.replaying ? parent.thread.session.updatedAt : now
    let record = this.core.findByAcp(agentId, effect.sessionId)
    if (record && (record.id === parent.id || record.origin !== 'subagent')) return
    const subagentTitle = isIgnoredCodexTitle(agentId, effect.title) ? undefined : effect.title
    if (!record) {
      record = {
        id: randomUUID(),
        agentId,
        acpSessionId: effect.sessionId,
        projectPath: parent.record.projectPath,
        ...(parent.record.worktree
          ? { worktree: cloneWorktreeRecord(parent.record.worktree) }
          : {}),
        title: subagentTitle ?? null,
        createdAt: madeAt,
        updatedAt: madeAt,
        lastViewedAt: null,
        parentId: parent.id,
        origin: 'subagent',
        description: effect.description ?? null,
        branch: null,
        ...(parent.record.configDir ? { configDir: parent.record.configDir } : {}),
        ...(this.parts.permissions.effectiveStepAllowedPaths(parent)?.length
          ? { stepAllowedPaths: [...this.parts.permissions.effectiveStepAllowedPaths(parent)!] }
          : {}),
      }
    }
    // 正在异步水合历史子代理时，所有新到达的变更按序入队，避免乱序或覆盖磁盘历史。
    if (this.preparingSubagents.has(record.id)) {
      let queued = this.pendingSubagentEffects.get(record.id)
      if (!queued) {
        queued = []
        this.pendingSubagentEffects.set(record.id, queued)
      }
      queued.push({ parent, effect })
      return
    }
    let child = this.core.live.get(record.id)
    // 已落盘但从活跃内存卸载的历史子代理被非回放事件重新唤醒时，先从 SQLite 恢复再重放变更。
    if (
      !child &&
      !parent.replaying &&
      this.deps.threads &&
      this.core.records.has(record.id) &&
      record.origin === 'subagent'
    ) {
      let queued = this.pendingSubagentEffects.get(record.id)
      if (!queued) {
        queued = []
        this.pendingSubagentEffects.set(record.id, queued)
      }
      queued.push({ parent, effect })
      void this.prepareSubagentLive(parent, record.acpSessionId)
      return
    }
    if (!child) {
      child = this.parts.attach.makeLive(record, false, 'ready')
      child.replaying = parent.replaying
      child.unread = false
      this.core.update(child, {
        subagent: {
          description: record.description,
          canCancel: false,
          stateKnown: true,
          stopReason: null,
        },
      })
    }
    if (parent.saved && !child.saved) this.core.save(child)
    if (parent.connection) this.parts.attach.attach(child, parent.connection)
    child.mentioned = true
    this.parts.summaries.clearMissing(child.id)

    const entryId = `s:${child.id}`
    if (!parent.thread.byId[entryId]) {
      this.core.emit(parent, [
        { op: 'entry.add', entry: { kind: 'subagent', id: entryId, sessionId: child.id } },
      ])
    }
    if (
      harnessOf(parent.record.agentId) === 'antigravity' &&
      parent.record.origin !== 'subagent' &&
      parent.record.acpSessionId !== ''
    ) {
      this.parts.rewind.markNoForkRewind(parent)
    }

    const info = child.thread.session.subagent ?? {
      description: null,
      canCancel: false,
      stateKnown: true,
      stopReason: null,
    }
    const changes: Partial<SessionView> = {}
    const nextInfo = { ...info }
    const keepChildTitle =
      child.record.customTitle !== undefined ||
      child.record.titleSource === 'given' ||
      child.record.titleSource === 'written'
    if (subagentTitle !== undefined && !keepChildTitle) changes.title = subagentTitle
    if (effect.description !== undefined) {
      nextInfo.description = effect.description
      child.record.description = effect.description
    }
    if (effect.canCancel !== undefined) nextInfo.canCancel = effect.canCancel
    if (effect.swarmMember !== undefined) {
      nextInfo.swarmMember = effect.swarmMember
    }
    // The path is the agent's word: only one inside the folder it works in is kept.
    if (
      effect.worktree &&
      isInside(effect.worktree.path, workDir(parent.record), this.deps.platform)
    ) {
      child.record.agentWorktree = { ...effect.worktree }
    }
    if (effect.state) this.applySubagentState(child, effect.state, changes, nextInfo, now)
    changes.subagent = nextInfo
    this.core.update(child, changes)
    this.parts.replays.record(child)
    if (child.replaying) return
    this.core.touch(child.id)
    this.parts.recovery.syncRunningSnapshot()
  }

  private applySubagentState(
    child: Live,
    state: SubagentState,
    changes: Partial<SessionView>,
    info: NonNullable<SessionView['subagent']>,
    now: number,
  ): void {
    switch (state.kind) {
      case 'running':
      case 'requires_action':
        if (child.unloadTimer) {
          clearTimeout(child.unloadTimer)
          child.unloadTimer = null
        }
        if (!child.childRunning) child.childStartedAt = now
        child.childRunning = true
        info.stateKnown = true
        changes.status =
          this.parts.compact.blockingWaitingCount(child) > 0 ? 'awaiting_permission' : 'running'
        changes.error = null
        if (!child.replaying) changes.updatedAt = now
        break
      case 'idle': {
        const startedAt = child.childStartedAt
        child.childRunning = false
        child.childStartedAt = null
        info.stateKnown = true
        info.stopReason = state.stopReason
        if (!child.replaying) changes.updatedAt = now
        this.helperEnded(child)
        if (state.error) {
          changes.status = 'failed'
          changes.error = state.error
        } else {
          changes.status =
            this.parts.compact.blockingWaitingCount(child) > 0 ? 'awaiting_permission' : 'ready'
          changes.error = null
        }
        // A replay reports work the totals already hold.
        let turnUsage: TurnUsage | null = null
        if (state.tokens && !child.replaying) {
          const usage = child.thread.session.usage
          changes.usage = {
            used: usage?.used ?? 0,
            size: usage?.size ?? 0,
            cost: usage?.cost ?? null,
            tokens: addTokenTotals(usage?.tokens ?? null, state.tokens),
          }
          const model =
            state.model?.trim() ||
            usageModelOf(child.thread.session.config) ||
            child.record.model ||
            null
          if (model) {
            const agentStatus = this.deps.agents.has(child.record.agentId)
              ? this.deps.agents.status(child.record.agentId)
              : null
            const subscription = isSubscriptionAccount(
              child.record.agentId,
              agentStatus?.account ?? null,
              agentStatus?.limits ?? null,
            )
            const previewRows = recordRows({
              sessionId: child.id,
              acpSessionId: child.record.acpSessionId,
              agentId: child.record.agentId,
              project: child.record.projectPath,
              turnEntryId: '_',
              at: now,
              tokens: state.tokens,
              models: [{ model, tokens: state.tokens }],
              model,
            })
            turnUsage = buildTurnUsage(previewRows, { subscription })
          }
        }
        if (!child.replaying) {
          this.parts.turns.closeOpenEntries(child)
          if (
            isStopReason(state.stopReason) &&
            (startedAt !== null || this.hasUnendedWork(child) || turnUsage !== null)
          ) {
            this.core.emit(child, [
              {
                op: 'entry.add',
                entry: {
                  kind: 'turn_end',
                  id: this.core.nextId(child),
                  stopReason: state.stopReason,
                  durationMs: startedAt !== null ? Math.max(0, now - startedAt) : 0,
                  after: agentEntryBefore(child.thread),
                  ...(turnUsage ? { usage: turnUsage } : {}),
                },
              },
            ])
          }
        }
        if (startedAt !== null && !child.replaying) {
          this.deps.events.subagentEnded?.(child.id)
          const parentRoot = this.core.rootOf(child)
          if (
            parentRoot &&
            parentRoot !== child &&
            parentRoot.record.origin === 'bot_work' &&
            parentRoot.turn &&
            !parentRoot.turn.ended
          ) {
            parentRoot.turn.lastActivityAt = this.core.now()
            this.deps.onBotWorkActivity?.(parentRoot.id, 'activity')
          }
        }
        if (!child.replaying) {
          if (harnessOf(child.record.agentId) === 'antigravity') {
            const root = this.core.rootOf(child)
            // 仅统计在当前 agy 进程周期内实际运行过并刚结束的子代理，避免静态历史登记误触发热回收。
            if (startedAt !== null && child.record.acpSessionId) {
              if (root && root !== child) {
                root.agyCompletedSubagentIds.add(child.record.acpSessionId)
                this.parts.release.refreshRelease(root)
              }
            }
            // 子代理进入终态时，异步采集该子代理（及其嵌套后代）的落盘用量并幂等写入 usage.db。
            if (child.record.acpSessionId) {
              this.syncAntigravitySubagentUsage(root ?? child, { child, retryIfEmpty: true })
            }
          } else if (harnessOf(child.record.agentId) === 'pi') {
            if (child.record.acpSessionId) {
              this.syncPiSubagentUsage(child)
            }
          }
          // Flush and either drain queued direct messages for active Swarm workers or schedule unload.
          queueMicrotask(() => {
            if (this.core.live.get(child.id) !== child) return
            if (
              child.thread.session.queue.length > 0 &&
              !child.thread.session.queuePaused &&
              this.isLiveDirectPromptableSwarmWorker(child.id)
            ) {
              this.parts.queue.drainQueue(child)
            }
            this.parts.checkpoints.checkpoint(child, { final: true })
            this.scheduleSubagentUnload(child)
          })
        }
        break
      }
      case 'unknown':
      case 'cleared':
        info.stateKnown = false
        break
    }
  }

  /** 判断指定 agy 子代理是否已在宿主索引中登记（无论当前是否驻留活跃内存）。 */
  hasStoredSubagent(agentId: AgentId, acpSessionId: string): boolean {
    if (!acpSessionId) return false
    const found = this.core.findByAcp(agentId, acpSessionId)
    return found !== undefined && found.origin === 'subagent' && this.core.records.has(found.id)
  }

  /**
   * 当历史已卸载的子代理被父会话重新唤醒前，仅把这单个子代理从本地 threads SQLite
   * 恢复到活跃内存并重新绑定连接，保证既有历史条目与位置指针连续不丢失，并按序重放排队变更。
   */
  async prepareSubagentLive(parent: Live, acpSessionId: string): Promise<void> {
    if (!acpSessionId) return
    const record = this.core.findByAcp(parent.record.agentId, acpSessionId)
    if (!record || record.origin !== 'subagent') return
    const existing = this.core.live.get(record.id)
    if (existing) {
      if (existing.unloadTimer) {
        clearTimeout(existing.unloadTimer)
        existing.unloadTimer = null
      }
      if (parent.connection && existing.connection !== parent.connection) {
        this.parts.attach.attach(existing, parent.connection)
      }
      return
    }
    let pending = this.preparingSubagents.get(record.id)
    if (!pending) {
      pending = (async () => {
        const stored = await this.parts.checkpoints.readThread(record, true)
        if (!this.core.records.has(record.id)) {
          this.pendingSubagentEffects.delete(record.id)
          return
        }
        if (!this.core.live.has(record.id)) {
          const child = this.parts.attach.makeLive(record, true, 'ready')
          child.unread = false
          if (stored) this.parts.connection.fill(child, stored)
          if (parent.connection) this.parts.attach.attach(child, parent.connection)
        }
      })().finally(() => {
        this.preparingSubagents.delete(record.id)
        this.drainPendingSubagentEffects(record.id)
      })
      this.preparingSubagents.set(record.id, pending)
    }
    await pending
  }

  private drainPendingSubagentEffects(sessionId: string): void {
    const queued = this.pendingSubagentEffects.get(sessionId)
    if (!queued || queued.length === 0) return
    this.pendingSubagentEffects.delete(sessionId)
    for (const item of queued) {
      if (this.core.live.get(item.parent.id) !== item.parent) continue
      if (!this.core.records.has(sessionId)) break
      this.applySubagent(item.parent, item.effect)
    }
  }

  /** 判断一个已结束的子代理（全 harness 通用）当前是否满足安全卸载出宿主活跃内存的条件。 */
  private canUnloadSubagent(child: Live): boolean {
    if (!this.deps.threads || this.core.stopped) return false
    if (this.core.live.get(child.id) !== child) return false
    if (child.record.origin !== 'subagent') return false
    if (!child.saved || child.closing || child.replaying || child.partial) return false
    if (child.childRunning || child.permissions.size > 0) return false
    if (child.turn && !child.turn.ended) return false
    const { status, queue, queuePaused } = child.thread.session
    if (status === 'running' || status === 'starting' || status === 'awaiting_permission') {
      return false
    }
    if (queue.length > 0 && !queuePaused && this.isLiveDirectPromptableSwarmWorker(child.id)) {
      return false
    }
    // Claude Code 在父会话 turn 结束时才会通过 resized() 补发子代理的上下文窗口大小，避免提前卸载丢掉窗口信息。
    if (
      harnessOf(child.record.agentId) === 'claude-code' &&
      child.thread.session.usage?.size === 0 &&
      child.record.parentId
    ) {
      const parent = this.core.live.get(child.record.parentId)
      if (parent?.turn) return false
    }
    // Keep Antigravity subagents live while their parent or root turn (or background wait) is
    // still active so transient SQLite glitches cannot unload them mid-turn and drop live streams.
    if (harnessOf(child.record.agentId) === 'antigravity' && child.record.parentId) {
      const parent = this.core.live.get(child.record.parentId)
      const root = this.core.rootOf(child)
      if (
        (parent?.turn && !parent.turn.ended) ||
        parent?.thread.session.waitingBackground === true ||
        (root?.turn && !root.turn.ended) ||
        root?.thread.session.waitingBackground === true
      ) {
        return false
      }
    }
    if (this.parts.viewers.inFront(child.id) || this.parts.viewers.isWatched(child.id)) return false
    return true
  }

  /** 为已结束且无人观看的子代理排期执行落盘卸载，避免常驻宿主内存。 */
  scheduleSubagentUnload(child: Live, delayMs = this.core.timings.unloadSubagentMs): void {
    if (!this.canUnloadSubagent(child)) return
    if (child.unloadTimer) clearTimeout(child.unloadTimer)
    child.unloadTimer = setTimeout(
      () => {
        child.unloadTimer = null
        void this.unloadSubagent(child)
      },
      Math.max(0, delayMs),
    )
    child.unloadTimer.unref?.()
  }

  /** 先确认最新状态与历史已写入 threads SQLite，再将该子代理从活跃内存卸载（保留索引记录与可恢复路由）。 */
  private async unloadSubagent(child: Live): Promise<void> {
    if (!this.canUnloadSubagent(child)) return
    this.core.persist(child)
    this.parts.checkpoints.checkpoint(child, { final: true })
    const saved = await child.lastWrite.catch(() => false)
    if (!saved) return
    if (!this.canUnloadSubagent(child)) return
    // 若等待写盘期间又有新脏数据进来，留给下一轮落盘再卸，避免丢数据。
    if (this.parts.checkpoints.hasChanges(child)) {
      this.scheduleSubagentUnload(child)
      return
    }
    this.parts.attach.dropLive(child, { unload: true })
    this.core.touch(child.id)
  }

  /**
   * 仅针对未缓存的已结束 agy 历史子代理：通过不带父会话标记的独立临时 agy 进程单条回放，
   * 写入本地 threads SQLite 后立刻关闭临时进程并卸载内存对象，绝不把老子代理灌入父进程。
   */
  async loadAgySubagentStandalone(
    record: SessionRecord,
    images: ImageMode,
    digest = false,
    priorPage: ThreadPage | null = null,
  ): Promise<SessionSnapshot | null> {
    let inflight = this.loadingSubagents.get(record.id)
    if (!inflight) {
      inflight = this.runLoadAgySubagentStandalone(record, images, priorPage).finally(() =>
        this.loadingSubagents.delete(record.id),
      )
      this.loadingSubagents.set(record.id, inflight)
    }
    const captured = await inflight
    if (this.core.live.has(record.id))
      return this.parts.threadPages.snapshot(record.id, undefined, images, digest)
    if (this.deps.threads) {
      const page = await this.parts.checkpoints.readPage(record, (store) =>
        store.page(record.id, null, null, images, digest),
      )
      if (page && !isEmptyStoredThread(record, page.entries, page.from, page.older)) {
        return this.parts.threadPages.storedSnapshot(
          record,
          await this.parts.checkpoints.hydratePage(record.id, page),
        )
      }
    }
    return captured
  }

  private async runLoadAgySubagentStandalone(
    record: SessionRecord,
    images: ImageMode,
    priorPage: ThreadPage | null = null,
  ): Promise<SessionSnapshot | null> {
    if (this.core.live.has(record.id)) return null
    let runtime: AgentRuntime
    try {
      runtime = await this.deps.agents.ensureReady(record.agentId)
    } catch {
      return null
    }
    const { connection } = runtime
    if (!connection.loadStandaloneSubagent) return null
    if (this.core.live.has(record.id)) return null
    const temp = this.parts.attach.makeLive(record, this.core.records.has(record.id), 'closed')
    if (priorPage) {
      // Preserve completed subagent metadata (stopReason, stateKnown, description, model, usage)
      // persisted before the subagent was ever opened, and rewrite the lifecycle-only stored rows.
      if (record.origin === 'subagent' && priorPage.session.subagent) {
        temp.thread.session.subagent = { ...priorPage.session.subagent, canCancel: false }
      }
      if (priorPage.session.usage) {
        temp.thread.session.usage = priorPage.session.usage
      }
      temp.rewrite = true
    }
    temp.replaying = true
    temp.unread = false
    this.parts.attach.attach(temp, connection)
    const replay = this.parts.replays.begin(temp)
    let loaded = false
    let attach: SessionOptions | undefined
    try {
      const projectPath = await this.parts.worktrees.cwdOf(temp)
      attach = await this.parts.attach.attachOptions(temp.id, record, runtime)
      attach = { ...attach, signal: replay.signal }
      await connection.loadStandaloneSubagent(record.acpSessionId, projectPath, attach)
      replay.signal.throwIfAborted()
      loaded = true
      temp.replaying = false
      this.parts.turns.closeOpenEntries(temp)
      const priorTurnEnd = priorPage?.entries.findLast((entry) => entry.kind === 'turn_end')
      const lastEntryId = temp.thread.order[temp.thread.order.length - 1]
      const lastEntry = lastEntryId ? temp.thread.byId[lastEntryId] : undefined
      if (priorTurnEnd && lastEntry?.kind !== 'turn_end') {
        this.core.emit(temp, [
          {
            op: 'entry.add',
            entry: {
              ...priorTurnEnd,
              id: priorTurnEnd.id in temp.thread.byId ? this.core.nextId(temp) : priorTurnEnd.id,
              after: agentEntryBefore(temp.thread),
            },
          },
        ])
      } else if (
        !priorTurnEnd &&
        temp.thread.session.subagent?.stopReason === null &&
        this.hasUnendedWork(temp)
      ) {
        this.core.emit(temp, [
          {
            op: 'entry.add',
            entry: {
              kind: 'turn_end',
              id: this.core.nextId(temp),
              stopReason: 'cancelled',
              durationMs: 0,
              after: agentEntryBefore(temp.thread),
            },
          },
        ])
        temp.thread.session.subagent = {
          ...temp.thread.session.subagent,
          canCancel: false,
          stateKnown: true,
          stopReason: 'cancelled',
        }
      }
      this.core.update(temp, { status: 'closed', error: null })
      this.core.persist(temp)
      if (this.deps.threads) {
        this.parts.checkpoints.checkpoint(temp, { final: true })
        await temp.lastWrite.catch(() => false)
      }
      return await this.parts.threadPages.snapshot(temp.id, undefined, images)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not load historical agy subagent ${record.id} standalone: ${(error as Error).message}`,
      )
      return null
    } finally {
      attach?.providerLaunch?.bridgeLease?.release()
      temp.replaying = false
      connection.unregister(record.acpSessionId, temp.target)
      if (loaded && runtime.init.capabilities.closeSession && !connection.isClosed) {
        await connection.closeSession(record.acpSessionId).catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not close standalone agy subagent ${record.id}: ${(error as Error).message}`,
          )
        })
      }
      if (this.core.live.get(record.id) === temp) {
        this.parts.attach.dropLive(temp)
        this.core.touch(record.id)
      }
      replay.end()
    }
  }

  /** 同步判断活跃内存中的子代理是否为允许直连私信的未移除 Swarm Worker。 */
  isLiveDirectPromptableSwarmWorker(sessionId: string): boolean {
    const live = this.core.live.get(sessionId)
    const member = live?.thread.session.subagent?.swarmMember
    return member?.directPromptable === true && member.killed !== true
  }

  /**
   * 校验子代理会话是否允许直接发送私信：
   * 仅当 `subagent.swarmMember.directPromptable === true && !killed` 时放行，
   * 普通子代理与已 `killed` 的 Worker 继续严格保持只读拒绝。
   */
  async assertSubagentCanPrompt(sessionId: string): Promise<void> {
    const record = this.core.recordOf(sessionId)
    if (record.origin !== 'subagent') return
    if (this.core.live.has(sessionId)) {
      if (this.isLiveDirectPromptableSwarmWorker(sessionId)) return
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    const stored = await this.parts.checkpoints.readThread(record, true)
    const member = stored?.session.subagent?.swarmMember
    if (member?.directPromptable === true && member.killed !== true) return
    throw new HostError('restricted', t('session.subagent.noPrompt'))
  }

  /**
   * 将未移除的 Swarm Worker 按需挂入其父会话的同一底层 ACP 进程，供直连私信直接执行 `prompt`。
   */
  async attachSwarmWorker(live: Live): Promise<AgentConnection> {
    if (!this.isLiveDirectPromptableSwarmWorker(live.id)) {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    let parentRecord: SessionRecord | undefined = live.record
    const seen = new Set<string>()
    while (
      parentRecord &&
      parentRecord.origin === 'subagent' &&
      parentRecord.parentId &&
      !seen.has(parentRecord.id)
    ) {
      seen.add(parentRecord.id)
      parentRecord =
        this.core.live.get(parentRecord.parentId)?.record ??
        this.core.records.get(parentRecord.parentId)
    }
    if (!parentRecord || parentRecord.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    const parentLive = await this.parts.release.revive(parentRecord.id)
    const connection = await this.parts.connection.connect(parentLive)
    if (live.connection !== connection) {
      this.parts.attach.attach(live, connection)
    }
    if (live.record.acpSessionId && parentLive.record.acpSessionId) {
      // 用户私信发出前已写入线程，加载到父进程时必须静默（quiet=true），避免历史回放插队到新私信之后。
      await connection.ensureSubagentLoaded?.(
        live.record.acpSessionId,
        parentLive.record.acpSessionId,
        true,
      )
    }
    if (live.thread.session.status === 'closed') {
      this.core.update(live, { status: 'ready' })
    }
    return connection
  }

  /** 沿父链收集所有祖先会话的 `acpSessionId`，供子代理用量采集严格排除父会话自身。 */
  private ancestorAcpSessionIds(record: SessionRecord): string[] {
    const out: string[] = []
    const visited = new Set<string>([record.id])
    let curId = record.parentId
    while (curId && !visited.has(curId)) {
      visited.add(curId)
      const parent = this.core.live.get(curId)?.record ?? this.core.records.get(curId)
      if (!parent) break
      if (parent.acpSessionId) out.push(parent.acpSessionId)
      curId = parent.parentId
    }
    return out
  }

  /** 递归收集宿主索引与活跃内存中挂在 `sessionId` 下的所有子代理 `acpSessionId`。 */
  private descendantSubagentAcpIds(sessionId: string): string[] {
    const childrenByParent = new Map<string, SessionRecord[]>()
    const seenRecords = new Set<string>()
    const addRecord = (rec: SessionRecord): void => {
      if (seenRecords.has(rec.id) || rec.origin !== 'subagent' || !rec.parentId) return
      seenRecords.add(rec.id)
      let list = childrenByParent.get(rec.parentId)
      if (!list) {
        list = []
        childrenByParent.set(rec.parentId, list)
      }
      list.push(rec)
    }
    for (const live of this.core.live.values()) addRecord(live.record)
    for (const rec of this.core.records.values()) addRecord(rec)

    const acpIds: string[] = []
    const visited = new Set<string>([sessionId])
    const queue: string[] = [sessionId]
    while (queue.length > 0) {
      const parentId = queue.shift()!
      const children = childrenByParent.get(parentId)
      if (!children) continue
      for (const child of children) {
        if (visited.has(child.id)) continue
        visited.add(child.id)
        if (child.acpSessionId) acpIds.push(child.acpSessionId)
        queue.push(child.id)
      }
    }
    return acpIds
  }

  /** 将采集到的 Antigravity 子代理累计 token 精确同步到仍在活跃内存中的子代理视图（不重复累加）。 */
  private applySubagentTokenTotals(
    agentId: AgentId,
    totalsByAcpId: Record<string, TokenTotals>,
  ): void {
    if (this.core.stopped || Object.keys(totalsByAcpId).length === 0) return
    for (const live of this.core.live.values()) {
      if (live.record.agentId !== agentId || live.record.origin !== 'subagent') continue
      const acpId = live.record.acpSessionId
      if (!acpId) continue
      const totals = totalsByAcpId[acpId.toLowerCase()]
      if (!totals) continue
      const usage = live.thread.session.usage
      const prev = usage?.tokens
      if (
        prev &&
        prev.total === totals.total &&
        prev.input === totals.input &&
        prev.output === totals.output &&
        prev.thought === totals.thought &&
        prev.cacheRead === totals.cacheRead &&
        prev.cacheWrite === totals.cacheWrite
      ) {
        continue
      }
      this.core.update(live, {
        usage: {
          used: usage?.used ?? 0,
          size: usage?.size ?? 0,
          ...(usage?.autoCompactWindow !== undefined
            ? { autoCompactWindow: usage.autoCompactWindow }
            : {}),
          cost: usage?.cost ?? null,
          tokens: totals,
          ...(usage?.cache ? { cache: usage.cache } : {}),
          ...(usage?.pending ? { pending: true } : {}),
        },
      })
      this.core.persist(live)
    }
  }

  /**
   * 异步采集 Antigravity 子代理（含嵌套后代）落盘用量并幂等写入 `usage.db` (`source = 'kettu'`)。
   * - 传入 `child` 时仅采集该子代理及其后代（并严格排除所有祖先）；
   * - 未传 `child` 时以 `owner` 作为父会话兜底采集整个子代理树（并严格排除 `owner` 自身）。
   */
  syncAntigravitySubagentUsage(
    owner: Live,
    options: { child?: Live; retryIfEmpty?: boolean } = {},
  ): void {
    const usage = this.deps.usage
    if (!usage?.recordAntigravitySubagents || this.core.stopped) return
    const subject = options.child ?? owner
    const { agentId } = subject.record
    if (harnessOf(agentId) !== 'antigravity') return
    const configDir =
      subject.record.configDir ??
      owner.record.configDir ??
      this.deps.agents.runningConfig(agentId)?.chosen ??
      this.deps.agents.environmentConfig(agentId) ??
      null

    let target: AntigravitySubagentUsageTarget
    if (options.child) {
      const child = options.child
      if (!child.record.acpSessionId) return
      const exclude = this.ancestorAcpSessionIds(child.record)
      if (owner.id !== child.id && owner.record.acpSessionId) {
        exclude.push(owner.record.acpSessionId)
      }
      target = {
        agentId,
        configDir,
        excludeSessionIds: exclude,
        parentSessionIds: [child.record.acpSessionId],
        childSessionIds: [child.record.acpSessionId, ...this.descendantSubagentAcpIds(child.id)],
        project: child.record.projectPath ?? owner.record.projectPath,
        includeDescendants: true,
        retryIfEmpty: options.retryIfEmpty === true,
      }
    } else {
      if (!owner.record.acpSessionId) return
      target = {
        agentId,
        configDir,
        excludeSessionIds: [owner.record.acpSessionId],
        parentSessionIds: [owner.record.acpSessionId],
        childSessionIds: this.descendantSubagentAcpIds(owner.id),
        project: owner.record.projectPath,
        includeDescendants: true,
        retryIfEmpty: options.retryIfEmpty === true,
      }
    }

    void usage
      .recordAntigravitySubagents(target)
      .then((totalsByAcpId) => {
        this.applySubagentTokenTotals(agentId, totalsByAcpId)
      })
      .catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not sync Antigravity subagent usage for ${owner.id}: ${logText(error)}`,
        )
      })
  }

  /**
   * 异步采集已进入终态的本地 Pi 子代理 `.jsonl` 累计用量，使未点开查看正文的子代理也能在
   * 同组会话用量面板显示准确 Token 与费用（幂等替换，绝不重复累加）。
   */
  private syncPiSubagentUsage(child: Live): void {
    if (
      this.core.stopped ||
      harnessOf(child.record.agentId) !== 'pi' ||
      !child.record.acpSessionId
    ) {
      return
    }
    const connection =
      child.connection ?? this.deps.agents.runtime(child.record.agentId)?.connection
    if (!connection?.readSubagentUsage) return
    const sessionId = child.id
    const acpSessionId = child.record.acpSessionId
    const cwd = workDir(child.record)
    void (async () => {
      try {
        let computed = await connection.readSubagentUsage!(acpSessionId, cwd)
        if (!computed && !this.core.stopped) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 400)
            timer.unref?.()
          })
          if (this.core.stopped) return
          computed = await connection.readSubagentUsage!(acpSessionId, cwd)
        }
        if (!computed || this.core.stopped) return
        await this.applyPiSubagentUsage(sessionId, computed)
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `Could not sync Pi subagent usage for ${sessionId}: ${logText(error)}`,
        )
      }
    })()
  }

  private async applyPiSubagentUsage(sessionId: string, computed: SessionUsage): Promise<void> {
    if (this.core.stopped) return
    const live = this.core.live.get(sessionId)
    if (live) {
      const next = mergePiSubagentUsage(live.thread.session.usage, computed)
      if (!next) return
      this.core.update(live, { usage: next })
      this.core.persist(live)
      if (!live.childRunning && this.deps.threads) {
        this.parts.checkpoints.checkpoint(live, { final: true })
      }
      return
    }
    const record = this.core.records.get(sessionId)
    if (!record || !this.deps.threads) return
    const stored = await this.parts.checkpoints.readPage(record, (store) =>
      store.page(record.id, null, null, 'refs', true),
    )
    if (
      !stored ||
      this.core.stopped ||
      this.core.live.has(sessionId) ||
      !this.core.records.has(sessionId)
    )
      return
    const next = mergePiSubagentUsage(stored.session.usage, computed)
    if (!next) return
    await this.deps.threads
      .write(record.id, {
        head: stored.head,
        session: { ...stored.session, usage: next },
        entries: [],
      })
      .catch(() => {})
  }

  /**
   * Idempotently converges an interrupted/orphaned live native subagent to a settled terminal state:
   * closes any `pending`/`in_progress` tool calls and streaming entries, records a `cancelled`
   * `turn_end` when unended work exists, and updates `subagent.stopReason`.
   */
  convergeStoppedSubagent(
    child: Live,
    options: {
      force?: boolean
      targetStatus?: SessionStatus
      notifyEnded?: boolean
      /** It ended before now, with a process that is gone, so its time stays. */
      endedBefore?: boolean
    } = {},
  ): boolean {
    const status = child.thread.session.status
    const wasRunning =
      child.childRunning ||
      child.childStartedAt !== null ||
      status === 'running' ||
      status === 'awaiting_permission' ||
      status === 'starting'
    const hasOpen = this.hasOpenThreadEntries(child)
    const hasUnended = this.hasUnendedWork(child)
    const missingStopReason =
      child.thread.session.subagent?.stopReason === null &&
      (wasRunning || hasOpen || hasUnended || child.thread.session.subagent?.stateKnown === true)
    if (!options.force && !wasRunning && !hasOpen && !missingStopReason) {
      return false
    }
    const now = this.core.now()
    const startedAt = child.childStartedAt
    child.childRunning = false
    child.childStartedAt = null
    this.parts.cancel.endBackground(child)
    this.parts.permissions.clearPermissions(child, 'withdrawn')
    this.parts.turns.closeOpenEntries(child)
    const info = child.thread.session.subagent ?? {
      description: child.record.description ?? null,
      canCancel: false,
      stateKnown: true,
      stopReason: null,
    }
    const existingStopReason: StopReason | null = isStopReason(info.stopReason)
      ? info.stopReason
      : null
    const nextStopReason: StopReason =
      options.force || wasRunning ? 'cancelled' : (existingStopReason ?? 'cancelled')
    if (startedAt !== null || hasUnended) {
      this.core.emit(child, [
        {
          op: 'entry.add',
          entry: {
            kind: 'turn_end',
            id: this.core.nextId(child),
            stopReason: nextStopReason,
            durationMs: startedAt !== null ? Math.max(0, now - startedAt) : 0,
            after: agentEntryBefore(child.thread),
          },
        },
      ])
    }
    this.core.update(child, {
      status: options.targetStatus ?? 'ready',
      error: null,
      ...(options.endedBefore ? {} : { updatedAt: now }),
      subagent: {
        ...info,
        canCancel: false,
        stateKnown: true,
        stopReason: nextStopReason,
      },
    })
    this.core.persist(child)
    this.core.touch(child.id)
    this.helperEnded(child)
    this.parts.recovery.syncRunningSnapshot()
    if (options.notifyEnded && startedAt !== null) {
      this.deps.events.subagentEnded?.(child.id)
      const parentRoot = this.core.rootOf(child)
      if (
        parentRoot &&
        parentRoot !== child &&
        parentRoot.record.origin === 'bot_work' &&
        parentRoot.turn &&
        !parentRoot.turn.ended
      ) {
        parentRoot.turn.lastActivityAt = this.core.now()
        this.deps.onBotWorkActivity?.(parentRoot.id, 'activity')
      }
    }
    return true
  }

  /** Converges active live native subagents of `parent` after its backing process exited. */
  convergeSubagentsOnProcessExit(parent: Live): void {
    for (const desc of this.core.descendants(parent.id, 'subagent')) {
      const child = this.core.live.get(desc.id)
      if (!child || child.turn) continue
      if (this.convergeStoppedSubagent(child, { notifyEnded: true })) {
        this.parts.checkpoints.checkpoint(child, { final: true })
      }
    }
  }

  /**
   * Re-attaches live subagents and reconciles any orphaned/unconverged Antigravity subagents
   * (both in memory and persisted in `threads.db`) after a parent process crash or reconnect.
   */
  async reconcileOrphanedSubagents(
    parent: Live,
    connection: AgentConnection,
    options: { attachLive: boolean },
  ): Promise<void> {
    const isAgy = harnessOf(parent.record.agentId) === 'antigravity'
    for (const child of this.core.descendants(parent.id, 'subagent')) {
      if (parent.closing || this.core.live.get(parent.id) !== parent) return
      const childLive = this.core.live.get(child.id)
      if (childLive) {
        if (options.attachLive) this.parts.attach.attach(childLive, connection)
        if (isAgy) {
          const converged = this.convergeStoppedSubagent(childLive, {
            targetStatus: 'ready',
            notifyEnded: true,
            endedBefore: true,
          })
          if (converged) {
            this.parts.checkpoints.checkpoint(childLive, { final: true })
            continue
          }
        }
        if (options.attachLive && childLive.thread.session.status === 'closed') {
          const info = childLive.thread.session.subagent
          this.core.update(childLive, {
            status: 'ready',
            ...(info ? { subagent: { ...info, stateKnown: false } } : {}),
          })
          this.core.touch(childLive.id)
        }
        continue
      }
      if (isAgy && this.deps.threads) {
        await this.reconcileStoredAgySubagent(child)
      }
    }
  }

  /**
   * Reconciles a persisted, unloaded Antigravity subagent in `threads.db` whose process exited
   * mid-work without settling open `in_progress` tool calls or `subagent.stopReason`.
   */
  private async reconcileStoredAgySubagent(record: SessionRecord): Promise<void> {
    if (
      !this.deps.threads ||
      this.core.stopped ||
      this.core.live.has(record.id) ||
      !this.core.has(record.id)
    ) {
      return
    }
    const page = await this.parts.checkpoints.readPage(record, (store) =>
      store.page(record.id, null, null, 'refs'),
    )
    if (!page || this.core.stopped || this.core.live.has(record.id) || !this.core.has(record.id))
      return
    const hasOpen = page.entries.some(
      (entry) =>
        (entry.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')) ||
        ((entry.kind === 'agent' || entry.kind === 'thought') && entry.streaming),
    )
    const hasUnended = hasUnendedThreadEntries(page.entries)
    const missingStopReason =
      (page.session.subagent == null || page.session.subagent.stopReason === null) &&
      (hasOpen || hasUnended || page.session.subagent?.stateKnown === true)
    if (!hasOpen && !missingStopReason) return

    const stored = await this.parts.checkpoints.readThread(record, true)
    if (!stored || this.core.stopped || this.core.live.has(record.id) || !this.core.has(record.id))
      return
    const now = this.core.now()
    const updatedEntries: PositionedEntry[] = []
    let nextPos = 0
    let maxId = 0
    for (const item of stored.entries) {
      nextPos = Math.max(nextPos, item.pos + 1)
      maxId = Math.max(maxId, idNumber(item.entry.id))
      const next = settled(item.entry, now)
      if (next !== item.entry) updatedEntries.push({ pos: item.pos, entry: next })
    }
    for (const item of stored.setAside) {
      nextPos = Math.max(nextPos, item.pos + 1)
      maxId = Math.max(maxId, idNumber(item.entry.id))
    }
    const left =
      'left' in stored && Array.isArray(stored.left) ? (stored.left as [string, number][]) : []
    for (const [id, pos] of left) {
      nextPos = Math.max(nextPos, pos + 1)
      maxId = Math.max(maxId, idNumber(id))
    }
    const storedEntries = stored.entries.map((item) => item.entry)
    if (hasUnendedThreadEntries(storedEntries)) {
      const after =
        stored.entries.findLast(
          (item) =>
            item.entry.kind === 'tool' ||
            item.entry.kind === 'agent' ||
            item.entry.kind === 'thought',
        )?.entry.id ?? null
      updatedEntries.push({
        pos: nextPos,
        entry: {
          kind: 'turn_end',
          id: `e:${maxId + 1}`,
          stopReason: 'cancelled',
          durationMs: 0,
          after,
        },
      })
    }
    const baseSubagent = stored.session.subagent ?? {
      description: record.description ?? null,
      canCancel: false,
      stateKnown: true,
      stopReason: null,
    }
    const nextSubagent = {
      ...baseSubagent,
      canCancel: false,
      stateKnown: true,
      stopReason: baseSubagent.stopReason ?? 'cancelled',
    }
    const sessionChanged =
      stored.session.subagent?.stopReason !== nextSubagent.stopReason ||
      stored.session.subagent?.stateKnown !== nextSubagent.stateKnown ||
      stored.session.subagent?.canCancel !== nextSubagent.canCancel
    if (updatedEntries.length === 0 && !sessionChanged) return
    try {
      await this.deps.threads.write(record.id, {
        head: stored.head,
        ...(sessionChanged ? { session: { ...stored.session, subagent: nextSubagent } } : {}),
        entries: updatedEntries,
      })
      this.core.touch(record.id)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not reconcile orphaned Antigravity subagent ${record.id}: ${(error as Error).message}`,
      )
    }
  }

  /** Converges a stopped native subagent to idle locally so archive checks see it settled. */
  forceSubagentStopped(child: Live): void {
    this.convergeStoppedSubagent(child, { force: true, targetStatus: 'ready' })
  }

  /** Detaches the backing agent connection after a cascade stop when uncancellable work remained. */
  async detachAfterCascadeStop(live: Live): Promise<void> {
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (
      live.connection &&
      runtime?.init.capabilities.closeSession &&
      this.parts.failures.canReopen(live)
    ) {
      await this.parts.failures.detachStale(live)
    }
  }

  /**
   * Resolves the local caller session that should receive a turn-end completion report for
   * `entryId`, or null when the entry is ineligible or guarded against local reporting.
   */
  private reportableCallerOf(
    live: Live,
    entryId: string,
  ): { starterId: string; senderKey: string } | null {
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'user' || !entry.from) return null
    // Never report back for a turn woken by a completion report, avoiding ping-pong loops.
    if (entry.from.ended !== undefined) return null
    // Cross-host messages are reported by the origin host's SessionDispatcher, not locally.
    if (entry.from.hostId) return null
    // Synthetic Kettu event entries (inbox answers, decision/file-access prompts) never report.
    if (entry.from.event !== undefined) return null
    const starterId = entry.from.sessionId
    if (!starterId || starterId === live.id) return null
    if (entry.from.report === false) return null
    if (
      live.record.origin === 'bot_work' &&
      (this.deps.botWorkReportsTo?.(live.id, starterId) ||
        (live.record.bot?.botId !== undefined && entry.from.bot?.id === live.record.bot.botId))
    ) {
      return null
    }
    return {
      starterId,
      senderKey: `${entry.from.hostId ?? ''}\0${starterId}`,
    }
  }

  /**
   * Records a reportable user entry id on the active turn in chronological order. A later
   * `report: false` steer is ignored and never cancels an earlier `report: true` subscription
   * from the same or another sender.
   */
  recordTurnReportEntry(live: Live, turn: Turn, entryId: string | null): void {
    if (entryId === null || turn.ended) return
    if (!this.reportableCallerOf(live, entryId)) return
    const list = (turn.reportEntryIds ??= [])
    if (!list.includes(entryId)) list.push(entryId)
  }

  /**
   * Resolves the ordered, sender-deduplicated local report targets for `turn`: keeps the latest
   * eligible entry per `(hostId, sessionId)` sender while preserving first-seen sender order and
   * ordering `startedBy` first when present.
   */
  turnReportTargets(live: Live, turn: Turn): Array<{ starterId: string; entryId: string }> {
    const candidates: string[] = []
    if (turn.entryId !== null && !turn.reportEntryIds?.includes(turn.entryId)) {
      candidates.push(turn.entryId)
    }
    if (turn.reportEntryIds) candidates.push(...turn.reportEntryIds)
    if (candidates.length === 0) return []

    const bySender = new Map<string, { starterId: string; entryId: string }>()
    for (const entryId of candidates) {
      const target = this.reportableCallerOf(live, entryId)
      if (!target) continue
      bySender.set(target.senderKey, { starterId: target.starterId, entryId })
    }
    if (bySender.size === 0) return []

    const targets = [...bySender.values()]
    const startedBy = live.record.startedBy
    if (startedBy && targets.length > 1) {
      const idx = targets.findIndex((target) => target.starterId === startedBy)
      if (idx > 0) {
        const [starter] = targets.splice(idx, 1)
        targets.unshift(starter!)
      }
    }
    return targets
  }

  private hasOpenThreadEntries(live: Live): boolean {
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (!entry) continue
      if (entry.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')) {
        return true
      }
      if ((entry.kind === 'agent' || entry.kind === 'thought') && entry.streaming) {
        return true
      }
    }
    return false
  }

  private hasUnendedWork(live: Live): boolean {
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const entry = live.thread.byId[live.thread.order[i]!]
      if (!entry) continue
      if (entry.kind === 'turn_end') return false
      if (entry.kind === 'tool' || entry.kind === 'agent' || entry.kind === 'thought') return true
    }
    return false
  }

  /** What waited for a subagent to end goes, once its new state is kept. */
  private helperEnded(child: Live): void {
    queueMicrotask(() => {
      const root = this.core.rootOf(child)
      if (root && root !== child) this.parts.outsideTurns.settle(root)
    })
  }
}
