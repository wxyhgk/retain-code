// The owner's host as the app reaches it, over a guest's link: what a guest may ask goes there and
// the rest is answered here, as an older host without it would.

import type { EnvironmentInfo, GitHubStarState, RoutineList } from '@shared/agent-host'
import type { BotList } from '@shared/bots'
import { guestMayAsk, isGuestLookMethod, type GuestWelcome } from '@shared/guest'
import type { CommunityInstalled } from '@shared/market-community'
import type { NoProject } from '@shared/no-project'
import { PortRequestError } from '@shared/port-rpc'
import { PRODUCT_NAME } from '@shared/product'
import type { GuestLink, GuestLinkState } from '@shared/remote/guest-link'
import { hostSettingsPart, type HostInfo } from '@shared/remote/host-admin'
import type { HostLink, LinkState } from '@shared/remote/link'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { i18n } from '@renderer/lib/i18n'

/** The part of a device's link the app's API is made on. */
export type AppLink = Pick<
  HostLink,
  | 'state'
  | 'request'
  | 'send'
  | 'wake'
  | 'onState'
  | 'onMessage'
  | 'onHostEvent'
  | 'onAdminEvent'
  | 'onTerminalEvent'
  | 'onDeviceEvent'
  | 'onRemoteDesktopEvent'
>

const none = (): (() => void) => () => {}

/**
 * What the app reads as it starts and a guest has none of, so its lists are empty rather than
 * failed. The first ones it only says, and nobody listens to them from a guest.
 */
const EMPTY = new Map<string, unknown>(
  Object.entries({
    'sessions.show': null,
    'bots.show': null,
    'git.watchReferences': null,
    'sessions.reportDrafts': null,
    'sessions.removeEmpty': null,
    'sessions.markRead': null,
    'sessions.takeReturned': [],
    'sessions.unreadable': [],
    'agents.environment': {
      source: 'inherited',
      shell: null,
      resolvedAt: null,
      durationMs: null,
      warning: null,
      nodeVersion: null,
      npmPath: null,
    } satisfies EnvironmentInfo,
    'projects.noProject': { pinnedAt: null } satisfies NoProject,
    'projects.groups': [],
    'autofix.snapshot': [],
    'star.state': { gh: null, starred: true, card: false, line: false } satisfies GitHubStarState,
    'routines.list': { routines: [], problem: null } satisfies RoutineList,
    'bots.list': { bots: [], requests: [], channels: [] } satisfies BotList,
    'tasks.list': [],
    'reminders.list': { reminders: [] },
    'market.communityInstalled': { plugins: [], standings: {} } satisfies CommunityInstalled,
  }),
)

export class GuestHost implements AppLink {
  private current: LinkState
  private readonly stateListeners = new Set<(state: LinkState) => void>()
  private readonly eventListeners = new Set<(event: unknown) => void>()

  constructor(
    private readonly link: GuestLink,
    private readonly welcome: GuestWelcome,
  ) {
    this.current = connected(welcome)
  }

  get state(): LinkState {
    return this.current
  }

  /** The guest's link changed, after it first opened. */
  changed({ state }: GuestLinkState): void {
    this.current =
      state === 'open'
        ? connected(this.welcome)
        : { kind: 'reconnecting', reason: null, kept: false }
    for (const listener of [...this.stateListeners]) listener(this.current)
  }

  event(event: unknown): void {
    for (const listener of [...this.eventListeners]) listener(event)
  }

  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const { rights, kind, host } = this.welcome
    if (method === 'host.info') return Promise.resolve(infoOf(host))
    if (method === 'settings.get') return Promise.resolve(hostSettingsPart(DEFAULT_SETTINGS))
    if (EMPTY.has(method)) return Promise.resolve(structuredClone(EMPTY.get(method)))
    if (
      method === 'media.read' ||
      isGuestLookMethod(method) ||
      guestMayAsk(method, { rights, target: { kind } })
    ) {
      const result = this.link.request(method, params, signal)
      return method === 'files.read' ? result.then(readOnlyFile) : result
    }
    return Promise.reject(
      new PortRequestError({ code: 'unknown_method', message: i18n.t('share:guest.ownerOnly') }),
    )
  }

  send(): void {}

  wake(): void {
    this.link.wake()
  }

  onState(listener: (state: LinkState) => void): () => void {
    this.stateListeners.add(listener)
    listener(this.current)
    return () => this.stateListeners.delete(listener)
  }

  onHostEvent(listener: (event: unknown) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  readonly onMessage = none
  readonly onAdminEvent = none
  readonly onTerminalEvent = none
  readonly onDeviceEvent = none
  readonly onRemoteDesktopEvent = none
}

/** The editor takes what a guest cannot save as a file it only shows. */
function readOnlyFile(read: unknown): unknown {
  return { ...(read as object), editable: false }
}

function connected({ id, name, host }: GuestWelcome): LinkState {
  return {
    kind: 'connected',
    welcome: {
      type: 'welcome',
      protocol: 1,
      host: { name: PRODUCT_NAME, ...host },
      features: [],
      role: 'owner',
      device: { id, name },
      terminal: false,
      addresses: [],
    },
  }
}

function infoOf({ version }: GuestWelcome['host']): HostInfo {
  return {
    name: PRODUCT_NAME,
    version,
    system: '',
    userDataPath: '',
    isPackaged: true,
    sharing: false,
    updates: false,
    remoteSwitch: false,
    remoteReset: false,
    thumbnails: false,
  }
}
