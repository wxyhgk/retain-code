// The windows and devices connected to the host: their ports, the requests they make, which each
// part answers, and what they hear of the projects and the environment.

import type { HostEvent, HostMethod } from '@shared/agent-host'
import type { AttentionFront } from '@shared/host-control'
import type { PortChannel } from '@shared/port-channel'
import type { FromPort } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import { pathKey } from '../../../common/node/paths'
import { PortHub, type Handlers, type Validators } from '../rpc'
import { createValidators } from '../validate'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'

export class HostClients {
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
      | 'computer'
      | 'control'
      | 'discussion'
      | 'externalMcp'
      | 'fileAccess'
      | 'files'
      | 'git'
      | 'guests'
      | 'handoff'
      | 'machine'
      | 'market'
      | 'mcpLibrary'
      | 'mcpRouter'
      | 'memory'
      | 'plugins'
      | 'presence'
      | 'providers'
      | 'remote'
      | 'routines'
      | 'sessions'
      | 'settings'
      | 'snapshots'
      | 'ssh'
      | 'surfaces'
      | 'web'
      | 'workflows'
    >,
  ) {}

  /** The requests of the app's own pages, for `own`. */
  private requests!: { handlers: Handlers; validators: Validators }

  /** A request of the computer's own user, through an agent's settings action, checked as a page's. */
  async own(method: HostMethod, params: unknown): Promise<unknown> {
    const { handlers, validators } = this.requests
    const checked = validators[method](params)
    const handler = handlers[method] as (
      params: unknown,
      ctx: { portId: string; device: null },
    ) => unknown
    return handler(checked, { portId: '', device: null })
  }

  /** Builds `hub`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const handlers = this.handlers()
    const validators = createValidators(platform)
    this.requests = { handlers, validators }
    this.core.hub = new PortHub({
      handlers,
      validators,
      closed: (portId) => this.portClosed(portId),
      broadcasted: (event) => {
        this.parts.remote.syncedChanges.saw(event)
        this.parts.plugins.pluginWorkspace.saw(event)
        this.parts.presence.saw(event)
      },
      log,
    })
    this.core.projects.setActivityLookup(() => {
      const snapshot = this.core.sessions.projectActivitySnapshot(
        this.parts.bots.bots.shownProjectBotIds(),
      )
      for (const task of this.parts.workflows.tasks.list()) {
        const activityAt = task.updatedAt || 0
        if (!(activityAt > 0)) continue
        const owner = this.core.projects.find(task.projectPath)
        const key = pathKey(owner?.path ?? task.projectPath, platform)
        const prev = snapshot.byProject.get(key) ?? 0
        if (activityAt > prev) snapshot.byProject.set(key, activityAt)
      }
      return snapshot
    })
    this.core.projects.onChange((projects, noProject, projectGroups) => {
      this.core.broadcast({ type: 'projects.changed', projects, noProject, projectGroups })
      this.parts.activity.sendFolders()
      this.parts.machine.system.forgetMounts()
      void this.parts.bots.bots
        .reconcileRegisteredProjects(projects)
        .catch((error: unknown) =>
          log(
            'warn',
            `Could not reconcile Bot grants for registered projects: ${(error as Error).message}`,
          ),
        )
    })
    this.core.env.onChange((info) => {
      this.core.broadcast({ type: 'environment.changed', info })
      this.parts.git.git?.setEnvironment(this.core.env.agentEnv() as NodeJS.ProcessEnv)
    })
    // As Reload does: the fallback's PATH may have missed programs the login shell's finds. Git's
    // tools are probed again by setEnvironment above.
    this.core.env.onRecovered(() => {
      this.core.agents
        .redetect()
        .catch((error: unknown) =>
          log('warn', `Could not detect the agents again: ${(error as Error).message}`),
        )
      void this.parts.machine.usage.refreshEnvs()
    })
  }

  /** Who shows a session in front now: any window or device, whether a local window, and which devices. */
  front(sessionId: string): AttentionFront {
    const ports = this.core.sessions.showing(sessionId)
    let local = false
    const devices: string[] = []
    for (const portId of ports) {
      const device = this.core.hub.deviceOf(portId)
      if (device) devices.push(device.id)
      else local = true
    }
    return { any: ports.length > 0, local, devices: [...new Set(devices)] }
  }

  /**
   * Serves a window's port, or a paired device's when `device` names it; with `events`, the port
   * takes only those events.
   */
  connect(
    channel: PortChannel<FromPort<HostEvent>>,
    device: PortDevice | null = null,
    events: readonly string[] | null = null,
    windowId: number | null = null,
  ): string {
    return this.core.hub.add(channel, device, events, windowId)
  }

  /** 按窗口设置补丁节流间隔，恢复可见（0ms）时立即冲刷积压补丁。 */
  setWindowPace(windowId: number, paceMs: number): void {
    this.core.hub.setWindowPace(windowId, paceMs)
  }

  private portClosed(portId: string): void {
    this.parts.handoff.portClosed(portId)
    this.parts.machine.load.portClosed(portId)
    this.parts.mcpLibrary.portClosed(portId)
    this.parts.artifacts.runtimeRequests.portClosed(portId)
    this.parts.control.miniApps.portClosed(portId)
    this.parts.control.appPages.streams.portClosed(portId)
    this.parts.artifacts.consents.portClosed(portId)
    this.parts.web.pluginProjectAdds.portClosed()
    this.parts.browser.deviceBrowser.portClosed(portId)
    this.parts.ssh.sshSignIns.portClosed(portId)
    this.parts.browser.browserTurns.portClosed(portId)
    for (const { sessionId, tabs } of this.parts.browser.browserTabs.clearSource(portId, (id) =>
      this.parts.browser.browserTabSource(id),
    )) {
      this.parts.browser.emitBrowserTabs(sessionId, tabs)
    }
    this.parts.bots.bots.portClosed(portId)
    this.core.sessions.portClosed(portId)
    this.core.hub.tellElsewhere(this.core.sessions.shownByPort())
    this.parts.artifacts.artifacts.portClosed(portId)
    this.parts.git.gitRetains.dropPort(portId)
    this.parts.git.git?.releaseAll(portId)
    this.parts.files.fileWatches.dropPort(portId)
    this.parts.presence.portClosed(portId)
  }

  /** Every request of the windows and devices, each answered by the part it is about. */
  private handlers(): Handlers {
    return {
      ...this.parts.agents.handlers(),
      ...this.parts.externalMcp.handlers(),
      ...this.parts.market.handlers(),
      ...this.parts.mcpRouter.handlers(),
      ...this.parts.mcpLibrary.handlers(),
      ...this.parts.settings.handlers(),
      ...this.parts.cards.handlers(),
      ...this.parts.sessions.handlers(),
      ...this.parts.files.handlers(),
      ...this.parts.machine.handlers(),
      ...this.parts.git.handlers(),
      ...this.parts.guests.handlers(),
      ...this.parts.discussion.handlers(),
      ...this.parts.snapshots.handlers(),
      ...this.parts.presence.handlers(),
      ...this.parts.handoff.handlers(),
      ...this.parts.routines.handlers(),
      ...this.parts.bots.handlers(),
      ...this.parts.plugins.handlers(),
      ...this.parts.web.handlers(),
      ...this.parts.workflows.handlers(),
      ...this.parts.artifacts.handlers(),
      ...this.parts.control.handlers(),
      ...this.parts.browser.handlers(),
      ...this.parts.computer.handlers(),
      ...this.parts.ssh.handlers(),
      ...this.parts.memory.handlers(),
      ...this.parts.fileAccess.handlers(),
      ...this.parts.surfaces.handlers(),
      ...this.parts.providers.handlers(),
    }
  }
}
