// The hooks and MCP servers a project brings, used only once the user allowed them: the card that
// asks, the answers kept for the folder, and the notice of what was skipped.

import { ALREADY_ANSWERED, type Project } from '@shared/agent-host'
import type {
  AllowProjectConfigResult,
  ProjectConfigConsentRow,
  TrustGeminiFolderResult,
} from '@shared/project-config-consent'
import type { ProjectMcpOverview } from '@shared/project-mcp-view'
import type { FromDevice, ProjectMcpDecision } from '@shared/thread'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

export class SessionProjectConfig {
  constructor(
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'projectGate'>,
  ) {}

  /**
   * A window's or a device's answer to a card holding its folder's own servers and settings. The
   * first one counts: it is kept for the folder, settles every card of the folder it answers in
   * full, and every session of the folder lets go of its agent once idle, so its next attach
   * takes up what the user allowed.
   */
  answerProjectMcp(
    sessionId: string,
    entryId: string,
    decision: ProjectMcpDecision,
    device?: FromDevice,
  ): Promise<void> {
    return this.parts.projectGate.answerProjectMcp(sessionId, entryId, decision, device)
  }

  /** Lists all folders with recorded project config authorization decisions for Settings. */
  listProjectConfigConsents(
    projects: readonly Pick<Project, 'path' | 'name' | 'folders'>[],
  ): ProjectConfigConsentRow[] {
    return this.parts.projectGate.listProjectConfigConsents(projects)
  }

  /**
   * Reads the MCP servers declared by `projectPath`'s own config files (`.mcp.json`, etc.) along
   * with their recorded `#4367` authorization decisions. Secret values are stripped before returning.
   */
  inspectProjectMcp(projectPath: string): Promise<ProjectMcpOverview> {
    return this.parts.projectGate.inspectProjectMcp(projectPath)
  }

  /** Switches previously skipped project config decisions in `folder` to allowed and reattaches. */
  allowProjectConfigFolder(folder: string): void {
    this.parts.projectGate.allowProjectConfigFolder(folder)
  }

  /** Resets all recorded project config authorization decisions for `folder` so next attach asks fresh. */
  resetProjectConfigFolder(folder: string): void {
    this.parts.projectGate.resetProjectConfigFolder(folder)
  }

  /**
   * One-click allow & reload from a session's skipped-config banner: allows skipped decisions for
   * the session's folder, clears the notice, and releases/reopens the session so project config loads.
   */
  allowSessionProjectConfig(sessionId: string): Promise<AllowProjectConfigResult> {
    return this.parts.projectGate.allowSessionProjectConfig(sessionId)
  }

  /**
   * Marks the current Gemini CLI session's folder as `TRUST_FOLDER` in Gemini CLI's
   * `trustedFolders.json`, reattaches the session (or queues idle release if mid-turn), and
   * optionally retries applying a permission mode option once reattached.
   */
  trustGeminiFolder(
    sessionId: string,
    retryOption?: { optionId: string; value: string | boolean },
  ): Promise<TrustGeminiFolderResult> {
    return this.parts.projectGate.trustGeminiFolder(sessionId, retryOption)
  }

  /**
   * An answer to a card of an older version that held a folder's hooks alone; none is open any
   * more, since such a card is no longer made and an open one ended with its session.
   */
  answerProjectHooks(sessionId: string, entryId: string): void {
    this.core.recordOf(sessionId)
    const entry = this.core.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind === 'project_hooks' && entry.decision !== null) {
      throw new HostError('not_found', t('session.waiting.hooks.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    throw notFound(t('session.waiting.hooks.gone'))
  }
}
