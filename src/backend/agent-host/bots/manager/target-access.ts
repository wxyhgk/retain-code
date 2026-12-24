// Asking for and granting a Bot access to a target: folders inspected, projects registered and
// grants applied.

import type { Project } from '@shared/agent-host'
import type {
  BotCheckFolderResult,
  BotGrantLevel,
  BotHostProjectMode,
  BotHostTarget,
} from '@shared/bots'
import { HostError } from '../../errors'
import type { BotParts } from './parts'
import type { BotManagerDeps, BotTargetAccessCardDraft } from '../manager-deps'

export class BotTargetAccess {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'platform'>,
    private readonly parts: Pick<BotParts, 'targetsUnit'>,
  ) {}

  /** Prepares the local UI authorization card draft for an unassigned host or project request. */
  inspectTargetAccess(params: {
    botId: string
    sessionId: string
    hostId: string | null
    projectPath?: string | null
    reason: string
    /** Level the work needs; read-only when absent. */
    level?: BotGrantLevel
    /** A plain folder, checked to exist and be safe, asked for as a folder grant. */
    folder?: { path: string; name: string }
  }): Promise<
    | { kind: 'denied'; reason: string }
    | {
        kind: 'already_authorized'
        host: BotHostTarget
        projects: { path: string; name: string }[]
        level: BotGrantLevel
      }
    | { kind: 'ask'; card: BotTargetAccessCardDraft }
  > {
    return this.parts.targetsUnit.inspectTargetAccess(params)
  }

  /**
   * Validates a local folder path for explicit user-confirmed sidebar project registration
   * (`register_project`); the tool applies it directly only in Full access and Auto.
   */
  inspectRegisterProject(params: {
    botId: string
    path: string
    reason: string
    level?: BotGrantLevel
  }): Promise<
    | { kind: 'denied'; reason: string }
    | { kind: 'already_registered'; project: Project }
    | { kind: 'ask'; card: BotTargetAccessCardDraft }
  > {
    return this.parts.targetsUnit.inspectRegisterProject(params)
  }

  /**
   * Validates one or more local project paths for explicit user-confirmed sidebar project
   * unregistration (`unregister_project`). Never auto-unregisters, never touches files on disk,
   * and never deletes existing session history.
   */
  inspectUnregisterProjects(params: {
    botId: string
    paths: readonly string[]
    reason: string
    cleanupGrants?: boolean
  }): Promise<
    | { kind: 'denied'; reason: string }
    | { kind: 'not_registered'; missingPaths: string[] }
    | { kind: 'ask'; card: BotTargetAccessCardDraft; notRegistered: string[] }
  > {
    return this.parts.targetsUnit.inspectUnregisterProjects(params)
  }

  /**
   * Unregisters user-confirmed local sidebar projects without deleting disk directories or
   * existing session history, and optionally removes matching standalone local `project` grants
   * on the requesting Bot (never altering `computer`, `folder`, remote, or peer Bots' grants).
   */
  applyUnregisterProjects(params: {
    botId: string
    projectPaths: readonly string[]
    cleanupGrants?: boolean
  }): Promise<{
    hostName: string
    removedProjects: { path: string; name: string }[]
    alreadyGone: string[]
    removedGrantCount: number
  }> {
    return this.parts.targetsUnit.applyUnregisterProjects(params)
  }

  /** Applies an approved "allow_once" (ephemeral) or "allow_permanent" (persisted) target grant. */
  applyTargetAccessGrant(params: {
    botId: string
    sessionId: string
    hostId: string | null
    decision: 'allow_once' | 'allow_permanent'
    projectMode: BotHostProjectMode
    projectPaths: string[]
    /** Level the user allowed; read-only when absent. */
    level?: BotGrantLevel
    /** "Just this once" for one dispatch the caller makes next, so nothing is kept. */
    oneDispatch?: boolean
    /** The plain folder the card asked for; the grant is that folder alone. */
    folder?: { path: string; name: string }
    /** True when the user explicitly chose "Add as project & allow" on an unregistered local folder. */
    registerProject?: boolean
  }): Promise<{
    host: BotHostTarget
    projectMode: BotHostProjectMode
    unlockedProjects: { path: string; name: string }[]
    level: BotGrantLevel
    promotedProject?: boolean
  }> {
    return this.parts.targetsUnit.applyTargetAccessGrant(params)
  }

  /**
   * Reconciles all Bots' local `folder` grants against registered sidebar projects: any exact
   * path (or realpath) match upgrades cleanly to a `project` grant at the same level, or drops
   * the redundant `folder` grant when an equal-or-higher local `computer` grant already covers
   * the project. Parent-directory folder grants are never altered, and removing a project never
   * downgrades an existing `project` grant back to `folder`.
   */
  reconcileRegisteredProjects(
    projects?: readonly Project[],
    options?: { excludeBotId?: string; silent?: boolean },
  ): Promise<void> {
    return this.parts.targetsUnit.reconcileRegisteredProjects(projects, options)
  }

  /**
   * Validates that a local or remote extra folder exists, is a directory, and passes all
   * high-risk system/secret/root safety rules without adding it to the sidebar project list.
   */
  checkFolder(params: { hostId: string | null; path: string }): Promise<BotCheckFolderResult> {
    return this.parts.targetsUnit.checkFolder(params)
  }

  /** Enforces symlink-safe realpath and containment checks on local extra folders right before dispatch (TOCTOU guard). */
  async assertLocalExtraFolderSafeAtDispatch(
    folderPath: string,
    authorizingRoots?: readonly string[],
  ): Promise<string> {
    const check = await this.parts.targetsUnit.checkFolder({ hostId: null, path: folderPath })
    if (!check.ok) {
      throw new HostError('forbidden', check.reason)
    }
    if (authorizingRoots && authorizingRoots.length > 0) {
      const contained = await this.parts.targetsUnit.isCanonicalPathContainedInRoots(
        check.path,
        authorizingRoots,
        this.deps.platform,
      )
      if (!contained) {
        throw new HostError(
          'forbidden',
          `Path "${folderPath}" resolves outside the authorized root via symlink.`,
        )
      }
    }
    return check.path
  }
}
