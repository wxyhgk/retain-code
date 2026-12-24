// A lived-in state for the page's stores: what the render smoke tests mount views with, and what the
// layout check (tools/gui-smoke) fills a real window with. It imports nothing of the tests.
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import type { HostStatus } from '@shared/remote/hosts'
import { runDigest, type RoutineRun, type RoutineView, type RunStatus } from '@shared/routines'
import type { AgentId, HarnessId } from '@shared/thread'
import { useAgentsStore } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore } from '@renderer/stores/hosts'
import { useRemoteStore } from '@renderer/stores/remote'
import { useProjectsStore } from '@renderer/stores/projects'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'

function agent(id: string, overrides: Partial<AgentStatus> = {}): AgentStatus {
  const harnessId = id.split('~')[0] as HarnessId
  return {
    id: id as AgentId,
    harnessId,
    harnessName: harnessId,
    name: id,
    isDefault: !id.includes('~'),
    registered: true,
    uninstalled: false,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    release: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: harnessId,
    binaryOverride: null,
    binaryCommand: null,
    installMethods: [],
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: true,
      forkAtMessage: true,
      steering: true,
      reports: true,
      context: true,
      liveContext: true,
      account: true,
      mcpHttp: true,
      prompt: null,
    },
    cli: null,
    update: null,
    updateCheckedAt: 1_770_000_000_000,
    updateSkipped: false,
    task: null,
    ...overrides,
  }
}

const NOW = 1_770_000_000_000
const APP = '/Users/me/code/app'
const SITE = '/Users/me/code/site'

function project(path: string, overrides: Partial<Project> = {}): Project {
  return {
    path,
    name: path.split('/').pop() ?? path,
    missing: false,
    lastOpenedAt: NOW,
    pinnedAt: null,
    archivedAt: null,
    order: null,
    ...overrides,
  }
}

function session(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code' as AgentId,
    projectPath: APP,
    scratch: false,
    title: `Session ${id}`,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 60_000,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: 'main',
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: `acp-${id}`,
    ...overrides,
  }
}

function host(id: string, name: string, connection: HostStatus['connection']): HostStatus {
  return {
    id,
    publicKey: `key-${id}`,
    name,
    platform: 'linux',
    version: '0.1.90',
    addresses: [],
    deviceName: name,
    addedAt: NOW - 86_400_000,
    lastOnlineAt: NOW - 60_000,
    removed: false,
    connection,
  }
}

function bot(id: string, overrides: Partial<BotView> = {}): BotView {
  return {
    id,
    name: 'Release Bot',
    handle: 'release-bot',
    description: 'Ships releases',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'codex' as AgentId,
    model: null,
    effort: null,
    grants: [],
    limits: {
      maxDaily: null,
      maxConcurrent: null,
      timeLimitMinutes: null,
      maxUnattendedRounds: null,
    },
    paused: false,
    mainSessionId: 'bot-main',
    chats: [],
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 60_000,
    roleMarkdown: '',
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'read', web: false },
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

function routineRun(
  routineId: string,
  index: number,
  status: RunStatus,
  overrides: Partial<RoutineRun> = {},
): RoutineRun {
  const at = NOW - (24 - index) * 3_600_000
  const ended = status !== 'running' && status !== 'waiting'
  return {
    id: `${routineId}-run-${index}`,
    routineId,
    trigger: 'schedule',
    scheduledFor: at,
    count: 1,
    status,
    reason: status === 'skipped' ? 'overlap' : null,
    sessionId: status === 'skipped' ? null : `${routineId}-session-${index}`,
    startedAt: status === 'skipped' ? null : at,
    endedAt: ended ? at + 90_000 : null,
    workingMs: 90_000,
    stopReason: null,
    error: status === 'failed' ? { message: 'Tests failed' } : null,
    output: ended && status !== 'skipped' ? 'Checked the build: all green.' : null,
    usage: null,
    changedFiles: [],
    seen: index < 22,
    ...overrides,
  }
}

function routine(id: string, overrides: Partial<RoutineView> = {}): RoutineView {
  return {
    id,
    name: 'Check the nightly build',
    prompt: 'Check the nightly build and say what broke.',
    agentId: 'codex' as AgentId,
    projectPath: APP,
    options: [],
    trigger: {
      kind: 'schedule',
      schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
    },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
    keptRunSessions: 100,
    enabled: true,
    createdAt: NOW - 30 * 86_400_000,
    updatedAt: NOW - 86_400_000,
    checkedThrough: NOW,
    state: 'on',
    nextRunAt: NOW + 3_600_000,
    pause: null,
    activeRun: null,
    lastRun: null,
    unseen: { failed: 0, ended: 0 },
    runs: 0,
    sessions: 0,
    ...overrides,
  }
}

/** Routines in each state the list shows: runs behind them, one running, one off and new. */
function routines(): RoutineView[] {
  const statuses: RunStatus[] = ['succeeded', 'failed', 'skipped', 'timed_out', 'cancelled']
  const history = Array.from({ length: 30 }, (_, i) =>
    routineRun('r-000000000001', i, statuses[i % 7] ?? 'succeeded'),
  )
  const running = routineRun('r-000000000002', 23, 'running')
  return [
    routine('r-000000000001', {
      lastRun: history.at(-1) ?? null,
      recent: history.slice(-24).reverse().map(runDigest),
      unseen: { failed: 1, ended: 1 },
      runs: history.length,
      sessions: 24,
    }),
    routine('r-000000000002', {
      name: 'Draft the weekly release notes from merged pull requests and post them for review',
      botId: 'release-bot',
      projectPath: null,
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: NOW } },
      activeRun: running,
      lastRun: running,
      recent: [runDigest(running), runDigest(routineRun('r-000000000002', 22, 'succeeded'))],
      runs: 2,
      sessions: 2,
    }),
    routine('r-000000000003', {
      name: 'Tidy stale branches',
      enabled: false,
      state: 'off',
      nextRunAt: null,
    }),
  ]
}

/**
 * A computer in use: several agents (one turned off, one added, in an order of the user's own), two
 * projects, sessions running, waiting, finished and archived with a subagent under one, a Bot with
 * its session, routines with runs behind them, running and off, and two other computers, one
 * online and one offline.
 */
export function seedStores(): void {
  const agents = [
    agent('codex'),
    agent('claude-code'),
    agent('opencode', { disabled: true }),
    agent('claude-code~work', { name: 'Work', isDefault: false }),
  ]
  useAgentsStore.setState({
    byId: Object.fromEntries(agents.map((item) => [item.id, item])),
    order: agents.map((item) => item.id),
    loaded: true,
    loadStatus: 'loaded',
    loadError: null,
  })
  useSettingsStore.setState({ loaded: true })

  useProjectsStore.setState({
    projects: [
      project(APP, { pinnedAt: NOW - 1_000 }),
      project(SITE, { lastOpenedAt: NOW - 5_000 }),
    ],
    loaded: true,
    error: null,
  })
  useSessionsStore.getState().setAll([
    session('running', { status: 'running', turnStartedAt: NOW - 30_000, phase: 'working' }),
    session('waiting', {
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
    }),
    session('finished', { attention: 'unread', projectPath: SITE }),
    session('subagent', {
      parentId: 'running',
      origin: 'subagent',
      description: 'Reads the tests',
    }),
    session('archived', { status: 'closed', archivedAt: NOW - 600_000 }),
    session('pinned', { pinnedAt: NOW - 2_000, agentId: 'codex' as AgentId }),
    session('bot-main', {
      origin: 'bot_main',
      agentId: 'codex' as AgentId,
      bot: { botId: 'release-bot', role: 'main', botName: 'Release Bot', botHandle: 'release-bot' },
    }),
  ])
  useSessionsStore.setState({ loaded: true, error: null })

  useHostsStore.setState({
    status: {
      self: { name: 'This Mac', platform: 'darwin', version: '0.1.90', model: 'Mac' },
      hosts: [
        host('studio', 'Studio', { state: 'online', peer: true }),
        host('build', 'Build box', { state: 'offline' }),
      ],
      plainTextKey: false,
      keyFailed: false,
    },
  })
  useBotsStore.setState({ byId: { 'release-bot': bot('release-bot') }, loaded: true, error: null })
  const list = routines()
  useRoutinesStore.setState({
    byId: Object.fromEntries(list.map((item) => [item.id, item])),
    order: list.map((item) => item.id),
    loaded: true,
    problem: null,
    error: null,
  })
}

/** A computer with devices connected over every kind of path, for Network topology. */
export function seedTopology(): void {
  const device = (id: string, name: string, kind: string, platform: string) => ({
    id,
    publicKey: 'pk',
    name,
    kind,
    platform,
    model: '',
    addedAt: NOW - 86_400_000,
    lastConnectedAt: NOW - 60_000,
    account: null,
  })
  useRemoteStore.setState({
    status: {
      state: 'on',
      hostName: 'This Mac',
      systemName: 'This Mac',
      devices: [
        device('phone', 'Phone', 'ios', 'iOS 27.2'),
        device('browser', 'Chrome', 'web', 'macOS'),
        device('pixel', 'Pixel', 'android', 'Android 16'),
        device('old-tablet', 'Tablet', 'ios', 'iPadOS 27.2'),
      ],
      online: ['phone', 'browser', 'pixel'],
      sessions: [
        {
          device: 'phone',
          via: 'official-relay',
          relay: 'https://hz.relay.example',
          rtt: 18,
          since: NOW - 7_200_000,
          bytesIn: 410_000,
          bytesOut: 3_200_000,
          standby: { via: 'community-relay', relay: 'https://hk.relay.example' },
        },
        {
          device: 'browser',
          via: 'direct',
          address: '100.84.12.7',
          rtt: 9,
          since: NOW - 2_400_000,
          bytesIn: 1_100_000,
          bytesOut: 12_600_000,
        },
        {
          device: 'pixel',
          via: 'p2p',
          rtt: null,
          since: NOW - 1_000_000,
          bytesIn: 96_000,
          bytesOut: 860_000,
          standby: { via: 'community-relay', relay: 'https://hk.relay.example' },
        },
      ],
      plainTextKey: false,
      direct: { state: 'off' },
      relay: {
        state: 'on',
        relays: [
          {
            id: 'hz',
            url: 'https://hz.relay.example',
            name: 'Hangzhou 3',
            group: 'official',
            connection: { state: 'connected' },
            rtt: 18,
          },
          {
            id: 'hk',
            url: 'https://hk.relay.example',
            name: 'Hong Kong 2',
            group: 'community',
            connection: { state: 'retrying', error: 'no_answer' },
            rtt: 34,
          },
        ],
      },
    },
  })
}

/** A long name with no place to break it, as a branch or a path has. */
const LONG_NAME = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
const TITLES = [
  'Fix',
  'Work out why the window can hardly be dragged by its title bar while a session is running',
  LONG_NAME,
  '\u8def\u7531\u5668\u5728\u7f8e\u56fd\u8282\u70b9\u4e4b\u95f4\u5207\u6362\u65f6\u7684\u91cd\u8fde\u95ee\u9898\u6392\u67e5\u4e0e\u4fee\u590d\u65b9\u6848',
]
const HARNESSES = ['opencode', 'claude-code', 'codex', 'pi', 'antigravity', 'qwen-code', 'cline']

function updating(id: string, index: number): AgentStatus {
  return agent(id, {
    cli: {
      installed: { version: `1.5.${index}` },
      update: { version: `1.6.${index}`, command: `${id} update` },
      method: 'npm',
    } as unknown as AgentStatus['cli'],
  })
}

/**
 * More of everything than fits: an update for each of seven harnesses, dozens of sessions with
 * short, long and unbroken names in many projects, and more computers and Bots.
 */
export function crowdStores(): void {
  seedStores()
  const agents = HARNESSES.map(updating)
  useAgentsStore.setState({
    byId: Object.fromEntries(agents.map((item) => [item.id, item])),
    order: agents.map((item) => item.id),
  })
  const paths = [APP, SITE, `/Users/me/code/${LONG_NAME}`, '/Users/me/code/docs']
  useProjectsStore.setState({ projects: paths.map((path) => project(path)) })
  const statuses = ['ready', 'running', 'awaiting_permission', 'ready', 'closed'] as const
  const crowd = Array.from({ length: 48 }, (_, i) =>
    session(`crowd-${i}`, {
      title: TITLES[i % TITLES.length]!,
      agentId: HARNESSES[i % HARNESSES.length] as AgentId,
      projectPath: paths[i % paths.length]!,
      status: statuses[i % statuses.length]!,
      attention: i % 5 === 2 ? 'permission' : i % 7 === 0 ? 'unread' : 'none',
      permissionCount: i % 5 === 2 ? 12 : 0,
      branch: i % 3 === 0 ? LONG_NAME : 'main',
      pinnedAt: i < 6 ? NOW - i : null,
      ...(i % 11 === 5 ? { parentId: 'crowd-1', origin: 'subagent', description: TITLES[1]! } : {}),
    }),
  )
  const { byId } = useSessionsStore.getState()
  useSessionsStore.getState().setAll([...Object.values(byId), ...crowd])
  useHostsStore.setState((state) => ({
    status: state.status && {
      ...state.status,
      hosts: [
        ...(state.status.hosts ?? []),
        host('long', `${LONG_NAME}.internal.example`, { state: 'online', peer: true }),
      ],
    },
  }))
  useBotsStore.setState({
    byId: Object.fromEntries(
      TITLES.map((name, i) => [
        `bot-${i}`,
        bot(`bot-${i}`, {
          name,
          handle: `bot-${i}`,
          description: TITLES[1]!,
          unread: true,
          needsYouCount: 120,
          activeCount: 8,
        }),
      ]),
    ),
  })
}
