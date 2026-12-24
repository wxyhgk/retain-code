// The hosts and folders Bot work may run in: discovered from the remote hosts, cached and checked.

import { realpath } from 'node:fs/promises'
import os from 'node:os'
import { authorizedHostsFromGrants } from '@shared/bot-grants'
import {
  type AuthorizedBotTargetResult,
  type Bot,
  BOT_TERMINAL_STATUSES,
  BOT_WORKING_STATUSES,
  type BotAuthorizedHost,
  type BotHostTarget,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRemoteEvent,
  type BotTargetPolicy,
  type BotTemporaryGrant,
  type BotUnassignedHostIndex,
  filterAuthorizedTargets,
  isBotPathEqualOrInside,
  listUnassignedHosts,
  resolveAuthorizedTarget,
} from '@shared/bots'
import { canonicalizePath } from '../../../../common/node/paths'
import { notFound } from '../../errors'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'
import { resolveToolAgentStatus } from '@shared/host-dispatch'

/** How long remote host target discovery results stay warm for Bot main-session preambles. */
const REMOTE_TARGETS_TTL_MS = 30_000

/** The allowlist of computers, projects and folders the Bot's grants name. */
export function targetPolicy(bot: Bot): BotTargetPolicy {
  return { authorizedHosts: authorizedHostsFromGrants(bot.grants) }
}

export class BotTargets {
  /** Cached remote host targets from the latest query. */
  private remoteTargetsCache: BotHostTarget[] = []
  private remoteTargetsCacheAt = 0
  private remoteEventsNeeded = false

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      | 'agents'
      | 'emit'
      | 'hostName'
      | 'onRemoteEventsNeeded'
      | 'platform'
      | 'projects'
      | 'remote'
      | 'sessions'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'archive'
      | 'chats'
      | 'deliveries'
      | 'grants'
      | 'handoffState'
      | 'lifecycle'
      | 'queries'
      | 'resumes'
      | 'views'
      | 'waits'
      | 'workState'
    >,
  ) {}

  /** Whether any remote Bot request is active or unarchived and still needs remote host updates. */
  private needsRemoteEvents(): boolean {
    for (const req of this.core.requests.values()) {
      if (req.targetHostId === null) continue
      if (!BOT_TERMINAL_STATUSES.has(req.status) || req.archivedAt === null) return true
    }
    return false
  }

  syncRemoteEventsNeeded(): void {
    const needed = this.needsRemoteEvents()
    if (needed === this.remoteEventsNeeded) return
    this.remoteEventsNeeded = needed
    this.deps.onRemoteEventsNeeded?.(needed)
  }

  private applyRemoteTargets(rawRemotes: BotHostTarget[], markFresh = true): BotHostTarget[] {
    const prevById = new Map(this.remoteTargetsCache.map((t) => [t.hostId, t]))
    const remotes = rawRemotes.map((remote) => {
      if (!remote.online && remote.projects.length === 0) {
        const cached = prevById.get(remote.hostId)
        if (cached && cached.projects.length > 0) {
          return { ...remote, projects: cached.projects }
        }
      }
      return remote
    })
    this.remoteTargetsCache = remotes
    this.remoteTargetsCacheAt = markFresh ? this.core.now() : 0
    return remotes
  }

  /**
   * Preserves previously discovered paired hosts on bridge discovery timeout/error (marked offline
   * with cleared load and stale cache timestamp) so callers distinguish temporarily unreachable
   * paired hosts from unpaired hosts.
   */
  private degradeCachedRemoteTargets(): BotHostTarget[] {
    const degraded = this.remoteTargetsCache.map((target) => ({
      ...target,
      online: false,
      load: null,
    }))
    this.remoteTargetsCache = degraded
    this.remoteTargetsCacheAt = 0
    return degraded
  }

  /** Discovers the local Home Host and every paired remote host. */
  async discoverAllTargets(options?: {
    skipRemote?: boolean
    allowCached?: boolean
    remoteTimeoutMs?: number
  }): Promise<BotHostTarget[]> {
    const { targets } = await this.discoverAllTargetsWithStatus(options)
    return targets
  }

  async discoverAllTargetsWithStatus(options?: {
    skipRemote?: boolean
    allowCached?: boolean
    remoteTimeoutMs?: number
  }): Promise<{ targets: BotHostTarget[]; remoteOk: boolean }> {
    await this.parts.lifecycle.load()
    // Count all listed active sessions on this host so local and remote `load.workingSessions`
    // share the same definition (starting, running, or awaiting_permission sessions).
    const selfWorking = this.deps.sessions.countWorkingSessions
      ? this.deps.sessions.countWorkingSessions()
      : [...this.core.requests.values()].filter(
          (r) => r.targetHostId === null && BOT_WORKING_STATUSES.has(r.status),
        ).length
    const selfTarget: BotHostTarget = {
      hostId: null,
      name: this.deps.hostName().trim() || os.hostname(),
      platform: this.deps.platform,
      online: true,
      self: true,
      projects: this.deps
        .projects()
        .filter((p) => !p.missing)
        .map((p) => ({ path: p.path, name: p.name })),
      agents: this.deps
        .agents()
        .filter((a) => !a.disabled && !a.uninstalled)
        .map((a) => ({
          id: a.id,
          name: a.name,
          ready:
            (a.state === 'ready' || a.state === 'available') &&
            resolveToolAgentStatus(a) === 'ready',
          mcp: a.kettuServer.runs && a.capabilities.mcpHttp !== false,
        })),
      load: { cpuPct: null, memPct: null, workingSessions: selfWorking },
    }
    if (options?.skipRemote) {
      return { targets: [selfTarget], remoteOk: true }
    }
    if (
      options?.allowCached &&
      this.remoteTargetsCacheAt > 0 &&
      this.core.now() - this.remoteTargetsCacheAt < REMOTE_TARGETS_TTL_MS
    ) {
      return { targets: [selfTarget, ...this.remoteTargetsCache], remoteOk: true }
    }
    let inFlight = this.parts.views.remoteTargetsInFlight
    if (!inFlight) {
      const epoch = this.parts.views.remoteTargetsEpoch
      const promise = this.callRemote({ kind: 'list_targets' }).finally(() => {
        if (this.parts.views.remoteTargetsInFlight?.promise === promise) {
          this.parts.views.remoteTargetsInFlight = null
        }
      })
      inFlight = { epoch, promise }
      this.parts.views.remoteTargetsInFlight = inFlight
    }
    const { epoch, promise: remoteCall } = inFlight
    let remoteRes: BotRemoteAnswer | null
    if (options?.remoteTimeoutMs && options.remoteTimeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null
      remoteRes = await Promise.race([
        remoteCall,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), options.remoteTimeoutMs)
          timer.unref?.()
        }),
      ])
      if (timer) clearTimeout(timer)
      if (remoteRes === null) {
        // Detach a timed-out probe from future callers so a hung bridge call cannot jam later
        // probes, while existing concurrent waiters keep awaiting `remoteCall` uninterrupted.
        if (this.parts.views.remoteTargetsInFlight?.promise === remoteCall) {
          this.parts.views.remoteTargetsInFlight = null
        }
        // Let the slow remote probe settle in the background and refresh the cache if it succeeds
        // and no invalidation event superseded it meanwhile.
        void remoteCall
          .then((late) => {
            if (
              this.parts.views.remoteTargetsEpoch === epoch &&
              late.ok &&
              Array.isArray(late.data)
            ) {
              this.applyRemoteTargets(late.data as BotHostTarget[], true)
            }
          })
          .catch(() => {})
        return { targets: [selfTarget, ...this.remoteTargetsCache], remoteOk: false }
      }
    } else {
      remoteRes = await remoteCall
    }
    if (!remoteRes.ok || !Array.isArray(remoteRes.data)) {
      const remotes =
        this.parts.views.remoteTargetsEpoch === epoch
          ? this.degradeCachedRemoteTargets()
          : this.remoteTargetsCache
      return { targets: [selfTarget, ...remotes], remoteOk: false }
    }
    if (this.parts.views.remoteTargetsEpoch !== epoch) {
      const remotes =
        this.remoteTargetsCache.length > 0
          ? this.remoteTargetsCache
          : (remoteRes.data as BotHostTarget[])
      return { targets: [selfTarget, ...remotes], remoteOk: true }
    }
    const remotes = this.applyRemoteTargets(remoteRes.data as BotHostTarget[], true)
    return { targets: [selfTarget, ...remotes], remoteOk: true }
  }

  /**
   * Lists the local Home Host and paired remote computers with registered projects, agents and load.
   * When `botId` is supplied, restricts the returned hosts and projects to those authorized for that Bot.
   */
  async listTargets(
    botId?: string,
    sessionId?: string,
    discoverOptions?: { skipRemote?: boolean; allowCached?: boolean; remoteTimeoutMs?: number },
  ): Promise<BotHostTarget[]> {
    const allTargets = await this.discoverAllTargets(discoverOptions)
    if (botId === undefined) return allTargets
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    return filterAuthorizedTargets(
      targetPolicy(bot),
      allTargets,
      this.parts.grants.getTemporaryGrants(bot.id, sessionId),
    )
  }

  /**
   * Lists a Bot's authorized targets together with a minimal unassigned paired host index
   * (host name/id/platform/online only -- zero projects, agents or load leaked).
   */
  async listTargetsForBot(
    botId: string,
    sessionId?: string,
    discoverOptions?: { skipRemote?: boolean; allowCached?: boolean; remoteTimeoutMs?: number },
  ): Promise<{
    bot: Bot
    authorized: BotHostTarget[]
    authorizedHosts: BotAuthorizedHost[]
    unassignedHosts: BotUnassignedHostIndex[]
    temporaryGrants: BotTemporaryGrant[]
  }> {
    const allTargets = await this.discoverAllTargets(discoverOptions)
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const grants = this.parts.grants.getTemporaryGrants(bot.id, sessionId)
    return {
      bot,
      authorized: filterAuthorizedTargets(targetPolicy(bot), allTargets, grants),
      authorizedHosts: authorizedHostsFromGrants(bot.grants),
      unassignedHosts: listUnassignedHosts(targetPolicy(bot), allTargets, grants),
      temporaryGrants: grants,
    }
  }

  /** Checks dispatch authorization without side effects so BotTools can offer JIT authorization. */
  async checkDispatchTarget(params: {
    botId: string
    sessionId?: string
    targetHostId: string | null
    projectPath: string
  }): Promise<{ bot: Bot; allTargets: BotHostTarget[]; verdict: AuthorizedBotTargetResult }> {
    const allTargets = await this.discoverAllTargets()
    const bot = this.core.bots.get(params.botId)
    if (!bot) throw notFound(`Bot ${params.botId} not found`)
    const grants = this.parts.grants.getTemporaryGrants(bot.id, params.sessionId)
    const verdict = await this.authorizeTarget(
      bot,
      params.targetHostId,
      params.projectPath,
      allTargets,
      grants,
    )
    return { bot, allTargets, verdict }
  }

  /**
   * A path on this computer as its projects hold it, through symlinks such as macOS's `/tmp`.
   * Another computer's path, or one that does not exist, stays as given.
   */
  private async canonicalTarget(targetHostId: string | null, projectPath: string): Promise<string> {
    const typed = projectPath.trim()
    if (targetHostId !== null) return typed
    return canonicalizePath(typed, this.deps.platform, realpath).catch(() => typed)
  }

  /** The path as typed and, when it differs, as this computer resolves it. */
  async targetPaths(targetHostId: string | null, projectPath: string): Promise<string[]> {
    const typed = projectPath.trim()
    const canonical = await this.canonicalTarget(targetHostId, typed)
    return canonical === typed ? [typed] : [canonical, typed]
  }

  /**
   * Checks a target through symlinks first, as registered projects are kept, then as typed, as an
   * older grant may hold it; a refusal names the resolved path.
   */
  async authorizeTarget(
    bot: Bot,
    targetHostId: string | null,
    projectPath: string,
    allTargets: readonly BotHostTarget[],
    grants?: readonly BotTemporaryGrant[],
  ): Promise<AuthorizedBotTargetResult> {
    const [first, ...rest] = await this.targetPaths(targetHostId, projectPath)
    const verdict = resolveAuthorizedTarget(
      targetPolicy(bot),
      targetHostId,
      first!,
      allTargets,
      grants,
    )
    if (verdict.ok) return verdict
    for (const candidate of rest) {
      const typed = resolveAuthorizedTarget(
        targetPolicy(bot),
        targetHostId,
        candidate,
        allTargets,
        grants,
      )
      if (!typed.ok) continue
      if (typed.source === 'extra_folder' && targetHostId === null) {
        // Prevent symlink escapes out of a granted folder while still allowing legitimate
        // symlinked granted folders and their subdirectories.
        const grantedFolders: string[] = []
        for (const grant of bot.grants) {
          if (grant.kind === 'folder' && grant.hostId === null) grantedFolders.push(grant.path)
        }
        for (const once of grants ?? []) {
          if (once.hostId === null && once.folderPaths?.length) {
            grantedFolders.push(...once.folderPaths)
          }
        }
        let contained = false
        for (const root of grantedFolders) {
          const canonicalRoot = await this.canonicalTarget(null, root)
          if (isBotPathEqualOrInside(first!, canonicalRoot, typed.host.platform)) {
            contained = true
            break
          }
        }
        if (!contained) continue
      }
      return typed
    }
    return verdict
  }

  async callRemote(call: BotRemoteCall): Promise<BotRemoteAnswer> {
    if (!this.deps.remote) {
      return { ok: false, code: 'offline', message: 'Remote host bridge is unavailable.' }
    }
    try {
      return await this.deps.remote(call)
    } catch (error) {
      return {
        ok: false,
        code: 'failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Marks active Bot main sessions dirty and notifies clients when this computer is renamed. */
  hostNameChanged(): void {
    for (const bot of this.core.bots.values()) {
      for (const sessionId of this.parts.chats.openChatSessions(bot)) {
        this.deps.sessions.markBotContextDirty?.(sessionId)
      }
    }
    this.deps.emit({ type: 'bot.targetsChanged' })
  }

  /** Handles remote host online/offline, rename, and remote session state events pushed by main. */
  async onRemoteEvent(event: BotRemoteEvent): Promise<void> {
    await this.parts.lifecycle.load()
    if (event.kind === 'host_renamed') {
      const trimmed = event.hostName.trim()
      if (trimmed) {
        this.remoteTargetsCache = this.remoteTargetsCache.map((t) =>
          t.hostId === event.hostId ? { ...t, name: trimmed } : t,
        )
      }
      this.parts.views.remoteTargetsEpoch += 1
      this.parts.views.remoteTargetsInFlight = null
      this.remoteTargetsCacheAt = 0
      this.hostNameChanged()
      return
    }
    if (event.kind === 'host_online') {
      this.remoteTargetsCache = this.remoteTargetsCache.map((t) =>
        t.hostId === event.hostId
          ? { ...t, online: true, name: event.hostName.trim() || t.name }
          : t,
      )
      this.parts.views.remoteTargetsEpoch += 1
      this.parts.views.remoteTargetsInFlight = null
      this.remoteTargetsCacheAt = 0
      await this.parts.resumes.settleCutWork(event.hostId)
      await this.parts.waits.startWaitingFor(event.hostId)
      return
    }
    if (event.kind === 'host_offline') {
      this.remoteTargetsCache = this.remoteTargetsCache.map((t) =>
        t.hostId === event.hostId ? { ...t, online: false } : t,
      )
      this.parts.views.remoteTargetsEpoch += 1
      this.parts.views.remoteTargetsInFlight = null
      this.remoteTargetsCacheAt = 0
      await this.parts.resumes.markCut(event.hostId)
      return
    }
    if (event.kind === 'session_removed') {
      await this.parts.archive.removeEndedRequestsForSession(event.hostId, event.sessionId)
      return
    }
    if (event.kind === 'session_update') {
      const request = this.parts.queries.findLatestRequestForSession(event.hostId, event.sessionId)
      if (!request) return
      // Read a newer delivery first, so the turn that reported it ends with its card.
      if (
        typeof event.deliveryAt === 'number' &&
        event.deliveryAt !== (request.delivery?.reportedAt ?? null)
      ) {
        await this.parts.deliveries.pullRemoteDelivery(request)
      }
      await this.parts.workState.applySessionState(request, event)
    }
  }

  /** The remote hosts as the latest query found them. */
  knownTargets(): BotHostTarget[] {
    return this.remoteTargetsCache
  }
}
