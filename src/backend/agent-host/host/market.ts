// The Marketplace: its catalog, community listings, bundles, skills and own plugins, the publish
// tools and drafts, and its API calls through main.

import { listingIdOf } from '@shared/market-community'
import {
  HANDLE,
  MARKET_WAIT_MS,
  type MarketAccount,
  type MarketCall,
  type MarketCallAnswer,
  type MarketResults,
} from '@shared/market-publish'
import {
  serverName,
  specInputs,
  type CatalogServer,
  type MarketServer,
  type MarketSkill,
} from '@shared/marketplace'
import { PRODUCT_NAME, withProductName } from '@shared/product'
import type { HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { keptTool, type SuggestedTool } from '@shared/workflow'
import os from 'node:os'
import path from 'node:path'
import { findCommand, isExecutableFile, type Env } from '../../../common/node/find-command'
import type { SkillsListResponse } from '../codex/protocol'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import { bundlesFile, MarketBundlesService } from '../marketplace/bundles'
import { catalogFile, MarketCatalogService } from '../marketplace/catalog'
import { MarketCommunityService } from '../marketplace/community'
import { MarketIcons } from '../marketplace/icons'
import { OwnPluginsService } from '../marketplace/own-plugins'
import { PluginConverter } from '../marketplace/plugin-conversions'
import { PublishDrafts } from '../marketplace/publish-drafts'
import { MarketCallError, MarketTools } from '../marketplace/publish-tools'
import { skillTerminalLedgerFile, SkillTerminalService } from '../marketplace/skill-terminal'
import { MarketSkillsService, skillFor, skillsCatalogFile } from '../marketplace/skills'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import {
  inspectLocalPath,
  extractGithubThemeFiles,
  inspectGithubToAdd,
} from '../marketplace/inspect'
import type { LocalThemePublishCandidate } from '@shared/agent-host'
import type { HostThemeSummary } from '@shared/host-control'
import { PublishStaging } from '../marketplace/publish-staging'
import { fromDevice } from './helpers'
import { SkillUsageStore, skillUsageFile } from '../marketplace/skill-usage'
import { GithubPublish } from '../marketplace/github-publish'
import { isExternalStarter } from '@shared/external-mcp'

export class HostMarket {
  marketIcons!: MarketIcons
  /** The Marketplace's catalog of MCP servers, from the registry. */
  private _marketCatalog!: MarketCatalogService
  /** The plugins Claude Code and Codex agents have of their own, which Kettu only lists. */
  ownPlugins!: OwnPluginsService

  /** Per-skill last-used timestamps kept for the Installed › Skills view. */
  skillUsage!: SkillUsageStore
  /** The skills catalog, the skills Kettu keeps, and what each agent gets of them. */
  private _marketSkills!: MarketSkillsService
  /** 按 Agent 可选开启的终端 CLI Skills 目录受管软链同步服务。 */
  private _skillTerminal!: SkillTerminalService
  /** The Kettu Marketplace's listings and the downloads of their files. */
  private _marketCommunity!: MarketCommunityService
  private _marketBundles!: MarketBundlesService
  /** The host's Kettu account from main, while signed in with Kettu's services on. */
  marketAccount: MarketAccount | null = null
  /** Marketplace API calls awaiting main's answer. */
  private readonly marketCalls = new Map<number, (answer: MarketCallAnswer) => void>()
  private nextMarketCall = 1
  /** What was put off or refused, to publish later. */
  private _publishDrafts!: PublishDrafts
  /** Managed temp staging directories for GitHub snapshots and `.zip` publish flows. */
  publishStaging!: PublishStaging

  githubPublish!: GithubPublish
  /** The Marketplace tools of Kettu's MCP service. */
  private _marketTools!: MarketTools
  pluginConverter!: PluginConverter

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'agents' | 'bots' | 'lightTasks' | 'plugins' | 'service' | 'settings' | 'workflows'
    >,
  ) {}

  get marketCatalog(): MarketCatalogService {
    return this._marketCatalog
  }

  get marketSkills(): MarketSkillsService {
    return this._marketSkills
  }

  get skillTerminal(): SkillTerminalService {
    return this._skillTerminal
  }

  get marketCommunity(): MarketCommunityService {
    return this._marketCommunity
  }

  get marketBundles(): MarketBundlesService {
    return this._marketBundles
  }

  get publishDrafts(): PublishDrafts {
    return this._publishDrafts
  }

  get marketTools(): MarketTools {
    return this._marketTools
  }

  /** Builds `publishDrafts`, `pluginConverter` and `marketTools`. */
  buildPublishing(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._publishDrafts = new PublishDrafts(options.userDataPath, log)
    this.publishStaging = new PublishStaging()
    this.githubPublish = new GithubPublish({
      staging: this.publishStaging,
      appVersion: options.appVersion,
      check: (folder, github) => this.marketTools.checkFolder(folder, null, github),
      access: (repository) => this.marketTools.githubAccess(repository),
    })
    this.pluginConverter = new PluginConverter({
      call: (call) => this.marketCall(call),
      appVersion: options.appVersion,
      folder: path.join(options.userDataPath, 'plugin-conversions'),
      platform: options.platform,
      staging: this.publishStaging,
    })
    this.marketIcons = new MarketIcons({
      dir: path.join(options.userDataPath, 'marketplace-icons'),
      log,
      call: (call) => this.marketCall(call),
    })
    this._marketTools = new MarketTools({
      account: () => this.marketAccount,
      call: (call) => this.marketCall(call),
      ask: (sessionId, ask) => this.core.sessions.marketAsked(sessionId, ask, MARKET_WAIT_MS),
      // An external MCP client never counts as Full access or Auto.
      gate: (sessionId, action) =>
        isExternalStarter(sessionId) ? 'default' : this.core.sessions.gate(sessionId, action),
      record: (sessionId, ask) => this.core.sessions.marketRecorded(sessionId, ask),
      settle: (sessionId, entryId, outcome) =>
        this.core.sessions.marketSettled(sessionId, entryId, outcome),
      tell: (sessionId, text) => {
        this.core.sessions.sendCardAnswer(sessionId, text).catch((error: unknown) => {
          log('warn', `Could not tell a session about its card: ${(error as Error).message}`)
        })
      },
      drafts: this._publishDrafts,
      changed: () => this.core.hub.broadcast({ type: 'market.publishedChanged' }),
      agentOf: (sessionId) => this.core.sessions.sessionAgent(sessionId),
      sessionTitle: (sessionId) => this.core.sessions.title(sessionId),
      taskWorkflow: async (taskId) => {
        const draft = this.parts.workflows.tasks.writtenDraft(taskId)
        if (!draft) return null
        const text = await this.parts.workflows.workflowSuggestions.draftText(draft)
        return { title: this.parts.workflows.tasks.get(taskId).title, text }
      },
      taskWorkflowFolder: (taskId) => {
        try {
          return this.parts.workflows.tasks.writtenDraft(taskId)
            ? this.parts.workflows.taskPublishFolder(taskId)
            : null
        } catch (error) {
          if (error instanceof HostError && error.code === 'not_found') return null
          throw error
        }
      },
      converter: this.pluginConverter,
      appVersion: options.appVersion,
      home: options.homeDir ?? os.homedir(),
      icon: (icon) => this.marketIcons.waited(icon),
    })
  }

  /** Builds `marketCatalog`, `ownPlugins`, `marketCommunity`, `marketBundles`, `marketSkills` and `skillTerminal`. */
  buildCatalog(): void {
    const settingsUnread = (): boolean => this.core.settings.unread === true
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const home = os.homedir()
    const { net } = this.core
    this._marketCatalog = new MarketCatalogService({
      file: catalogFile(options.userDataPath, log),
      log,
      fetch: net,
    })
    this.ownPlugins = new OwnPluginsService({
      platform,
      agents: () => this.parts.agents.installedAgents(['claude-code', 'codex']),
      program: (agentId) => this.core.agents.harnessProgram(agentId),
      appServer: (agentId) => this.parts.agents.appServer(agentId),
    })
    this._marketCommunity = new MarketCommunityService({
      userDataPath: options.userDataPath,
      appVersion: options.appVersion,
      log,
      account: () => this.marketAccount,
      catalogEnabled: () => this.core.settings.marketplaceCatalog !== false,
      call: (call) => this.marketCall(call),
      kept: () => [
        ...[
          ...this.core.settings.marketplace.skills,
          ...this.core.settings.marketplace.mcp,
        ].flatMap((item) => listingIdOf(item.id) ?? []),
        ...this.parts.workflows.workflowLibrary.listingIds(),
      ],
      installWorkflow: (text, origin) =>
        this.parts.workflows.workflowLibrary.installListing(text, origin),
      approveWorkflow: (id, hash) => this.parts.workflows.workflowLibrary.approve(id, hash),
      icon: (icon) => this.marketIcons.waited(icon),
      themeImage: (image) => this.marketIcons.waitedPreview(image),
      avatarAsset: (asset) => this.marketIcons.waitedAvatarAsset(asset),
    })
    this._marketBundles = new MarketBundlesService({
      userDataPath: options.userDataPath,
      file: bundlesFile(options.userDataPath, log),
      log,
      platform,
      home,
      nodeVersion: process.versions.node,
      listing: (id) => this._marketCommunity.listing(id),
      download: (id, kind) => this._marketCommunity.download(id, kind),
      find: (command) =>
        findCommand(command, {
          platform,
          env: this.core.env.agentEnv() as Env,
          isExecutable: (file) => isExecutableFile(file, platform),
        }),
      settingsUnread,
      servers: () => this.core.settings.marketplace.mcp,
      fetch: net,
    })
    void this._marketBundles.sweep()
    this._marketSkills = new MarketSkillsService({
      settingsUnread,
      userDataPath: options.userDataPath,
      file: skillsCatalogFile(options.userDataPath, log),
      log,
      platform,
      home,
      settings: () => this.core.settings.marketplace.skills,
      agents: () =>
        this.core.agents.ids().filter((id) => !this.core.settings.disabledAgents.includes(id)),
      configFolder: (agentId) => this.core.agents.configFolder(agentId),
      codexSkills: async (agentId) => {
        if ((await this.parts.agents.installedAgents(['codex'], [agentId])).length === 0)
          return null
        return (await this.parts.agents.appServer(agentId))<SkillsListResponse>('skills/list', {
          cwds: [home],
        })
      },
      kettu: (id) => this._marketCommunity.download(id, 'skill'),
      kettuLatestVersion: async (listingId) => {
        const result = await this._marketCommunity.listing(listingId)
        return result.state === 'listed' ? result.listing.version : null
      },
      ownSkills: () => this.parts.service.artifactService.guideFlags,
      inspect: (target, keep) => inspectLocalPath(target, options.appVersion, keep),
      kettuOn: (agentId) => !this.core.settings.mcp.kettu.off.includes(agentId),
      fetch: net,
      progress: (id, done, total) =>
        this.core.hub.broadcast({ type: 'market.skillProgress', id, done, total }),
    })
    this.skillUsage = new SkillUsageStore(
      skillUsageFile(options.userDataPath, log),
      undefined,
      settingsUnread,
    )
    this._skillTerminal = new SkillTerminalService({
      settingsUnread,
      log,
      ledger: skillTerminalLedgerFile(options.userDataPath, log),
      platform,
      home,
      storeRoot: this._marketSkills.managedStoreRoot(),
      agents: () =>
        this.core.agents.ids().filter((id) => !this.core.settings.disabledAgents.includes(id)),
      configFolder: (agentId) => this.core.agents.configFolder(agentId),
      skills: () => this.core.settings.marketplace.skills,
      skillDir: (skill) => this._marketSkills.managedSkillDir(skill),
      changed: () => this.core.hub.broadcast({ type: 'market.skillTerminalChanged' }),
    })
  }

  /** `host:market-account`: the Kettu account the Marketplace tools publish with, or none. */
  setMarketAccount(account: unknown): void {
    const value = account as Record<string, unknown> | null
    const before = this.marketAccount
    this.marketAccount =
      value !== null &&
      typeof value === 'object' &&
      typeof value.email === 'string' &&
      (value.name === null || typeof value.name === 'string')
        ? { name: value.name as string | null, email: value.email }
        : null
    if (JSON.stringify(before) !== JSON.stringify(this.marketAccount)) {
      this.core.hub.broadcast({ type: 'market.publishedChanged' })
      void this.parts.bots.bots.syncChannels()
    }
    if ((before === null) !== (this.marketAccount === null)) void this.ownSkillsChanged()
  }

  /**
   * A feature that decides Kettu's own skills and guide was turned on or off: Claude Code's
   * plugins follow, and the prepared sessions, which started with the old ones, are replaced.
   */
  async ownSkillsChanged(): Promise<void> {
    this.core.sessions.libraryChanged(() => true)
    await this._marketSkills.sync()
    this.core.sessions.libraryChanged(() => true)
    await this.core.agents.openCodeSkillsChanged()
  }

  /**
   * The Marketplace entry a workflow names a tool by, as its card shows it: a Kettu Marketplace
   * listing, an MCP Registry server or a skill of the catalog; null when there is none.
   */
  async marketTool(kind: 'mcp' | 'skill', ref: string): Promise<SuggestedTool | null> {
    const listing = listingIdOf(ref)
    if (kind === 'mcp') {
      let server: CatalogServer | null
      if (listing) {
        const found = await this._marketCommunity.listing(listing)
        server =
          found.state === 'listed' && found.listing.kind === 'mcp-server' ? found.server : null
      } else {
        server = (await this._marketCatalog.search(ref)).items.find((s) => s.id === ref) ?? null
      }
      if (!server) return null
      const setup =
        server.spec.type === 'http' && server.spec.oauth
          ? 'sign-in'
          : specInputs(server.spec).some((input) => input.required)
            ? 'keys'
            : 'none'
      return {
        kind,
        ref,
        title: server.title,
        description: server.description || null,
        server,
        skill: null,
        setup,
      }
    }
    if (listing) {
      const found = await this._marketCommunity.listing(listing)
      if (found.state !== 'listed' || found.listing.kind !== 'skill') return null
      return {
        kind,
        ref,
        title: found.listing.name,
        description: found.listing.description || null,
        server: null,
        skill: { kind: 'kettu', id: listing },
        setup: 'none',
      }
    }
    const skill = (await this._marketSkills.skills()).catalog.find((s) => s.id === ref)
    if (!skill) return null
    return {
      kind,
      ref,
      title: skill.name,
      description: skill.description || null,
      server: null,
      skill: { kind: 'catalog', id: ref },
      setup: 'none',
    }
  }

  /**
   * Installs a tool a workflow card's Start names, for every agent as the Marketplace installs by
   * default, or turns on the one Kettu keeps off. The change is an edit of the list its owner
   * holds, so it never writes over another install made meanwhile.
   */
  async installMarketTool(tool: SuggestedTool): Promise<void> {
    const { marketplace } = (await this.parts.settings.settingsCall({ kind: 'read' })).file
    if (tool.kind === 'skill') {
      const own = keptTool(marketplace.skills, tool.ref)
      if (own?.on) return
      let entry: MarketSkill
      if (own) {
        entry = { ...own, on: true }
      } else {
        if (!tool.skill) throw notFound(t('workflow.toolGone', { name: tool.title }))
        entry = { ...(await this._marketSkills.add(tool.skill)), agents: 'all', on: true }
      }
      await this.parts.settings.settingsCall({
        kind: 'change',
        patch: { marketplace: { skillsEdit: { put: [entry] } } },
      })
      return
    }
    const own = keptTool(marketplace.mcp, tool.ref)
    if (own?.on) return
    let entry: MarketServer
    if (own) {
      entry = { ...own, on: true }
    } else {
      const server = tool.server
      if (!server) throw notFound(t('workflow.toolGone', { name: tool.title }))
      const kettu = listingIdOf(server.id) !== null
      entry = {
        id: server.id,
        name: serverName(kettu ? server.title : server.id, marketplace.mcp),
        title: server.title,
        source: kettu ? 'kettu' : 'registry',
        version: server.version,
        spec: server.spec,
        agents: 'all',
        on: true,
      }
    }
    await this.parts.settings.settingsCall({
      kind: 'change',
      patch: { marketplace: { mcpEdit: { put: [entry] } } },
    })
  }

  /** Makes a Marketplace API call through main or the daemon, which hold the access token. */
  marketCall<K extends MarketCall['kind']>(
    call: Extract<MarketCall, { kind: K }>,
  ): Promise<MarketResults[K]> {
    const callId = this.nextMarketCall++
    return new Promise<MarketCallAnswer>((resolve) => {
      this.marketCalls.set(callId, resolve)
      this.options.send({ type: 'host:market-call', callId, call })
    }).then((answer) => {
      if ('error' in answer) throw new MarketCallError(answer.error)
      return answer.result as MarketResults[K]
    })
  }

  /** A first publish's publisher name; a name the service refuses keeps the card waiting. */
  async setPublisher(handle: string): Promise<void> {
    if (!HANDLE.test(handle))
      throw new HostError('invalid_params', t('marketPublish.handleInvalid'))
    try {
      await this._marketTools.setPublisher(handle)
    } catch (error) {
      if (!(error instanceof MarketCallError)) throw error
      const { code, message } = error.failure
      if (code === 'handle_taken') {
        throw new HostError('conflict', t('marketPublish.handleTaken', { handle }))
      }
      if (code === 'invalid_request') {
        throw new HostError('invalid_params', t('marketPublish.handleInvalid'))
      }
      throw new HostError('unavailable', t('marketPublish.publisherFailed', { reason: message }))
    }
  }

  /** `market-result`: main's or the daemon's answer to a Marketplace call. */
  marketResult(callId: number, answer: MarketCallAnswer): void {
    const resolve = this.marketCalls.get(callId)
    if (!resolve) return
    this.marketCalls.delete(callId)
    resolve(answer)
  }

  /**
   * The skills in the settings changed from `before`: the disk follows, then the prepared sessions
   * of each agent whose skills differ are replaced.
   */
  async skillsChanged(before: HostSettings['marketplace']['skills']): Promise<void> {
    await this.marketSkills.sync()
    await this.skillUsage.syncInstalled(this.core.settings.marketplace.skills)
    await this.skillTerminal.sync()
    this.core.hub.broadcast({ type: 'market.skillTerminalChanged' })
    const now = this.core.settings.marketplace.skills
    const of = (skills: typeof now, agentId: AgentId): string =>
      JSON.stringify(
        skills.filter((skill) => skillFor(skill, agentId)).map((s) => [s.id, s.name, s.copy]),
      )
    this.core.sessions.libraryChanged((agentId) => of(before, agentId) !== of(now, agentId))
    await this.core.agents.openCodeSkillsChanged()
  }

  /**
   * The skills and servers from the Kettu Marketplace that the settings now keep, or keep at
   * another version, are counted once each as an install or an update.
   */
  countCommunity(before: HostSettings['marketplace'], after: HostSettings['marketplace']): void {
    const versions = (list: readonly { id: string; version: string | null }[]) =>
      new Map(
        list.flatMap((item) => {
          const id = listingIdOf(item.id)
          return id ? [[id, item.version] as const] : []
        }),
      )
    for (const kind of ['skills', 'mcp'] as const) {
      const was = versions(before[kind])
      for (const [id, version] of versions(after[kind])) {
        if (!was.has(id)) void this._marketCommunity.count(id, version, 'install')
        else if (was.get(id) !== version) void this._marketCommunity.count(id, version, 'update')
      }
    }
  }

  handlers(): HandlersOf<
    | 'market.account'
    | 'market.addCommunityWorkflow'
    | 'market.addSkill'
    | 'market.answerPublish'
    | 'market.builtinSkills'
    | 'market.bundleCancel'
    | 'market.bundleCommit'
    | 'market.bundlePrepare'
    | 'market.bundlePrepareLocal'
    | 'market.cancelAddSkill'
    | 'market.catalog'
    | 'market.checkFolder'
    | 'market.checkGithubPublish'
    | 'market.checkSkillUpdates'
    | 'market.checkSourceDraft'
    | 'market.checkZipPublish'
    | 'market.claimListing'
    | 'market.commandsAndRoles'
    | 'market.community'
    | 'market.communityFeatured'
    | 'market.communityInstalled'
    | 'market.communityListing'
    | 'market.communityNeeds'
    | 'market.communityWorkflow'
    | 'market.convertFolder'
    | 'market.convertListing'
    | 'market.createSourceDraft'
    | 'market.deleteListing'
    | 'market.discardPublishDraft'
    | 'market.discardPublishStaging'
    | 'market.dismissSourceDraft'
    | 'market.githubAccess'
    | 'market.importExternalSkill'
    | 'market.inspectGithub'
    | 'market.inspectLocal'
    | 'market.installGithubTheme'
    | 'market.installLocalTheme'
    | 'market.localSkillSources'
    | 'market.localThemes'
    | 'market.ownPlugins'
    | 'market.previewLocalSkill'
    | 'market.publishDrafts'
    | 'market.publishFolder'
    | 'market.published'
    | 'market.releaseLocal'
    | 'market.reloadSkill'
    | 'market.reportCommunity'
    | 'market.restoreSkill'
    | 'market.rollBackSkill'
    | 'market.saveDraftEdits'
    | 'market.screenshot'
    | 'market.search'
    | 'market.setPublisher'
    | 'market.setSkillTerminal'
    | 'market.sharedListing'
    | 'market.skillFiles'
    | 'market.skillRepository'
    | 'market.skillTerminal'
    | 'market.skillUsage'
    | 'market.skills'
    | 'market.syncLocalSkills'
    | 'market.translateListing'
    | 'market.unpinField'
    | 'market.updateListing'
    | 'market.uploadScreenshot'
    | 'market.versionFiles'
    | 'market.withdrawVersion'
    | 'market.writeListing'
    | 'market.writeListingText'
  > {
    return {
      'market.catalog': ({ refresh, cached }) =>
        this._marketCatalog.catalog(refresh === true, cached === true),
      'market.search': ({ query }) => this._marketCatalog.search(query),
      'market.ownPlugins': ({ refresh }) => this.ownPlugins.plugins(refresh === true),
      'market.skills': ({ refresh, cached }) =>
        this._marketSkills.skills(refresh === true, cached === true),
      'market.skillRepository': ({ id, refresh }) =>
        this._marketSkills.repository(id, refresh === true),
      'market.addSkill': ({ source }) =>
        this.marketSkills.add(source, this.parts.settings.saveSkill),
      'market.skillFiles': (params) => this._marketSkills.skillFiles(params),
      'market.reloadSkill': ({ id }) =>
        this.marketSkills.reloadSkill(id, this.parts.settings.saveSkill),
      'market.previewLocalSkill': ({ path: folder }) =>
        this._marketSkills.previewLocalSkill(folder),
      'market.importExternalSkill': (params) =>
        this.marketSkills.importExternalSkill(params, this.parts.settings.saveSkill),
      'market.checkSkillUpdates': ({ ids }) => this._marketSkills.checkSkillUpdates(ids),
      // Shown to people; what agents get keeps its own words.
      'market.builtinSkills': () => ({
        skills: this._marketSkills.builtinSkills().skills.map((skill) => ({
          ...skill,
          description: withProductName(skill.description),
        })),
      }),
      'market.skillTerminal': () => this._skillTerminal.rows(),
      'market.setSkillTerminal': async ({ agentId, on }) => {
        const rows = await this._skillTerminal.setEnabled(agentId, on)
        return rows
      },
      'market.commandsAndRoles': async () => {
        const [commands, roles] = await Promise.all([
          this.parts.plugins.commands.listDetailed(),
          this.parts.plugins.roles.listDetailed(),
        ])
        return {
          commands,
          roles,
          commandsDir: this.parts.plugins.commands.userDir,
          rolesDir: this.parts.plugins.roles.userDir,
        }
      },
      'market.answerPublish': ({ sessionId, entryId, ...answer }, { device }) =>
        this.core.sessions.answerMarket(
          sessionId,
          entryId,
          answer,
          (handle) => this.setPublisher(handle),
          fromDevice(device),
        ),
      'market.publishDrafts': async () => {
        await this._publishDrafts.ready
        return { drafts: this._publishDrafts.list() }
      },
      'market.discardPublishDraft': async ({ id }) => {
        await this._publishDrafts.remove(id)
        this.core.hub.broadcast({ type: 'market.publishedChanged' })
      },
      'market.account': () => ({ account: this.marketAccount }),
      'market.published': async () => {
        await this._publishDrafts.ready
        return this._marketTools.published()
      },
      'market.setPublisher': ({ handle }) => this._marketTools.renamePublisher(handle),
      'market.updateListing': ({ id, change }) => this._marketTools.updateListing(id, change),
      'market.withdrawVersion': ({ id, version }) => this._marketTools.withdrawVersion(id, version),
      'market.deleteListing': ({ id }) => this._marketTools.deleteListing(id),
      'market.versionFiles': ({ id, version }) => this._marketTools.versionFiles(id, version),
      'market.checkFolder': async ({ path: folder, draftId }) => {
        await this.publishDrafts.ready
        if (folder.toLowerCase().endsWith('.zip')) {
          const stagedDir = await this.publishStaging.stageLocalZipFile(folder)
          try {
            const plan = await this.marketTools.checkFolder(stagedDir, draftId ?? null)
            const keep =
              Boolean(plan.ask) ||
              Boolean(plan.convertible) ||
              Boolean(plan.candidates && plan.candidates.length > 0)
            if (!keep) {
              await this.publishStaging.discard(stagedDir)
              return { ...plan, sourceLabel: path.basename(folder) }
            }
            return { ...plan, stagedPath: stagedDir, sourceLabel: path.basename(folder) }
          } catch (error) {
            await this.publishStaging.discard(stagedDir)
            throw error
          }
        }
        const github = this.publishStaging.githubOf(folder)
        return this.marketTools.checkFolder(folder, draftId ?? null, github)
      },
      'market.inspectGithub': ({ url }) => inspectGithubToAdd(url, this.options.appVersion),
      'market.inspectLocal': ({ path: target }) => this.marketSkills.inspectLocal(target),
      'market.installGithubTheme': async ({ url, use }) => {
        const { files, github } = await extractGithubThemeFiles(url)
        const res = await this.parts.settings.themeCall({
          kind: 'installGithub',
          files,
          github,
          use: use !== false,
        })
        if (res.kind !== 'installGithub') {
          throw new HostError('unavailable', 'Unexpected theme install response.')
        }
        return res.result
      },
      'market.installLocalTheme': async ({ path: targetPath, use }) => {
        const res = await this.parts.settings.themeCall({
          kind: 'installLocal',
          path: targetPath,
          use: use !== false,
        })
        if (res.kind !== 'installLocal') {
          throw new HostError('unavailable', 'Unexpected theme install response.')
        }
        return res.result
      },
      'market.localThemes': async () => {
        const res = await this.parts.settings.themeCall({ kind: 'list' })
        if (res.kind !== 'list') {
          throw new HostError('unavailable', 'Unexpected theme list response.')
        }
        const themes: LocalThemePublishCandidate[] = res.themes
          .filter(
            (item): item is HostThemeSummary & { path: string } =>
              (item.source === 'file' || item.source === 'github') &&
              typeof item.path === 'string' &&
              item.path.length > 0,
          )
          .map((item) => ({
            id: item.id,
            name: item.name,
            version: item.version ?? null,
            format: item.format === 1 ? 1 : 2,
            optionsCount: item.optionsCount ?? 0,
            hasCss: item.hasCss === true,
            path: item.path,
            ...(item.github ? { github: item.github } : {}),
            ...(item.swatch ? { swatch: item.swatch } : {}),
          }))
        return { themes }
      },
      'market.checkGithubPublish': async (request) => {
        await this.publishDrafts.ready
        return this.githubPublish.plan(request)
      },
      'market.checkZipPublish': async ({ fileName, dataBase64 }) => {
        await this.publishDrafts.ready
        const stagedDir = await this.publishStaging.stageZipBuffer(
          Buffer.from(dataBase64, 'base64'),
        )
        try {
          const plan = await this.marketTools.checkFolder(stagedDir, null)
          const keep =
            Boolean(plan.ask) ||
            Boolean(plan.convertible) ||
            Boolean(plan.candidates && plan.candidates.length > 0)
          if (!keep) {
            await this.publishStaging.discard(stagedDir)
            return { ...plan, sourceLabel: fileName }
          }
          return { ...plan, stagedPath: stagedDir, sourceLabel: fileName }
        } catch (error) {
          await this.publishStaging.discard(stagedDir)
          throw error
        }
      },
      'market.discardPublishStaging': async ({ path: targetPath }) => {
        await this.publishStaging.discard(targetPath)
      },
      'market.convertFolder': ({ path: folder }) => this.pluginConverter.folder(folder),
      'market.convertListing': ({ id }) => this.pluginConverter.listing(id),
      'market.publishFolder': async ({
        path: folder,
        draftId,
        visibility,
        notes,
        handle,
        listing,
      }) => {
        await this.publishDrafts.ready
        // A first publish sets the publisher name before anything is uploaded, as the card does.
        if (handle !== undefined) await this.setPublisher(handle)
        const staged = this.publishStaging.isStagedPath(folder)
        const result = await this.marketTools.publishFolder(folder, {
          draftId: draftId ?? null,
          visibility: visibility ?? null,
          notes: notes ?? null,
          listing: listing ?? null,
          ...(staged ? { ephemeral: true, github: this.publishStaging.githubOf(folder) } : {}),
        })
        if (staged) await this.publishStaging.discard(folder)
        return result
      },
      'market.community': ({ refresh, ...query }) =>
        this._marketCommunity.directory(query, refresh === true),
      'market.communityListing': ({ id }) => this._marketCommunity.listing(id),
      'market.communityWorkflow': ({ id }) => this._marketCommunity.workflow(id),
      'market.communityInstalled': ({ refresh }) =>
        this._marketCommunity.installed(refresh === true),
      'market.addCommunityWorkflow': ({ id, approve }) =>
        this._marketCommunity.installWorkflow(id, approve ? { approve: true } : undefined),
      'market.reportCommunity': (report) =>
        this.marketCommunity.report({ kind: 'report', ...report }),
      'market.bundlePrepare': ({ id }) => this._marketBundles.prepare(id),
      'market.bundlePrepareLocal': ({ path: filePath }) =>
        this._marketBundles.prepareLocal(filePath),
      'market.bundleCommit': ({ token, values }) => this._marketBundles.commit(token, values),
      'market.bundleCancel': ({ token }) => this._marketBundles.cancel(token),
      'market.cancelAddSkill': ({ id }) => this.marketSkills.cancelAdd(id),
      'market.localSkillSources': ({ ids }) => this.marketSkills.localSources(ids),
      'market.syncLocalSkills': async ({ items }) => ({
        results: await this.marketSkills.syncLocalSkills(items, this.parts.settings.saveSkill),
      }),
      'market.skillUsage': async () => {
        const [usage, recentUpdates] = await Promise.all([
          this.skillUsage.snapshot(this.core.settings.marketplace.skills),
          this.marketSkills.recentUpdates(),
        ])
        return { ...usage, recentUpdates }
      },
      'market.restoreSkill': async ({ id }) => {
        const restored = await this.marketSkills.restoreRemoved(id)
        await this.parts.settings.settingsCall({
          kind: 'change',
          patch: { marketplace: { skillsEdit: { put: [restored] } } },
        })
        return restored
      },
      'market.rollBackSkill': ({ id }) =>
        this.marketSkills.rollBackSkill(id, this.parts.settings.saveSkill),
      // Saved as the publisher types, so Published is not told: its list reads drafts on its own.
      'market.saveDraftEdits': ({ path: folder, listingId, manifest, edits }) =>
        this.publishDrafts.saveEdits(folder, listingId, manifest, edits),
      'market.writeListingText': ({ id, locale, text }) =>
        this.marketTools.writeListingText(id, locale, text),
      'market.uploadScreenshot': ({ id, type, data }) =>
        this.marketTools.uploadScreenshot(id, type, data),
      'market.screenshot': ({ shot }) => this.marketIcons.waited(shot, 'preview'),
      'market.releaseLocal': ({ path: folder }) => this.marketSkills.releaseLocal(folder),
      'market.githubAccess': ({ repository }) => this.marketTools.githubAccess(repository, true),
      'market.claimListing': ({ id }) => this.marketTools.claimListing(id),
      'market.createSourceDraft': ({ id }) => this.marketTools.createSourceDraft(id),
      'market.checkSourceDraft': async ({ id, draft: draftId }) => {
        await this.publishDrafts.ready
        const found = await this.marketTools.sourceDraft(id, draftId)
        const { repository, folder, follow, draft } = found
        const release = draft.tag ? `/releases/tag/${encodeURIComponent(draft.tag)}` : ''
        return this.githubPublish.plan(
          {
            url: `https://github.com/${repository}${release}`,
            subpath: folder,
            follow: draft.tag ? 'release' : follow,
            ...(draft.commit ? { commit: draft.commit } : {}),
          },
          { listing: id, id: draftId },
        )
      },
      'market.dismissSourceDraft': ({ id, draft }) =>
        this.marketTools.dismissSourceDraft(id, draft),
      'market.unpinField': ({ id, path: field }) => this.marketTools.unpinField(id, field),
      'market.writeListing': (params) => this.parts.lightTasks.writeListingText(params),
      'market.sharedListing': ({ address }) => this.marketCommunity.shared(address),
      'market.communityNeeds': ({ id }) => this.marketCommunity.needs(id),
      'market.communityFeatured': ({ refresh }) => this.marketCommunity.featured(refresh === true),
      'market.translateListing': (params) => this.parts.lightTasks.translateListing(params),
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.marketCalls.values()) {
      resolve({
        error: {
          code: 'network',
          status: null,
          message: `${PRODUCT_NAME} stopped before it answered.`,
        },
      })
    }
    this.marketCalls.clear()
  }
}
