// The session manager, wired to every other part, and the requests about sessions and projects.

import { randomUUID } from 'node:crypto'
import type { HostEvent } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import { lastTurnError } from '@shared/bots'
import type { RemoteAgentCatalog, RemoteHistoryTurn } from '@shared/host-dispatch'
import { runOf, serverFor } from '@shared/marketplace'
import { servedInProject } from '@shared/mcp-insight'
import { workflowPermissionRank } from '@shared/permission-modes'
import { piPermissionModesEnabled } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { startModeIn } from '../agent-config/agent-options'
import { shouldSuppressBotWorkAttention } from '../turns/attention'
import { formatHistoryTurn } from '../turns/carried-context'
import { HostError, invalidParams } from '../errors'
import { removeSessionAttachmentCopies } from '../file-access/copy'
import { t } from '../i18n'
import type { McpConfigFile } from '../marketplace/mcp-config'
import {
  codexProjectMcpPaths,
  harnessProjectMcpPaths,
  mcpConfigPaths,
} from '../marketplace/mcp-config-paths'
import { readConfiguredMcpNames, readOwnMcpServers } from '../marketplace/mcp-discovery'
import { libraryServers } from '../marketplace/servers'
import { skillFor } from '../marketplace/skills'
import { acpModelRequests } from '../model-requests/acp-messages'
import { antigravityModelRequests } from '../model-requests/antigravity'
import { claudeModelRequests } from '../model-requests/claude'
import { clineModelRequests } from '../model-requests/cline'
import { codexModelRequests } from '../model-requests/codex'
import { opencodeModelRequests } from '../model-requests/opencode'
import { piModelRequests } from '../model-requests/pi'
import { byHarness } from '../model-requests/reader'
import { claudeOutside } from '../lifecycle/outside-sessions'
import { settingsTargets } from '../lifecycle/prepared'
import { ProjectHooksAnswers } from '../projects/project-hooks'
import { ProjectMcpAnswers } from '../projects/project-mcp'
import {
  codexUntrusted,
  folderNotice,
  folderServers,
  folderSettings,
  geminiConfigDir,
  geminiForcedUntrustedEnv,
  geminiTrusted,
  geminiTrustListPath,
  grokTrusted,
  projectRoots,
  trustGeminiFolder,
  type FolderDeclared,
  codexDiscovery,
} from '../projects/project-settings'
import { claudeCacheTtl, createClaudeTranscriptPathCache } from '../agent-config/prompt-cache'
import { WINDOWS } from '../lifecycle/session-drafts'
import { toolAgentStatus } from '../session-tools'
import { SessionManager } from '../sessions'
import {
  FULL_ACCESS_RANK,
  isRanked,
  unrankedModeAllowed,
  type ModeRank,
} from '../turns/started-mode'
import {
  offered,
  offeredServiceTierMeta,
  unrankedModesOf,
  offeredEffortOptionId,
} from '../turns/started-options'
import { projectHooksFile, projectMcpFile, returnedFile, sessionsFile } from '../storage'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { runningSessionsFile } from '../sessions/running-file'
import {
  fromDevice,
  memoryCall,
  type McpHanded,
  FOLDER_HELD_HARNESSES,
  imagesFor,
  digestsFor,
} from './helpers'
import { SessionImportDiscoveryService } from '../session-import/discovery-service'
import { createTaskGit } from '../workflow/git'
import { extractUsedSkillNamesFromEntry } from '@shared/skill-usage'
import { sendsFile } from '../sends'
import { browserInUse } from '../browser/device-browser'
import { ompModelRequests } from '../model-requests/omp'
import { createRedactor } from '@shared/log/redact'
import { logSecrets } from '@shared/log/process-log'
import { sideOverrides, fromThere } from './sent-once'
import { agentLimitWindows } from '../plugin-runtime/usage-api'
import { stopForPairedHost } from './tool-stop'
import { dispatchOnce } from '../sessions/dispatch-once'
import { unreadableNotices } from '../unreadable'
import { IDLE_DAY_MS } from '../sessions/idle-archive'

export class HostSessions {
  importDiscovery!: SessionImportDiscoveryService

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      | 'activity'
      | 'agents'
      | 'artifacts'
      | 'bots'
      | 'browser'
      | 'cards'
      | 'clients'
      | 'computer'
      | 'control'
      | 'externalMcp'
      | 'fileAccess'
      | 'files'
      | 'git'
      | 'guests'
      | 'lifecycle'
      | 'lightTasks'
      | 'machine'
      | 'market'
      | 'mcpLibrary'
      | 'mcpRouter'
      | 'memory'
      | 'notices'
      | 'plugins'
      | 'providers'
      | 'remote'
      | 'routines'
      | 'secrets'
      | 'service'
      | 'settings'
      | 'ssh'
      | 'stores'
      | 'surfaces'
      | 'workflows'
    >,
  ) {}

  /** Builds `sessions`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const home = os.homedir()
    const claudeTranscriptCache = createClaudeTranscriptPathCache()
    this.importDiscovery = new SessionImportDiscoveryService({
      platform,
      home: options.homeDir ?? os.homedir(),
      env: async () => {
        await this.core.env.ready()
        return this.core.env.agentEnv('claude-code')
      },
      settings: () => this.core.settings,
      ownPids: () => new Set(this.core.agents.processes().map((entry) => entry.pid)),
      listAgents: () =>
        this.core.agents.statuses().map((status) => ({
          id: status.id,
          harnessId: harnessOf(status.id),
          disabled: status.disabled === true,
          configDir: this.core.agents.configFolder(status.id),
          protocolListSessions: status.capabilities.listSessions,
          protocolListAllSessions: status.capabilities.listAllSessions === true,
          protocolLoadSession: status.capabilities.loadSession,
          protocolResumeSession: status.capabilities.resumeSession,
        })),
      runningRuntime: (agentId) => this.core.agents.runtime(agentId) ?? null,
      ensureRuntime: (agentId) => this.core.agents.ensureReady(agentId),
      isProjectRegistered: (folderPath) => this.core.projects.find(folderPath) !== undefined,
      findImported: (lookup) => this.core.sessions.findImportedSession(lookup),
    })

    this.core.sessions = new SessionManager({
      runsHeld: () => this.parts.bots.runsHeld(),
      platform,
      appVersion: options.appVersion,
      userDataPath: options.userDataPath,
      agents: this.core.agents,
      keeper: options.keeper ?? null,
      sessionStart: (sessionId) => this.parts.secrets.sessionStart(sessionId),
      importDiscovery: this.importDiscovery,
      computerUseEnabled: () => this.core.settings.computerUse.enabled,
      agentProviders: this.parts.providers.agentProviders,
      providerUsed: (providerId) => {
        void this.parts.providers.providers.refreshBalances({ providerIds: [providerId] })
      },
      protocolBridge: this.parts.providers.protocolBridge,
      projects: this.core.projects,
      scratch: this.core.scratch,
      worktrees: this.parts.machine.worktrees,
      stepGit: createTaskGit(this.core.execRunner.exec),
      artifactAccount: () => this.parts.artifacts.artifacts.account(),
      onThreadHistoryChanged: (sessionId) => this.parts.files.media.forgetSession(sessionId),
      onThreadEntry: (_sessionId, _agentId, entry) => {
        const installed = this.core.settings.marketplace.skills
        if (installed.length === 0) return
        const known = new Set(installed.map((skill) => skill.name))
        const used = extractUsedSkillNamesFromEntry(entry, known)
        if (used.length > 0) {
          void this.parts.market.skillUsage.recordUsedByName(used, installed)
        }
      },
      artifactWrite: (sessionId, write) =>
        this.parts.artifacts.artifactWriters.streamed(
          sessionId,
          write.call,
          write.tool,
          write.json,
          write.phase,
        ),
      file: sessionsFile(options.userDataPath, log),
      runningSessions: runningSessionsFile(options.userDataPath, log),
      returned: returnedFile(options.userDataPath, log),
      sends: sendsFile(options.userDataPath, log),
      projectMcp: new ProjectMcpAnswers(projectMcpFile(options.userDataPath, log)),
      projectHooks: new ProjectHooksAnswers(projectHooksFile(options.userDataPath, log)),
      onProjectConfigConsentsChanged: (change) =>
        this.core.hub.broadcast({ type: 'projectConfig.consentsChanged', ...change }),
      folderDeclared: async (cwd, agentId) => {
        // Grok loads a repository's own servers only where the user trusts it in Grok, by its
        // root. Kettu never grants that trust, which Grok would keep for good, so it runs the ones
        // the user allows, and none Grok starts itself in a repository the user trusted.
        const grokDeclared = async (agent: AgentId, folder: string): Promise<FolderDeclared> => {
          const root = (await projectRoots(folder, platform))[0] ?? folder
          const store = path.join(
            this.core.env.get('GROK_HOME', agent)?.trim() || path.join(home, '.grok'),
            'trusted_folders.toml',
          )
          const [atRoot, here, trusted] = await Promise.all([
            folderServers(root, platform),
            root === folder ? Promise.resolve([]) : folderServers(folder, platform),
            grokTrusted(store, folder, platform),
          ])
          const own = new Set(
            harnessProjectMcpPaths('grok', root, platform).map((file) =>
              path.relative(root, file.path),
            ),
          )
          const selfRun = new Set(
            trusted
              ? atRoot
                  .filter((server) => server.files.some((file) => own.has(file)))
                  .map((server) => server.digest)
              : [],
          )
          const seen = new Set(atRoot.map((server) => server.digest))
          const servers = [...atRoot, ...here.filter((server) => !seen.has(server.digest))]
          return {
            servers: servers.filter((server) => !selfRun.has(server.digest)),
            settings: null,
            harnessServers: [],
            harnessDigests: [],
            turnsOff: true,
          }
        }
        const codexConfigFile = (agent: AgentId): string | null =>
          mcpConfigPaths(
            platform,
            home,
            this.core.agents.mcpDiscoveryAgents().filter(({ id }) => id === agent),
            [],
            (name, of) => this.core.env.get(name, of),
            true,
          ).find((file) => file.layout === 'codex')?.path ?? null
        const harness = harnessOf(agentId)
        if (harness === 'grok') return grokDeclared(agentId, cwd)
        if (harness === 'gemini') {
          // Its own folder trust holds the folder; Kettu only keeps its `.env` from where it is
          // not trusted.
          const variable = (name: string) => this.core.env.get(name, agentId)
          const gemini = geminiConfigDir(home, variable, platform)
          const ownTrust = await geminiTrusted(
            {
              trustList: geminiTrustListPath(home, variable, platform),
              settings: path.join(gemini, 'settings.json'),
            },
            cwd,
            variable,
            platform,
          )
          return {
            servers: [],
            settings: null,
            harnessServers: [],
            harnessDigests: [],
            turnsOff: true,
            ownTrust,
          }
        }
        // The other harnesses start what their own files declare, so Kettu running them too
        // would start them twice.
        if (!FOLDER_HELD_HARNESSES.has(harness)) {
          return {
            servers: [],
            settings: null,
            harnessServers: [],
            harnessDigests: [],
            turnsOff: true,
            notice: await folderNotice(harness, cwd, platform),
          }
        }
        const codexConfig = harness === 'codex' ? codexConfigFile(agentId) : null
        const discovery = codexConfig ? await codexDiscovery(codexConfig, platform) : undefined
        const ownFiles =
          harness === 'codex'
            ? codexProjectMcpPaths(await projectRoots(cwd, platform, discovery?.markers), platform)
            : harnessProjectMcpPaths(harness, cwd, platform)
        const [servers, found, ownNames, untrusted] = await Promise.all([
          folderServers(cwd, platform),
          folderSettings(harness, cwd, platform, home, discovery),
          // Codex would start one Kettu cannot read or list too, so it turns off every name.
          harness === 'codex'
            ? readConfiguredMcpNames(ownFiles)
            : readOwnMcpServers(ownFiles).then((own) => own.map((server) => server.name)),
          codexConfig ? codexUntrusted(codexConfig, cwd, platform) : false,
        ])
        // What the user's own Codex keeps untrusted never loads, so there is nothing to ask.
        const settings = untrusted ? null : found
        const relative = new Set(
          ownFiles.map((file) => path.relative(cwd, file.path) || path.basename(file.path)),
        )
        return {
          servers,
          settings,
          harnessServers: ownNames,
          harnessDigests: servers
            .filter((server) => server.files.some((file) => relative.has(file)))
            .map((server) => server.digest),
          // OpenCode, Kilo Code, Kiro CLI and DevEco Code have no way to turn one of a folder's
          // servers off that Kettu checked.
          turnsOff: !['opencode', 'kilo', 'kiro', 'deveco'].includes(harness),
        }
      },
      trustGeminiFolder: async (agentId, cwd) => {
        const variable = (name: string) => this.core.env.get(name, agentId)
        const forcedEnv = geminiForcedUntrustedEnv(variable)
        if (forcedEnv) {
          throw new HostError(
            'invalid_params',
            `Gemini CLI folder trust is overridden by environment variable ${forcedEnv}.`,
          )
        }
        const trustList = geminiTrustListPath(home, variable, platform)
        return trustGeminiFolder(trustList, cwd, platform)
      },
      portOpen: (portId) => this.core.hub.has(portId),
      portDevice: (portId) => this.core.hub.deviceOf(portId),
      browserInUse: (id) =>
        browserInUse(
          this.core.sessions.browserSender(id),
          this.core.hub,
          this.parts.browser.browserRoutes.get(id),
        ),
      hasLocalPort: () => this.core.hub.hasLocalWindowPort(),
      threads: this.parts.artifacts.threads,
      agentFile: (sessionId, file) =>
        this.parts.files.agentFiles.read(sessionId, file).then(
          (content) => (content.kind === 'text' ? content.text : null),
          (error: unknown) => {
            log('warn', `Could not read ${file}: ${(error as Error).message}`)
            return null
          },
        ),
      projectFile: (sessionId, file) =>
        this.parts.files.sessionFiles.text(sessionId, file).catch((error: unknown) => {
          log('warn', `Could not read ${file}: ${(error as Error).message}`)
          return null
        }),
      reportsDir: path.join(options.userDataPath, 'agent-reports'),
      attachments: this.parts.files.attachments,
      fileAccess: {
        isDesktopApp: options.isDesktopApp === true || options.hasMainBrowser === true,
        homeDir: options.homeDir ?? os.homedir(),
        probeFullDiskAccess: () => this.parts.fileAccess.probeFileAccess(),
        copyProtectedPath: (sourcePath, sentDir) =>
          this.parts.fileAccess.copyProtectedAttachmentViaMain(sourcePath, sentDir),
        removeSessionCopies: (sessionId) =>
          removeSessionAttachmentCopies(options.userDataPath, sessionId),
        stopped: (sessionId) => this.parts.fileAccess.fileAccessTools.stopped(sessionId),
      },
      mcp: {
        servers: (sessionId, record, connection, suggests, plan = true) => {
          // Third-party custom providers on Claude Code often do not support Anthropic's Tool
          // Search `defer_loading` beta and fall back to eagerly declaring every MCP tool schema
          // on every turn. Use Kettu's compact `core` gateway listing for them so only core tools
          // are declared upfront while all remaining enabled Kettu tools stay reachable through
          // `call_retaincode_tool`.
          const harness = harnessOf(record.agentId)
          const listing =
            record.provider && harness === 'claude-code'
              ? 'named'
              : this.core.agents.toolListing(record.agentId)
          const skills = this.parts.market.marketSkills.loadsSkills(record.agentId)
          const geminiSchema = harness === 'antigravity' || harness === 'gemini'
          return this.core.agents.mcpServersByName(record.agentId)
            ? this.parts.service.artifactService.folderServers(
                connection,
                record.projectPath,
                sessionId,
                listing,
                suggests,
                plan,
                skills,
                geminiSchema,
              )
            : this.parts.service.artifactService.servers(
                sessionId,
                record.projectPath,
                listing,
                suggests,
                plan,
                skills,
                geminiSchema,
              )
        },
        directTools: (sessionId) =>
          this.parts.service.artifactService.directToolsForSession(sessionId),
        library: async (sessionId, record, connection, transports, taken, project, aside) => {
          const handed = new Map<string, McpHanded>()
          if (!aside) this.parts.mcpRouter.sessionMcpHanded(sessionId, handed)
          const folder =
            record.worktree && record.worktree.removed !== 'branch'
              ? (record.worktree.cwd ?? record.worktree.path)
              : record.projectPath
          const library = [
            ...this.core.settings.marketplace.mcp,
            ...project.map((server) => this.parts.mcpRouter.projectServer(server, folder)),
          ]
          if (library.length === 0) return []
          const realFolder = folder ? await realpath(folder).catch(() => null) : null
          const projects = [...new Set([folder, realFolder].filter((p): p is string => Boolean(p)))]
          const harness = harnessOf(record.agentId)
          const discoveryAgents = this.core.agents
            .mcpDiscoveryAgents()
            .filter(({ id }) => id === record.agentId)
            .map((agent) => (record.configDir ? { ...agent, folder: record.configDir } : agent))
          const ownFiles = mcpConfigPaths(
            platform,
            home,
            discoveryAgents,
            projects,
            (name, agent) => this.core.env.get(name, agent),
            true,
          )
          const projectOwnFiles = folder
            ? harness === 'codex'
              ? codexProjectMcpPaths(await projectRoots(folder, platform), platform)
              : harnessProjectMcpPaths(harness, folder, platform)
            : []
          const systemFiles: McpConfigFile[] =
            harness === 'codex' && platform !== 'win32'
              ? [{ path: '/etc/codex/config.toml', layout: 'codex' }]
              : []
          const [own, projectOwn, reservedNames] = await Promise.all([
            readOwnMcpServers(ownFiles),
            projectOwnFiles.length > 0 ? readOwnMcpServers(projectOwnFiles) : Promise.resolve([]),
            transports.mcpMergesSameName
              ? readConfiguredMcpNames([...ownFiles, ...projectOwnFiles, ...systemFiles])
              : Promise.resolve([]),
          ])
          return libraryServers(
            library,
            this.parts.mcpRouter.routedKeys(),
            record.agentId,
            transports,
            {
              platform,
              taken,
              project: record.projectPath,
              handed: (server, name, how) => handed.set(server.id, { name, how }),
              own,
              ...(projectOwn.length > 0 ? { projectOwn } : {}),
              ...(reservedNames.length > 0 ? { reservedNames } : {}),
              conflict: (server, name) =>
                this.core.diagnostics.log(
                  'warn',
                  `MCP server ${server.name} replaces the configured ${name} in ${record.agentId}`,
                ),
              env: this.core.env.agentEnv(),
              node: options.nodeRuntime,
              also: [
                ...(record.task
                  ? (this.parts.workflows.tasks.toolsOf(record.task)?.mcp ?? [])
                  : []),
                ...(record.commandTools?.mcp ?? []),
              ],
              oauth: { access: (server) => this.parts.mcpRouter.marketConnections.access(server) },
              router: this.parts.service.artifactService.routerAccess(
                sessionId,
                record.projectPath,
                this.core.agents.mcpServersByName(record.agentId) ? connection : null,
              ),
              bridge: this.parts.externalMcp.mcpBridge,
              ...(this.core.agents.toolGateway(record.agentId)
                ? {
                    gateway: {
                      known: (server) => this.parts.mcpRouter.mcpRouter.knownTools(server),
                    },
                  }
                : {}),
              fellBack: (server, why) =>
                this.core.diagnostics.log(
                  'warn',
                  `MCP server ${server.name} for ${record.agentId}: ${why}`,
                ),
            },
          )
        },
        extensionPrint: (record) => this.parts.mcpRouter.extensionPrint(record),
        toolNames: (sessionId) => this.parts.mcpRouter.toolNamesOf(sessionId),
        libraryPrint: (record) => {
          const also = [
            ...(record.task ? (this.parts.workflows.tasks.toolsOf(record.task)?.mcp ?? []) : []),
            ...(record.commandTools?.mcp ?? []),
          ]
          const handed = this.core.settings.marketplace.mcp.filter((server) => {
            const named = server.on && (also.includes(server.name) || also.includes(server.id))
            return (
              named ||
              (serverFor(server, record.agentId) &&
                servedInProject(server.projects, record.projectPath))
            )
          })
          return Object.fromEntries(
            handed.map((server) => [
              server.name,
              createHash('sha256')
                .update(JSON.stringify([server.spec, runOf(server).mode === 'agent']))
                .digest('hex')
                .slice(0, 16),
            ]),
          )
        },
        detached: (sessionId) => {
          this.parts.service.artifactService.revoke(sessionId)
          this.parts.artifacts.artifacts.stopUsing(sessionId)
          this.parts.computer.computer?.forget(sessionId)
          this.parts.computer.computerRouter.forget(sessionId)
          this.parts.fileAccess.fileAccessTools.sessionLeft(sessionId)
          this.parts.browser.sessionDetached(sessionId)
        },
        hasConnected: (sessionId) =>
          this.parts.service.artifactService.hasSessionConnected(sessionId),
        toolsChanged: (sessionId) => {
          void this.parts.service.artifactService.notifySessionToolsChanged(sessionId)
        },
        guide: (agentId, suggests, plan = true, record, sessionId) => {
          const listing =
            record?.provider && harnessOf(agentId) === 'claude-code'
              ? 'named'
              : this.core.agents.toolListing(agentId)
          return this.parts.service.artifactService.guidePrompt(
            this.parts.market.marketSkills.loadsSkills(agentId),
            listing,
            suggests,
            plan,
            sessionId,
          )
        },
        builtinsOff: (sessionId) => this.parts.service.artifactService.builtinsOff(sessionId),
        memoryDisabled: () => this.parts.service.artifactService.isMemoryGroupDisabled(),
        memoryTools: (sessionId) => this.parts.service.artifactService.memoryAccessFor(sessionId),
        turnEnded: (sessionId) => {
          this.parts.externalMcp.emitCliSessionEvent({
            hostId: null,
            sessionId,
            kind: 'turn_ended',
          })
          this.parts.artifacts.artifacts.stopUsing(sessionId)
          this.parts.computer.computer?.turnEnded(sessionId)
          this.parts.computer.computerRouter.turnEnded(sessionId)
          this.parts.browser.browserTurnEnded(sessionId)
          this.parts.market.marketTools.turnEnded(sessionId)
          this.parts.settings.settingsTools.turnEnded(sessionId)
          this.parts.control.controlTree.turnEnded(sessionId)
          this.parts.routines.routineTools.turnEnded(sessionId)
          this.parts.mcpLibrary.mcpTools.turnEnded(sessionId)
          this.parts.mcpLibrary.extensionTools.turnEnded(sessionId)
          this.parts.bots.botTools.turnEnded(sessionId)
          this.parts.cards.genuiTools.turnEnded(sessionId)
          this.parts.cards.decisionTools.turnEnded(sessionId)
          this.parts.fileAccess.fileAccessTools.turnEnded(sessionId)
          this.parts.ssh.sshTools.abortTurn(sessionId)
          this.parts.surfaces.turnEnded(sessionId)
        },
      },
      skills: (record, kettu) =>
        this.parts.market.marketSkills.sessionOptions(record.agentId, kettu, [
          ...(record.task ? (this.parts.workflows.tasks.toolsOf(record.task)?.skills ?? []) : []),
          ...(record.commandTools?.skills ?? []),
        ]),
      toolSkills: (record) =>
        this.core.settings.mcp.kettu.off.includes(record.agentId)
          ? null
          : this.parts.market.marketSkills.sessionSkills(record.agentId, [
              ...(record.task
                ? (this.parts.workflows.tasks.toolsOf(record.task)?.skills ?? [])
                : []),
              ...(record.commandTools?.skills ?? []),
            ]),
      roles: {
        resolve: (ref) => this.parts.plugins.roles.resolve(ref),
        find: (ref) => this.parts.plugins.roles.find(ref),
      },
      plugins: this.parts.plugins.pluginHooks,
      commands: {
        expand: (text, own) => this.parts.plugins.commands.expand(text, own),
        extra: (agentId, needs) => {
          const { skills, mcp } = this.core.settings.marketplace
          const kept = <T extends { id: string; name: string }>(list: readonly T[], name: string) =>
            list.find((item) => item.name === name || item.id === name)
          return {
            skills: needs.skills.filter((name) => {
              const skill = kept(skills, name)
              return !!skill && !skillFor(skill, agentId)
            }),
            mcp: needs.mcp.filter((name) => {
              const server = kept(mcp, name)
              return !!server && !serverFor(server, agentId)
            }),
          }
        },
      },
      memory: this.parts.memory.memory,
      usage: this.parts.machine.usage,
      cacheTtl:
        options.cacheTtl ??
        claudeCacheTtl({
          platform,
          home: options.homeDir ?? os.homedir(),
          env: async () => {
            await this.core.env.ready()
            return this.core.env.agentEnv('claude-code')
          },
          transcriptCache: claudeTranscriptCache,
          log,
        }),
      modelRequests: byHarness(
        {
          'claude-code': claudeModelRequests({
            platform,
            home: options.homeDir ?? os.homedir(),
            env: async () => {
              await this.core.env.ready()
              return this.core.env.agentEnv('claude-code')
            },
          }),
          codex: codexModelRequests({
            home: options.homeDir ?? os.homedir(),
            env: async () => {
              await this.core.env.ready()
              return this.core.env.agentEnv('codex')
            },
          }),
          opencode: opencodeModelRequests({
            sessions: (agentId) => this.core.agents.openCode(agentId),
          }),
          pi: piModelRequests({
            platform,
            home: options.homeDir ?? os.homedir(),
            env: async (agentId) => {
              await this.core.env.ready()
              return this.core.env.agentEnv(agentId)
            },
          }),
          omp: ompModelRequests({
            platform,
            home: options.homeDir ?? os.homedir(),
            env: async (agentId) => {
              await this.core.env.ready()
              return this.core.env.agentEnv(agentId)
            },
            memory: acpModelRequests(this.parts.agents.acpMessages),
            mask: createRedactor({ secrets: logSecrets }),
          }),
          cline: clineModelRequests({
            home: options.homeDir ?? os.homedir(),
            env: async () => {
              await this.core.env.ready()
              return this.core.env.agentEnv('cline')
            },
          }),
          antigravity: antigravityModelRequests({
            home: options.homeDir ?? os.homedir(),
            fallback: acpModelRequests(this.parts.agents.acpMessages),
          }),
        },
        acpModelRequests(this.parts.agents.acpMessages),
      ),
      outside:
        options.outside ??
        claudeOutside({
          platform,
          home: options.homeDir ?? os.homedir(),
          env: async () => {
            await this.core.env.ready()
            return this.core.env.agentEnv('claude-code')
          },
          piEnv: async (agentId) => {
            await this.core.env.ready()
            return this.core.env.agentEnv(agentId)
          },
          codexEnv: async (agentId) => {
            await this.core.env.ready()
            return this.core.env.agentEnv(agentId)
          },
          ownPids: () => new Set(this.core.agents.processes().map((entry) => entry.pid)),
          transcriptCache: claudeTranscriptCache,
          log,
        }),
      idleRelease: this.parts.machine.idleRelease,
      diagnostics: this.core.diagnostics,
      git: () => this.parts.git.git,
      options: this.parts.agents.agentOptions,
      settings: () => this.core.settings,
      ...(options.sessionTimings ? { timings: options.sessionTimings } : {}),
      prepared: this.parts.agents.preparedRecords,
      settingsTargets: (agentId, folder) =>
        settingsTargets(
          agentId,
          folder,
          (name) => this.core.env.get(name, agentId),
          options.homeDir ?? os.homedir(),
          platform,
          this.core.agents.runningConfig(agentId)?.chosen ?? null,
        ),
      routine: this.core.routineHooks,
      botMainScope: (botId, agentId, sessionId) =>
        this.parts.bots.bots?.mainSessionScope(botId, agentId, sessionId) ?? null,
      botChatLevel: (botId, sessionId) => this.parts.bots.bots?.chatLevel(botId, sessionId) ?? null,
      botChatCeiling: (botId, sessionId) =>
        this.parts.bots.bots?.chatCeiling(botId, sessionId) ?? 'full',
      botTurnCeiling: (sessionId, sender) =>
        this.parts.bots.bots?.turnCeiling(sessionId, sender) ?? null,
      botChatName: (botId, sessionId) => this.parts.bots.bots?.chatName(botId, sessionId) ?? null,
      botChatAutoTitleEligible: (sessionId, botId) =>
        this.parts.bots.bots?.canAutoTitleChatSession(sessionId, botId) ?? false,
      onBotChatTitleChanged: (sessionId, title, source) => {
        void this.parts.bots.bots
          ?.syncChatTitleFromSession(sessionId, title, source)
          .catch((error: unknown) => {
            log(
              'warn',
              `Failed to sync auto-generated title for Bot chat ${sessionId}: ${String(error)}`,
            )
          })
      },
      botReadRoots: (botId, sessionId) => this.parts.bots.bots?.readRoots(botId, sessionId) ?? [],
      botWriteRoots: (botId, sessionId) => this.parts.bots.bots?.writeRoots(botId, sessionId) ?? [],
      botHasMcpToolGrant: (botId, server, tool) =>
        this.parts.bots.bots?.hasMcpToolGrant(botId, server, tool) ?? false,
      grantBotMcpTool: (botId, server, tool) =>
        this.parts.bots.bots?.grantMcpTool(botId, server, tool) ?? Promise.resolve(false),
      restoreBotChat: (sessionId) =>
        this.parts.bots.bots?.restoreChatBySession(sessionId) ?? Promise.resolve(false),
      onBotChatArchived: (sessionId) =>
        this.parts.bots.bots?.syncChatArchivedFromSession(sessionId) ?? Promise.resolve(false),
      botMainContext: (botId, sessionId, options) =>
        this.parts.bots.bots?.mainContextPreamble(botId, sessionId, options) ??
        Promise.resolve(null),
      botWorkContext: (botId, sessionId) =>
        this.parts.bots.bots?.workContext(botId, sessionId) ?? Promise.resolve(null),
      botMentionTargets: (sessionId, handles) =>
        this.parts.bots.bots?.mentionTargetsForSession(sessionId, handles) ?? Promise.resolve([]),
      sshOutcomeOwed: (sessionId) => this.parts.ssh.sshTools.owesOutcome(sessionId),
      turnStopped: (sessionId) => this.parts.ssh.sshTools.turnStopped(sessionId),
      botMainHasActiveWork: (sessionId) =>
        this.parts.bots.bots?.hasActiveWorkForMainSession(sessionId) ?? false,
      botMainServingHandoff: (sessionId) =>
        this.parts.bots.bots?.isMainServingHandoff(sessionId) ?? false,
      botMainReportedWorkSessions: (sessionId) =>
        this.parts.bots.bots?.settledWorkSessionsForSession(sessionId) ?? [],
      botPaused: (botId) => this.parts.bots.bots?.isPaused(botId) ?? false,
      botWorkHasActiveRequest: (sessionId) =>
        this.parts.bots.bots?.hasActiveRequestForWorkSession(sessionId) ?? false,
      botWorkHasUnfinishedRequest: (sessionId) =>
        this.parts.bots.bots?.hasUnfinishedRequestForWorkSession(sessionId) ?? false,
      botWorkSuperseded: (sessionId) =>
        this.parts.bots.bots?.isWorkSessionSuperseded(sessionId) ?? false,
      botWorkReportsTo: (workSessionId, callerSessionId) =>
        this.parts.bots.bots?.reportsWorkSessionTo(null, workSessionId, callerSessionId) ?? false,
      botWorkFrom: (bot, level) => this.parts.bots.bots?.workFrom(bot, level) ?? null,
      botWorkPermission: (sessionId) =>
        this.parts.bots.bots?.workPermissionForSession(null, sessionId) ?? null,
      sessionInUse: (sessionId) =>
        this.parts.cards.agentInbox.hasOpenFor(sessionId) ||
        this.parts.remote.dispatcher.hasOpenDispatchFrom(sessionId) ||
        this.parts.workflows.tasks.hasOpenTaskOf(sessionId) ||
        this.parts.bots.bots.hasOpenWorkFrom(sessionId),
      terminalsOpen: (sessionId) => this.parts.surfaces.terminalsOpen(sessionId),
      workflowStepActive: (sessionId) =>
        this.parts.workflows.tasks?.isActiveStepSession(sessionId) ?? false,
      botWorkPermissionRequested: (snapshot) => {
        void this.parts.bots.bots?.onWorkPermissionRequested(snapshot).catch((error: unknown) => {
          log(
            'warn',
            `Failed to handle Bot work permission ${snapshot.requestId}: ${String(error)}`,
          )
        })
      },
      botChatFileSent: (sessionId, name, bytes, mimeType) => {
        void this.parts.bots.bots?.keepSentFile(sessionId, name, bytes, mimeType)
      },
      botWorkPermissionSettled: (workSessionId, requestId, result) => {
        void this.parts.bots.bots
          ?.onWorkPermissionSettled(workSessionId, requestId, result)
          .catch((error: unknown) => {
            log('warn', `Failed to settle Bot work permission ${requestId}: ${String(error)}`)
          })
      },
      botWorkRequestAnswered: (mainSessionId, requestId, answer, device) =>
        this.parts.bots.bots.answerEscalatedWorkRequest(mainSessionId, requestId, answer, device),
      botDefaultWorkVisibility: (botId) =>
        this.parts.bots.bots?.defaultWorkVisibility(botId) ?? 'bot_private',
      onBotWorkVisibilityChanged: (workSessionId, visibility) => {
        this.parts.bots.bots?.onWorkVisibilityChanged(workSessionId, visibility)
      },
      botWorkComputerAppRequested: (info) => {
        void this.parts.bots.bots?.onWorkComputerAppRequested(info).catch((error: unknown) => {
          log(
            'warn',
            `Failed to escalate Bot work Computer Use app request ${info.requestId}: ${String(error)}`,
          )
        })
      },
      botWorkComputerSetupRequested: (info) => {
        void this.parts.bots.bots?.onWorkComputerSetupRequested(info).catch((error: unknown) => {
          log(
            'warn',
            `Failed to escalate Bot work Computer Use setup request ${info.requestId}: ${String(error)}`,
          )
        })
      },
      botWorkComputerRequestSettled: (workSessionId, key) => {
        this.parts.bots.bots?.onWorkComputerRequestSettled(workSessionId, key)
      },
      showingPorts: (sessionId) =>
        this.parts.bots.bots?.showingPortsForMainSession(sessionId) ?? [],
      onUserPrompt: (sessionId) => {
        this.parts.routines.agentTimers.userWrote(sessionId)
        this.parts.bots.bots?.onMainUserMessage(sessionId)
      },
      onBotWorkActivity: (sessionId, kind) =>
        this.parts.bots.bots?.onLocalSessionActivity(sessionId, kind),
      task: this.core.taskHooks,
      cards: {
        waiting: (sessionId) => this.parts.workflows.workflowSuggestions.waitingCount(sessionId),
        turnStarted: (sessionId) =>
          void this.parts.workflows.workflowSuggestions.turnStarted(sessionId),
      },
      agentInbox: {
        hasTurnItem: (sessionId, turnId, kinds) =>
          this.parts.cards.agentInbox.hasTurnItem(sessionId, turnId, kinds),
        add: (input) => {
          this.parts.cards.agentInbox.add(input)
        },
        blobHashesForSession: (sessionId) =>
          this.parts.cards.agentInbox.blobHashesForSession(sessionId),
        resolveOpenForSessions: (sessionIds, options) => {
          this.parts.cards.agentInbox.resolveOpenForSessions(sessionIds, options)
        },
        removeForSessions: (sessionIds) => {
          this.parts.cards.agentInbox.removeForSessions(sessionIds)
        },
      },
      events: {
        patches: (counted, portIds, legacy) => {
          const batch = { ...counted, epoch: this.core.epoch }
          if (!legacy) {
            this.core.hub.send(portIds, { type: 'session.patches', batch })
            return
          }
          const modern: string[] = []
          const older: string[] = []
          for (const portId of portIds) {
            const device = this.core.hub.deviceOf(portId)
            // 本地桌面窗口（device === null）与已协商 `tool-output-append` 的设备接收增量补丁；
            // 未声明该能力的旧设备透明降级为完整 `entry.update`。
            if (!device || device.toolOutputAppend) modern.push(portId)
            else older.push(portId)
          }
          if (modern.length > 0) this.core.hub.send(modern, { type: 'session.patches', batch })
          if (older.length > 0) {
            const downgraded = { ...legacy(), epoch: this.core.epoch }
            this.core.hub.send(older, { type: 'session.patches', batch: downgraded })
          }
        },
        summary: (summary, portIds, rev) => {
          const event: HostEvent =
            rev !== undefined
              ? { type: 'session.summary', summary, rev }
              : { type: 'session.summary', summary }
          if (portIds) {
            this.core.hub.send(portIds, event)
            return
          }
          this.core.hub.broadcast(event)
          this.parts.cards.reminders.store.sessionsChanged()
          this.parts.externalMcp.emitCliSessionEvent({
            hostId: null,
            sessionId: summary.id,
            kind: 'update',
          })
          if (summary.scratch || summary.worktree) this.parts.activity.sendFolders()
          this.parts.activity.scheduleActivity()
          void this.parts.bots.bots.onLocalSessionUpdate({
            sessionId: summary.id,
            status: summary.status,
            permissionCount: summary.permissionCount,
            ...(summary.directPermissionCount !== undefined
              ? { directPermissionCount: summary.directPermissionCount }
              : {}),
            error: lastTurnError(summary.lastTurn) ?? summary.error ?? null,
            branch: summary.branch,
            archivedAt: summary.archivedAt,
            origin: summary.origin,
            workPending: summary.workPending === true,
            lastTurnEndedAt: summary.lastTurn?.endedAt ?? null,
            lastTurnReason: summary.lastTurn?.reason ?? null,
            interrupted: summary.interrupted ?? null,
            ...(summary.botDroppedCalls ? { droppedCalls: summary.botDroppedCalls } : {}),
            outsideTurns: true as const,
          })
          this.parts.bots.syncBotWorking()
        },
        removed: (sessionId, portIds, rev) => {
          const event: HostEvent =
            rev !== undefined
              ? { type: 'session.removed', sessionId, rev }
              : { type: 'session.removed', sessionId }
          this.parts.stores.sessionDrafts.remove([sessionId])
          if (portIds) {
            this.core.hub.send(portIds, event)
            return
          }
          this.parts.browser.browserTabs.removeSessions([sessionId])
          this.parts.browser.browserRoutes.removeSessions([sessionId])
          this.parts.bots.bots.clearTemporaryGrantsForSession(sessionId)
          this.parts.ssh.sshTools.cleanupSession(sessionId)
          this.parts.routines.agentTimers.sessionsEnded([sessionId])
          this.parts.control.controlTree.sessionsEnded([sessionId])
          void this.parts.bots.bots.onMainSessionRemoved(sessionId)
          void this.parts.bots.bots.onLocalSessionRemoved(sessionId)
          this.core.hub.broadcast(event)
          this.parts.guests.sessionRemoved(sessionId)
          void this.parts.stores.discussions.sessionRemoved(sessionId)
          if (!this.core.sessions.has(sessionId))
            this.parts.cards.reminders.store.sessionRemoved(sessionId)
          this.parts.externalMcp.emitCliSessionEvent({ hostId: null, sessionId, kind: 'removed' })
          this.parts.activity.sendFolders()
          this.parts.activity.scheduleActivity()
        },
        ended: (sessionIds) => {
          this.parts.browser.browserTabs.removeSessions(sessionIds)
          this.parts.browser.browserRoutes.removeSessions(sessionIds)
          for (const sid of sessionIds) {
            this.parts.bots.bots.clearTemporaryGrantsForSession(sid)
            this.parts.ssh.sshTools.cleanupSession(sid)
          }
          this.parts.files.htmlPreviews.end(sessionIds)
          this.parts.routines.agentTimers.sessionsEnded(sessionIds)
          this.parts.control.controlTree.sessionsEnded(sessionIds)
          options.send({ type: 'host:sessions-ended', sessionIds })
        },
        returned: (sessionId, portIds) => {
          if (portIds) this.core.hub.send(portIds, { type: 'session.returned', sessionId })
          else this.core.hub.broadcast({ type: 'session.returned', sessionId })
        },
        returnedCleared: (sessionId, match) => {
          this.core.hub.broadcast({
            type: 'session.returnedCleared',
            sessionId,
            ...(match?.text !== undefined ? { text: match.text } : {}),
            ...(match?.attachmentIds !== undefined ? { attachmentIds: match.attachmentIds } : {}),
          })
        },
        viewers: (sessionId, showing, to) => {
          for (const portId of to) {
            const viewers = this.core.hub.viewers(showing, portId)
            this.core.hub.send([portId], { type: 'session.viewers', sessionId, viewers })
          }
        },
        attention: (sessionId, kind, title, body, request, facts, meta) => {
          if (kind === 'error') this.parts.notices.sessionFailed(sessionId)
          const agentId = this.core.sessions.has(sessionId)
            ? this.core.sessions.summary(sessionId).agentId
            : undefined
          if (kind !== 'turn-ended' && this.parts.plugins.pluginHooks.wants('session.needsUser')) {
            this.parts.plugins.pluginHooks.emit(
              'session.needsUser',
              this.core.sessions.summary(sessionId),
              {
                reason: kind,
              },
            )
          }
          // Bot work sessions (`bot_work`) stay silent on turn-ended/error unless opted in;
          // a Bot's chats and opted-in work still obey the Bot's own notification switches.
          const bot = this.core.sessions.botRefOf(sessionId)
          const isBotWork = this.core.sessions.isBotWork(sessionId) || bot?.role === 'work'
          if (
            shouldSuppressBotWorkAttention(
              kind,
              isBotWork,
              this.core.settings.botWorkNotifications === true,
            )
          ) {
            return
          }
          const moment =
            kind === 'turn-ended'
              ? 'done'
              : kind === 'error'
                ? 'failed'
                : kind === 'permission'
                  ? 'waiting'
                  : null
          if (bot && moment && !this.parts.bots.bots.notifies(bot.botId, moment)) return
          this.parts.notices.attend(
            {
              type: 'host:attention',
              sessionId,
              kind,
              ...(agentId ? { agentId } : {}),
              ...(meta?.changedFiles ? { changedFiles: meta.changedFiles } : {}),
              ...(meta?.backgroundTasks ? { backgroundTasks: meta.backgroundTasks } : {}),
              ...(meta?.soundScenario ? { soundScenario: meta.soundScenario } : {}),
              title,
              body,
              ...(request?.allow
                ? { allowOnce: { requestId: request.id, optionId: request.allow.optionId } }
                : {}),
              ...(request ? { request } : {}),
              front: this.parts.clients.front(sessionId),
            },
            facts,
          )
        },
        badge: (count) => options.send({ type: 'host:badge', count }),
        waiting: (sessions) => {
          options.send({ type: 'host:waiting', sessions })
          this.parts.activity.scheduleActivity()
        },
        seen: (sessionId) => {
          options.send({ type: 'host:seen', sessionId })
          this.parts.activity.scheduleActivity()
          void this.parts.bots.bots.onSessionSeen(sessionId)
        },
        viewed: (sessionId) => void this.parts.bots.bots.onSessionViewed(sessionId),
        busy: (counts) => options.send({ type: 'host:busy-changed', ...counts }),
        subagentEnded: () => options.send({ type: 'host:sound', scenario: 'subtask' }),
        completed: () => void this.parts.git.star.turnCompleted(),
        planLimitNotice: (notice) =>
          this.parts.notices.attend({
            type: 'host:attention',
            kind: 'plan-limit',
            usedPercent: null,
            ...notice,
          }),
      },
    })
  }

  handlers(): HandlersOf<`projects.${string}` | `sessions.${string}` | `projectConfig.${string}`> {
    const { sessions, projects } = this.core
    return {
      'projects.list': () => {
        void projects.refreshMissing()
        return projects.listScanned()
      },
      'projects.add': ({ path, asNew }) => this.core.projects.add(path, { asNew }),
      'projects.update': ({
        path,
        name,
        folders,
        icon,
        ignoreRepositories,
        scripts,
        groupId,
        folderLink,
      }) =>
        this.core.projects.update(this.core.projects.matchPrimary(path), {
          ...(name !== undefined ? { name } : {}),
          ...(folders !== undefined ? { folders } : {}),
          ...(icon !== undefined ? { icon } : {}),
          ...(ignoreRepositories !== undefined ? { ignoreRepositories } : {}),
          ...(scripts !== undefined ? { scripts } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
          ...(folderLink !== undefined
            ? {
                checkNewFolder: (canonical) =>
                  this.parts.files.checkLinkedFolder(folderLink, canonical),
              }
            : {}),
        }),
      'projects.rescan': ({ path }) => projects.rescan(projects.matchPrimary(path)),
      'projects.detectIcons': ({ path }) => projects.detectIcons(projects.matchPrimary(path)),
      'projects.deepScan': ({ path, scanId }) =>
        projects.deepScan(projects.matchPrimary(path), {
          ...(scanId !== undefined ? { scanId } : {}),
          onProgress: (progress) =>
            this.core.broadcast({ type: 'projects.deepScanProgress', progress }),
        }),
      'projects.cancelDeepScan': ({ path, scanId }) =>
        projects.cancelDeepScan(projects.matchPrimary(path), scanId),
      'projects.addRepository': ({ path, repositoryPath }) =>
        projects.addRepository(projects.matchPrimary(path), repositoryPath),
      'projects.remove': async ({ path }) => {
        const record = this.core.projects.matchPrimary(path)
        await this.core.sessions.removeProject(record.path, record.folders)
        await this.parts.git.dropProject(record)
      },
      'projects.archive': async ({ path }) => {
        const record = projects.matchPrimary(path)
        await sessions.archiveProject(record.path, record.folders)
        return projects.archive(record)
      },
      'projects.unarchive': ({ path }) => projects.unarchive(projects.matchPrimary(path)),
      'projects.touch': ({ path }) => projects.touch(projects.match(path)),
      'projects.pin': ({ path, pinned }) =>
        path === null
          ? projects.pinNoProject(pinned)
          : projects.pin(projects.matchPrimary(path), pinned),
      'projects.move': ({ path, before, groupId }) =>
        projects.move(
          projects.matchPrimary(path),
          before === null ? null : projects.matchPrimary(before),
          groupId,
        ),
      'projects.groups': () => projects.listGroups(),
      'projects.createGroup': ({ name }) => projects.createGroup(name),
      'projects.renameGroup': ({ id, name }) => projects.renameGroup(id, name),
      'projects.deleteGroup': ({ id }) => projects.deleteGroup(id),
      'projects.reorderGroups': ({ ids }) => projects.reorderGroups(ids),
      'projects.setPinnedOrder': ({ order }) => projects.setPinnedProjectOrder(order),
      'projects.setSessionSort': ({ path, pinned, sort, order }) => {
        if (pinned) {
          projects.setPinnedSessionSort(sort, order)
          return
        }
        if (sort === 'pin') {
          throw invalidParams('pin sort is only valid for the pinned group')
        }
        if (path === null || path === undefined) {
          projects.setNoProjectSessionSort(sort, order)
          return
        }
        projects.setSessionSort(projects.matchPrimary(path), sort, order)
      },
      'projects.noProject': () => projects.noProject(),
      'projects.worktreeSettings': ({ path }) =>
        projects.worktreeSettings(projects.match(path).path),
      'projects.setWorktreeSettings': ({ path, settings }) =>
        projects.setWorktreeSettings(projects.match(path).path, settings),
      'projects.mcp': ({ path }) => sessions.inspectProjectMcp(projects.match(path).path),
      'sessions.list': ({ projectPath, since, excludeArchived }) => {
        const listOptions = excludeArchived === true ? { excludeArchived: true } : undefined
        return since !== undefined
          ? sessions.listDelta(since, projectPath, listOptions)
          : sessions.list(projectPath, listOptions)
      },
      'sessions.listArchived': (params) => sessions.listArchived(params),
      'sessions.archivedStats': () => sessions.archivedStats(),
      'sessions.summary': ({ sessionId, includeFamily }) =>
        sessions.summaryLookup(sessionId, { includeFamily: includeFamily === true }),
      'sessions.create': async (params, { portId, device }) => {
        await this.parts.control.miniApps.beforeAgent(params.projectPath)
        if (
          (params.remoteStartedBy !== undefined ||
            (params.from?.hostId !== undefined && params.permissionMode != null)) &&
          !params.bot &&
          !isRanked(harnessOf(params.agentId)) &&
          params.options
        ) {
          const ceiling: ModeRank = params.permissionMode
            ? workflowPermissionRank(params.permissionMode)
            : 1
          if (ceiling < FULL_ACCESS_RANK) {
            const modeOptionIds = new Set<string>(['mode'])
            const cached = this.parts.agents.agentOptions.get(params.agentId)
            for (const opt of cached?.config ?? []) {
              if (opt.category === 'mode') modeOptionIds.add(opt.id)
            }
            for (const id of modeOptionIds) {
              const raw = params.options[id]
              if (typeof raw === 'string' && !unrankedModeAllowed(raw, ceiling)) {
                throw new HostError(
                  'restricted',
                  `${this.core.agents.name(params.agentId)} mode ${raw} exceeds the remote caller's permission ceiling.`,
                )
              }
            }
          }
        }
        // A worktree is made with git, which is found as the agents find it.
        if (
          params.worktree ||
          params.bot ||
          (params.projectPath !== null &&
            (params.remoteStartedBy !== undefined || params.from !== undefined))
        ) {
          await this.core.env.ready()
        }
        if (params.prompt) this.parts.surfaces.shareSurfaces(null, params.prompt)
        // Work a Bot sends from another computer records that computer as its home.
        const bot = params.bot && device ? { ...params.bot, homeHostId: device.id } : params.bot
        const from =
          params.bot && device && params.from
            ? {
                ...params.from,
                hostId: device.id,
                hostName: params.from.hostName || device.name,
              }
            : params.from
        const withHome =
          bot || from !== params.from
            ? { ...params, ...(bot ? { bot } : {}), ...(from ? { from } : {}) }
            : params
        // Not a sub-session, nor one a Bot, a workflow or another session's agent asked for.
        const own =
          params.parentId === undefined &&
          !params.bot &&
          params.from === undefined &&
          params.remoteStartedBy === undefined
        // Noted before the agent answers, so the next New session has it while this one starts.
        if (own) this.parts.lifecycle.noteAgentUsed(params.agentId)
        const summary = await this.core.sessions.create(
          device ? { ...withHome, device: fromDevice(device) } : withHome,
          portId,
        )
        // A backup account may have taken it over from one at its limit.
        if (own && summary.agentId !== params.agentId)
          this.parts.lifecycle.noteAgentUsed(summary.agentId)
        return summary
      },
      'sessions.prepare': (params, { portId }) => sessions.prepare(params, portId),
      'sessions.discard': ({ sessionId }) => sessions.discard(sessionId),
      'sessions.import': (params) => sessions.importSession(params),
      'sessions.open': async ({ sessionId }, { device }) => {
        const wantsDigest = !device || device.toolDigests
        const snapshot = await this.core.sessions.open(sessionId, imagesFor(device), wantsDigest)
        return { ...digestsFor(device, snapshot), epoch: this.core.epoch }
      },
      'sessions.snapshot': async ({ sessionId, from }, { device }) => {
        const wantsDigest = !device || device.toolDigests
        const snapshot = await this.core.sessions.snapshot(
          sessionId,
          from,
          imagesFor(device),
          wantsDigest,
        )
        return { ...digestsFor(device, snapshot), epoch: this.core.epoch }
      },
      'sessions.page': async ({ sessionId, before, from }, { device }) => {
        const wantsDigest = !device || device.toolDigests
        return digestsFor(
          device,
          await sessions.page(sessionId, before, from, imagesFor(device), wantsDigest),
        )
      },
      'sessions.pageWindow': async (
        { sessionId, before, from, entryId, alignTurn },
        { device },
      ) => {
        const wantsDigest = !device || device.toolDigests
        return digestsFor(
          device,
          await sessions.pageWindow(
            sessionId,
            before,
            {
              ...(from === undefined ? {} : { from }),
              ...(entryId === undefined ? {} : { entryId }),
              ...(alignTurn === undefined ? {} : { alignTurn }),
            },
            imagesFor(device),
            wantsDigest,
          ),
        )
      },
      'sessions.entry': ({ sessionId, entryId }, { device }) =>
        sessions.entry(sessionId, entryId, imagesFor(device)),
      'sessions.requests': async ({ sessionId }, { device }) => ({
        ...(await sessions.requests(sessionId, imagesFor(device))),
        suggestions: await this.parts.workflows.workflowSuggestions.waitingFor(sessionId),
      }),
      'sessions.outline': ({ sessionId }) => sessions.outline(sessionId),
      'sessions.modelRequests': ({ sessionId, before }) =>
        sessions.modelRequests(sessionId, before ?? null),
      'sessions.modelRequestsOverview': ({ sessionId }) =>
        sessions.modelRequestsOverview(sessionId),
      'sessions.modelRequestRaw': ({ sessionId, raw, full }) =>
        sessions.modelRequestRaw(sessionId, raw, full === true),
      'sessions.search': ({ query, includeArchived }) =>
        sessions.search(query, { includeArchived: includeArchived === true }),
      'sessions.find': ({ sessionId, query }) => sessions.find(sessionId, query),
      'sessions.outputs': ({ sessionId }) => sessions.outputs(sessionId),
      'sessions.outlineTitles': ({ sessionId }) => sessions.outlineTitles(sessionId),
      'sessions.translateThought': (params) => this.parts.lightTasks.translateThought(params),
      'sessions.watch': ({ sessionId }, { portId }) => {
        sessions.watch(sessionId, portId)
        const page = sessions.browserSession(sessionId)
        if (page) {
          const tabs = this.parts.browser.browserTabs.list(
            page,
            this.parts.browser.browserTabSource(page),
          )
          if (tabs.length > 0)
            this.core.hub.send([portId], { type: 'browser.tabs', sessionId: page, tabs })
        }
      },
      'sessions.unwatch': ({ sessionId }, { portId }) => sessions.unwatch(sessionId, portId),
      'sessions.show': ({ sessionIds, focused, opened, reminders }, { portId, device }) => {
        this.parts.cards.reminders.shown(opened ?? sessionIds, device?.id ?? null, reminders)
        const shown = this.core.sessions.show(sessionIds, portId, focused, opened)
        this.core.hub.tellElsewhere(this.core.sessions.shownByPort())
        return shown
      },
      'sessions.elsewhere': (_params, { portId }) =>
        this.core.hub.elsewhere(sessions.shownByPort(), portId),
      'sessions.drafts': async () => ({
        drafts: await this.parts.stores.sessionDrafts.list((id) => sessions.has(id)),
      }),
      'sessions.setDraft': async ({ sessionId, text, ageMs }, { portId, device }) => {
        if (!sessions.has(sessionId)) throw new HostError('not_found', t('session.notFound'))
        sessions.assertUserWritable(sessionId)
        const { draft, changed } = await this.parts.stores.sessionDrafts.set(
          sessionId,
          text,
          ageMs,
          device?.id ?? WINDOWS,
        )
        if (changed) this.core.hub.broadcast({ type: 'session.draft', draft }, portId)
        return draft
      },
      'sessions.prompt': ({ sessionId, content, language, requestId }, { portId, device }) => {
        this.core.sessions.assertUserWritable(sessionId)
        this.parts.surfaces.shareSurfaces(sessionId, content)
        this.core.sessions.dropUnreadMark(sessionId)
        const send = () =>
          this.core.sessions.prompt(sessionId, content, portId, fromDevice(device), language)
        const run = () => {
          const start = () => this.parts.bots.userSends.run(sessionId, send)
          const { miniApps } = this.parts.control
          return (
            miniApps.beforeAgent(this.core.sessions.sessionFolder(sessionId))?.then(start) ??
            start()
          )
        }
        return this.core.sessions.sends.onceVoid(sessionId, requestId, run)
      },
      'sessions.attachEarly': ({ sessionId }) => sessions.attachEarly(sessionId),
      'sessions.cancel': ({ sessionId }) => sessions.cancel(sessionId),
      'sessions.runningWork': ({ sessionIds }) => ({ sessions: sessions.runningWork(sessionIds) }),
      'sessions.usages': ({ sessionIds }) =>
        sessions.usages(sessionIds).then((list) => ({ sessions: list })),
      'sessions.idleRelease': () => this.parts.machine.idleRelease.readState(),
      'sessions.stopTask': ({ sessionId, taskId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.stopTask(sessionId, taskId)
      },
      'sessions.taskOutput': ({ sessionId, taskId }) => sessions.taskOutput(sessionId, taskId),
      'sessions.taskLog': ({ sessionId, taskId, maxBytes, beforeOffset }) =>
        sessions.taskLog(sessionId, taskId, {
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(beforeOffset !== undefined ? { beforeOffset } : {}),
        }),
      'sessions.retry': async ({ sessionId, switchAgent, startOver }, { portId }) => {
        if (this.core.sessions.isBotWork(sessionId)) {
          await this.core.sessions.assertUserRetryableBotWork(sessionId)
          await this.parts.bots.userSends.run(sessionId, () =>
            this.core.sessions.retryBotWork(sessionId, portId),
          )
          return
        }
        this.core.sessions.assertUserWritable(sessionId)
        if (startOver) return this.core.sessions.startOver(sessionId, portId)
        return this.core.sessions.retry(sessionId, portId, switchAgent)
      },
      'sessions.cancelContinue': ({ sessionId }) => sessions.cancelContinue(sessionId),
      'sessions.planContinue': ({ sessionId }) => sessions.planContinueNow(sessionId),
      'sessions.resumeInterrupted': ({ sessionId }, { portId, device }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.parts.bots.userSends.run(sessionId, () =>
          this.core.sessions.resumeInterrupted(sessionId, portId, fromDevice(device)),
        )
      },
      'sessions.dismissInterrupted': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.dismissInterrupted(sessionId)
      },
      'sessions.dismissNotice': ({ sessionId, entryId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.dismissNotice(sessionId, entryId)
      },
      'sessions.rewind': ({ sessionId, entryId, draft }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.rewind(sessionId, entryId, draft)
      },
      'sessions.putBack': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.putBack(sessionId)
      },
      'sessions.previewUndoTurn': ({ sessionId, toolIds }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.previewUndoTurn(sessionId, toolIds)
      },
      'sessions.undoTurn': async ({ sessionId, toolIds, expectedDigests }) => {
        sessions.assertUserWritable(sessionId)
        const { result, workDir } = await sessions.undoTurn(sessionId, toolIds, expectedDigests)
        if (result.status === 'applied') {
          this.parts.files.fileWatches.notify(workDir)
          const canonical = await realpath(workDir).catch(() => null)
          if (canonical && canonical !== workDir) this.parts.files.fileWatches.notify(canonical)
          if (this.parts.git.git) {
            void this.parts.git.git.status(canonical ?? workDir).catch(() => {})
          }
        }
        return result
      },
      'sessions.sideAsk': ({
        sessionId,
        question,
        quote,
        agentId,
        model,
        effort,
        fast,
        mode,
        images,
        requestId,
      }) => {
        this.core.sessions.assertUserWritable(sessionId)
        const overrides = sideOverrides({ model, effort, fast })
        this.core.sessions.dropUnreadMark(sessionId)
        return this.core.sessions.sends.onceSame(sessionId, requestId, () =>
          this.core.sessions.sideAsk(
            sessionId,
            question,
            quote ?? null,
            agentId ?? null,
            mode ?? 'queue',
            images,
            overrides,
          ),
        )
      },
      'sessions.sideUnqueue': ({ sessionId, itemId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.sideUnqueue(sessionId, itemId)
      },
      'sessions.sideSteer': ({ sessionId, itemId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.sideSteer(sessionId, itemId)
      },
      'sessions.sideStop': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.sideStop(sessionId)
      },
      'sessions.sideClear': ({ sessionId, undo }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.sideClear(sessionId, undo === true)
      },
      'sessions.sideAgents': ({ sessionId }) => ({ agents: sessions.sideAgents(sessionId) }),
      'sessions.fork': ({ sessionId, entryId, worktree }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.fork(sessionId, entryId, worktree)
      },
      'sessions.branches': ({ sessionId }) => sessions.branches(sessionId),
      'sessions.switchBranch': ({ sessionId, branchId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.switchBranch(sessionId, branchId)
      },
      'sessions.switchAgent': async ({ requestId, ...params }, { portId, device }) => {
        this.core.sessions.assertUserWritable(params.sessionId)
        this.parts.surfaces.shareSurfaces(params.sessionId, params.content)
        const send = () => this.core.sessions.switchAgent(params, portId, fromDevice(device))
        const run = () => this.parts.bots.userSends.run(params.sessionId, send)
        await this.core.sessions.sends.onceVoid(params.sessionId, requestId, run)
        if (this.core.sessions.isOwnSession(params.sessionId))
          this.parts.lifecycle.noteAgentUsed(params.agentId)
      },
      'sessions.delegateAgents': ({ sessionId }) =>
        sessions.delegateAgents(sessionId, this.core.agents.statuses(), (agentId, callerId) =>
          this.core.agents.defaultMode(agentId, sessions.workFolder(callerId)),
        ),
      'sessions.delegate': async ({ requestId, ...params }, { device }) => {
        this.core.sessions.assertUserWritable(params.sessionId)
        const send = async () => {
          const child = await this.core.sessions.delegate(
            params,
            this.core.agents.statuses(),
            fromDevice(device),
          )
          this.parts.surfaces.shareSurfaces(child.id, params.content)
          return child
        }
        const again = (childId: string | null) => this.core.sessions.summary(childId!)
        return this.core.sessions.sends.onceFor(
          params.sessionId,
          requestId,
          send,
          again,
          ({ id }) => id,
        )
      },
      'sessions.recordRemoteDelegation': (params) => sessions.recordRemoteDelegation(params),
      'sessions.toolCatalog': async ({ agentId, limits }): Promise<RemoteAgentCatalog> => {
        const listed = this.core.agents
          .statuses()
          .filter((status) => agentId === undefined || status.id === agentId)
          .flatMap((status) => {
            const state = toolAgentStatus(status)
            return state ? [{ status, state }] : []
          })
        for (const { status, state } of listed) {
          if (state !== 'ready') continue
          if (status.officialDisabled === true || status.signIn === 'required') continue
          const missing =
            (agentId !== undefined ||
              status.harnessId === 'cursor' ||
              status.harnessId === 'hermes' ||
              status.harnessId === 'zcode') &&
            !this.parts.agents.agentOptions.withConfig(status.id)
          const stale = !missing && (await this.core.agents.hasStaleConfigOptions(status.id))
          if (missing || stale) {
            await this.core.agents.readFirstOptions(status.id).catch(() => {})
          }
        }
        const agents = listed.map(({ status, state }) => {
          const cached = this.parts.lightTasks.toolAgentOptions(status.id)
          const offer = offered(cached)
          const effortOptionId = offeredEffortOptionId(cached)
          const unranked = unrankedModesOf(cached)
          const tierMeta = offeredServiceTierMeta(cached)
          return {
            id: status.id,
            name: status.name,
            harnessId: status.harnessId,
            harnessName: status.harnessName,
            status: state,
            offersFullAccess: this.core.agents.offersFullAccess(status.id),
            ...(status.harnessId === 'pi'
              ? { permissionModes: piPermissionModesEnabled(this.core.settings) }
              : {}),
            ...(startModeIn(this.core.settings, status.id) !== undefined
              ? { startMode: startModeIn(this.core.settings, status.id) }
              : {}),
            ...(unranked ? { modes: unranked.modes } : {}),
            models: offer.models,
            efforts: offer.efforts,
            ...(effortOptionId ? { effortOptionId } : {}),
            ...(tierMeta
              ? {
                  serviceTiers: tierMeta.tiers,
                  serviceTierOptionId: tierMeta.optionId,
                  serviceTierOptionType: tierMeta.type,
                }
              : {}),
          }
        })
        const roles = (await this.parts.plugins.roles.list()).map((role) => ({
          id: role.ref,
          name: role.title,
          description: role.description,
          ...role.suggests,
        }))
        return {
          agents,
          roles,
          ...(limits
            ? { limits: agentLimitWindows(this.core.agents.cachedUsageLimits(agentId)) }
            : {}),
        }
      },
      'sessions.toolInspect': ({ sessionId }) => sessions.toolInspectSession(sessionId),
      'sessions.toolHistory': async ({ sessionId }): Promise<{ turns: RemoteHistoryTurn[] }> => {
        const rawTurns = await sessions.historyTurns(sessionId)
        const turns: RemoteHistoryTurn[] = rawTurns.map((turn) => {
          const agentName = this.core.agents.name(turn.agentId)
          return {
            number: turn.number,
            agentId: turn.agentId,
            agentName,
            text: formatHistoryTurn(turn, agentName, 24 * 1024),
          }
        })
        return { turns }
      },
      'sessions.toolSend': ({ sessionId, text, from, now, requestId }, { device }) => {
        const sender = from?.bot ? fromThere(from, device) : from
        const send = () => this.core.sessions.sendFromTool(sessionId, text, sender, now === true)
        return this.core.sessions.sends.onceSame(sessionId, requestId, send)
      },
      'sessions.botSend': ({ sessionId, text, from, now, requestId }, { device }) => {
        const options = now !== undefined ? { now } : undefined
        const send = () =>
          this.core.sessions.sendFromBot(sessionId, text, fromThere(from, device), options)
        return this.core.sessions.sends.onceSame(sessionId, requestId, send)
      },
      'sessions.setBotWorkVisibility': ({ sessionId, visibility }) => {
        sessions.setBotWorkVisibility(sessionId, visibility)
      },
      'sessions.toolStop': ({ sessionId, cascade }) =>
        stopForPairedHost(
          {
            sessions: this.core.sessions,
            dispatcher: this.parts.remote.dispatcher,
            bots: this.parts.bots.bots,
          },
          sessionId,
          cascade !== false,
        ),
      'sessions.toolArchive': ({ sessionId, subSessions }) =>
        sessions.archiveFromTool(sessionId, subSessions ?? true),
      'sessions.toolRename': ({ sessionId, title }) => sessions.rename(sessionId, title),
      'sessions.toolMarkRead': ({ sessionId }) =>
        sessions.markReadFromTool(sessionId, { allowBotMain: false }),
      'sessions.toolRespondPermission': async (
        { sessionId, requestId, optionId, note, answers, values },
        { device },
      ) => ({
        permissionResult: await sessions.respondFromBot(
          sessionId,
          requestId,
          answers
            ? { answers }
            : values
              ? { values }
              : { optionId: optionId!, ...(note === undefined ? {} : { note }) },
          fromDevice(device),
        ),
      }),
      'sessions.copyBotWork': async ({ sessionId }) => ({
        session: await sessions.copyBotWorkSession(sessionId),
      }),
      'sessions.botWorkDelivery': ({ sessionId, ...op }, { device }) =>
        sessions.botWorkDelivery(sessionId, op, device?.id ?? null),
      'sessions.deleteBotWork': async ({ sessionId }) => {
        await sessions.deleteBotWorkSession(sessionId)
        this.options.send({ type: 'host:media-revoke', sessionId })
      },
      'sessions.dispatchRemote': (params) =>
        dispatchOnce(this.core.sessions.sends, params, {
          dispatch: () => this.parts.remote.dispatcher.dispatchRemoteManual(params),
          inspect: (hostId, id) => this.parts.remote.dispatcher.inspectRemoteSession(hostId, id),
        }),
      'sessions.context': ({ sessionId }) => sessions.context(sessionId),
      'sessions.contextEstimates': ({ sessionId }) => sessions.contextEstimates(sessionId),
      'sessions.queue': (
        { sessionId, content, comments, language, requestId },
        { portId, device },
      ) => {
        this.core.sessions.assertUserWritable(sessionId)
        this.parts.surfaces.shareSurfaces(sessionId, content)
        const queueOptions =
          language !== undefined || requestId !== undefined
            ? {
                ...(language !== undefined ? { language } : {}),
                ...(requestId !== undefined ? { requestId } : {}),
              }
            : undefined
        this.core.sessions.dropUnreadMark(sessionId)
        return this.parts.bots.userSends.run(sessionId, () =>
          this.core.sessions.queue(
            sessionId,
            content,
            portId,
            fromDevice(device),
            comments,
            queueOptions,
          ),
        )
      },
      'sessions.runCommand': (params, { portId, device }) => {
        this.core.sessions.assertUserWritable(params.sessionId)
        return this.parts.bots.terminalRuns.command(params, portId, device)
      },
      'sessions.runProjectScript': (params, { device }) => {
        this.core.sessions.assertUserWritable(params.sessionId)
        return this.parts.bots.terminalRuns.script(params, device)
      },
      'sessions.unqueue': ({ sessionId, itemId, holdForUndo, holdForEdit }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.core.sessions.unqueue(
          sessionId,
          itemId,
          holdForUndo === true,
          holdForEdit === true,
        )
      },
      'sessions.restoreUnqueued': ({ sessionId, itemId }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.parts.bots.userSends.run(sessionId, () =>
          this.core.sessions.restoreUnqueued(sessionId, itemId),
        )
      },
      'sessions.discardUnqueued': ({ sessionId, itemId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.discardUnqueued(sessionId, itemId)
      },
      'sessions.steer': ({ sessionId, itemId }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.parts.bots.userSends.run(sessionId, () =>
          this.core.sessions.steer(sessionId, itemId),
        )
      },
      'sessions.sendNow': ({ sessionId, itemId }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.parts.bots.userSends.run(sessionId, () =>
          this.core.sessions.sendNow(sessionId, itemId),
        )
      },
      'sessions.interSessionSendNow': ({ sessionId, itemId }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.parts.bots.userSends.run(sessionId, () =>
          this.core.sessions.sendInterSessionNow(sessionId, itemId),
        )
      },
      'sessions.interSessionTake': ({ sessionId, itemId }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.core.sessions.takeInterSession(sessionId, itemId)
      },
      'sessions.resumeQueue': ({ sessionId }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.parts.bots.userSends.run(sessionId, () =>
          this.core.sessions.resumeQueue(sessionId),
        )
      },
      'sessions.blob': ({ sessionId, hash }) => sessions.blob(sessionId, hash),
      'sessions.setConfigOption': ({ sessionId, optionId, value }) => {
        this.core.sessions.assertUserWritable(sessionId)
        this.core.sessions.pluginRouting.userPicked(sessionId)
        return this.core.sessions.setConfigOption(sessionId, optionId, value)
      },
      'sessions.refreshModels': ({ sessionId }) => sessions.refreshModels(sessionId),
      'sessions.applyMcp': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.applyLibrary(sessionId)
      },
      'sessions.mcpServers': ({ sessionId }) => this.parts.mcpRouter.sessionMcpServers(sessionId),
      'sessions.mcpServer': ({ sessionId, serverId, action }) => {
        sessions.assertUserWritable(sessionId)
        return this.parts.mcpRouter.sessionMcpServer(sessionId, serverId, action)
      },
      'sessions.rename': async ({ sessionId, title }) => {
        sessions.assertUserWritable(sessionId)
        sessions.rename(sessionId, title)
        await this.parts.bots.bots.syncChatRenamedFromSession(sessionId, title)
      },
      'sessions.regenerateTitle': async ({ sessionId, language }) => {
        sessions.assertUserWritable(sessionId)
        const result = await sessions.regenerateTitle(sessionId, language)
        await this.parts.bots.bots.syncChatTitleFromSession(sessionId, result.title, 'regenerate')
        return result
      },
      'sessions.close': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.close(sessionId)
      },
      'sessions.pin': ({ sessionId, pinned, scope }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.pin(sessionId, pinned, scope)
      },
      'sessions.archive': ({ sessionId, subSessions }) => {
        sessions.assertUserArchivable(sessionId)
        return sessions.archive(sessionId, subSessions ?? true)
      },
      'sessions.archiveCompletedSubsessions': ({ sessionId, includeFailed, excludeIds }) =>
        sessions.archiveCompletedSubsessions(sessionId, {
          ...(includeFailed === undefined ? {} : { includeFailed }),
          ...(excludeIds === undefined ? {} : { excludeIds }),
        }),
      'sessions.unarchive': ({ sessionId }) => sessions.unarchive(sessionId),
      'sessions.markUnread': ({ sessionId, unread }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.core.sessions.markUnread(sessionId, unread, true)
      },
      'sessions.dismissReference': ({ sessionId, url }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.dismissReference(sessionId, url)
      },
      'sessions.delete': async ({ sessionId }) => {
        sessions.assertUserDeletable(sessionId)
        await sessions.delete(sessionId)
        await this.parts.bots.bots.removeEndedRequestsForSession(null, sessionId)
        this.options.send({ type: 'host:media-revoke', sessionId })
      },
      'sessions.removeEmpty': ({ keep }) => sessions.removeEmptyOnce(keep),
      'sessions.takeReturned': ({ sessionId }, { portId }) =>
        sessions.takeReturned(sessionId, portId),
      'sessions.removeAll': async () => {
        await sessions.removeAll()
        this.options.send({ type: 'host:media-revoke', sessionId: null })
      },
      'sessions.answerProjectMcp': ({ sessionId, entryId, decision }, { device }) => {
        return this.core.sessions.answerProjectMcp(sessionId, entryId, decision, fromDevice(device))
      },
      'sessions.answerProjectHooks': ({ sessionId, entryId }) => {
        sessions.answerProjectHooks(sessionId, entryId)
      },
      'sessions.allowProjectConfig': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.allowSessionProjectConfig(sessionId)
      },
      'sessions.trustGeminiFolder': ({ sessionId, optionId, value }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.trustGeminiFolder(
          sessionId,
          optionId !== undefined && value !== undefined ? { optionId, value } : undefined,
        )
      },
      'projectConfig.consents': () => sessions.listProjectConfigConsents(this.core.projects.list()),
      'projectConfig.allow': ({ folder }) => {
        sessions.allowProjectConfigFolder(folder)
      },
      'projectConfig.reset': ({ folder }) => {
        sessions.resetProjectConfigFolder(folder)
      },
      'sessions.answerReport': ({ sessionId, entryId, outcome }, { device }) =>
        sessions.answerReport(sessionId, entryId, outcome, fromDevice(device)),
      'sessions.answerMemory': async ({ sessionId, entryId, decision }, { device }) => {
        await memoryCall(() =>
          sessions.answerMemory(sessionId, entryId, decision, fromDevice(device)),
        )
        this.parts.bots.bots.dropMemoryProposal(sessionId, entryId)
      },
      'sessions.answerBotTargetAccess': (
        {
          sessionId,
          entryId,
          decision,
          projectMode,
          projectPaths,
          level,
          registerProject,
          unregisterProject,
        },
        { device },
      ) =>
        sessions.answerBotTargetAccess(
          sessionId,
          entryId,
          decision,
          projectMode,
          projectPaths,
          fromDevice(device),
          level,
          registerProject,
          unregisterProject,
        ),
      'sessions.undoMemory': ({ sessionId, entryId }) => {
        sessions.assertUserWritable(sessionId)
        return memoryCall(() => sessions.undoMemory(sessionId, entryId))
      },
      'sessions.answerBotSshAccess': ({ sessionId, entryId, decision, level }, { device }) =>
        sessions.answerBotSshAccess(sessionId, entryId, decision, level, fromDevice(device)),
      'sessions.answerSshAccess': ({ sessionId, entryId, decision, durationMinutes }, { device }) =>
        sessions.answerSshAccess(sessionId, entryId, decision, durationMinutes, fromDevice(device)),
      'sessions.answerSshExec': (
        { sessionId, entryId, decision, canary, canaryAlias },
        { device },
      ) =>
        sessions.answerSshExec(
          sessionId,
          entryId,
          decision,
          canary,
          canaryAlias,
          fromDevice(device),
        ),
      'sessions.answerSshRollout': ({ sessionId, entryId, decision }, { device }) =>
        sessions.answerSshRollout(sessionId, entryId, decision, fromDevice(device)),
      'sessions.setProvider': ({ sessionId, provider, sameProtocol }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.setProvider(sessionId, provider, sameProtocol === true)
      },
      ...this.parts.lifecycle.folderChange.handlers(randomUUID),
      'projects.followMoves': ({ moves }) => this.core.projects.followMoves(moves),
      'projects.updateWorktreeSettings': ({ path, changes }) =>
        this.core.projects.updateWorktreeSettings(this.core.projects.match(path).path, changes),
      'sessions.discoverImportable': (params) => this.core.sessions.discoverImportable(params),
      'sessions.importableTitles': (params) => this.core.sessions.importableTitles(params),
      'sessions.previewImportable': (params) => this.core.sessions.previewImportable(params),
      'sessions.importBatch': (params) => this.core.sessions.importBatch(params),
      'sessions.registerImportConfigDir': (params) =>
        this.parts.settings.registerImportConfigDir(params),
      'sessions.checkSend': async ({ scope, requestId }) => ({
        sent: await this.core.sessions.sends.ran(scope, requestId),
      }),
      'sessions.recordStepPaths': ({ sessionId }) => this.core.sessions.recordStepPaths(sessionId),
      'sessions.checkStepPaths': ({ sessionId, allowedPaths }) =>
        this.core.sessions.checkStepPaths(sessionId, allowedPaths),
      'sessions.toolSwitchAgent': (params, { device }) =>
        this.core.sessions.switchAgentFromTool(params.sessionId, {
          agentId: params.agentId,
          ...(params.options !== undefined ? { options: params.options } : {}),
          ...(params.mode !== undefined ? { mode: params.mode } : {}),
          ...(params.maxRank !== undefined ? { maxRank: params.maxRank } : {}),
          ...(params.summarize === true ? { summarize: true } : {}),
          ...(params.text !== undefined ? { text: params.text } : {}),
          ...(params.from !== undefined
            ? {
                from:
                  params.from.bot && device
                    ? {
                        ...params.from,
                        hostId: device.id,
                        hostName: params.from.hostName || device.name,
                      }
                    : params.from,
              }
            : {}),
          ...(params.botUserSession === true ? { botUserSession: true } : {}),
        }),
      'sessions.retryEmpty': (params, { portId, device }) => {
        this.core.sessions.assertUserWritable(params.sessionId)
        this.core.sessions.dropUnreadMark(params.sessionId)
        return this.parts.bots.userSends.run(params.sessionId, () =>
          this.core.sessions.emptyRetry.retry(params, portId, fromDevice(device)),
        )
      },
      'sessions.sendOriginal': ({ sessionId, entryId }, { portId }) =>
        this.parts.bots.userSends.run(sessionId, () =>
          this.core.sessions.sendOriginal(sessionId, entryId, portId),
        ),
      'sessions.restart': ({ sessionId, when }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.core.sessions.restart(sessionId, when)
      },
      'sessions.cancelRestart': ({ sessionId }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.core.sessions.cancelRestart(sessionId)
      },
      'sessions.dismissRestartHint': ({ sessionId }) => {
        this.core.sessions.assertUserWritable(sessionId)
        return this.core.sessions.dismissRestartHint(sessionId)
      },
      'sessions.reportDrafts': ({ sessionIds }, { device }) =>
        this.core.sessions.noteDrafts(sessionIds, device?.id ?? null),
      'sessions.unreadable': ({ seen }) =>
        unreadableNotices(
          [this.core.sessions.unreadable, ...this.parts.bots.bots.unreadable],
          seen,
        ),
      'sessions.countInactive': async ({ days }) => ({
        count: await this.core.sessions.countInactive(days * IDLE_DAY_MS),
      }),
    }
  }
}
