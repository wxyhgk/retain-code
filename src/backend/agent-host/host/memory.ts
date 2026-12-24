// Kettu's memory of the user and of each project, which every session is handed.

import type { MemorySource } from '@shared/memory'
import path from 'node:path'
import { MemoryService } from '../memory/service'
import { memoryCall } from './common'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

/** The user's own writes to Kettu's memory, from Settings, name no agent or session. */
const BY_USER: MemorySource = { agentId: null, sessionId: null }

export class HostMemory {
  /** Kettu's memory of the user and of each project, which every session is handed. */
  private _memory!: MemoryService

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'agents' | 'bots' | 'market' | 'plugins' | 'service'>,
  ) {}

  get memory(): MemoryService {
    return this._memory
  }

  /** Builds `memory`. */
  build(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._memory = new MemoryService({
      root: path.join(options.userDataPath, 'memory'),
      log,
      projects: () => this.core.projects.list().map(({ path, name }) => ({ path, name })),
      claudeAgents: () => this.parts.agents.claudeAgents(),
      botName: (botId) => this.parts.bots.bots.nameOf(botId),
      locale: () => this.core.settings.locale,
      plugins: {
        memoryBackends: (locale) => this.parts.plugins.plugins.memoryBackends(locale),
        memoryBackendOf: (pluginId) => this.parts.plugins.plugins.memoryBackendOf(pluginId),
      },
      dispatcher: this.parts.plugins.pluginMemoryBackends,
    })
    this._memory.onChange(() => this.core.hub.broadcast({ type: 'memory.changed' }))
  }

  handlers(): HandlersOf<`memory.${string}`> {
    const { sessions } = this.core
    const { memory } = this
    return {
      'memory.overview': () => memoryCall(() => memory.overview()),
      'memory.list': ({ scope, query, offset, limit }) =>
        memoryCall(() => memory.list(scope, { query, offset, limit })),
      'memory.query': ({ scope, query, offset, limit }) =>
        memoryCall(() => memory.listPage(scope, { query, offset, limit })),
      'memory.get': ({ scope, id }) => memoryCall(() => memory.get(scope, id)),
      'memory.save': ({ scope, id, draft }) =>
        memoryCall(async () => (await memory.save(scope, id, draft, BY_USER)).entry),
      'memory.remove': ({ scope, id }) =>
        memoryCall(async () => {
          await memory.remove(scope, id, BY_USER)
        }),
      'memory.moveToGlobal': ({ project, id }) =>
        memoryCall(() => memory.moveToGlobal(project, id)),
      'memory.setEnabled': ({ enabled }) =>
        memoryCall(async () => {
          const was = memory.enabled
          await memory.setEnabled(enabled)
          if (memory.enabled !== was) {
            sessions.memorySwitched()
            this.parts.bots.bots.markAllBotContextsDirty()
            void this.parts.service.artifactService.notifyMemoryConfigChanged()
            void this.parts.market.ownSkillsChanged()
          }
        }),
      'memory.setBotEnabled': ({ enabled }) =>
        memoryCall(async () => {
          const was = memory.botEnabled
          await memory.setBotEnabled(enabled)
          if (memory.botEnabled !== was) {
            sessions.memorySwitched()
            this.parts.bots.bots.markAllBotContextsDirty()
            void this.parts.service.artifactService.notifyMemoryConfigChanged()
            void this.parts.market.ownSkillsChanged()
          }
        }),
      'memory.setProviders': (providers) =>
        memoryCall(async () => {
          const updated = await memory.setProviders(providers)
          this.core.hub.broadcast({ type: 'plugins.changed' })
          return updated
        }),
      'memory.backendStatus': ({ backendId }) => memoryCall(() => memory.backendStatus(backendId)),
      'memory.importScan': () => memoryCall(() => memory.importScan()),
      'memory.import': ({ sources, global }) => memoryCall(() => memory.import(sources, global)),
    }
  }
}
