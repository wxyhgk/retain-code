// The side panes with more than fits, for tools/gui-smoke/crowded/panes.mjs. Its session, its folder
// and its artifacts are real ones of the app under test; what needs GitHub, a device or a web page
// is put in the stores here.
import type { Project, SessionSummary } from '@shared/agent-host'
import type { BrowserNotice, BrowserState } from '@shared/browser'
import type { DeviceInfo } from '@shared/device-host'
import type { CheckRun, PullRequest } from '@shared/git'
import type { ComputerUseView } from '@shared/thread'
import { setArtifactsFilter, setArtifactsProjectFilter } from '@renderer/stores/artifacts'
import { useBrowserStore } from '@renderer/stores/browser'
import { useDevicesStore } from '@renderer/stores/devices'
import {
  closeGitDialog,
  gitHostKey,
  openGitDialog,
  setGitPaneTab,
  useGitStore,
  type GitDialog,
  type GitPaneTab,
} from '@renderer/stores/git'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTerminalsStore } from '@renderer/stores/terminals'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  openArtifact,
  openArtifacts,
  openDoc,
  openFileTab,
  openSession,
  openSingleTab,
  setArtifactsView,
  toggleSidePane,
  useViewStore,
  type DocTarget,
  type SidePane,
  type SingleTab,
} from '@renderer/stores/view'

const NOW = 1_770_000_000_000
const LONG = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
const WORDS =
  'Keep every reconnect timer of the session host in one place so that a slow relay holds'
const HOST = `${LONG}.staging.internal.example`

export interface PanesRequest {
  /** The real session and project, which the crowd's own lists would drop. */
  session: SessionSummary
  project: Project
  pane?: SidePane
  files?: string[]
  docs?: DocTarget[]
  gitTab?: GitPaneTab
  pullRequest?: 'open' | 'merged' | 'none'
  dialog?: GitDialog['kind']
  browser?: 'busy' | 'notice' | 'certificate' | 'crashed' | 'dialog'
  computer?: 'app' | 'remote'
  terminals?: boolean
}

let keeping: Pick<PanesRequest, 'session' | 'project'> | null = null
let shown = ''

/** Keeps the walk's session and project in the lists whatever fills them, before a render. */
function keep(session: SessionSummary, project: Project): void {
  if (!keeping) {
    const { setAll } = useSessionsStore.getState()
    useSessionsStore.setState({
      setAll: (list, hostId, options) =>
        setAll(hostId ? list : [...list, keeping!.session], hostId, options),
    })
    useProjectsStore.subscribe(({ projects }) => {
      const mine = keeping!.project
      if (!projects.some((it) => it.path === mine.path)) {
        useProjectsStore.setState({ projects: [mine, ...projects] })
      }
    })
  }
  keeping = { session, project }
  useSessionsStore.getState().upsert(session)
  useProjectsStore.setState((s) => ({ projects: [...s.projects] }))
}

function runs(): CheckRun[] {
  const outcomes = ['failed', 'pending', 'passed'] as const
  return Array.from({ length: 24 }, (_, i) => ({
    name: i % 3 === 0 ? `${LONG} / ubuntu-latest (${i})` : `Check formatting (${i})`,
    outcome: outcomes[Math.min(2, Math.floor(i / 4))]!,
    url: `https://github.com/acme/app/actions/runs/${i}`,
    startedAt: NOW - 7_200_000,
    completedAt: i < 8 ? null : NOW - 3_600_000,
  }))
}

function pullRequest(state: 'open' | 'merged', head: string): PullRequest {
  return {
    url: 'https://github.com/acme/app/pull/123456',
    owner: 'acme',
    repo: LONG,
    number: 123_456,
    title: `${WORDS} ${LONG}`,
    state,
    head,
    base: `release/${LONG}`,
    checks: { state: 'failing', passed: 160, failed: 4, pending: 40, runs: runs() },
    review: 'changes_requested',
    mergeable: 'blocked',
    updatedAt: NOW,
    author: { login: LONG.slice(0, 38), name: `${WORDS}`, bot: false },
    createdAt: NOW - 86_400_000,
    mergedAt: state === 'merged' ? NOW : null,
    closedAt: null,
    additions: 123_456,
    deletions: 98_765,
    changedFiles: 1_234,
  }
}

function gitDialog(kind: GitDialog['kind'], head: string): GitDialog {
  const pr = pullRequest('open', head)
  const oid = '0123456789abcdef0123456789abcdef01234567'
  switch (kind) {
    case 'confirmPush':
      return {
        kind,
        operation: { kind: 'push', remote: 'origin', branch: head },
        count: 1_234,
        toDefaultBranch: true,
        tags: Array.from({ length: 30 }, (_, i) => ({
          name: i % 2 ? `v1.${i}.0` : `release/${LONG}-${i}`,
          oid,
          annotated: i % 3 === 0,
        })),
      }
    case 'dropStash':
      return {
        kind,
        entry: { index: 0, ref: 'stash@{0}', oid, branch: head, message: LONG, createdAt: NOW },
      }
    case 'merge':
      return {
        kind,
        pr,
        request: { url: pr.url, headOid: oid, base: pr.base, method: 'squash' },
      }
    case 'dirtyConflict':
      return {
        kind,
        operation: { kind: 'switch', branch: `feat/0-${LONG}`, create: false },
        log: [
          'error: Your local changes to the following files would be overwritten by checkout:',
          ...Array.from({ length: 24 }, (_, i) => `\tpackages/${LONG}/src/${LONG}/part-${i}.ts`),
          'Please commit your changes or stash them before you switch branches.',
          'Aborting',
        ].join('\n'),
      }
    default:
      return { kind }
  }
}

function browserState(sessionId: string, kind: NonNullable<PanesRequest['browser']>): BrowserState {
  const origin = `https://${HOST}`
  const url = `${origin}/${LONG}/${LONG}?q=${LONG}`
  const certificate = {
    origin,
    error: 'ERR_CERT_AUTHORITY_INVALID',
    subject: `CN=${HOST}`,
    issuer: `CN=${LONG}, O=${WORDS}`,
    validStart: NOW - 86_400_000,
    validExpiry: NOW,
    fingerprint: Array.from({ length: 32 }, () => 'AF').join(':'),
  }
  const notices: Record<string, BrowserNotice> = {
    notice: { kind: 'load-failed', description: `${WORDS} (${LONG})`, httpFallbackUrl: url },
    certificate: { kind: 'cert-error', error: { ...certificate, id: 1, url } },
    crashed: { kind: 'crashed' },
  }
  return {
    sessionId,
    tabs: Array.from({ length: 14 }, (_, i) => ({
      id: `tab-${i}`,
      url: i % 4 === 3 ? 'about:blank' : url,
      title: i % 3 === 0 ? WORDS : i % 3 === 1 ? LONG : 'App',
      loading: i % 5 === 0,
      released: false,
      opener: null,
      by: i % 2 ? 'agent' : 'user',
      allowed: i % 4 === 0,
    })),
    selected: 'tab-0',
    agentTab: 'tab-0',
    url,
    page: false,
    viewport: null,
    agentUsed: true,
    title: WORDS,
    loading: false,
    canGoBack: true,
    canGoForward: true,
    notice: notices[kind] ?? null,
    certException: kind === 'busy' ? certificate : null,
    control:
      kind === 'busy'
        ? { kind: 'agent', acting: true }
        : kind === 'dialog'
          ? { kind: 'you', since: NOW }
          : { kind: 'idle' },
    originRequest: kind === 'busy' ? { id: 1, origin, decision: null } : null,
    dialog:
      kind === 'dialog'
        ? {
            id: 1,
            tabId: 'tab-0',
            type: 'prompt',
            message: `${WORDS} ${LONG} ${WORDS}`,
            defaultPrompt: LONG,
            url,
          }
        : null,
    annotating: false,
    devtoolsMode: 'closed',
    consoleErrorCount: 1_234,
  }
}

let pages: BrowserState | null = null

/** The main process knows no such pages, so what it says of them is passed over. */
function showPages(state: BrowserState): void {
  if (!pages) {
    const { receive } = useBrowserStore.getState()
    useBrowserStore.setState({
      receive: (told) => receive(told.sessionId === pages!.sessionId ? pages! : told),
    })
  }
  pages = state
  useBrowserStore.getState().receive(state)
}

let attached: DeviceInfo[] | null = null

/** The host lists the devices this computer really has, so the crowd's go back in after it does. */
function showDevices(sessionId: string): void {
  if (!attached) {
    useDevicesStore.subscribe((s) => {
      if (s.devices !== attached) useDevicesStore.setState({ devices: attached! })
    })
  }
  attached ??= devices(sessionId)
  useDevicesStore.setState((s) => ({
    devices: attached!,
    loaded: true,
    error: null,
    environment: { platform: 'darwin', ios: true, iosStream: true, android: true, problems: [] },
    selected: { ...s.selected, [sessionId]: `ios-sim:${LONG}-0` },
  }))
}

function devices(sessionId: string): DeviceInfo[] {
  const states = ['booted', 'connected', 'shutdown', 'booting', 'unavailable'] as const
  return Array.from({ length: 16 }, (_, i) => ({
    id: i % 2 ? `android:${LONG}-${i}` : `ios-sim:${LONG}-${i}`,
    platform: i % 2 ? 'android' : 'ios',
    kind: i % 3 === 1 ? 'physical' : i % 2 ? 'emulator' : 'simulator',
    name: i % 4 === 1 ? LONG : `iPhone 17 Pro Max of the ${i} people who test on it`,
    osVersion: '27.2',
    model: null,
    state: states[i % states.length]!,
    connection: null,
    sessionId: i < 3 ? sessionId : i % 4 === 0 ? 'crowd-2' : null,
    operator:
      i === 0
        ? { sessionId, agentName: WORDS, user: false, control: { kind: 'agent', acting: true } }
        : null,
    problems: i % 5 === 4 ? ['developer-mode-off', 'not-paired', 'usb-required'] : [],
    input: true,
    bootedByHost: true,
  }))
}

function computer(kind: 'app' | 'remote'): ComputerUseView {
  return {
    app: `${WORDS} Studio`,
    control: 'agent',
    // One with a window would have macOS ask for the screen.
    window: null,
    ...(kind === 'remote' ? { remoteHost: { hostId: 'long', hostName: HOST } } : {}),
  }
}

function setComputer(sessionId: string, view: ComputerUseView | null): void {
  useThreadsStore.setState((s) => {
    const replica = s.replicas[sessionId]
    if (!replica?.state) return s
    const state = {
      ...replica.state,
      session: { ...replica.state.session, computer: view },
    }
    return { replicas: { ...s.replicas, [sessionId]: { ...replica, state } } }
  })
}

let asked: GitDialog['kind'] | undefined

function showDialog(root: string, kind: GitDialog['kind'] | undefined): void {
  if (kind === asked) return
  asked = kind
  const head = useGitStore.getState().status[root]?.head.branch ?? LONG
  if (kind) openGitDialog(root, gitDialog(kind, head))
  else closeGitDialog(root)
}

/** A pane beside the session. What was opened stays as the walk left it when this runs again. */
export function panes(request: PanesRequest): void {
  const { session, project, pane } = request
  const { id } = session
  const root = project.path
  keep(session, project)
  useGitStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      [gitHostKey(null)]: {
        ...(s.byHost[gitHostKey(null)] ?? {
          pullRequests: {},
          issues: {},
          stacks: {},
          stackUnavailable: {},
          pullRequestAliases: {},
          referenceErrors: {},
          referenceErrorKinds: {},
          referenceSummaries: {},
          avatars: {},
          toolsError: null,
        }),
        tools: {
          git: { found: true, version: '2.50.0' },
          gh: { state: 'ready', version: '2.80.0', account: LONG.slice(0, 38) },
        },
      },
    },
  }))
  if (request.pullRequest) {
    const head = useGitStore.getState().status[root]?.head.branch ?? LONG
    const pr = request.pullRequest === 'none' ? null : pullRequest(request.pullRequest, head)
    useGitStore.setState((s) => ({ currentPr: { ...s.currentPr, [root]: pr } }))
  }
  if (request.browser) showPages(browserState(id, request.browser))
  setComputer(id, request.computer ? computer(request.computer) : null)
  showDialog(root, request.dialog)
  if (pane === 'devices') showDevices(id)
  if (request.terminals) {
    useTerminalsStore.setState((s) => ({
      byId: Object.fromEntries(
        Object.entries(s.byId).map(([key, it], i) => [
          key,
          { ...it, name: i % 2 ? LONG : WORDS, title: `node ${LONG}`, activity: i % 2 === 0 },
        ]),
      ),
    }))
  }

  const key = JSON.stringify([
    id,
    pane,
    request.files,
    request.docs,
    request.gitTab,
    request.browser,
  ])
  const many: readonly (SidePane | undefined)[] = ['terminal', 'browser', 'devices', 'surfaces']
  if (key === shown) {
    // A kind of pane whose tabs were gone for a moment has given way to another.
    if (pane && many.includes(pane)) toggleSidePane(id, pane, true)
    return
  }
  shown = key
  if (useViewStore.getState().main.kind !== 'session') openSession(id, session.projectPath)
  else if (!useViewStore.getState().sidePane[id]) openSession(id, session.projectPath)
  for (const file of request.files ?? []) openFileTab(id, { kind: 'file', id: file })
  for (const target of request.docs ?? []) openDoc(id, target)
  if (request.gitTab) setGitPaneTab(id, request.gitTab)
  if (!pane || pane === 'file' || pane === 'diff' || pane === 'artifact') return
  if (many.includes(pane)) toggleSidePane(id, pane, true)
  else openSingleTab(id, pane as SingleTab)
}

/** The Artifacts page, or one artifact in the main area. */
export function artifactPages(
  request: Pick<PanesRequest, 'session' | 'project'> & {
    open?: string
    history?: boolean
    /** The cards under their project or session, with the filter's chip and a search. */
    grouped?: 'project' | 'session'
  },
): void {
  keep(request.session, request.project)
  const key = `artifacts ${request.open ?? ''} ${request.history ?? ''} ${request.grouped ?? ''}`
  if (key === shown) return
  shown = key
  if (request.open) openArtifact(request.open, { history: request.history })
  else openArtifacts({ reset: true })
  setArtifactsView({ arrange: request.grouped ?? 'recent' })
  setArtifactsFilter(request.grouped === 'project' ? LONG : '')
  setArtifactsProjectFilter(request.grouped ? [request.project.path] : [])
}
