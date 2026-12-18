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
import type { HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { keptTool, type SuggestedTool } from '@shared/workflow'
import os from 'node:os'
import path from 'node:path'
import { findCommand, isExecutableFile, type Env } from '../../node/find-command'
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
import { fromDevice } from './common'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

export class HostMarket {
  private marketIcons!: MarketIcons
  /** The Marketplace's catalog of MCP servers, from the registry. */
  marketCatalog!: MarketCatalogService
  /** The plugins Claude Code and Codex agents have of their own, which Kettu only lists. */
  private ownPlugins!: OwnPluginsService
  /** The skills catalog, the skills Kettu keeps, and what each agent gets of them. */
  marketSkills!: MarketSkillsService
  /** 按 Agent 可选开启的终端 CLI Skills 目录受管软链同步服务。 */
  skillTerminal!: SkillTerminalService
  /** The Kettu Marketplace's listings and the downloads of their files. */
  marketCommunity!: MarketCommunityService
  marketBundles!: MarketBundlesService
  /** The host's Kettu account from main, while signed in with Kettu's services on. */
  private marketAccount: MarketAccount | null = null
  /** Marketplace API calls awaiting main's answer. */
  readonly marketCalls = new Map<number, (answer: MarketCallAnswer) => void>()
  private nextMarketCall = 1
  /** What was put off or refused, to publish later. */
  publishDrafts!: PublishDrafts
  /** The Marketplace tools of Kettu's MCP service. */
  marketTools!: MarketTools
  private pluginConverter!: PluginConverter

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'agents' | 'bots' | 'plugins' | 'service' | 'settings' | 'workflows'
    >,
  ) {}

  /** Builds `publishDrafts`, `pluginConverter` and `marketTools`. */
  buildPublishing(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this.publishDrafts = new PublishDrafts(options.userDataPath, log)
    this.pluginConverter = new PluginConverter({
      call: (call) => this.marketCall(call),
      appVersion: options.appVersion,
      folder: path.join(options.userDataPath, 'plugin-conversions'),
      platform: options.platform,
    })
    this.marketIcons = new MarketIcons({
      dir: path.join(options.userDataPath, 'marketplace-icons'),
      log,
      call: (call) => this.marketCall(call),
    })
    this.marketTools = new MarketTools({
      account: () => this.marketAccount,
      call: (call) => this.marketCall(call),
      ask: (sessionId, ask) => this.core.sessions.marketAsked(sessionId, ask, MARKET_WAIT_MS),
      settle: (sessionId, entryId, outcome) =>
        this.core.sessions.marketSettled(sessionId, entryId, outcome),
      tell: (sessionId, text) => {
        this.core.sessions.sendCardAnswer(sessionId, text).catch((error: unknown) => {
          log('warn', `Could not tell a session about its card: ${(error as Error).message}`)
        })
      },
      drafts: this.publishDrafts,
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
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const home = os.homedir()
    const { net } = this.core
    this.marketCatalog = new MarketCatalogService({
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
    this.marketCommunity = new MarketCommunityService({
      userDataPath: options.userDataPath,
      log,
      account: () => this.marketAccount,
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
    })
    this.marketBundles = new MarketBundlesService({
      userDataPath: options.userDataPath,
      file: bundlesFile(options.userDataPath, log),
      log,
      platform,
      home,
      nodeVersion: process.versions.node,
      listing: (id) => this.marketCommunity.listing(id),
      download: (id, kind) => this.marketCommunity.download(id, kind),
      find: (command) =>
        findCommand(command, {
          platform,
          env: this.core.env.agentEnv() as Env,
          isExecutable: (file) => isExecutableFile(file, platform),
        }),
      servers: () => this.core.settings.marketplace.mcp,
      fetch: net,
    })
    void this.marketBundles.sweep()
    this.marketSkills = new MarketSkillsService({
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
      kettu: (id) => this.marketCommunity.download(id, 'skill'),
      kettuLatestVersion: async (listingId) => {
        const result = await this.marketCommunity.listing(listingId)
        return result.state === 'listed' ? result.listing.version : null
      },
      ownSkills: () => this.parts.service.artifactService.guideFlags,
      kettuOn: (agentId) => !this.core.settings.mcp.kettu.off.includes(agentId),
      fetch: net,
    })
    this.skillTerminal = new SkillTerminalService({
      log,
      ledger: skillTerminalLedgerFile(options.userDataPath, log),
      platform,
      home,
      storeRoot: this.marketSkills.managedStoreRoot(),
      agents: () =>
        this.core.agents.ids().filter((id) => !this.core.settings.disabledAgents.includes(id)),
      configFolder: (agentId) => this.core.agents.configFolder(agentId),
      skills: () => this.core.settings.marketplace.skills,
      skillDir: (skill) => this.marketSkills.managedSkillDir(skill),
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
    await this.marketSkills.sync()
    this.core.sessions.libraryChanged(() => true)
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
        const found = await this.marketCommunity.listing(listing)
        server =
          found.state === 'listed' && found.listing.kind === 'mcp-server' ? found.server : null
      } else {
        server = (await this.marketCatalog.search(ref)).items.find((s) => s.id === ref) ?? null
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
      const found = await this.marketCommunity.listing(listing)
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
    const skill = (await this.marketSkills.skills()).catalog.find((s) => s.id === ref)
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
        entry = { ...(await this.marketSkills.add(tool.skill)), agents: 'all', on: true }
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
  private marketCall<K extends MarketCall['kind']>(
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
  private async setPublisher(handle: string): Promise<void> {
    if (!HANDLE.test(handle))
      throw new HostError('invalid_params', t('marketPublish.handleInvalid'))
    try {
      await this.marketTools.setPublisher(handle)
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
    await this.skillTerminal.sync()
    this.core.hub.broadcast({ type: 'market.skillTerminalChanged' })
    const now = this.core.settings.marketplace.skills
    const of = (skills: typeof now, agentId: AgentId): string =>
      JSON.stringify(skills.filter((skill) => skillFor(skill, agentId)).map((s) => [s.id, s.name]))
    this.core.sessions.libraryChanged((agentId) => of(before, agentId) !== of(now, agentId))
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
        if (!was.has(id)) void this.marketCommunity.count(id, version, 'install')
        else if (was.get(id) !== version) void this.marketCommunity.count(id, version, 'update')
      }
    }
  }

  handlers(): HandlersOf<
    | 'market.catalog'
    | 'market.search'
    | 'market.ownPlugins'
    | 'market.skills'
    | 'market.skillRepository'
    | 'market.addSkill'
    | 'market.skillFiles'
    | 'market.reloadSkill'
    | 'market.previewLocalSkill'
    | 'market.importExternalSkill'
    | 'market.checkSkillUpdates'
    | 'market.builtinSkills'
    | 'market.skillTerminal'
    | 'market.setSkillTerminal'
    | 'market.commandsAndRoles'
    | 'market.answerPublish'
    | 'market.publishDrafts'
    | 'market.discardPublishDraft'
    | 'market.account'
    | 'market.published'
    | 'market.setPublisher'
    | 'market.updateListing'
    | 'market.withdrawVersion'
    | 'market.deleteListing'
    | 'market.versionFiles'
    | 'market.checkFolder'
    | 'market.convertFolder'
    | 'market.convertListing'
    | 'market.publishFolder'
    | 'market.community'
    | 'market.communityListing'
    | 'market.communityWorkflow'
    | 'market.communityInstalled'
    | 'market.addCommunityWorkflow'
    | 'market.reportCommunity'
    | 'market.bundlePrepare'
    | 'market.bundlePrepareLocal'
    | 'market.bundleCommit'
    | 'market.bundleCancel'
  > {
    return {
      'market.catalog': ({ refresh, cached }) =>
        this.marketCatalog.catalog(refresh === true, cached === true),
      'market.search': ({ query }) => this.marketCatalog.search(query),
      'market.ownPlugins': ({ refresh }) => this.ownPlugins.plugins(refresh === true),
      'market.skills': ({ refresh, cached }) =>
        this.marketSkills.skills(refresh === true, cached === true),
      'market.skillRepository': ({ id, refresh }) =>
        this.marketSkills.repository(id, refresh === true),
      'market.addSkill': ({ source }) => this.marketSkills.add(source),
      'market.skillFiles': (params) => this.marketSkills.skillFiles(params),
      'market.reloadSkill': async ({ id }) => {
        const updated = await this.marketSkills.reloadSkill(id)
        await this.parts.settings.settingsCall({
          kind: 'change',
          patch: { marketplace: { skillsEdit: { put: [updated] } } },
        })
        return updated
      },
      'market.previewLocalSkill': ({ path: folder }) => this.marketSkills.previewLocalSkill(folder),
      'market.importExternalSkill': async (params) => {
        const result = await this.marketSkills.importExternalSkill(params)
        if (result.status === 'imported') {
          await this.parts.settings.settingsCall({
            kind: 'change',
            patch: { marketplace: { skillsEdit: { put: [result.skill] } } },
          })
        }
        return result
      },
      'market.checkSkillUpdates': ({ ids }) => this.marketSkills.checkSkillUpdates(ids),
      'market.builtinSkills': () => this.marketSkills.builtinSkills(),
      'market.skillTerminal': () => this.skillTerminal.rows(),
      'market.setSkillTerminal': async ({ agentId, on }) => {
        const rows = await this.skillTerminal.setEnabled(agentId, on)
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
        await this.publishDrafts.ready
        return { drafts: this.publishDrafts.list() }
      },
      'market.discardPublishDraft': async ({ id }) => {
        await this.publishDrafts.remove(id)
        this.core.hub.broadcast({ type: 'market.publishedChanged' })
      },
      'market.account': () => ({ account: this.marketAccount }),
      'market.published': async () => {
        await this.publishDrafts.ready
        return this.marketTools.published()
      },
      'market.setPublisher': ({ handle }) => this.marketTools.renamePublisher(handle),
      'market.updateListing': ({ id, change }) => this.marketTools.updateListing(id, change),
      'market.withdrawVersion': ({ id, version }) => this.marketTools.withdrawVersion(id, version),
      'market.deleteListing': ({ id }) => this.marketTools.deleteListing(id),
      'market.versionFiles': ({ id, version }) => this.marketTools.versionFiles(id, version),
      'market.checkFolder': async ({ path: folder, draftId }) => {
        await this.publishDrafts.ready
        return this.marketTools.checkFolder(folder, draftId ?? null)
      },
      'market.convertFolder': ({ path: folder }) => this.pluginConverter.folder(folder),
      'market.convertListing': ({ id }) => this.pluginConverter.listing(id),
      'market.publishFolder': async ({ path: folder, draftId, visibility, notes, handle }) => {
        await this.publishDrafts.ready
        // A first publish sets the publisher name before anything is uploaded, as the card does.
        if (handle !== undefined) await this.setPublisher(handle)
        return this.marketTools.publishFolder(folder, {
          draftId: draftId ?? null,
          visibility: visibility ?? null,
          notes: notes ?? null,
        })
      },
      'market.community': ({ refresh, ...query }) =>
        this.marketCommunity.directory(query, refresh === true),
      'market.communityListing': ({ id }) => this.marketCommunity.listing(id),
      'market.communityWorkflow': ({ id }) => this.marketCommunity.workflow(id),
      'market.communityInstalled': ({ refresh }) =>
        this.marketCommunity.installed(refresh === true),
      'market.addCommunityWorkflow': ({ id, approve }) =>
        this.marketCommunity.installWorkflow(id, approve ? { approve: true } : undefined),
      'market.reportCommunity': ({ id, message }) => this.marketCommunity.report(id, message),
      'market.bundlePrepare': ({ id }) => this.marketBundles.prepare(id),
      'market.bundlePrepareLocal': ({ path: filePath }) =>
        this.marketBundles.prepareLocal(filePath),
      'market.bundleCommit': ({ token, values }) => this.marketBundles.commit(token, values),
      'market.bundleCancel': ({ token }) => this.marketBundles.cancel(token),
    }
  }
}
