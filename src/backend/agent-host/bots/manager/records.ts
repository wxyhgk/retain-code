// Writing Bots and the request ledger to disk, one write at a time, and reading a Bot's role back
// when its ROLE.md changed.

import { CoalescedWriter } from './coalesced-writer'
import type { BotRoleSnapshot, BotRoleStat } from '../storage'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

/** 磁盘 ROLE.md 刚写入后的粗粒度时钟保护窗口（ms），规避 Linux 等系统同时间片同长度原地修改漏检。 */
const ROLE_STAT_GUARD_MS = 50

function sameRoleStat(a: BotRoleStat, b: BotRoleStat): boolean {
  return (
    a.exists === b.exists &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size &&
    a.ino === b.ino
  )
}

export class BotRecords {
  /** Serializes per-Bot atomic writes to `bot.json` to prevent concurrent `.tmp` races. */
  private readonly botWrites = new Map<string, Promise<void>>()
  /** Coalesces and serializes atomic writes to bots-requests.json. */
  private readonly requestsWriter = new CoalescedWriter(() => this.writeRequests())

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'approvals' | 'chats' | 'clocks' | 'handoffState' | 'targets' | 'waits'
    >,
  ) {}

  writeBot(botId: string, write: () => Promise<void>): Promise<void> {
    const prev = this.botWrites.get(botId) ?? Promise.resolve()
    if (this.core.disposed) return prev.catch(() => {})
    const next = prev.then(write, write)
    this.botWrites.set(botId, next)
    void next
      .finally(() => {
        if (this.botWrites.get(botId) === next) this.botWrites.delete(botId)
      })
      .catch(() => {})
    return next
  }

  persistBot(botId: string): Promise<void> {
    return this.writeBot(botId, async () => {
      const latest = this.core.bots.get(botId)
      if (!latest) return
      // 非角色元数据变更仅原子落盘 bot.json，绝不重写 ROLE.md。
      await this.core.storage.saveBotConfig(latest)
    })
  }

  /**
   * 将磁盘检出的 ROLE.md 快照同步进内存缓存；若内容哈希发生变化（外部编辑），
   * 同步更新内存 roleChangedAt 并标记打开中的对话上下文失效以便下次注入最新内容。
   */
  applyExternalRoleSnapshot(botId: string, disk: BotRoleSnapshot): boolean {
    const prev = this.core.roles.get(botId)
    this.core.roles.set(botId, disk)
    if (!prev || prev.hash === disk.hash) return false
    this.deps.log(
      'info',
      `Detected external edit to ROLE.md for Bot ${botId}; refreshed cached role ` +
        `(prev=${prev.hash.slice(0, 12)}, disk=${disk.hash.slice(0, 12)})`,
    )
    const bot = this.core.bots.get(botId)
    if (bot) {
      const changedAt = disk.mtimeMs !== null ? Math.floor(disk.mtimeMs) : this.core.now()
      if (bot.roleChangedAt !== changedAt) {
        this.core.bots.set(botId, { ...bot, roleChangedAt: changedAt })
      }
      for (const sessionId of this.parts.chats.openChatSessions(bot)) {
        this.deps.sessions.markBotContextDirty?.(sessionId)
      }
    }
    return true
  }

  /**
   * 按磁盘新鲜度刷新 Bot 的 ROLE.md 快照：优先通过单次 stat 指纹（mtime/ctime/size/inode）命中缓存，
   * 若元数据变化或处于刚写入后的粗粒度时钟保护窗口内则读盘计算 SHA-256 哈希并同步缓存。
   */
  async refreshRole(botId: string, options?: { forceRead?: boolean }): Promise<BotRoleSnapshot> {
    const cached = this.core.roles.get(botId)
    if (cached && !options?.forceRead) {
      const inClockGuard =
        cached.mtimeMs !== null && Math.abs(Date.now() - cached.mtimeMs) < ROLE_STAT_GUARD_MS
      if (!inClockGuard) {
        const diskStat = await this.core.storage.statRole(botId)
        if (sameRoleStat(cached, diskStat)) {
          return cached
        }
      }
    }
    const fresh = await this.core.storage.readRole(botId)
    if (this.core.bots.has(botId)) {
      this.applyExternalRoleSnapshot(botId, fresh)
    }
    return fresh
  }

  /** Returns the cached ROLE.md markdown for a Bot. */
  roleOf(botId: string): string {
    return this.core.roles.get(botId)?.markdown ?? ''
  }

  persistRequests(): Promise<void> {
    if (this.core.disposed) return this.requestsWriter.settled.catch(() => {})
    this.parts.targets.syncRemoteEventsNeeded()
    for (const request of this.core.requests.values()) {
      this.parts.clocks.syncClock(request)
      this.parts.approvals.syncApprovalWait(request)
    }
    this.parts.waits.armWaitExpiry()
    this.parts.approvals.armApprovalTimer()
    return this.requestsWriter.request()
  }

  private async writeRequests(): Promise<void> {
    const pinnedIds = new Set<string>()
    for (const handoff of this.parts.handoffState.inFlight()) {
      for (const reqId of handoff.requestIds) pinnedIds.add(reqId)
    }
    await this.core.storage.saveRequests([...this.core.requests.values()], pinnedIds)
  }

  /** The writes in flight, for shutdown to wait for. */
  writes(): Promise<void>[] {
    return [...this.botWrites.values(), this.requestsWriter.settled]
  }

  /** The Bot's write in flight, settled either way, for a removal to wait for. */
  settledWrite(botId: string): Promise<void> | undefined {
    return this.botWrites.get(botId)?.catch(() => {})
  }
}
