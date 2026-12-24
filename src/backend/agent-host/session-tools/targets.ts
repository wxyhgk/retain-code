// Finds the session a call names, here or on a paired host, by its id or its harness session id,
// and checks that an outside caller owns it.

import type { SessionSummary } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import type { HostBridgeTarget, HostBridgeRef } from '@shared/host-dispatch'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import {
  ambiguousAcpSession,
  invalid,
  mapHostError,
  notAllowed,
  notFound,
  SessionToolError,
} from './errors'
import type { SessionToolParts } from './parts'
import type { SessionToolsDeps, ToolSession } from './types'
import { summaryToToolSession } from './text'
import { callingPlugin, pluginReaches } from './plugin-caller'

export class ToolTargets {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      'botTargets' | 'dispatcher' | 'info' | 'list' | 'listAll' | 'plugins'
    >,
    private readonly parts: Pick<SessionToolParts, 'bots'>,
  ) {}

  /**
   * Resolves the optional host argument: null for the local host, else a paired host. Only with
   * `detailed` is every computer asked for its projects and agents.
   */
  resolveRemoteHost(
    host: string | null | undefined,
    requireOnline?: boolean,
    caller?: Caller,
  ): Promise<HostBridgeRef | null>
  resolveRemoteHost(
    host: string | null | undefined,
    requireOnline: boolean,
    caller: Caller,
    detailed: true,
  ): Promise<HostBridgeTarget | null>
  async resolveRemoteHost(
    host: string | null | undefined,
    requireOnline = true,
    caller?: Caller,
    detailed = false,
  ): Promise<HostBridgeRef | null> {
    if (host === undefined || host === null) return null
    const clean = host.trim()
    const lower = clean.toLowerCase()
    if (lower === '' || lower === 'local' || lower === 'self' || lower === 'this') return null
    if (!this.deps.dispatcher) {
      throw new SessionToolError(
        'not_allowed',
        'Cross-host dispatch is not available on this host.',
      )
    }
    let resolved: HostBridgeRef | HostBridgeTarget
    try {
      resolved = detailed
        ? await this.deps.dispatcher.resolveTarget(host)
        : await this.deps.dispatcher.resolveHost(host)
    } catch (error) {
      // If the host bridge timed out on a cold dispatcher cache for a Bot caller, fall back to
      // BotManager's target list (which preserves known paired hosts on discovery timeout).
      const botId = caller && !caller.external ? this.parts.bots.callerBot(caller) : null
      if (
        botId &&
        this.deps.botTargets &&
        error instanceof HostError &&
        error.code === 'not_found'
      ) {
        const botTargets = await this.deps.botTargets(botId, caller!.sessionId).catch(() => null)
        const matched =
          botTargets?.find((item) => item.hostId === clean) ??
          botTargets?.find((item) => item.name.trim().toLowerCase() === lower)
        if (matched) {
          if (matched.self) return null
          resolved = {
            hostId: matched.hostId,
            name: matched.name,
            platform: matched.platform,
            online: matched.online,
            self: false,
            projects: matched.projects,
            agents: matched.agents.map((a) => ({
              id: a.id,
              name: a.name,
              harnessId: harnessOf(a.id),
              harnessName: a.name,
              ready: a.ready,
              status: a.ready ? 'ready' : 'failed',
              mcp: a.mcp,
            })),
            load: matched.load,
          }
        } else {
          mapHostError(error)
        }
      } else {
        mapHostError(error)
      }
    }
    if (resolved.self) return null
    if (requireOnline && !resolved.online) {
      throw new SessionToolError(
        'not_allowed',
        `Host "${resolved.name}" (${resolved.hostId}) is currently offline.`,
      )
    }
    return resolved
  }

  /** 归属标识：外部 MCP 跨连接稳定使用 `starterId`，内部会话使用自身 `sessionId`。 */
  ownerId(caller: Caller): string {
    return caller.external?.starterId ?? caller.sessionId
  }

  /**
   * 外部 MCP 严格归属校验：禁止操控（发消息/停止/改名/归档）用户已有的非外部会话。
   * A plugin's call got here by the permission to control the user's sessions, so those it may.
   */
  ensureExternalOwnership(caller: Caller, session: ToolSession, action: string): void {
    if (!caller.external) return
    if (callingPlugin(caller) !== null) {
      if (!pluginReaches(this.deps.plugins?.(), session.id)) throw notFound(session.id)
      return
    }
    if (session.startedBy !== caller.external.starterId) {
      throw notAllowed(
        `External MCP can only ${action} sessions it started, not existing user sessions. ` +
          'Start a new session with start_session first.',
      )
    }
  }

  /** 外部 MCP 远端会话严格归属校验：仅允许操控外部 MCP 自己发起的远端会话。 */
  private ensureExternalRemoteOwnership(
    caller: Caller,
    hostId: string,
    targetId: string,
    action: string,
  ): void {
    if (!caller.external || caller.external.transport === 'plugin') return
    if (!this.deps.dispatcher?.isRemoteStartedBy(caller.external.starterId, hostId, targetId)) {
      throw notAllowed(
        `External MCP can only ${action} remote sessions it started, not existing user sessions.`,
      )
    }
  }

  /** Finds a local target session in any project, not only the caller's. */
  localTarget(caller: Caller, sessionId: string | undefined): ToolSession {
    if (sessionId === undefined && caller.external) {
      throw invalid('id is required: this caller has no session of its own.')
    }
    const targetId = sessionId ?? caller.sessionId
    const direct = this.deps.info(targetId)
    if (direct) return direct
    if (sessionId !== undefined) {
      const fallback = this.resolveLocalByAcpSessionId(caller, targetId)
      if (fallback) return fallback
    }
    throw notFound(targetId)
  }

  /**
   * Resolves a local session by its underlying harness `acpSessionId` when no Kettu `session.id`
   * matched directly, restricted strictly to sessions visible to `caller`.
   */
  private resolveLocalByAcpSessionId(caller: Caller, acpSessionId: string): ToolSession | null {
    const rawCandidates = this.deps.listAll
      ? this.deps.listAll()
      : this.deps.list
        ? this.deps.list(caller.project)
        : []
    if (rawCandidates.length === 0) return null
    const botId = this.parts.bots.callerBot(caller)
    const seen = new Set<string>()
    const matches: ToolSession[] = []
    for (const candidate of rawCandidates) {
      if (seen.has(candidate.id)) continue
      seen.add(candidate.id)
      if (candidate.origin === 'subagent') continue
      if (!candidate.acpSessionId || candidate.acpSessionId !== acpSessionId) continue
      const live = this.deps.info(candidate.id)
      if (!live || live.origin === 'subagent') continue
      if (botId && !this.parts.bots.listedForBot(caller, botId, live, null)) continue
      matches.push(live)
    }
    if (matches.length === 0) return null
    if (matches.length > 1) throw ambiguousAcpSession(acpSessionId, matches)
    return matches[0]!
  }

  /**
   * Resolves a remote session by its underlying harness `acpSessionId` when no direct Kettu
   * `session.id` matched on `remoteHost`, restricted strictly to sessions visible to `caller`.
   */
  async resolveRemoteByAcpSessionId(
    caller: Caller,
    remoteHost: HostBridgeRef,
    acpSessionId: string,
  ): Promise<string | null> {
    if (!remoteHost.hostId || !this.deps.dispatcher?.listRemoteSessions) return null
    let summaries: SessionSummary[]
    try {
      summaries = await this.deps.dispatcher.listRemoteSessions(remoteHost.hostId)
    } catch (error) {
      mapHostError(error)
    }
    const visibleSummaries = summaries.filter((s) => s.origin !== 'subagent')
    if (visibleSummaries.some((s) => s.id === acpSessionId)) return null
    const ownerId = this.ownerId(caller)
    const botId = this.parts.bots.callerBot(caller)
    const matches: ToolSession[] = []
    for (const summary of visibleSummaries) {
      if (!summary.acpSessionId || summary.acpSessionId !== acpSessionId) continue
      const session = summaryToToolSession(
        summary,
        this.deps.dispatcher.isRemoteStartedBy(ownerId, remoteHost.hostId, summary.id),
        ownerId,
      )
      if (botId && !this.parts.bots.listedForBot(caller, botId, session, remoteHost)) continue
      matches.push(session)
    }
    if (matches.length === 0) return null
    if (matches.length > 1) throw ambiguousAcpSession(acpSessionId, matches)
    return matches[0]!.id
  }

  /** Resolves an external MCP remote target (including `acpSessionId` fallback) and enforces ownership. */
  async resolveRemoteExternalTarget(
    caller: Caller,
    remoteHost: HostBridgeRef,
    targetId: string,
    action: string,
  ): Promise<string> {
    let resolvedId = targetId
    if (
      caller.external &&
      remoteHost.hostId &&
      !this.deps.dispatcher?.isRemoteStartedBy(
        caller.external.starterId,
        remoteHost.hostId,
        targetId,
      )
    ) {
      const fallback = await this.resolveRemoteByAcpSessionId(caller, remoteHost, targetId)
      if (fallback) resolvedId = fallback
    }
    this.ensureExternalRemoteOwnership(caller, remoteHost.hostId!, resolvedId, action)
    if (callingPlugin(caller) !== null) {
      const { session } = await this.parts.bots.inspectForBot(remoteHost, resolvedId, caller)
      if ((session.origin ?? 'user') !== 'user' || session.botId) throw notFound(resolvedId)
    }
    return resolvedId
  }

  /**
   * Runs a remote session operation against `targetId`, falling back once to a unique visible
   * `acpSessionId` match on `remoteHost` if the direct Kettu `session.id` lookup returned not_found.
   */
  async withRemoteNotFoundFallback<T>(
    caller: Caller,
    remoteHost: HostBridgeRef,
    targetId: string,
    fn: (resolvedId: string) => Promise<T>,
  ): Promise<{ id: string; value: T }> {
    try {
      return { id: targetId, value: await fn(targetId) }
    } catch (error) {
      if (error instanceof HostError && error.code === 'not_found') {
        const fallback = await this.resolveRemoteByAcpSessionId(caller, remoteHost, targetId)
        if (fallback && fallback !== targetId) {
          return { id: fallback, value: await fn(fallback) }
        }
      }
      throw error
    }
  }

  /** 探测已配对远端目标会话的精简视图（用于权限与归档态判断）。 */
  async inspectRemoteSessionInfo(
    remoteHost: HostBridgeRef,
    targetId: string,
    ownerId: string,
  ): Promise<ToolSession> {
    try {
      const inspected = await this.deps.dispatcher!.inspectRemoteSession(
        remoteHost.hostId!,
        targetId,
      )
      return summaryToToolSession(
        inspected.summary,
        this.deps.dispatcher!.isRemoteStartedBy(ownerId, remoteHost.hostId!, targetId),
        ownerId,
      )
    } catch (error) {
      mapHostError(error)
    }
  }
}
