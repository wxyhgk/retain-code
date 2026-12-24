// A crowded composer, New session, task board and workflow: long names, many items, large counts
// and errors. The session, its thread and its host's answers are made up, so nothing runs.
import { serializeWorkflowToYamlV2 } from '@shared/workflow-ast'
import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import type { GitStatus, PullRequest, RepositorySummary } from '@shared/git'
import type { SshPortForward } from '@shared/ssh-vault'
import type { AgentId, BackgroundTaskView, SessionView, ThreadEntry } from '@shared/thread'
import type {
  RoundView,
  TaskNeed,
  TaskView,
  WireWorkflowEntry,
  Workflow,
  WorkflowStep,
} from '@shared/workflow'
import {
  chooseNewSessionMode,
  chooseWorkflowSelection,
} from '@renderer/features/session/new-session/workflow-choice'
import { receiveAgentTimers } from '@renderer/stores/agent-timers'
import { useAgentsStore } from '@renderer/stores/agents'
import { setDraftAttachments, type DraftAttachment } from '@renderer/stores/attachments'
import { useGitStore } from '@renderer/stores/git'
import { useProjectsStore } from '@renderer/stores/projects'
import { usePromptStashStore, type StashedPrompt } from '@renderer/stores/prompt-stash'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSshVaultStore } from '@renderer/stores/ssh-vault'
import { useTasksStore } from '@renderer/stores/tasks'
import { useTerminalsStore, type TerminalState } from '@renderer/stores/terminals'
import { useThreadsStore, type Replica } from '@renderer/stores/threads'
import {
  closeSidePanel,
  openNewSession,
  openSession,
  openTask,
  openWorkflowEditor,
  setBoardPlacement,
  toggleBoard,
  toggleSidePane,
} from '@renderer/stores/view'
import { useWorkflowsStore } from '@renderer/stores/workflows'

const LONG = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
const WORDS =
  'Work out why the window can hardly be dragged by its title bar while a session is running'
const PATH = `/Users/me/code/app/packages/${LONG}/src/connection/reconnect-with-backoff.ts`
/** A session its host knows, and its folder: the page closes one that its host does not find. */
let own = { session: 'crowd-0', folder: '/Users/me/code/app' }
const TASK = 'task-crowded'
let crowdedWorkflow = 'workflow-crowded'

const many = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index))

// ---- The session and its thread

type Look = 'idle' | 'running' | 'failed' | 'switching'

function config(): SessionView['config'] {
  const choice = (value: string, name: string, description?: string) => ({
    value,
    name,
    ...(description && { description }),
  })
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'acceptEdits',
      choices: [
        choice('default', 'Always ask before every single command and edit', WORDS),
        choice('acceptEdits', 'Accept every edit but ask before each command', WORDS),
        choice('plan', 'Plan', WORDS),
        choice('bypassPermissions', 'Bypass permissions', WORDS),
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'model-0',
      choices: many(40, (i) => ({
        value: `model-${i}`,
        name: i % 3 === 0 ? `Anthropic/${LONG}-${i}` : `Claude Opus 5.${i} (1M context)`,
        description: WORDS,
        group: i < 20 ? 'Anthropic' : LONG,
      })),
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'xhigh',
      choices: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((it) => choice(it, it)),
    },
    {
      id: 'profile',
      name: 'Which profile of instructions the agent starts with',
      category: 'other',
      type: 'select',
      value: 'a',
      choices: [choice('a', LONG, WORDS), choice('b', 'Short')],
    },
    {
      id: 'sandbox',
      name: 'Sandbox',
      category: 'other',
      type: 'select',
      value: 'a',
      choices: [choice('a', 'Workspace write with network access'), choice('b', 'Read only')],
    },
  ]
}

function background(now: number): BackgroundTaskView[] {
  return many(9, (i) => ({
    id: `bg-${i}`,
    kind: i % 3 === 0 ? 'monitor' : i % 3 === 1 ? 'workflow' : 'shell',
    title: i % 2 === 0 ? `pnpm --filter ${LONG} dev --host 0.0.0.0 --port 5173` : WORDS,
    command: `pnpm --filter ${LONG} dev`,
    status: 'running',
    startedAt: now - 100 * 3_600_000,
    endedAt: null,
    summary: null,
    stopCapability: (['native', 'ask_agent', 'none', 'process_tree'] as const)[i % 4],
    ...(i === 4 && { schedule: { mode: 'cron' as const, cron: '*/15 9-17 * * 1-5' } }),
  }))
}

function thread(now: number): ThreadEntry[] {
  const at = now - 3_600_000
  return [
    { id: 'u1', kind: 'user', at, content: [{ type: 'text', text: WORDS }] },
    {
      id: 'a1',
      kind: 'agent',
      at,
      markdown: `${WORDS}.\n\n\`${PATH}\``,
      attachments: [],
      streaming: false,
    },
  ]
}

function view(look: Look): SessionView {
  const now = Date.now()
  const running = look === 'running'
  return {
    id: own.session,
    agentId: 'opencode' as AgentId,
    projectPath: own.folder,
    acpSessionId: 'acp-crowded',
    status: running ? 'running' : look === 'failed' ? 'failed' : 'ready',
    title: WORDS,
    config: config(),
    commands: many(30, (i) => ({
      name: i % 2 === 0 ? `${LONG}-${i}` : `review-${i}`,
      description: WORDS,
      kind: i % 3 === 0 ? 'skill' : 'command',
    })),
    usage: {
      used: 912_345,
      size: 1_000_000,
      cost: { amount: 12_345.67, currency: 'USD' },
      tokens: null,
      cache: { lastRequestAt: now - 120_000, ttl: 300_000 },
    },
    error:
      look === 'failed'
        ? {
            message: `The connection to ${LONG}.internal.example closed before ${PATH} was read`,
            detail: many(30, (i) => `${i} ${PATH}`).join('\n'),
            canStartOver: true,
          }
        : null,
    turnStartedAt: running ? now - 100 * 60_000 : null,
    turnStartUsed: null,
    createdAt: now - 86_400_000,
    updatedAt: now,
    parentId: null,
    origin: 'user',
    subagent: null,
    routine: null,
    queue: running
      ? many(12, (i) => ({
          id: `queued-${i}`,
          content: [{ type: 'text' as const, text: i % 2 === 0 ? `${LONG} ${PATH}` : WORDS }],
          at: now,
          ...(i === 0 && {
            from: { sessionId: 'crowd-1', title: LONG },
          }),
        }))
      : [],
    queuePaused: false,
    pendingInterSession: many(8, (i) => ({
      id: `inter-${i}`,
      order: i + 1,
      summary: i % 2 === 0 ? PATH : WORDS,
      enqueuedAt: now - i * 60_000,
      sourceLabel: i % 2 === 0 ? LONG : WORDS,
      sourceSessionId: 'crowd-1',
      sourceHostName: `${LONG}.internal.example`,
    })),
    background: background(now),
    ...(look === 'switching' && {
      pendingProvider: {
        provider: { providerId: LONG, model: `model-${LONG}` },
        sameProtocol: false,
      },
      restartHint: true,
      mcpChanged: many(12, (i) => `${LONG}-${i}`),
    }),
    speed: {
      last: { tokens: 12_345, ms: 9_000, approx: false, firstTokenMs: 900 },
      recent: [],
      turn: { tokens: 123_456, ms: 100_000, requests: 12, approx: 0, since: null },
      session: { tokens: 1_234_567, ms: 1_000_000, requests: 99, approx: 0 },
    } satisfies SessionView['speed'],
    lastRequest: {
      at: now,
      input: 1_234_567,
      cacheRead: 987_654,
      cacheWrite: 123_456,
      output: 12_345,
      ms: 90_000,
    },
    cacheDrop:
      look === 'idle'
        ? {
            at: now,
            baselineShare: 0.98,
            currentShare: 0.02,
            baselineCacheRead: 912_345,
            currentCacheRead: 1_234,
            currentTotalInput: 912_345,
            missedTokens: 911_111,
            reason: null,
            extraCostUsd: 12.34,
          }
        : null,
  }
}

/** The folder's project, with a name as long as they get. */
function crowdFolder(): void {
  useProjectsStore.setState((s) => {
    const like = s.projects[0]
    const others = s.projects.filter((it) => it.path !== own.folder)
    return like ? { projects: [...others, { ...like, path: own.folder, name: LONG }] } : s
  })
}

function crowdSession(look: Look): void {
  const now = Date.now()
  const { byId, upsert } = useSessionsStore.getState()
  const before = byId[own.session] ?? byId['crowd-0']
  crowdFolder()
  if (before) {
    upsert({
      ...before,
      id: own.session,
      agentId: 'opencode' as AgentId,
      title: WORDS,
      projectPath: own.folder,
      status: look === 'running' ? 'running' : look === 'failed' ? 'failed' : 'ready',
      stillRunning: {
        commands: 128,
        subagents: 12,
        monitors: 24,
        workflows: 12,
        scheduled: 12,
        reportsBack: true,
      },
      worktree: {
        path: `/Users/me/.kettu/worktrees/${LONG}`,
        branch: `feature/${LONG}`,
        base: `origin/${LONG}`,
        baseOid: 'a'.repeat(40),
        state: look === 'switching' ? 'setup-failed' : 'ready',
        ...(look === 'switching' && {
          failure: { stage: 'setup' as const, exitCode: 1, message: PATH },
        }),
      } satisfies SessionSummary['worktree'],
      ...(look === 'idle' && {
        interrupted: { at: now, reason: 'update', fromVersion: '0.1.101' },
      }),
    } as SessionSummary)
  }
  const entries = thread(now)
  const replica = {
    state: {
      session: view(look),
      order: entries.map((entry) => entry.id),
      byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
    },
    seq: 1,
    status: 'ready',
    error: null,
    older: null,
    loadingOlder: false,
    olderFailure: null,
    gap: null,
    plan: null,
    writingStalled: false,
  } satisfies Replica
  useThreadsStore.setState((s) => {
    const had = s.replicas[own.session]
    return {
      replicas: { ...s.replicas, [own.session]: { ...had, ...replica, seq: had?.seq ?? 1 } },
    }
  })
}

/** What the agents have: plan limits near their end, reset times far off and long account names. */
function crowdAgents(): void {
  const now = Date.now()
  useAgentsStore.setState((s) => ({
    byId: Object.fromEntries(
      Object.entries(s.byId).map(([id, agent]) => [
        id,
        {
          ...agent,
          account: { kind: 'account', label: LONG, email: `${LONG}@mail.example` },
          limits: many(5, (i) => ({
            window: ['five_hour', 'seven_day', 'seven_day_opus', 'x', 'y'][i],
            label: i < 3 ? ['5-hour', 'Weekly', 'Weekly · Opus'][i] : `${LONG} ${i}`,
            usedPercent: 100 - i,
            resetsAt: now + (i + 1) * 86_400_000,
            state: 'warning',
            observedAt: now,
          })),
        } as AgentStatus,
      ]),
    ),
  }))
}

function crowdTray(): void {
  const now = Date.now()
  receiveAgentTimers(
    null,
    own.session,
    many(5, (i) => ({
      id: `tm-0000000${i}`,
      sessionId: own.session,
      note: i % 2 === 0 ? `${LONG} ${PATH}` : WORDS,
      createdAt: now,
      at: now + (i + 1) * 86_400_000,
    })),
  )
  const forwards = many(8, (i): SshPortForward => ({
    id: `fwd-${i}`,
    sessionId: own.session,
    serverId: `srv-${i}`,
    serverAlias: i % 2 === 0 ? `${LONG}.internal.example` : 'studio',
    remoteHost: 'localhost',
    remotePort: 50_000 + i,
    localHost: '127.0.0.1',
    localPort: 60_000 + i,
    previewUrl: `http://127.0.0.1:${60_000 + i}`,
    createdAt: now,
  }))
  useSshVaultStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      __local__: {
        snapshot: null,
        leases: [],
        loaded: true,
        loading: false,
        error: null,
        forwards,
      },
    },
  }))
  usePromptStashStore.setState({
    items: many(
      12,
      (i) =>
        ({
          id: `stash-${i}`,
          createdAt: now - i * 86_400_000,
          scopeKey: own.session,
          text: i % 3 === 0 ? `${LONG}/${PATH} `.repeat(4) : `${WORDS}. `.repeat(6),
          attachments: many(3, () => ({
            attachment: file(0).attachment!,
            pixels: null,
            scaled: null,
          })),
          mentions: [],
          quotes: [],
          sessionMentions: [
            {
              kind: 'session',
              id: 's',
              sessionId: 'crowd-1',
              title: LONG,
              hostId: null,
              projectPath: own.folder,
              projectName: LONG,
            },
          ],
          artifacts: [{ id: 'art', title: LONG, kind: 'document' }],
          browserAnnotations: [],
          delegateTarget: { agentId: 'codex' as AgentId, name: LONG },
        }) satisfies StashedPrompt,
    ),
  })
}

/** Terminals the agent has, and one that waits for a password, over the background work. */
/** The agent uses another computer, whose row in the tray has the most buttons. */
export function composerComputer(): void {
  composer('running')
  useThreadsStore.setState((s) => {
    const replica = s.replicas[own.session]
    if (!replica?.state) return s
    const computer = {
      app: `${WORDS} Studio`,
      control: 'agent' as const,
      window: null,
      remoteHost: { hostId: 'long', hostName: `${LONG}.internal.example` },
    }
    const state = { ...replica.state, session: { ...replica.state.session, computer } }
    return { replicas: { ...s.replicas, [own.session]: { ...replica, state } } }
  })
}

export function composerTerminals(look: Look = 'running'): void {
  composer(look)
  useTerminalsStore.setState((s) => ({
    byId: {
      ...s.byId,
      ...Object.fromEntries(
        many(6, (i) => [
          `term-${i}`,
          {
            id: `term-${i}`,
            projectPath: own.folder,
            sessionId: own.session,
            shell: 'zsh',
            title: `ssh ${LONG}.internal.example`,
            name: i % 2 === 0 ? `ssh ${LONG}.internal.example` : null,
            namedBy: null,
            busy: true,
            exitCode: null,
            createdAt: 1,
            owner: { agentId: 'opencode' as AgentId, sessionId: own.session },
            control: i === 0 ? { kind: 'you', since: 1 } : { kind: 'agent', acting: true },
            stale: false,
            activity: false,
            localUrl: null,
          } as TerminalState,
        ]),
      ),
    },
  }))
}

function file(index: number): DraftAttachment {
  const kind = (['file', 'image', 'text', 'folder'] as const)[index % 4]!
  const name = index % 2 === 0 ? `${LONG}-${index}.tar.gz` : `Photo ${index}.png`
  return {
    key: `file-${index}`,
    name,
    kind,
    status: (['ready', 'adding', 'failed'] as const)[index % 3]!,
    attachment:
      index % 3 === 0
        ? {
            id: `file-${index}`,
            type: kind,
            name,
            uri: null,
            mimeType: null,
            size: 987_654_321,
            sent: null,
            thumb: null,
            blob: null,
          }
        : null,
    thumb: null,
    size: 987_654_321,
    pixels: null,
    scaled: null,
    error: index % 3 === 2 ? `${PATH} could not be read: ${WORDS}` : null,
  }
}

/** The whole composer with everything at once. */
export function composer(look: Look = 'running'): void {
  crowdAgents()
  crowdSession(look)
  crowdTray()
}

export function composerFiles(look: Look = 'idle'): void {
  composer(look)
  setDraftAttachments(own.session, many(11, file))
}

export function noComposerFiles(): void {
  setDraftAttachments(own.session, [])
}

/** Takes the session the walk began; the others of this file fill and show it. */
export function showComposer(session: string, folder: string): void {
  own = { session, folder }
  openSession(session, folder)
}

/** Which pane is open beside the composer: the narrowest place it can be in. */
export function besideComposer(pane: 'board' | 'files' | 'git' | null): void {
  setBoardPlacement(pane === 'board' ? 'side' : 'floating')
  if (pane === null) closeSidePanel(own.session)
  else if (pane === 'board') toggleBoard(own.session, true)
  else toggleSidePane(own.session, pane, true)
}

export function floatingBoard(): void {
  closeSidePanel(own.session)
  setBoardPlacement('floating')
  toggleBoard(own.session, true)
}

// ---- The board

function pullRequest(): PullRequest {
  return {
    url: `https://github.com/${LONG}/app/pull/123456`,
    owner: LONG,
    repo: LONG,
    number: 123_456,
    title: `${WORDS} ${LONG}`,
    state: 'open',
    head: `feature/${LONG}`,
    base: `release/${LONG}`,
    checks: {
      state: 'failing',
      passed: 1_234,
      failed: 567,
      pending: 89,
      runs: many(20, (i) => ({
        name: `${LONG} / ${i}`,
        outcome: (['passed', 'failed', 'pending'] as const)[i % 3]!,
        url: null,
        startedAt: 1,
        completedAt: null,
      })),
    },
    review: 'changes_requested',
    mergeable: 'conflicting',
    updatedAt: 1,
    author: { login: LONG, name: LONG, bot: false },
    createdAt: 1,
    mergedAt: null,
    closedAt: null,
    additions: 123_456,
    deletions: 98_765,
    changedFiles: 4_321,
  } satisfies PullRequest
}

function gitStatus(projectPath: string): GitStatus {
  return {
    projectPath,
    repo: { root: projectPath, gitDir: `${projectPath}/.git` },
    head: { branch: `feature/${LONG}`, oid: 'a'.repeat(40), detached: false },
    upstream: { name: `origin/feature/${LONG}`, ahead: 1_234, behind: 5_678 },
    base: { name: `origin/${LONG}`, ahead: 1_234, behind: 5_678 },
    changes: {
      staged: 1_234,
      unstaged: 2_345,
      untracked: 3_456,
      conflicted: 12,
      insertions: 1_234_567,
      deletions: 7_654_321,
      changed: 6_543,
    },
    operation: null,
    commits: [],
    remote: {
      name: 'origin',
      url: `https://github.com/${LONG}/app.git`,
      github: { owner: LONG, repo: LONG },
    },
    defaultBranch: 'main',
    push: { kind: 'noRemote' },
    lastFetchedAt: null,
    updatedAt: 1,
    stale: false,
  } satisfies GitStatus
}

/** The board beside the composer, over a worktree with a pull request and many repositories. */
export function board(look: Look = 'running'): void {
  composer(look)
  const tree = `/Users/me/.kettu/worktrees/${LONG}`
  const repositories = many(6, (i): RepositorySummary => ({
    root: `${tree}/${i}`,
    name: i % 2 === 0 ? `${LONG}-${i}` : `api-${i}`,
    source: 'discovered',
    branch: `feature/${LONG}`,
    upstream: null,
    ahead: 1_234,
    behind: 5_678,
    changed: 6_543,
    github: null,
    ...(i === 5 && { failed: true }),
  }))
  useGitStore.setState((s) => ({
    status: { ...s.status, [tree]: gitStatus(tree), [own.folder]: gitStatus(own.folder) },
    currentPr: { ...s.currentPr, [tree]: pullRequest(), [own.folder]: pullRequest() },
    repositories: { ...s.repositories, [tree]: repositories, [own.folder]: repositories },
  }))
}

// ---- The task and its workflow

const STEP_NAMES = ['Design', WORDS, LONG, 'Review', 'Build', 'Test on every platform', 'Ship it']

function workflow(): Workflow {
  const steps = STEP_NAMES.map((name, i): WorkflowStep => ({
    id: `step-${i}`,
    name,
    prefix: `0${i + 1} ${name}`,
    mode: (['collab', 'auto', 'review', 'input'] as const)[i % 4],
    prompt: `${WORDS}.\n${PATH}`,
    by: i % 4 === 3 ? 'you' : 'agent',
    handIn: 'document',
    outcomes: [
      {
        name: i % 2 === 0 ? 'Done' : `Approved after ${LONG}`,
        to: i + 1 < STEP_NAMES.length ? [`step-${i + 1}`] : [],
        end: i + 1 < STEP_NAMES.length ? null : 'done',
        limit: null,
      },
      ...(i > 1
        ? [{ name: `Send back ${WORDS}`, to: [`step-${i - 1}`], end: null, limit: 99 }]
        : []),
    ],
    youReview: i % 2 === 0,
    hint: WORDS,
    reviewOf: i === 2 ? ['step-1'] : [],
    tools: { mcp: many(8, (n) => `${LONG}-${n}`), skills: many(8, (n) => `skill-${n}-${LONG}`) },
    role: `${LONG}-role`,
    host: `${LONG}.internal.example`,
    allowedPaths: many(6, () => PATH),
  }))
  return {
    format: 2,
    name: `${WORDS} ${LONG}`,
    description: `${WORDS}. ${WORDS}.`,
    when: WORDS,
    category: 'dev',
    tags: many(12, (i) => `${LONG}-${i}`),
    locales: {},
    sendBackLimit: 99,
    maxRounds: 999,
    maxDurationMinutes: 9_999,
    steps,
  }
}

function crowdWorkflows(): void {
  const entries = many(
    14,
    (i) =>
      ({
        id: i === 0 ? crowdedWorkflow : `workflow-${i}`,
        source: (['user', 'github', 'community', 'agent'] as const)[i % 4],
        workflow: workflow(),
        name: i % 2 === 0 ? `${WORDS} ${LONG}` : `Fix and review ${i}`,
        problems: [],
        approval: i % 5 === 4 ? 'pending' : 'approved',
        hash: 'a'.repeat(64),
        origin: null,
        file: PATH,
        addedAt: 1,
        approvedAt: 1,
        changedAt: null,
        pins: {},
        enabled: true,
      }) satisfies WireWorkflowEntry,
  )
  useWorkflowsStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      '': { entries, settings: s.byHost['']?.settings ?? null, loaded: true, error: null },
    },
  }))
}

function task(kind: TaskNeed['kind']): TaskView {
  const now = Date.now()
  const flow = workflow()
  const states = [
    'done',
    'needs_you',
    'running',
    'error',
    'waiting',
    'not_reached',
    'not_reached',
  ] as const
  const rounds = flow.steps.slice(0, 4).flatMap((step, i) =>
    many(
      3,
      (n) =>
        ({
          id: `round-${i}-${n}`,
          stepId: step.id,
          n: n + 1,
          state: n < 2 ? 'done' : i === 0 ? 'done' : 'working',
          by: { agentId: 'opencode' as AgentId, model: `model-${LONG}`, effort: 'xhigh' },
          pickedBy: { kind: 'first' },
          reason: WORDS,
          sessionId: `crowd-${i + 2}`,
          hostName: `${LONG}.internal.example`,
          branch: `feature/${LONG}`,
          queuedAt: now - 9_000_000,
          startedAt: now - 9_000_000,
          endedAt: n < 2 || i === 0 ? now - 100_000 : null,
          outcome: n < 2 ? flow.steps[i]!.outcomes[0]!.name : null,
          note: `${WORDS} ${PATH}`,
          document: { artifactId: 'art', version: 123, title: LONG },
          deliverables: [],
          sentBack: null,
          stuck: i === 3 && n === 2 ? { reason: 'no_report', detail: `${PATH} ${WORDS}` } : null,
          asking: i === 1,
          question: WORDS,
          generatedTitle: `${LONG} ${n}`,
          merge: null,
        }) satisfies RoundView,
    ),
  )
  const needs = {
    person: { kind: 'person', stepId: 'step-3', roundId: 'round-3-2' },
    review: { kind: 'review', stepId: 'step-1', roundId: 'round-1-2' },
    asking: {
      kind: 'asking',
      stepId: 'step-1',
      roundId: 'round-1-2',
      sessionId: 'crowd-3',
      question: `${WORDS} ${PATH}`,
    },
    blocked: {
      kind: 'blocked',
      stepId: 'step-4',
      reason: { kind: 'tools', missing: many(8, (i) => `${LONG}-${i}`) },
    },
    stuck: {
      kind: 'stuck',
      stepId: 'step-3',
      roundId: 'round-3-2',
      reason: 'no_report',
      detail: `${PATH} ${WORDS}`,
    },
    end_merge: {
      kind: 'end_merge',
      stepId: 'step-4',
      conflicts: many(20, (i) => `${PATH}${i}`),
      error: PATH,
    },
    circuit_breaker: {
      kind: 'circuit_breaker',
      stepId: 'step-2',
      reason: 'max_rounds',
      rounds: 999,
      elapsedMs: 999_999_999,
      limit: 999,
      maxRounds: 999,
      maxDurationMinutes: 9_999,
    },
  } satisfies Record<TaskNeed['kind'], TaskNeed>
  return {
    id: TASK,
    projectPath: own.folder,
    title: `${WORDS} ${LONG}`,
    workflowId: crowdedWorkflow,
    workflowName: flow.name,
    workflowShortName: LONG,
    status: 'running',
    end: null,
    steps: flow.steps.map((step, i) => ({
      id: step.id,
      name: step.name,
      prefix: step.prefix,
      mode: step.mode,
      generatedTitle: LONG,
      state: states[i]!,
      rounds: 99,
      agentId: 'opencode',
      sessionId: i < 4 ? `crowd-${i + 2}` : null,
      hostName: `${LONG}.internal.example`,
      startedAt: i < 4 ? now - 9_000_000 : null,
      endedAt: i === 0 ? now - 100_000 : null,
    })),
    at: 4,
    needsYou: true,
    needKinds: [kind],
    error: true,
    running: true,
    branch: `feature/${LONG}`,
    worktreePath: `/Users/me/.kettu/worktrees/${LONG}`,
    agents: ['opencode', 'codex', 'claude-code', 'pi', 'cline'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: now - 900_000_000,
    updatedAt: now,
    text: `${WORDS}. ${PATH}. `.repeat(8),
    workflow: flow,
    workflowHash: 'a'.repeat(64),
    pins: {},
    notes: many(4, () => ({ at: now, text: `${WORDS} ${PATH}` })),
    rounds,
    waiting: [
      { stepId: 'step-4', since: now - 9_000_000, blocked: { kind: 'no_agent' }, pick: null },
    ],
    arrows: flow.steps.slice(0, 4).flatMap((step) =>
      step.outcomes.map((outcome, n) => ({
        from: step.id,
        outcome: outcome.name,
        to: outcome.to,
        back: n === 1,
        taken: 99,
        limit: n === 1 ? 99 : null,
      })),
    ),
    needs: [needs[kind], needs.review, needs.stuck].filter((it, i, all) => all.indexOf(it) === i),
    from: { sessionId: own.session },
    circuitBreaker: { maxRounds: 999, maxDurationMinutes: 9_999, tripped: null, pausedMs: 0 },
    deliverables: many(9, (i) => ({
      kind: (['document', 'file', 'link', 'pull_request'] as const)[i % 4],
      detail: WORDS,
      url: `https://github.com/${LONG}/app/pull/${i}`,
      artifactId: `art-${i}`,
      version: 123,
      title: LONG,
      path: PATH,
    })),
    keptWorktrees: many(3, (i) => ({
      lane: `${LONG}-${i}`,
      path: `/Users/me/.kettu/worktrees/${LONG}-${i}`,
      branch: `feature/${LONG}-${i}`,
      holds: [],
    })),
  } satisfies TaskView
}

/** A task that waits for the user, in each way it can. */
export function taskWaiting(kind: TaskNeed['kind'] = 'review'): void {
  crowdFolder()
  crowdAgents()
  crowdWorkflows()
  const now = task(kind)
  useTasksStore.setState((s) => ({
    summaries: { ...s.summaries, [TASK]: now },
    views: { ...s.views, [TASK]: now },
    hosts: { ...s.hosts, [TASK]: null },
  }))
}

export function showTask(flow = true): void {
  openTask(TASK, { flow })
}

// ---- New session and the workflow's editor

export function workflows(): void {
  crowdFolder()
  crowdAgents()
  crowdWorkflows()
}

/** The crowded workflow as its file, for the walk to save on the host the editor reads it from. */
export function workflowText(): string {
  return serializeWorkflowToYamlV2(workflow())
}

export function showEditor(id: string): void {
  crowdedWorkflow = id
  crowdWorkflows()
  openWorkflowEditor(crowdedWorkflow, null)
}

/** New session in a project: the chat, the workflows to choose from, or one of them chosen. */
export function showNewSession(mode: 'chat' | 'workflows' | 'chosen' | 'ai' = 'chat'): void {
  openNewSession(own.folder, 'opencode' as AgentId)
  chooseNewSessionMode(own.folder, mode === 'chat' ? 'chat' : 'workflow')
  if (mode === 'chosen')
    chooseWorkflowSelection(own.folder, { kind: 'library', workflowId: crowdedWorkflow })
  if (mode === 'ai') chooseWorkflowSelection(own.folder, { kind: 'ai' })
}
