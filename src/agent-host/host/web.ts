// The network the plugins and link previews use: the transports through the agents' proxy, the link
// card images, web previews and the plugins' WebSockets.

import { writeLog } from '@shared/log/process-log'
import type { SystemProxyResolver } from '../../node/proxy-resolve'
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
import { WebPreviewService } from '../web-preview'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

export class HostWeb {
  /** The transport behind plugin scripts' `network.fetch`, through the agents' current proxy. */
  pluginTransport!: HttpTransport
  /** The transport behind `network.custom` origins explicitly entered in a plugin's URL settings. */
  pluginCustomTransport!: HttpTransport
  /** The same two for bodies read as bytes: link card images and `network.download`. */
  pluginBinaryTransport!: BinaryHttpTransport
  pluginCustomBinaryTransport!: BinaryHttpTransport
  /** Safe image validator/proxy shared by plugin link cards and default web link previews. */
  cardImages!: CardImageProxy
  /** Automatic Open Graph / meta preview service for ordinary public web links. */
  private webPreviews!: WebPreviewService
  /** Host-managed WebSockets opened by plugins via `network.ws.*`. */
  pluginWebSockets!: PluginWebSockets

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'plugins'>,
  ) {}

  /** Builds `pluginTransport`, `pluginCustomTransport`, `pluginBinaryTransport`, `pluginCustomBinaryTransport`, `cardImages`, `webPreviews` and `pluginWebSockets`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const resolveSystemProxy: SystemProxyResolver | undefined =
      options.resolveSystemProxy || options.canResolveSystemProxy
        ? (url) => this.core.resolveSystemProxy(url)
        : undefined
    this.pluginTransport = createHttpsTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
    })
    this.pluginCustomTransport = createCustomHttpTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
    })
    const pluginBinaryTransport = createBinaryHttpsTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
    })
    this.pluginBinaryTransport = pluginBinaryTransport
    const pluginCustomBinaryTransport = createCustomBinaryTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
    })
    this.pluginCustomBinaryTransport = pluginCustomBinaryTransport
    const publicWebTransport = createBinaryHttpsTransport({
      env: () => this.core.env.agentEnv(),
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      platform,
      allowHttp: true,
    })
    this.cardImages = new CardImageProxy({
      transport: pluginBinaryTransport,
      customTransport: pluginCustomBinaryTransport,
      publicTransport: publicWebTransport,
    })
    this.webPreviews = new WebPreviewService({
      transport: publicWebTransport,
      images: this.cardImages,
      log: (level, message) => writeLog(level, 'host', message),
    })
    this.pluginWebSockets = new PluginWebSockets({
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
