// What the sidebar's walk (tools/gui-smoke/crowded/sidebar.mjs) fills the stores with: every state
// of the update card, the notices over the account row, and the account and hosts at their fullest.
import type { AgentStatus } from '@shared/agent-host'
import { emptyBrowserExtensionUpdateStatus } from '@shared/browser-extension-updates'
import type { HostInfo } from '@shared/remote/host-admin'
import type { AgentId } from '@shared/thread'
import type { UpdateState, UpdateStatus } from '@shared/updates'
import { useAccountStore } from '@renderer/stores/account'
import { useAgentsStore } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import {
  openBrowserExtensionUpdateDialog,
  useBrowserExtensionUpdatesStore,
} from '@renderer/stores/browser-extension-updates'
import { useFleetUpdatesStore } from '@renderer/stores/fleet-updates'
import { useGitHubStarStore } from '@renderer/stores/github-star'
import { useHostsStore } from '@renderer/stores/hosts'
import { showHistory } from '@renderer/stores/history'
import { useProjectsStore } from '@renderer/stores/projects'
import { useProxyHealthStore } from '@renderer/stores/proxy-health'
import { useRemindersStore } from '@renderer/stores/reminders'
import { openReport } from '@renderer/stores/report'
import { useSettingsStore } from '@renderer/stores/settings'
import { useSignInNotice } from '@renderer/stores/sign-in-notice'
import { useSshSignInStore } from '@renderer/stores/ssh-sign-in'
import { openUpdateDialog, useUpdatesStore } from '@renderer/stores/updates'
import {
  openBot,
  openSearch,
  openSession,
  showShortcuts,
  useViewStore,
} from '@renderer/stores/view'

const PATH =
  '/Users/me/Library/Application-Support/RetainCode/harnesses/node_modules/.bin/npm-install-global'
const LONG = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
const NAMES = [
  'Claude Code for Enterprise Workspaces',
  'Codex',
  'Antigravity-Preview-Nightly-Build',
]

let held: ReturnType<typeof setInterval> | undefined

/** Puts back what the app clears by itself after a moment, until another seed takes over. */
function hold(put: () => void): void {
  put()
  held = setInterval(put, 200)
}

function appUpdate(state: UpdateState, overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    state,
    mode: 'install',
    readOnly: false,
    current: '2026.12.24.2',
    updatedFrom: null,
    dismissed: null,
    skipped: null,
    restartWhenIdle: null,
    ...overrides,
  }
}

/** No update and no notice, whatever the seed before showed. */
function quiet(): void {
  clearInterval(held)
  // An update on offer has a card only with reminders on.
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, updates: { ...s.settings.updates, remind: true } },
  }))
  useAgentsStore.setState((s) => ({
    taskErrors: {},
    byId: Object.fromEntries(
      Object.entries(s.byId).map(([id, agent], i) => [
        id,
        { ...agent!, harnessName: NAMES[i % 3]!, name: NAMES[i % 3]!, cli: null, task: null },
      ]),
    ),
  }))
  useUpdatesStore.setState({
    status: appUpdate({ kind: 'idle', checkedAt: null }),
    beta: null,
    updatedDismissed: false,
    dialogOpen: false,
    harnessWaiting: [],
    harnessQueued: [],
    harnessInstalling: null,
    harnessBatch: [],
    fleetHarnessBatch: [],
  })
  useBrowserExtensionUpdatesStore.setState({ status: null })
  useFleetUpdatesStore.setState({
    batchActive: false,
    batchMembers: {},
    hostInfos: {},
    remoteStatuses: {},
    completed: {},
    localErrors: {},
    dismissedVersion: null,
    dismissedTaskIds: [],
  })
  useProxyHealthStore.setState({ status: null, dismissedKey: null })
  useSignInNotice.setState({ dismissed: [] })
  useGitHubStarStore.setState({ state: null, thanking: null })
}

function patchAgents(change: (agent: AgentStatus, index: number) => Partial<AgentStatus>): void {
  useAgentsStore.setState((s) => ({
    byId: Object.fromEntries(
      s.order.map((id, i) => [id, { ...s.byId[id]!, ...change(s.byId[id]!, i) }]),
    ),
  }))
}

const offered = (index: number): AgentStatus['cli'] =>
  ({
    installed: { version: `2026.12.${index}-nightly.20261224` },
    update: { version: `2026.12.${index + 1}-nightly.20261225`, command: `${PATH} --update` },
    method: 'npm',
  }) as unknown as AgentStatus['cli']

const failedTask: AgentStatus['task'] = {
  kind: 'update',
  state: 'failed',
  command: `${PATH} --update`,
  method: null,
  progress: Array.from({ length: 40 }, (_, i) => `npm error ${i} ${PATH}/${LONG}`),
  error: `EACCES: permission denied, rename '${PATH}' -> '${PATH}-${LONG}'`,
  network: true,
}

function batchOf(ended: (index: number) => 'updated' | 'failed' | null) {
  return useAgentsStore.getState().order.map((agentId, i) => ({
    agentId,
    name: NAMES[i % 3]!,
    from: `1.5.${i}`,
    to: `2026.12.${i}-nightly.20261225`,
    ended: ended(i),
  }))
}

const extension = () => ({
  ...emptyBrowserExtensionUpdateStatus(),
  hasOfflineExtension: true,
  latest: {
    version: '10.120.300',
    tag: 'v10.120.300',
    publishedAt: 1_770_000_000_000,
    notes: Array.from({ length: 12 }, () => `- Added: ${LONG} ${PATH}`).join('\n'),
    releaseUrl: 'https://example.com',
    assets: {},
  },
  outdatedInstances: (['chrome', 'edge'] as const).map((target, i) => ({
    instanceId: `ext-${i}`,
    profileName: LONG,
    browserId: null,
    browserName: target,
    extensionVersion: `9.100.20${i}`,
    target,
  })),
})

/** The sidebar's one update card in `state`. */
export function updateCard(state: string): void {
  quiet()
  const order = useAgentsStore.getState().order
  const [first, second] = order as [AgentId, AgentId]
  const app = (next: UpdateState, overrides?: Partial<UpdateStatus>) =>
    useUpdatesStore.setState({ status: appUpdate(next, overrides) })
  const version = '2026.12.25.10'
  switch (state) {
    case 'app-ready':
      return app({ kind: 'ready', version }, { restartWhenIdle: { sessions: 120 } })
    case 'app-available':
      return app({ kind: 'available', version, mode: 'install' }, { readOnly: true })
    case 'app-beta':
      return app({ kind: 'ready', version: `${version}-beta.12` }, { channel: 'beta' })
    case 'app-downloading':
      return app({ kind: 'downloading', version, percent: 100, manual: true })
    case 'app-updated':
      return app({ kind: 'idle', checkedAt: null }, { updatedFrom: '2026.11.30.12' })
    case 'one':
      return patchAgents((_, i) => (i === 0 ? { cli: offered(1) } : {}))
    case 'extension':
      return useBrowserExtensionUpdatesStore.setState({ status: extension() })
    case 'several':
      patchAgents((_, i) => ({ cli: offered(i) }))
      useBrowserExtensionUpdatesStore.setState({ status: extension() })
      return app({ kind: 'ready', version })
    case 'waiting':
      patchAgents((_, i) => (i === 0 ? { cli: offered(1) } : {}))
      return useUpdatesStore.setState({ harnessWaiting: [first] })
    case 'batch':
      patchAgents((_, i) => ({
        cli: offered(i),
        ...(i === 1 ? { task: { ...failedTask!, state: 'running', error: null } } : {}),
      }))
      return useUpdatesStore.setState({
        harnessWaiting: [first],
        harnessInstalling: second,
        harnessQueued: order.slice(2),
        harnessBatch: batchOf(() => null),
      })
    case 'installing':
      patchAgents((_, i) => ({
        cli: offered(i),
        ...(i === 0 ? { task: { ...failedTask!, state: 'running', error: null } } : {}),
      }))
      return useUpdatesStore.setState({ harnessQueued: order.slice(1) })
    case 'failed':
      patchAgents((_, i) => (i === 0 ? { cli: offered(0), task: failedTask } : {}))
      return useUpdatesStore.setState({
        harnessBatch: batchOf((i) => (i === 0 ? 'failed' : 'updated')),
      })
    case 'batch-then-app':
      app({ kind: 'ready', version })
      return hold(() => {
        if (useUpdatesStore.getState().harnessBatch.length > 0) return
        useUpdatesStore.setState({ harnessBatch: batchOf(() => 'updated') })
      })
    case 'done':
      return hold(() => {
        if (useUpdatesStore.getState().harnessBatch.length > 0) return
        useUpdatesStore.setState({ harnessBatch: batchOf(() => 'updated') })
      })
    default:
      throw new Error(`no update card is called ${state}`)
  }
}

/** The card for updates on several computers, in `state`. */
export function fleetCard(state: string): void {
  quiet()
  const version = '2026.12.25.10'
  const hosts = (useHostsStore.getState().status?.hosts ?? []).filter(
    (host) => host.connection.state === 'online',
  )
  const info = Object.fromEntries(
    hosts.map((host) => [
      host.id,
      {
        name: 'RetainCode',
        version: host.version,
        release: '2026.12.1',
        updates: true,
      } as HostInfo,
    ]),
  )
  const statuses = (next: UpdateState, overrides?: Partial<UpdateStatus>) =>
    Object.fromEntries(
      hosts.map((host) => [
        host.id,
        { ...appUpdate(next, overrides), current: '2026.12.1', channel: 'stable' as const },
      ]),
    )
  if (state !== 'done') patchAgents((_, i) => ({ cli: offered(i) }))
  const busy = {
    sessions: 120,
    waitableSessions: 120,
    terminals: 40,
    backgroundTerminals: 12,
    unsavedFiles: 12,
  }
  switch (state) {
    case 'available':
      return useFleetUpdatesStore.setState({
        hostInfos: info,
        remoteStatuses: statuses({ kind: 'available', version, mode: 'install' }),
      })
    case 'updating':
      return useFleetUpdatesStore.setState({
        batchActive: true,
        batchMembers: Object.fromEntries(hosts.map((host) => [host.id, true as const])),
        hostInfos: info,
        remoteStatuses: statuses(
          { kind: 'downloading', version, percent: 42, manual: true },
          { phase: 'downloading', progress: 42 },
        ),
      })
    case 'attention':
      patchAgents((_, i) => ({ cli: offered(i), ...(i < 3 ? { task: failedTask } : {}) }))
      return useFleetUpdatesStore.setState({
        hostInfos: info,
        localErrors: Object.fromEntries(hosts.map((host) => [host.id, failedTask!.error!])),
        remoteStatuses: statuses(
          { kind: 'ready', version },
          {
            phase: 'awaiting_confirmation',
            confirmation: {
              requestId: 'ask',
              version,
              initiator: { kind: 'local', deviceId: null, deviceName: null },
              busy,
              choices: ['now', 'whenIdle', 'cancel'],
              requestedAt: 1_770_000_000_000,
            },
          },
        ),
      })
    case 'attention-one':
      patchAgents(() => ({ cli: null }))
      return useFleetUpdatesStore.setState({
        hostInfos: info,
        localErrors: Object.fromEntries(
          hosts.slice(-1).map((host) => [host.id, failedTask!.error!]),
        ),
        remoteStatuses: statuses({ kind: 'ready', version }),
      })
    case 'done':
      return hold(() => {
        if (Object.keys(useFleetUpdatesStore.getState().completed).length > 0) return
        useFleetUpdatesStore.setState({
          completed: Object.fromEntries(
            hosts.map((host) => [
              host.id,
              { fromVersion: '2026.12.1', toVersion: version, at: Date.now() },
            ]),
          ),
        })
      })
    default:
      throw new Error(`no fleet card is called ${state}`)
  }
}

/** The cards over the account row that are not updates. */
export function notices(kind: string): void {
  quiet()
  if (kind === 'sign-in') {
    patchAgents(() => ({ signIn: 'required' }))
  }
  if (kind === 'sign-in-one') {
    patchAgents((_, i) => (i === 2 ? { signIn: 'required' } : {}))
  }
  if (kind === 'proxy') {
    useProxyHealthStore.setState({
      status: {
        state: 'unreachable',
        proxyUrl: `http://${LONG}.internal.example:17890`,
        source: 'settings' as never,
        scope: 'global',
        affectedAgents: [],
        errorCode: 'ECONNREFUSED',
        checkedAt: 1_770_000_000_000,
      },
    })
  }
  if (kind === 'star') {
    useGitHubStarStore.setState({
      state: { gh: false, starred: false, card: true, line: true },
    })
  }
}

/** An account with a long name, a plan, used-up limits, workspaces and one computer shown. */
export function account(filter: string | null = null): void {
  updateCard('several')
  useAccountStore.setState({
    status: {
      state: 'signed-in',
      account: {
        id: 'me',
        name: `Alexandra ${LONG}`,
        email: `${LONG}@engineering.example.com`,
        avatar: null,
      },
      subscription: 'active',
      plan: {
        id: 'pro',
        name: 'Enterprise Annual Pilot Programme',
        maxDevices: null,
        storageBytes: 1e12,
      },
      usage: null,
      points: 123_456_789,
      manageUrl: 'https://example.com',
      pointsUrl: 'https://example.com',
      plainText: false,
    },
  })
  useSettingsStore.setState((s) => ({
    settings: {
      ...s.settings,
      cloud: { ...s.settings.cloud, enabled: true },
      hostWorkspaces: [LONG, 'Team'].map((name, i) => ({
        id: `ws-${i}`,
        name,
        hostIds: ['studio', 'long', 'build'],
      })),
    },
  }))
  useViewStore.setState({ hostFilter: filter })
  const window = (name: string, usedPercent: number) => ({
    window: name,
    label: name,
    usedPercent,
    resetsAt: Date.now() + 86_400_000,
    state: 'warning' as const,
    observedAt: Date.now(),
    amount: { used: 123_456, total: 1_234_567, unit: 'credits' },
  })
  patchAgents((agent, i) => ({
    account: {
      kind: 'account',
      label: i % 2 ? 'ChatGPT Enterprise Annual Pilot' : 'Claude Max',
      email: `${LONG}-${i}@example.com`,
      tier: '20x',
    },
    limits: [window('five_hour', 100), window('seven_day', 87), window(`${LONG}-model`, 12)],
    balances: [{ label: LONG, amount: 1_234_567.89, currency: 'USD' }] as AgentStatus['balances'],
    signIn: agent.signIn,
  }))
}

/** The same on a Bot's page, whose agent the plan ring shows. */
export function plan(): void {
  account()
  const bot = Object.keys(useBotsStore.getState().byId)[0]
  if (bot) openBot(bot)
}

/** Projects in groups, some pinned, archived or missing, with reminders on their sessions. */
export function groups(filtered = false): void {
  quiet()
  useProjectsStore.setState((s) => ({
    projectGroups: {
      '': [
        { id: 'g1', name: LONG, order: 0 },
        { id: 'g2', name: 'Work', order: 1 },
      ],
    },
    projects: s.projects.map((project, i) => ({
      ...project,
      groupId: i % 2 ? 'g1' : undefined,
      missing: i === 2,
      pinnedAt: i === 0 ? 1 : null,
    })),
  }))
  const reminder = (sessionId: string, i: number) => ({
    id: `r-${sessionId}`,
    sessionId,
    at: Date.now() + (i % 2 ? -60_000 : 86_400_000),
    note: LONG,
    setAt: 1,
    updatedAt: 1,
    status: i % 2 ? ('due' as const) : ('pending' as const),
  })
  const reminded = ['crowd-1', 'crowd-2', 'crowd-3', 'crowd-6'].map(reminder)
  useRemindersStore.setState({
    byId: Object.fromEntries(reminded.map((it) => [it.id, it])),
    openBySession: Object.fromEntries(reminded.map((it) => [it.sessionId, it])),
  })
  useViewStore.setState({
    sessionStatusFilters: filtered ? ['running', 'waiting', 'unread'] : [],
  })
}

/** Which computers the sidebar lists: all of them, or one. */
export function hostFilter(filter: string | null): void {
  quiet()
  useViewStore.setState({ hostFilter: filter })
}

/** A dialog of the shell or of the updates, over the crowded window. */
export function dialog(name: string, ...args: string[]): void {
  quiet()
  switch (name) {
    case 'none':
      showShortcuts(false)
      showHistory(false)
      openUpdateDialog(false)
      return useSshSignInStore.setState({ requests: [] })
    case 'search':
      return openSearch()
    case 'shortcuts':
      return showShortcuts(true)
    case 'history':
      return showHistory(true)
    case 'update':
      useUpdatesStore.setState({
        status: appUpdate({
          kind: 'ready',
          version: '2026.12.25.10',
          notes: { en: Array.from({ length: 12 }, () => `${LONG} ${PATH}`) },
        }),
        dialogOpen: true,
      })
      return
    case 'extension':
      useBrowserExtensionUpdatesStore.setState({ status: extension() })
      return openBrowserExtensionUpdateDialog()
    case 'report':
      return void openReport()
    case 'ssh':
      return useSshSignInStore.setState({
        requests: [
          {
            hostId: null,
            sent: false,
            ask: {
              askId: 'ask',
              round: 1,
              sessionId: 'crowd-1',
              server: `${LONG}.internal.example`,
              address: `administrator@${LONG}.internal.example:22022`,
              jumpFor: LONG,
              title: 'Two-factor authentication',
              instructions: `${PATH}/${LONG}`,
              prompts: [
                { text: `Password for ${LONG}`, echo: false },
                { text: 'One-time code', echo: true },
              ],
              waitMs: 600_000,
            },
          },
        ],
      })
    case 'session':
      return openSession(args[0]!, args[1]!)
    default:
      throw new Error(`no dialog is called ${name}`)
  }
}
