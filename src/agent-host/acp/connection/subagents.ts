// agy's sub-agents and swarm: which session started each, which are loaded in their parent's
// process, and the re-attachment of one whose updates arrive unloaded.

import { methods } from '@agentclientprotocol/sdk/unstable'
import { type AgySubagents, PARENT_SESSION_META } from '../agy-subagents'
import type { AgySwarm } from '../agy-swarm'
import { mcpServers } from './sessions'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

/** Cooldown before retrying self-heal when `prepareSubagent` did not re-attach a child. */
const SUBAGENT_HEAL_RETRY_MS = 2_000

export class AcpSubagents {
  /** agy's sub-agents, once `initialize` named a version they were measured on. */
  subagents: AgySubagents | null = null
  /** Antigravity Swarm 只读监听与无盘降级引擎。 */
  agySwarm: AgySwarm | null = null
  /** 已通过 `loadSubagent` 挂入父 agy 进程的子代理会话 ID 集合。 */
  readonly loadedSubagents = new Set<string>()
  /** Unloaded agy subagents currently undergoing self-heal re-attachment from live updates. */
  readonly healingSubagents = new Set<string>()
  /** Backoff timestamps avoiding tight retry loops when self-heal cannot re-attach a child. */
  readonly healRetryAfter = new Map<string, number>()
  /** The session each of agy's sub-agents was loaded under. */
  readonly subagentParents = new Map<string, string>()
  /** Sub-agents opened again whose replay Kettu already shows. */
  readonly muted = new Set<string>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'permissions' | 'replies' | 'sessions' | 'updates'>,
  ) {}

  /** 沿子智能体父链查找 agy 会话对应的根会话 ID。 */
  agyRootOf(sessionId: string): string {
    let root = sessionId
    const seen = new Set<string>()
    while (this.subagentParents.has(root) && !seen.has(root)) {
      seen.add(root)
      root = this.subagentParents.get(root)!
    }
    return root
  }

  /** 将底层 agy `conversation_id` 映射到 Kettu 内部会话 ID（若已登记）。 */
  resolveKettuSessionId(conversationId: string, coordinatorId?: string): string | null {
    const direct = this.core.targets.get(conversationId)?.context().thread.session.id
    if (direct) return direct
    if (coordinatorId) {
      const viaCoord = this.core.targets.get(coordinatorId)?.context().sessionIdFor(conversationId)
      if (viaCoord) return viaCoord
    }
    for (const target of this.core.targets.values()) {
      const found = target.context().sessionIdFor(conversationId)
      if (found) return found
    }
    return null
  }

  /** 清理属于指定父会话的已加载子代理标记（父进程重启、关闭或忘记会话时调用）。 */
  clearLoadedSubagentsOf(parentId: string): void {
    this.loadedSubagents.delete(parentId)
    this.healingSubagents.delete(parentId)
    this.healRetryAfter.delete(parentId)
    for (const childId of [...this.loadedSubagents]) {
      if (this.agyRootOf(childId) === parentId || this.subagentParents.get(childId) === parentId) {
        this.loadedSubagents.delete(childId)
        this.healingSubagents.delete(childId)
        this.healRetryAfter.delete(childId)
      }
    }
  }

  /**
   * Re-attaches an unloaded agy subagent when live streaming updates keep arriving on the same
   * connection, preventing updates from sitting in `pending` until `PENDING_TTL_MS` drops them.
   */
  maybeHealUnloadedSubagent(childId: string): void {
    if (
      this.core.isClosed ||
      this.healingSubagents.has(childId) ||
      this.parts.updates.unregistered.has(childId)
    ) {
      return
    }
    if (this.subagents?.isKilled(childId)) return
    const now = Date.now()
    const retryAfter = this.healRetryAfter.get(childId)
    if (retryAfter !== undefined && now < retryAfter) return

    let parentId = this.subagents?.parentOf(childId) ?? this.subagentParents.get(childId) ?? null
    let parentTarget = parentId ? this.core.targets.get(parentId) : undefined
    const rootId = parentId ? this.agyRootOf(parentId) : null
    if (parentId && !parentTarget && rootId && rootId !== parentId) {
      parentTarget = this.core.targets.get(rootId)
    }
    if (!parentTarget) {
      for (const [candidateId, target] of this.core.targets) {
        if (target.hasSubagent?.(childId)) {
          parentId ??= candidateId
          parentTarget = target
          break
        }
      }
    }
    if (!parentId || !parentTarget?.prepareSubagent) return

    const targetParentId = parentId
    const prepare = parentTarget.prepareSubagent
    const needsParentHeal =
      rootId !== null && targetParentId !== rootId && !this.core.targets.has(targetParentId)
    this.healingSubagents.add(childId)
    void (async () => {
      try {
        if (needsParentHeal) {
          await prepare(targetParentId)
        }
        await prepare(childId)
        if (this.core.isClosed || this.parts.updates.unregistered.has(childId)) return
        if (!this.core.targets.has(childId)) {
          this.healRetryAfter.set(childId, Date.now() + SUBAGENT_HEAL_RETRY_MS)
          return
        }
        this.healRetryAfter.delete(childId)
        this.subagents?.reviveFromLiveUpdate(childId, targetParentId)
      } catch (error) {
        this.healRetryAfter.set(childId, Date.now() + SUBAGENT_HEAL_RETRY_MS)
        this.deps.hooks.log(
          'warn',
          `Could not re-attach unloaded agy sub-agent ${childId}: ${(error as Error).message}`,
        )
      } finally {
        this.healingSubagents.delete(childId)
      }
    })()
  }

  /**
   * Opens one of agy's sub-agents in the process of the session that started it, with the servers
   * and folder of the session it all runs under, and the same tools allowed without asking.
   */
  async loadSubagent(childId: string, parentId: string, quiet: boolean): Promise<void> {
    let root = parentId
    while (!this.parts.sessions.agyOpened.has(root) && this.subagentParents.has(root)) {
      root = this.subagentParents.get(root)!
    }
    const opened = this.parts.sessions.agyOpened.get(root)
    if (!opened) throw new Error(`${parentId} was not opened here`)
    this.subagentParents.set(childId, parentId)
    const allowed = this.parts.permissions.autoAllowed.get(root)
    if (allowed) this.parts.permissions.autoAllowed.set(childId, allowed)
    // The replay comes before the answer, and what agy sends after it is new.
    if (quiet) this.muted.add(childId)
    try {
      await this.core.call(() =>
        this.core.connection.agent.request(methods.agent.session.load, {
          sessionId: childId,
          cwd: opened.cwd,
          mcpServers: mcpServers(opened.options.mcpServers),
          _meta: { [PARENT_SESSION_META]: parentId },
        }),
      )
      this.loadedSubagents.add(childId)
    } finally {
      this.parts.replies.finishAgySuggestion(childId, this.core.targets.get(childId), 'replay')
      this.muted.delete(childId)
    }
  }

  /**
   * 按需在父会话的同一底层 agy 进程内加载子代理（供未移除的 Swarm Worker 直连私信复用父进程）。
   * 若已在当前父进程加载过则直接幂等返回。
   */
  async ensureSubagentLoaded(childId: string, parentId: string, quiet = true): Promise<void> {
    if (!this.core.agy) return
    if (this.loadedSubagents.has(childId) && this.subagentParents.get(childId) === parentId) {
      return
    }
    await this.loadSubagent(childId, parentId, quiet)
    this.subagents?.markLoaded(childId, parentId)
  }
}
