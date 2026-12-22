// Kettu's own features as a tree of paths, and the mini apps and their pages mounted in it.

import type { SystemProxyResolver } from '../../../common/node/proxy-resolve'
import { controlAccess, mountControlProviders } from '../control-tree/providers'
import { ControlError } from '../control-tree/registry'
import { ControlTreeService } from '../control-tree/service'
import { CONTROL_LIST } from '../control-tree/tools'
import { HostError } from '../errors'
import { t } from '../i18n'
import { SWITCH_EXTENSION } from '../marketplace/extension-tools'
import { appControls } from '../mini-apps/controls'
import { appHandlers } from '../mini-apps/handlers'
import { appPageHandlers, AppPages } from '../mini-apps/pages'
import { appEnvironment, AppRunner, type AppRunnerOptions } from '../mini-apps/runner'
import { MiniApps } from '../mini-apps/service'
import { NotesServer } from '../notes/server'
import { createBinaryHttpsTransport } from '../plugin-runtime/network'
import { processControl } from '../system/process-tree'
import { CHANGE_SETTINGS } from '../settings/tools'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

export class HostControl {
  /** Kettu's own features as a tree of paths; `controlTree.tree.mount` adds a part. */
  private _controlTree!: ControlTreeService
  private _miniApps!: MiniApps
  private _appPages!: AppPages
  private _notes!: NotesServer

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'agents' | 'lightTasks' | 'plugins' | 'remote' | 'service' | 'settings' | 'web'
    >,
  ) {}

  get controlTree(): ControlTreeService {
    return this._controlTree
  }

  get miniApps(): MiniApps {
    return this._miniApps
  }

  get appPages(): AppPages {
    return this._appPages
  }

  /** RetainNote's server, for the Notes page. */
  get notes(): NotesServer {
    return this._notes
  }

  /** `host:notes-open`: only main asks, for the folder the user chose in its dialog. */
  async notesOpen(requestId: number, folder: string): Promise<void> {
    const result = await this._notes.open(folder)
    this.options.send({ type: 'host:notes-opened', requestId, result })
  }

  /** Builds `controlTree`. */
  buildTree(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._controlTree = new ControlTreeService({
      userDataPath: options.userDataPath,
      log,
      enabled: () => this.parts.service.artifactService.toolOn(CONTROL_LIST),
      owner: (sessionId) => this.core.sessions.browserSession(sessionId),
      access: (sessionId) => controlAccess(this.core.sessions, sessionId),
      ask: (sessionId, ask, waitMs) => this.core.sessions.settingsAsked(sessionId, ask, waitMs),
      recorded: (sessionId, items, control) =>
        this.core.sessions.settingsRecorded(sessionId, items, control),
      settle: (sessionId, entryId, outcome) =>
        this.core.sessions.settingsSettled(sessionId, entryId, outcome),
      words: (key) => t(key),
      changed: () => this.core.hub.broadcast({ type: 'controlTree.changed' }),
    })
  }

  /** Builds `miniApps`, `appPages` and `notes`. */
  buildApps(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const resolveSystemProxy: SystemProxyResolver | undefined =
      options.resolveSystemProxy || options.canResolveSystemProxy
        ? (url) => this.core.resolveSystemProxy(url)
        : undefined
    const control = processControl(platform)
    const running = {
      platform,
      env: () => this.core.env.agentEnv(),
      control,
      trees: {
        launched: (root) => this.parts.agents.trees.launched(root),
        reap: (root, label, reaping) => this.parts.agents.trees.reap(root, label, reaping),
      },
      node: options.nodeRuntime,
      log,
    } satisfies Partial<AppRunnerOptions>
    // Choosing the folder in the system's dialog is the user's yes to running what is in it.
    this._notes = new NotesServer({
      runner: new AppRunner({ ...running, allowed: () => true, changed: () => {} }),
      alive: (pid) => {
        try {
          control.kill(pid, 0)
          return true
        } catch {
          return false
        }
      },
      delay: (ms) => control.delay(ms),
    })
    let appRunner!: AppRunner
    this._miniApps = new MiniApps({
      root: options.userDataPath,
      platform,
      env: async () => appEnvironment(await this.core.env.agentEnv(), platform),
      runner: (hooks) => {
        appRunner = new AppRunner({
          ...running,
          allowed: hooks.allowed,
          changed: (id) => {
            hooks.changed(id)
            this._appPages.runChanged(id)
          },
        })
        return appRunner
      },
      network: {
        binary: createBinaryHttpsTransport({
          env: () => this.core.env.agentEnv(),
          ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
          platform,
        }),
        text: this.parts.web.pluginTransport,
      },
      sample: {
        agentFor: () => this.parts.lightTasks.sampleAgent(null),
        answer: (agent, question) => this.parts.lightTasks.answerQuestion(agent, question),
      },
      changed: () => this.core.hub.broadcast({ type: 'apps.changed' }),
      log,
    })
    this._appPages = new AppPages({
      app: async (id) =>
        (await this._miniApps.read(id)) ? this._miniApps.summary(id).catch(() => null) : null,
      runner: appRunner,
      written: (id) => this._miniApps.written(id),
      buildFailed: (id, message) => this._miniApps.buildFailed(id, message),
      log,
    })
  }

  /** Builds its wiring. */
  mount(): void {
    mountControlProviders(this._controlTree.tree, {
      tools: this.parts.service.artifactService.controlCalls,
      settings: this.parts.settings.settingsTools,
      plugins: this.parts.plugins.plugins,
      bridge: (call) => this.parts.remote.hostBridgeCall(call),
      isBot: (sessionId) => this.core.sessions.botRefOf(sessionId) !== null,
      settingsOn: () => this.parts.service.artifactService.toolOn(CHANGE_SETTINGS),
      pluginsOn: () => this.parts.service.artifactService.toolOn(SWITCH_EXTENSION),
    })
    this._controlTree.tree.mount(
      'mini-apps',
      'apps',
      appControls(this._miniApps, (code, message) => new ControlError(code, message)),
    )
  }

  handlers(): HandlersOf<`apps.${string}` | `controlTree.${string}`> {
    return {
      ...appHandlers(this._miniApps, (portId, stream, answer) =>
        this.core.hub.send([portId], { type: 'apps.runtime', stream, answer }),
      ),
      ...appPageHandlers(this._appPages),
      'controlTree.state': () => this._controlTree.state(),
      'controlTree.setRoot': ({ root, enabled }) => this._controlTree.setRoot(root, enabled),
      'controlTree.grant': ({ prefix, for: holder, minutes }, { device }) => {
        // What a computer's agents may do here is never up to that computer.
        if (device && 'computer' in holder) {
          throw new HostError('forbidden', t('controlTree.grantHere'))
        }
        return this._controlTree.grant(prefix, holder, minutes)
      },
      'controlTree.endGrant': ({ id }) => this._controlTree.endGrant(id),
      'controlTree.audit': (params) => this._controlTree.records(params),
      'controlTree.remote': (call, { device }) => {
        if (!device) {
          throw new HostError('forbidden', 'controlTree.remote is only for paired computers.')
        }
        return this._controlTree.remote(device.id, call)
      },
    }
  }
}
