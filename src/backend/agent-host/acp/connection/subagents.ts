// agy's sub-agents and swarm: which session started each, which are loaded in their parent's
// process, and the re-attachment of one whose updates arrive unloaded.

import { methods, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { inferSwarmWorkerRole, type SwarmSnapshot } from '@shared/swarm'
import {
  agyStore,
  agyStoreFile,
  AgySubagents,
  followsSubagents,
  PARENT_SESSION_META,
  agyStoreFileInGeminiDir,
} from '../agy-subagents'
import { AgySwarm } from '../agy-swarm'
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
  private readonly loadedSubagents = new Set<string>()
  /** Unloaded agy subagents currently undergoing self-heal re-attachment from live updates. */
  private readonly healingSubagents = new Set<string>()
  /** Backoff timestamps avoiding tight retry loops when self-heal cannot re-attach a child. */
  private readonly healRetryAfter = new Map<string, number>()

  /** The names of the MCP servers each agy session was opened with. */
  readonly agyMcpServers = new Map<string, readonly string[]>()

  /** Servers seen in agy's own configuration, kept once seen since a running agy keeps them. */
  readonly agyConfigServers = new Set<string>()
  /** The session each of agy's sub-agents was loaded under. */
  readonly subagentParents = new Map<string, string>()
  /** Sub-agents opened again whose replay Kettu already shows. */
  private readonly muted = new Set<string>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<
      AcpParts,
      | 'access'
      | 'commands'
      | 'permissions'
      | 'replies'
      | 'sessions'
      | 'stores'
      | 'updates'
      | 'waits'
    >,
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
      this.parts.updates.isUnregistered(childId)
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
        if (this.core.isClosed || this.parts.updates.isUnregistered(childId)) return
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
    while (!this.parts.sessions.isAgyOpened(root) && this.subagentParents.has(root)) {
      root = this.subagentParents.get(root)!
    }
    const opened = this.parts.sessions.agyOpenedOf(root)
    if (!opened) throw new Error(`${parentId} was not opened here`)
    this.subagentParents.set(childId, parentId)
    this.parts.permissions.inheritAllowed(childId, root)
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

  /** Follows agy's sub-agents, on a version that reports them. */
  startSubagents(version: string | null): void {
    this.subagents?.stop()
    this.subagents =
      this.core.agy && followsSubagents(version)
        ? new AgySubagents(
            this.deps.hooks.agyStore ??
              agyStore(
                this.deps.hooks.agyGeminiDir
                  ? agyStoreFileInGeminiDir(this.deps.hooks.agyGeminiDir)
                  : agyStoreFile(this.deps.hooks.home),
                (parentId) => {
                  const dir = this.parts.stores.agyAppDataDirOf(parentId)
                  if (!dir) return undefined
                  return this.deps.hooks.agyGeminiDir
                    ? agyStoreFileInGeminiDir(this.deps.hooks.agyGeminiDir, dir)
                    : agyStoreFile(this.deps.hooks.home, dir)
                },
              ),
            {
              target: (id) => this.core.targets.get(id),
              prompting: (id) => this.core.prompting.has(id),
              waitingBackground: (id) => this.parts.waits.agyWaiting(id),
              hasStored: (childId, parentId) =>
                this.core.targets.get(parentId)?.hasSubagent?.(childId) === true,
              prepareLive: async (childId, parentId) => {
                await this.core.targets.get(parentId)?.prepareSubagent?.(childId)
              },
              load: (childId, parentId, quiet) => this.loadSubagent(childId, parentId, quiet),
              settled: (id) => {
                this.parts.access.triggerSwitchPending(id)
              },
              childEnded: (parentId, childId) => {
                this.parts.replies.finishAgySuggestion(
                  childId,
                  this.core.targets.get(childId),
                  'replay',
                )
                const commands = this.parts.commands.agyCommandsOf(parentId)
                const target = this.core.targets.get(parentId)
                if (commands && target && commands.onSenderEvent(childId, Date.now())) {
                  this.parts.commands.showCommands(target, commands)
                  if (
                    !this.core.prompting.has(parentId) &&
                    !this.parts.commands.runsCommands(parentId)
                  ) {
                    this.parts.access.triggerSwitchPending(parentId)
                  }
                }
              },
              childStateChanged: (parentId) => {
                void this.agySwarm?.refresh(this.agyRootOf(parentId))
              },
              swarmMemberFor: (childId, parentId, agentName) => {
                const rootId = this.agyRootOf(parentId)
                const snap = this.agySwarm?.snapshotOf(rootId)
                if (!snap) return null
                const matched =
                  snap.members.find(
                    (m) => m.role !== 'coordinator' && m.conversationId === childId,
                  ) ??
                  (agentName
                    ? snap.members.find((m) => m.role !== 'coordinator' && m.name === agentName)
                    : undefined)
                if (!matched) return null
                const diskState = this.agySwarm?.diskMemberStateOf(
                  rootId,
                  matched.conversationId || childId,
                  matched.name,
                )
                return {
                  name: matched.name,
                  role: inferSwarmWorkerRole(matched.name, matched.role),
                  model: matched.model,
                  workspaceMode: matched.workspaceMode,
                  killed: matched.state === 'killed' || diskState === 'killed',
                  state: diskState ?? matched.state,
                }
              },
              log: (level, message) => this.deps.hooks.log(level, message),
            },
          )
        : null
    if (this.subagents) {
      const subagents = this.subagents
      void this.core.connection.closed.then(() => subagents.stop({ converge: true }))
    }
  }

  /** Follows agy's swarms. */
  startSwarm(): void {
    this.agySwarm?.stop()
    this.agySwarm = this.core.agy
      ? new AgySwarm({
          home: this.deps.hooks.home,
          appDataDirOf: (id) => this.parts.stores.agyAppDataDirOf(id),
          rootOf: (id) => this.agyRootOf(id),
          sessionIdFor: (convId) => this.resolveKettuSessionId(convId),
          memberRuntimeState: (convId, coordinatorId) => {
            if (this.core.prompting.has(convId)) {
              if (convId === coordinatorId && this.parts.waits.agyWaiting(convId)) {
                return { running: false }
              }
              return { running: true, directPrompting: true }
            }
            if (convId === coordinatorId) return { running: false }
            return this.subagents?.memberState(convId) ?? null
          },
          onSnapshot: (coordinatorId, snapshot) => {
            this.core.targets.get(coordinatorId)?.apply({
              patches: [{ op: 'session.update', changes: { swarm: snapshot } }],
              effects: [],
            })
            this.subagents?.syncSwarmSnapshot(
              coordinatorId,
              snapshot,
              this.agySwarm?.diskMemberStatesOf(coordinatorId) ?? undefined,
            )
          },
          onMemberDiskWake: (_coordinatorId, conversationIds) => {
            for (const convId of conversationIds) {
              this.subagents?.noteSwarmMemberDiskWake(convId)
            }
          },
          log: (level, message) => this.deps.hooks.log(level, message),
          debounceMs: this.deps.hooks.agySwarmDebounceMs,
          pollMs: this.deps.hooks.agySwarmPollMs,
        })
      : null
    if (this.agySwarm) {
      const swarm = this.agySwarm
      void this.core.connection.closed.then(() => swarm.stop())
    }
  }

  /** The session that started agy sub-agent `sessionId`. */
  agyParentOf(sessionId: string): string | undefined {
    return this.subagentParents.get(sessionId)
  }

  /** Whether session `sessionId` is an agy sub-agent Kettu loaded. */
  isSubagent(sessionId: string): boolean {
    return this.subagentParents.has(sessionId)
  }

  /** Whether some sub-agent of session `sessionId` runs. */
  hasRunning(sessionId: string): boolean {
    return this.subagents?.running(sessionId) === true
  }

  /** Brings the sub-agents of a session whose process restarted in line with what agy says. */
  reconcileRestarted(sessionId: string): Promise<void> | undefined {
    return this.subagents?.reconcileRestarted(sessionId)
  }

  replaySubagents(sessionId: string): Promise<void> | undefined {
    return this.subagents?.replay(sessionId)
  }

  refreshSwarm(sessionId: string): Promise<SwarmSnapshot | null> | undefined {
    return this.agySwarm?.refresh(sessionId)
  }

  hasSwarmSnapshot(sessionId: string): boolean {
    return Boolean(this.agySwarm?.snapshotOf(sessionId))
  }

  onPromptStart(sessionId: string): void {
    this.agySwarm?.onPromptStart(sessionId)
  }

  onPromptEnd(sessionId: string): void {
    this.subagents?.turnEnded(sessionId)
    this.agySwarm?.onPromptEnd(sessionId)
  }

  noted(sessionId: string, update: SessionUpdate, replaying: boolean): void {
    this.subagents?.noted(sessionId, update, replaying)
    this.agySwarm?.noted(sessionId, update, replaying)
  }

  /** Whether the replay of sub-agent `sessionId` is kept from its thread. */
  isMuted(sessionId: string): boolean {
    return this.muted.has(sessionId)
  }

  /** Lets a session Kettu registered be re-attached at once. */
  allowHeal(sessionId: string): void {
    this.healRetryAfter.delete(sessionId)
  }

  /** Forgets the sub-agents of a session about to be loaded, whose replay shows them again. */
  resetForLoad(sessionId: string): void {
    this.subagents?.forget(sessionId)
    this.agySwarm?.forget(sessionId)
    this.clearLoadedSubagentsOf(sessionId)
  }

  /** Forgets a session Kettu let go of. */
  release(sessionId: string): void {
    this.healingSubagents.delete(sessionId)
    this.healRetryAfter.delete(sessionId)
    this.agySwarm?.forget(sessionId)
    this.clearLoadedSubagentsOf(sessionId)
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.muted.delete(sessionId)
    this.clearLoadedSubagentsOf(sessionId)
    this.agyMcpServers.delete(sessionId)
    this.subagentParents.delete(sessionId)
    this.subagents?.forget(sessionId)
    this.agySwarm?.forget(sessionId)
  }

  close(): void {
    this.agySwarm?.stop()
    this.loadedSubagents.clear()
    this.healingSubagents.clear()
    this.healRetryAfter.clear()
  }
}
