// The network the plugins and link previews use: the transports through the agents' proxy, the link
// card images, web previews and the plugins' WebSockets.

import { writeLog } from '@shared/log/process-log'
import { CardImageProxy } from '../plugin-runtime/card-images'
import { createBinaryHttpsTransport } from '../plugin-runtime/network'
import { PluginWebSockets } from '../plugin-runtime/ws'
import { WebPreviewService } from '../browser/web-preview'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { PluginProjectAddService } from '../plugin-runtime/projects-api'
import { type PluginTransports, createPluginTransports } from '../plugin-runtime/transports'

export class HostWeb {
  /** The transport behind plugin scripts' `network.fetch`, through the agents' current proxy. */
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
  webPreviews!: WebPreviewService

  /** Host-managed WebSockets opened by plugins via `network.ws.*`. */
  private _pluginWebSockets!: PluginWebSockets

  /** What plugins' scripts reach over http, through the agents' current proxy. */
  pluginNet!: PluginTransports

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'plugins' | 'settings'>,
  ) {}

  get cardImages(): CardImageProxy {
    return this._cardImages
  }

  get pluginWebSockets(): PluginWebSockets {
    return this._pluginWebSockets
  }

  /** Builds `pluginNet`, `cardImages`, `webPreviews` and `pluginWebSockets`. */
  build(): void {
    const { viaProxy } = this.core
    this.pluginNet = createPluginTransports(viaProxy)
    this._cardImages = new CardImageProxy({
      transport: createBinaryHttpsTransport(viaProxy),
      customTransport: this.pluginNet.customBinary,
      publicTransport: this.pluginNet.binary,
    })
    this.webPreviews = new WebPreviewService({
      transport: this.pluginNet.binary,
      images: this._cardImages,
      log: (level, message) => writeLog(level, 'host', message),
    })
    this._pluginWebSockets = new PluginWebSockets({
      deliver: (pluginId, event, payload) =>
        this.parts.plugins.pluginEvents.to(pluginId, event, payload),
      customOrigins: (pluginId) => this.parts.plugins.pluginNetworkOrigins(pluginId),
      ...viaProxy,
      log: (level, message) => writeLog(level, 'plugins', message),
    })
  }

  handlers(): HandlersOf<`links.${string}`> {
    return {
      'links.preview': ({ url }) => this.webPreviews.preview(url),
    }
  }
}
