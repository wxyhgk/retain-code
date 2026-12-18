// The hooks and MCP servers a project brings, used only once the user allowed them: the card that
// asks, the answers kept for the folder, and the notice of what was skipped.

import { ALREADY_ANSWERED, type Project } from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import {
  sameProjectConfigSkipped,
  sortProjectConfigConsents,
  summarizeFolderConsent,
  type AllowProjectConfigResult,
  type ProjectConfigConsentRow,
  type ProjectConfigSkippedView,
  type TrustGeminiFolderResult,
} from '@shared/project-config-consent'
import type { ProjectDeclaredMcpServer, ProjectMcpOverview } from '@shared/project-mcp-view'
import {
  harnessOf,
  type DeclaredHook,
  type DeclaredItem,
  type FromDevice,
  type ProjectMcpDecision,
  type ProjectMcpEntry,
} from '@shared/thread'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { canonicalizePath, folderName, pathKey } from '../../../common/node/paths'
import { agentEntryBefore } from '../artifacts/entries'
import { HELPER_SETTINGS } from '../claude/project-hooks'
import type { ProjectHooksGate } from '../connection'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import type { AnsweredServer } from '../projects/project-mcp'
import {
  folderHandOff,
  folderServers,
  type FolderDeclared,
  type FolderNotice,
  type FolderServer,
  type FolderSettings,
} from '../projects/project-settings'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { workDir } from './records'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

const PROJECT_ALLOWED_REASON = "the folder's own settings allowed"

const GEMINI_FOLDER_TRUSTED_REASON = 'the folder was trusted in Gemini CLI'

const PROJECT_CONFIG_CHANGED_REASON = "the folder's project config authorization changed"

const MAX_SKIPPED_PREVIEW_FILES = 5

/** Builds the ephemeral skipped-config view for a session, or null when nothing is skipped. */
function buildProjectConfigSkipped(
  folder: string,
  skippedServers: readonly FolderServer[],
  skippedSettings: FolderSettings | null,
  claudeHooksSkipped: boolean,
): ProjectConfigSkippedView | null {
  const settings = skippedSettings !== null || claudeHooksSkipped
  const mcpCount = skippedServers.length
  if (!settings && mcpCount === 0) return null
  const files = [
    ...new Set([
      ...(skippedSettings?.files ?? []),
      ...skippedServers.flatMap((server) => server.files),
      ...(claudeHooksSkipped ? ['.claude/settings.json'] : []),
    ]),
  ].slice(0, MAX_SKIPPED_PREVIEW_FILES)
  return {
    folder,
    settings,
    mcpCount,
    ...(files.length > 0 ? { files } : {}),
  }
}

/** What an attach hands on of what the session's folder declares. */
interface ProjectState {
  servers: FolderServer[]
  trusted: boolean
  declared: string[]
}

/** What a card for a folder asks about: servers by digest, and one harness's settings. */
interface ProjectAsk {
  servers: FolderServer[]
  settings: FolderSettings | null
  files: string[]
  /** The servers the harness runs itself once the folder's settings may apply. */
  selfRun?: string[]
}

/** A session's open card for its folder, with what its answer is kept for. */
interface ProjectCard {
  entryId: string
  folder: string
  servers: AnsweredServer[]
  settings: { harness: HarnessId; digest: string } | null
}

const CLAUDE_HELPERS: ReadonlySet<string> = new Set(HELPER_SETTINGS)

/** A Claude Code hook, helper command or variable as the folder's card lists it. */
function hookItem(hook: DeclaredHook): DeclaredItem {
  if (hook.event === 'env') return { kind: 'env', target: hook.target }
  if (CLAUDE_HELPERS.has(hook.event)) {
    return { kind: 'command', target: `${hook.event}: ${hook.target}` }
  }
  return { kind: 'hook', target: hook.target ? `${hook.event}: ${hook.target}` : hook.event }
}

export class SessionProjectConfig {
  /** Each session's card holding its folder's own servers and settings while it waits. */
  private readonly projectCards = new Map<string, ProjectCard>()
  /** The digest of what each session's notice last named. */
  private readonly projectNotices = new Map<string, string>()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'diagnostics'
      | 'folderDeclared'
      | 'onProjectConfigConsentsChanged'
      | 'platform'
      | 'prepared'
      | 'projectHooks'
      | 'projectMcp'
      | 'trustGeminiFolder'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'config' | 'connection' | 'failures' | 'prepared' | 'projects' | 'promptPrefixes' | 'release'
    >,
  ) {}

  /**
   * What the session's folder declares for itself as this attach hands it on: the servers of its
   * files the user let start, which Kettu runs; whether the harness may load the folder's own
   * settings; and the names its files declare that the harness must not start itself. Whatever
   * nobody answered for waits for the user in the session's thread and stays held meanwhile.
   */
  async projectState(sessionId: string, record: SessionRecord): Promise<ProjectState> {
    const none: ProjectState = { servers: [], trusted: false, declared: [] }
    const read = this.deps.folderDeclared
    const answers = this.deps.projectMcp
    if (!read || !answers) return none
    const cwd = workDir(record)
    let declared: FolderDeclared
    try {
      declared = await read(cwd, record.agentId)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read what ${cwd} declares: ${(error as Error).message}`,
      )
      return none
    }
    const folder = await this.folderKey(cwd)
    const { settings } = declared
    const hooks = this.deps.projectHooks
    const settingsAllowed =
      settings && hooks ? hooks.allowed(folder, settings.digest, settings.harness) : null
    const plan = folderHandOff(
      declared,
      (server) => answers.allowed(folder, server),
      settingsAllowed,
    )
    if (plan.unanswered.length > 0 || plan.askSettings) {
      this.askProject(sessionId, folder, {
        servers: plan.unanswered,
        settings: plan.askSettings,
        files: [
          ...plan.unanswered.flatMap((server) => server.files),
          ...(plan.askSettings?.files ?? []),
        ],
        selfRun: plan.selfRun,
      })
    }
    if (declared.notice) this.noticeProject(sessionId, declared.notice)
    const live = this.core.live.get(sessionId)
    if (live) {
      if (
        harnessOf(record.agentId) === 'claude-code' &&
        !hooks?.hasSkipped(folder, 'claude-code')
      ) {
        live.skippedClaudeHooks = false
      }
      this.setProjectConfigSkipped(
        live,
        buildProjectConfigSkipped(
          folder,
          plan.skippedServers,
          plan.skippedSettings,
          live.skippedClaudeHooks,
        ),
      )
    }
    return { servers: plan.servers, trusted: plan.trusted, declared: declared.harnessServers }
  }

  /**
   * Names, once in the session, what its folder makes a harness with no switch for it run on the
   * first message, which goes out as usual; again only once that changes.
   */
  private noticeProject(sessionId: string, notice: FolderNotice): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    const shown = this.projectNotices.get(sessionId)
    if (shown === notice.digest) return
    const earlier = live.thread.order.some((id) => {
      const entry = live.thread.byId[id]
      return entry?.kind === 'project_mcp' && entry.notice === true
    })
    this.projectNotices.set(sessionId, notice.digest)
    // After a restart only a change shows it again.
    if (shown === undefined && earlier) return
    const entry: ProjectMcpEntry = {
      kind: 'project_mcp',
      id: this.core.nextId(live),
      servers: notice.servers,
      items: notice.items,
      files: notice.files,
      notice: true,
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
  }

  /** Lets the user answer, in the session's thread, for the hooks its folder's settings declare. */
  projectHooksGate(sessionId: string): ProjectHooksGate | undefined {
    const answers = this.deps.projectHooks
    if (!answers) return undefined
    return {
      hold: async (cwd, hooks) => {
        const folder = await this.folderKey(cwd)
        const allowed = answers.allowed(folder, hooks.digest)
        if (allowed === null) {
          this.askProject(sessionId, folder, {
            servers: [],
            settings: {
              harness: 'claude-code',
              digest: hooks.digest,
              items: hooks.hooks.map(hookItem),
              files: [],
            },
            files: ['.claude/settings.json'],
          })
        } else {
          const live = this.core.live.get(sessionId)
          if (live) {
            live.skippedClaudeHooks = allowed === false
            if (allowed === false) {
              const current = live.thread.session.projectConfigSkipped ?? null
              const files = [
                ...new Set([...(current?.files ?? []), '.claude/settings.json']),
              ].slice(0, MAX_SKIPPED_PREVIEW_FILES)
              this.setProjectConfigSkipped(live, {
                folder,
                settings: true,
                mcpCount: current?.folder === folder ? current.mcpCount : 0,
                ...(files.length > 0 ? { files } : {}),
              })
            }
          }
        }
        return allowed !== true
      },
      held: async (cwd, hooks) => answers.allowed(await this.folderKey(cwd), hooks.digest) !== true,
    }
  }

  /**
   * The key the user's answers about a folder's MCP servers and hooks are kept by: a session's
   * worktree shares its project's, as switching branches in the project's folder would.
   */
  private async folderKey(folder: string): Promise<string> {
    const platform = this.deps.platform
    let canonical: string
    try {
      canonical = await canonicalizePath(folder, platform, realpath)
    } catch {
      canonical = folder
    }
    return pathKey(this.parts.projects.worktreeProject(canonical) ?? canonical, platform)
  }

  /**
   * The session's folder declares servers or settings nobody answered for: one card asks the user
   * for the folder, taking up what a later start of the session finds too.
   */
  private askProject(sessionId: string, folder: string, ask: ProjectAsk): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    const card = this.projectCards.get(sessionId)
    const open = card ? live.thread.byId[card.entryId] : undefined
    if (card?.folder === folder && open?.kind === 'project_mcp' && open.decision === null) {
      const known = new Set(card.servers.map((server) => server.digest))
      const added = ask.servers.filter((server) => !known.has(server.digest))
      const settings =
        ask.settings && ask.settings.digest !== card.settings?.digest ? ask.settings : null
      if (added.length === 0 && !settings) return
      card.servers.push(...added.map(({ name, digest }) => ({ name, digest })))
      if (settings) card.settings = { harness: settings.harness, digest: settings.digest }
      const selfRun = [...new Set([...(open.selfRun ?? []), ...(ask.selfRun ?? [])])]
      const changes = {
        servers: [...open.servers, ...added.map(({ name, target }) => ({ name, target }))],
        items: settings ? settings.items : (open.items ?? []),
        files: [...new Set([...(open.files ?? []), ...ask.files])],
        ...(selfRun.length > 0 ? { selfRun } : {}),
      }
      this.core.emit(live, [{ op: 'entry.update', id: card.entryId, changes }])
      return
    }
    const entry: ProjectMcpEntry = {
      kind: 'project_mcp',
      id: this.core.nextId(live),
      servers: ask.servers.map(({ name, target }) => ({ name, target })),
      items: ask.settings?.items ?? [],
      files: [...new Set(ask.files)],
      ...(ask.selfRun && ask.selfRun.length > 0 ? { selfRun: ask.selfRun } : {}),
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    this.projectCards.set(sessionId, {
      entryId: entry.id,
      folder,
      servers: ask.servers.map(({ name, digest }) => ({ name, digest })),
      settings: ask.settings
        ? { harness: ask.settings.harness, digest: ask.settings.digest }
        : null,
    })
    this.core.emit(live, [{ op: 'entry.add', entry }])
  }

  /**
   * The session is no longer live: its card still waiting goes unanswered, and the session's next
   * start asks again.
   */
  dropCard(live: Live): void {
    const card = this.projectCards.get(live.id)
    const waiting = card ? live.thread.byId[card.entryId] : undefined
    if (card && waiting?.kind === 'project_mcp' && waiting.decision === null) {
      this.core.emit(live, [
        { op: 'entry.update', id: card.entryId, changes: { decision: 'timeout' } },
      ])
    }
    this.projectCards.delete(live.id)
  }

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
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'project_mcp') throw notFound(t('session.waiting.mcp.gone'))
    if (entry.decision !== null) {
      throw new HostError('not_found', t('session.waiting.mcp.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    const card = this.projectCards.get(sessionId)
    const answers = this.deps.projectMcp
    if (card?.entryId !== entryId || !answers) throw notFound(t('session.waiting.mcp.gone'))
    answers.answer(card.folder, card.servers, decision)
    if (card.settings) {
      this.deps.projectHooks?.answer(
        card.folder,
        card.settings.digest,
        decision,
        card.settings.harness,
      )
    }
    const settled = (other: ProjectCard): boolean =>
      other.servers.every((server) => answers.allowed(other.folder, server) !== null) &&
      (!other.settings ||
        this.deps.projectHooks?.allowed(
          other.folder,
          other.settings.digest,
          other.settings.harness,
        ) !== null)
    for (const [id, other] of [...this.projectCards]) {
      if (other.folder !== card.folder) continue
      const otherLive = this.core.live.get(id)
      const waiting = otherLive?.thread.byId[other.entryId]
      if (!otherLive || waiting?.kind !== 'project_mcp' || waiting.decision !== null) {
        this.projectCards.delete(id)
        continue
      }
      if (!settled(other)) continue
      this.projectCards.delete(id)
      const changes = { decision, ...(device ? { device } : {}) }
      this.core.emit(otherLive, [{ op: 'entry.update', id: other.entryId, changes }])
    }
    this.deps.onProjectConfigConsentsChanged?.({ folder: card.folder, action: 'answer' })
    void this.refreshFolderSkippedState(card.folder)
    if (decision !== 'skip') void this.reattachFolder(card.folder)
  }

  /** Lists all folders with recorded project config authorization decisions for Settings. */
  listProjectConfigConsents(
    projects: readonly Pick<Project, 'path' | 'name' | 'folders'>[],
  ): ProjectConfigConsentRow[] {
    const mcpFolders = this.deps.projectMcp?.snapshot() ?? {}
    const hooksFolders = this.deps.projectHooks?.snapshot() ?? {}
    const allFolders = new Set([...Object.keys(mcpFolders), ...Object.keys(hooksFolders)])
    if (allFolders.size === 0) return []

    const platform = this.deps.platform
    const projectByKey = new Map<string, { path: string; name: string }>()
    for (const project of projects) {
      const mainKey = pathKey(project.path, platform)
      if (!projectByKey.has(mainKey)) {
        projectByKey.set(mainKey, { path: project.path, name: project.name })
      }
      for (const extra of project.folders ?? []) {
        const extraKey = pathKey(extra, platform)
        if (!projectByKey.has(extraKey)) {
          projectByKey.set(extraKey, { path: extra, name: folderName(extra, platform) })
        }
      }
    }

    const rows: ProjectConfigConsentRow[] = []
    for (const folder of allFolders) {
      const summary = summarizeFolderConsent(
        Object.hasOwn(mcpFolders, folder) ? mcpFolders[folder] : undefined,
        Object.hasOwn(hooksFolders, folder) ? hooksFolders[folder] : undefined,
      )
      if (!summary) continue
      const matched = projectByKey.get(folder)
      const displayPath = matched?.path ?? folder
      const displayName = matched?.name ?? folderName(displayPath, platform)
      rows.push({
        folder,
        path: displayPath,
        name: displayName,
        ...summary,
      })
    }
    return sortProjectConfigConsents(rows)
  }

  /**
   * Reads the MCP servers declared by `projectPath`'s own config files (`.mcp.json`, etc.) along
   * with their recorded `#4367` authorization decisions. Secret values are stripped before returning.
   */
  async inspectProjectMcp(projectPath: string): Promise<ProjectMcpOverview> {
    const platform = this.deps.platform
    const pathApi = platform === 'win32' ? path.win32 : path.posix
    const folder = await this.folderKey(projectPath)
    const root = pathApi.resolve(projectPath)
    let servers: FolderServer[] = []
    try {
      servers = await folderServers(root, platform)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read project MCP files in ${root}: ${(error as Error).message}`,
      )
    }
    const answers = this.deps.projectMcp
    const declared: ProjectDeclaredMcpServer[] = servers.map((server) => {
      const decision = answers?.peekAllowed(folder, server) ?? null
      const primaryFile = server.files[0] ?? '.mcp.json'
      return {
        name: server.name,
        target: server.target,
        files: [...server.files],
        filePath: pathApi.resolve(root, primaryFile),
        consent: decision === true ? 'allowed' : decision === false ? 'skipped' : 'pending',
      }
    })
    const mcpFolders = answers?.snapshot() ?? {}
    const hooksFolders = this.deps.projectHooks?.snapshot() ?? {}
    const summary = summarizeFolderConsent(
      Object.hasOwn(mcpFolders, folder) ? mcpFolders[folder] : undefined,
      Object.hasOwn(hooksFolders, folder) ? hooksFolders[folder] : undefined,
    )
    return {
      folder,
      declared,
      consentStatus: summary?.status ?? null,
    }
  }

  /** Switches previously skipped project config decisions in `folder` to allowed and reattaches. */
  allowProjectConfigFolder(folder: string): void {
    const key = pathKey(folder, this.deps.platform)
    const mcpChanged = this.deps.projectMcp?.allowSkipped(key) === true
    const hooksChanged = this.deps.projectHooks?.allowSkipped(key) === true
    if (!mcpChanged && !hooksChanged) return
    this.deps.onProjectConfigConsentsChanged?.({ folder: key, action: 'allow' })
    void this.refreshFolderSkippedState(key)
    void this.reattachFolder(key, { reason: PROJECT_ALLOWED_REASON })
  }

  /** Resets all recorded project config authorization decisions for `folder` so next attach asks fresh. */
  resetProjectConfigFolder(folder: string): void {
    const key = pathKey(folder, this.deps.platform)
    const mcpChanged = this.deps.projectMcp?.reset(key) === true
    const hooksChanged = this.deps.projectHooks?.reset(key) === true
    if (!mcpChanged && !hooksChanged) return
    this.deps.onProjectConfigConsentsChanged?.({ folder: key, action: 'reset' })
    void this.refreshFolderSkippedState(key)
    void this.reattachFolder(key, { reason: PROJECT_CONFIG_CHANGED_REASON })
  }

  /**
   * One-click allow & reload from a session's skipped-config banner: allows skipped decisions for
   * the session's folder, clears the notice, and releases/reopens the session so project config loads.
   */
  async allowSessionProjectConfig(sessionId: string): Promise<AllowProjectConfigResult> {
    const record = this.core.recordOf(sessionId)
    const cwd = workDir(record)
    const folder = await this.folderKey(cwd)
    const answers = this.deps.projectMcp
    const hooks = this.deps.projectHooks

    let changed = false
    if (this.deps.folderDeclared && answers) {
      try {
        const declared = await this.deps.folderDeclared(cwd, record.agentId)
        const skippedServers = declared.servers.filter(
          (server) => answers.allowed(folder, server) === false,
        )
        if (skippedServers.length > 0) {
          answers.answer(folder, skippedServers, 'use')
          changed = true
        }
        if (
          declared.settings &&
          hooks &&
          hooks.allowed(folder, declared.settings.digest, declared.settings.harness) === false
        ) {
          hooks.answer(folder, declared.settings.digest, 'use', declared.settings.harness)
          changed = true
        }
      } catch {
        // Fall through to stored-decision flip below.
      }
    }
    if (answers?.allowSkipped(folder)) changed = true
    if (hooks?.allowSkipped(folder)) changed = true

    if (changed) this.deps.onProjectConfigConsentsChanged?.({ folder, action: 'allow' })
    await this.refreshFolderSkippedState(folder)
    void this.reattachFolder(folder, {
      reason: PROJECT_ALLOWED_REASON,
      excludeSessionId: sessionId,
    })

    const live = this.core.live.get(sessionId)
    if (!live || !live.connection) return { reloaded: true }
    if (!this.parts.failures.canReopen(live)) return { reloaded: false }
    if (this.parts.release.holdReason(live) !== null) {
      live.releaseAfterIdle = PROJECT_ALLOWED_REASON
      this.parts.release.refreshRelease(live)
      return { reloaded: false, pending: true }
    }
    const reopenNow = live.thread.order.length === 0
    await this.parts.release.startRelease(live, PROJECT_ALLOWED_REASON)
    if (reopenNow && this.core.has(sessionId)) {
      await this.parts.connection.open(sessionId).catch(() => {})
    }
    return { reloaded: true }
  }

  /**
   * Marks the current Gemini CLI session's folder as `TRUST_FOLDER` in Gemini CLI's
   * `trustedFolders.json`, reattaches the session (or queues idle release if mid-turn), and
   * optionally retries applying a permission mode option once reattached.
   */
  async trustGeminiFolder(
    sessionId: string,
    retryOption?: { optionId: string; value: string | boolean },
  ): Promise<TrustGeminiFolderResult> {
    const record = this.core.recordOf(sessionId)
    if (harnessOf(record.agentId) !== 'gemini') {
      throw new HostError('invalid_params', 'Folder trust is only supported for Gemini CLI.')
    }
    if (!this.deps.trustGeminiFolder) {
      throw new HostError('invalid_params', 'Gemini CLI folder trust is unavailable on this host.')
    }
    const cwd = workDir(record)
    const trustedFolder = await this.deps.trustGeminiFolder(record.agentId, cwd)
    const folder = await this.folderKey(cwd)
    void this.reattachFolder(folder, {
      reason: GEMINI_FOLDER_TRUSTED_REASON,
      excludeSessionId: sessionId,
      harness: 'gemini',
    })

    const live = this.core.live.get(sessionId)
    if (!live || !live.connection) {
      let modeApplied = false
      if (retryOption) {
        await this.parts.config.setConfigOptionInternal(
          sessionId,
          retryOption.optionId,
          retryOption.value,
          {
            remember: true,
          },
        )
        modeApplied = true
      }
      return { folder: trustedFolder, reloaded: true, ...(retryOption ? { modeApplied } : {}) }
    }
    if (this.parts.release.holdReason(live) !== null) {
      live.releaseAfterIdle = GEMINI_FOLDER_TRUSTED_REASON
      this.parts.release.refreshRelease(live)
      return { folder: trustedFolder, reloaded: false, pending: true, modeApplied: false }
    }
    if (!this.parts.failures.canReopen(live)) {
      return { folder: trustedFolder, reloaded: false, modeApplied: false }
    }

    const targetMode =
      retryOption && typeof retryOption.value === 'string' ? retryOption.value : undefined
    const emptyUnsaved = !live.saved && live.thread.order.length === 0
    await this.parts.failures.detachStale(live)
    if (live.closing || this.core.live.get(sessionId) !== live) {
      return { folder: trustedFolder, reloaded: false, modeApplied: false }
    }
    if (emptyUnsaved) {
      if (live.prepared && live.record.acpSessionId) {
        this.deps.prepared?.remove(live.record.agentId, live.record.acpSessionId)
      }
      live.record.acpSessionId = ''
      this.parts.promptPrefixes.clearPromptPrefix(live.record)
    }
    await this.parts.connection.attachClosed(live, targetMode)
    if (live.closing || this.core.live.get(sessionId) !== live) {
      return { folder: trustedFolder, reloaded: false, modeApplied: false }
    }
    let modeApplied = false
    if (retryOption) {
      await this.parts.config.setConfigOptionInternal(
        sessionId,
        retryOption.optionId,
        retryOption.value,
        {
          remember: true,
        },
      )
      modeApplied = true
    }
    return { folder: trustedFolder, reloaded: true, ...(retryOption ? { modeApplied } : {}) }
  }

  hasAnySkippedProjectConfig(): boolean {
    return (
      this.deps.projectMcp?.hasAnySkipped() === true ||
      this.deps.projectHooks?.hasAnySkipped() === true
    )
  }

  setProjectConfigSkipped(live: Live, next: ProjectConfigSkippedView | null): void {
    const current = live.thread.session.projectConfigSkipped ?? null
    if (sameProjectConfigSkipped(current, next)) return
    this.core.update(live, { projectConfigSkipped: next })
  }

  async computeProjectConfigSkipped(
    record: SessionRecord,
    live?: Live,
  ): Promise<ProjectConfigSkippedView | null> {
    if (!this.hasAnySkippedProjectConfig()) return null
    const answers = this.deps.projectMcp
    const hooks = this.deps.projectHooks
    const cwd = workDir(record)
    let folder: string
    try {
      folder = await this.folderKey(cwd)
    } catch {
      return null
    }
    const hasMcpSkipped = answers?.hasSkipped(folder) === true
    const hasHooksSkipped = hooks?.hasSkipped(folder) === true
    if (!hasMcpSkipped && !hasHooksSkipped) return null
    const harness = harnessOf(record.agentId)
    const claudeHooksSkipped =
      harness === 'claude-code' &&
      (live?.skippedClaudeHooks === true ||
        (!live?.connection && hooks?.hasSkipped(folder, 'claude-code') === true))
    let skippedServers: FolderServer[] = []
    let skippedSettings: FolderSettings | null = null
    if (this.deps.folderDeclared && answers) {
      try {
        const declared = await this.deps.folderDeclared(cwd, record.agentId)
        const settingsAllowed =
          declared.settings && hooks
            ? hooks.allowed(folder, declared.settings.digest, declared.settings.harness)
            : null
        const plan = folderHandOff(
          declared,
          (server) => answers.allowed(folder, server),
          settingsAllowed,
        )
        skippedServers = plan.skippedServers
        skippedSettings = plan.skippedSettings
      } catch {
        // Ignore transient folder scan errors when computing the non-blocking banner hint.
      }
    }
    return buildProjectConfigSkipped(folder, skippedServers, skippedSettings, claudeHooksSkipped)
  }

  private async refreshFolderSkippedState(folder: string): Promise<void> {
    for (const live of [...this.core.live.values()]) {
      let key: string
      try {
        key = await this.folderKey(workDir(live.record))
      } catch {
        continue
      }
      if (key !== folder || !this.core.live.has(live.id)) continue
      if (
        harnessOf(live.record.agentId) === 'claude-code' &&
        !this.deps.projectHooks?.hasSkipped(folder, 'claude-code')
      ) {
        live.skippedClaudeHooks = false
      }
      const next = await this.computeProjectConfigSkipped(live.record, live)
      if (this.core.live.get(live.id) === live) this.setProjectConfigSkipped(live, next)
    }
  }

  /** 项目设置授权变更后，丢弃同目录未采纳的预热草稿，并让同目录其余会话空闲后重新挂载。 */
  private async reattachFolder(
    folder: string,
    options?: { reason?: string; excludeSessionId?: string; harness?: HarnessId },
  ): Promise<void> {
    const reason = options?.reason ?? PROJECT_ALLOWED_REASON
    for (const live of [...this.core.live.values()]) {
      if (live.id === options?.excludeSessionId) continue
      if (options?.harness && harnessOf(live.record.agentId) !== options.harness) continue
      const isDraft = Boolean(live.prepared && !live.prepared.adopting)
      if (!isDraft && (live.prepared || !live.connection || !this.parts.failures.canReopen(live)))
        continue
      let key: string
      try {
        key = await this.folderKey(workDir(live.record))
      } catch {
        continue
      }
      if (key !== folder || !this.core.live.has(live.id)) continue
      if (live.prepared) {
        if (!live.prepared.adopting) void this.parts.prepared.dropPrepared(live).catch(() => {})
        continue
      }
      live.releaseAfterIdle = reason
      this.parts.release.refreshRelease(live)
    }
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
