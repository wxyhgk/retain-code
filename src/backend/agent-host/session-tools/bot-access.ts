// What a Bot's sessions may see and do with the user's sessions: the Bot behind a caller, its grant
// on a session and the check of each action.

import type { BotGrantLevel } from '@shared/bots'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import type { Caller } from '../artifacts/tools'
import type { SessionToolsDeps, ToolMode, ToolSession } from './deps'
import { mapHostError, notAllowed } from './errors'
import type { SessionToolParts } from './parts'
import { titleOf } from './results'
import { botReach, summaryToToolSession } from './rules'

export class BotAccess {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'botIdOfSession'
      | 'botUserSessionLevel'
      | 'dispatcher'
      | 'info'
      | 'isOwnerDirectBot'
      | 'requestBotGrant'
    >,
    private readonly parts: Pick<SessionToolParts, 'targets'>,
  ) {}

  /** The Bot the caller belongs to, whose reach the tools limit; null for any other session. */
  callerBot(caller: Caller): string | null {
    return this.deps.botIdOfSession?.(caller.sessionId) ?? null
  }

  /** Whether the caller is a personal owner-direct `bot_main` chat (never external channels/webhooks/work). */
  isOwnerDirectBot(caller: Caller): boolean {
    return this.deps.isOwnerDirectBot?.(caller.sessionId) === true
  }

  /** A remote session as a Bot's checks see it, with its mode. */
  async inspectForBot(
    remoteHost: HostBridgeTarget,
    targetId: string,
    caller: Caller,
  ): Promise<{ session: ToolSession; mode: ToolMode | null }> {
    try {
      const { id: resolvedId, value: inspected } =
        await this.parts.targets.withRemoteNotFoundFallback(caller, remoteHost, targetId, (sid) =>
          this.deps.dispatcher!.inspectRemoteSession(remoteHost.hostId!, sid),
        )
      return {
        session: summaryToToolSession(
          inspected.summary,
          this.deps.dispatcher!.isRemoteStartedBy(caller.sessionId, remoteHost.hostId!, resolvedId),
          caller.sessionId,
        ),
        mode: inspected.mode,
      }
    } catch (error) {
      mapHostError(error)
    }
  }

  /** Whether a Bot's list shows the session: its own, or the user's in a granted project. */
  listedForBot(
    caller: Caller,
    botId: string,
    session: ToolSession,
    remoteHost: HostBridgeTarget | null,
  ): boolean {
    const ownerDirect = this.isOwnerDirectBot(caller)
    const reach = botReach(session, botId, remoteHost ? undefined : (id) => this.deps.info(id), {
      allowArchivedUser: ownerDirect,
    })
    if (reach !== 'user') return reach === 'own'
    const level = this.botLevelFor(caller, session, remoteHost)
    if (level === null) return false
    if (session.archived && level === 'read') return false
    return true
  }

  botLevelFor(
    caller: Caller,
    session: ToolSession,
    remoteHost: HostBridgeTarget | null,
  ): BotGrantLevel | null {
    return (
      this.deps.botUserSessionLevel?.(caller.sessionId, {
        hostId: remoteHost?.hostId ?? null,
        projectPath: session.projectOwner ?? session.projectPath,
        ...(remoteHost ? { platform: remoteHost.platform } : {}),
      }) ?? null
    )
  }

  /**
   * Checks that a Bot's session may `read` or `send` to the target, or `manage` it (stop, archive,
   * rename); a user's session in a project without a grant asks with the missing-grant card.
   * Returns the Bot's level for one of the user's sessions, null for one of its own.
   */
  async guardBot(
    caller: Caller,
    botId: string,
    session: ToolSession,
    remoteHost: HostBridgeTarget | null,
    action: 'read' | 'send' | 'manage',
    wanted: BotGrantLevel = 'read',
  ): Promise<BotGrantLevel | null> {
    const ownerDirect = this.isOwnerDirectBot(caller)
    const reach = botReach(session, botId, remoteHost ? undefined : (id) => this.deps.info(id), {
      allowArchivedUser: ownerDirect,
    })
    if (reach === 'own') return null
    if (reach === 'none') {
      throw notAllowed(
        session.archived && !session.botId && (session.origin ?? 'user') === 'user'
          ? "That session is archived; only an owner-direct Bot with write/commands/full project access can reach the user's archived sessions."
          : "A Bot reaches only its own sessions and the user's own sessions in projects it is granted; that session is neither.",
      )
    }
    if (action === 'manage' && !ownerDirect) {
      throw notAllowed(
        "Only an owner-direct Bot conversation with non-read project access can stop, archive, unarchive or rename the user's sessions.",
      )
    }
    const level = this.botLevelFor(caller, session, remoteHost)
    const projectPath = session.projectOwner ?? session.projectPath
    const where = remoteHost ? ` on "${remoteHost.name}"` : ''
    if (level !== null) {
      if (action === 'manage' && level === 'read') {
        throw notAllowed(
          `This Bot only holds a read-only grant for ${projectPath}${where}; managing user sessions requires write, commands, or full access.`,
        )
      }
      if (session.archived && level === 'read') {
        throw notAllowed(
          `This Bot only holds a read-only grant for ${projectPath}${where} and cannot access archived user sessions.`,
        )
      }
      return level
    }
    const denied =
      `This Bot holds no grant for the project ${projectPath}${where}, so the user's sessions ` +
      'there are out of its reach.'
    if (!this.deps.requestBotGrant) throw notAllowed(denied)
    const desired = action === 'manage' && wanted === 'read' ? 'write' : wanted
    const refused = await this.deps.requestBotGrant(
      caller.sessionId,
      { hostId: remoteHost?.hostId ?? null, projectPath },
      desired,
      action === 'read'
        ? `Read the session "${titleOf(session)}"`
        : action === 'manage'
          ? `Manage the session "${titleOf(session)}"`
          : `Send a message to the session "${titleOf(session)}"`,
    )
    if (refused !== null) throw notAllowed(refused)
    const granted = this.botLevelFor(caller, session, remoteHost)
    if (granted === null) throw notAllowed(denied)
    if (action === 'manage' && granted === 'read') {
      throw notAllowed(
        `This Bot only holds a read-only grant for ${projectPath}${where}; managing user sessions requires write, commands, or full access.`,
      )
    }
    if (session.archived && granted === 'read') {
      throw notAllowed(
        `This Bot only holds a read-only grant for ${projectPath}${where} and cannot access archived user sessions.`,
      )
    }
    return granted
  }
}
