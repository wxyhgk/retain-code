// The network the plugins and link previews use: the transports through the agents' proxy, the link
// card images, web previews and the plugins' WebSockets.

import { writeLog } from '@shared/log/process-log'
import type { SystemProxyResolver } from '../../../common/node/proxy-resolve'
import { CardImageProxy } from '../plugin-runtime/card-images'
import {
  createBinaryHttpsTransport,
  createCustomBinaryTransport,
  createCustomHttpTransport,
  createHttpsTransport,
  type BinaryHttpTransport,
  type HttpTransport,
} from '../plugin-runtime/network'
import { PluginWebSockets } from '../plugin-runtime/ws'
import { WebPreviewService } from '../browser/web-preview'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { PluginProjectAddService } from '../plugin-runtime/projects-api'

export class HostWeb {
  /** The transport behind plugin scripts' `network.fetch`, through the agents' current proxy. */
  private _pluginTransport!: HttpTransport
  /** The transport behind `network.custom` origins explicitly entered in a plugin's URL settings. */
  private _pluginCustomTransport!: HttpTransport
  /** The same two for bodies read as bytes: link card images and `network.download`. */
  private _pluginBinaryTransport!: BinaryHttpTransport
  private _pluginCustomBinaryTransport!: BinaryHttpTransport
  /** User-confirmed project additions requested by plugins via `projects.add`. */
  readonly pluginProjectAdds = new PluginProjectAddService({
    platform: () => this.options.platform,
    userDataPath: () => this.options.userDataPath,
    hostName: () => this.parts.settings.localHostName(),
    projects: () => this.core.projects.list(),
    addProject: (canonicalPath, options) => this.core.projects.add(canonicalPath, options),
    pluginInfo: (pluginId) =>
      this.parts.plugins.plugins.infoOf(pluginId, this.core.settings.locale),
    interactivePorts: () => this.core.hub.interactivePorts(),
    isInteractivePort: (portId) => this.core.hub.isInteractivePort(portId),
    broadcast: (event) => this.core.hub.broadcast(event),
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** Safe image validator/proxy shared by plugin link cards and default web link previews. */
  private _cardImages!: CardImageProxy
  /** Automatic Open Graph / meta preview service for ordinary public web links. */
  private webPreviews!: WebPreviewService
  /** Host-managed WebSockets opened by plugins via `network.ws.*`. */
  private _pluginWebSockets!: PluginWebSockets

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'plugins' | 'settings'>,
  ) {}

  get pluginTransport(): HttpTransport {
    return this._pluginTransport
  }

  get pluginCustomTransport(): HttpTransport {
    return this._pluginCustomTransport
  }

  get pluginBinaryTransport(): BinaryHttpTransport {
    return this._pluginBinaryTransport
  }

  get pluginCustomBinaryTransport(): BinaryHttpTransport {
    return this._pluginCustomBinaryTransport
  }

  get cardImages(): CardImageProxy {
    return this._cardImages
  }

  get pluginWebSockets(): PluginWebSockets {
    return this._pluginWebSockets
  }

  /** Builds `pluginTransport`, `pluginCustomTransport`, `pluginBinaryTransport`, `pluginCustomBinaryTransport`, `cardImages`, `webPreviews` and `pluginWebSockets`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const resolveSystemProxy: SystemProxyResolver | undefined =
      options.resolveSystemProxy || options.canResolveSystemProxy
        ? (url) => this.core.resolveSystemProxy(url)
        : undefined
    this._pluginTransport = createHttpsTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
    })
    this._pluginCustomTransport = createCustomHttpTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
    })
    const pluginBinaryTransport = createBinaryHttpsTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
    })
    this._pluginBinaryTransport = pluginBinaryTransport
    const pluginCustomBinaryTransport = createCustomBinaryTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
    })
    this._pluginCustomBinaryTransport = pluginCustomBinaryTransport
    const publicWebTransport = createBinaryHttpsTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
      allowHttp: true,
    })
    this._cardImages = new CardImageProxy({
      transport: pluginBinaryTransport,
      customTransport: pluginCustomBinaryTransport,
      publicTransport: publicWebTransport,
    })
    this.webPreviews = new WebPreviewService({
      transport: publicWebTransport,
      images: this._cardImages,
      log: (level, message) => writeLog(level, 'host', message),
    })
    this._pluginWebSockets = new PluginWebSockets({
      deliver: (pluginId, event, payload) => {
        if (
          this.parts.plugins.pluginHost.status().find((p) => p.id === pluginId)?.state !== 'active'
        )
          return
        this.parts.plugins.pluginHost
          .deliverEvent(pluginId, event, payload)
          .catch((error: unknown) => {
            writeLog(
              'warn',
              'plugins',
              `Could not deliver ${event} to ${pluginId}: ${(error as Error).message}`,
            )
          })
      },
      customOrigins: (pluginId) => this.parts.plugins.pluginNetworkOrigins(pluginId),
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
      log: (level, message) => writeLog(level, 'plugins', message),
    })
  }

  handlers(): HandlersOf<`links.${string}`> {
    return {
      'links.preview': ({ url }) => this.webPreviews.preview(url),
    }
  }
}
