// Bots, routines, Overview, Usage and apps with more than fits. What these pages ask a host for is
// answered here too: the walk (tools/gui-smoke/crowded/work.mjs) sends the page's requests to
// `window.answerHost` first.
import type { AgentInboxItem } from '@shared/agent-inbox'
import type { PlanLimit } from '@shared/agent-host'
import type {
  BotChannelConnectionView,
  BotChannelView,
  BotChat,
  BotGrant,
  BotRequest,
  BotRequestStatus,
  BotView,
  BotWebhook,
  BotWebhookDelivery,
  BotWorkspaceEntry,
} from '@shared/bots'
import type { MemoryEntry } from '@shared/memory'
import type { AppPermission, AppSummary } from '@shared/mini-apps'
import {
  runDigest,
  type RoutineRun,
  type RoutineView,
  type RunStatus,
  type RunView,
} from '@shared/routines'
import type { SessionReminder } from '@shared/session-reminders'
import type { AgentId, ThreadEntry } from '@shared/thread'
import type { ProjectUsage, TokenParts, UsageStatus, UsageSummary } from '@shared/usage'
import { openAppDialog, type AppDialog } from '@renderer/features/apps/dialogs-store'
import { useOverviewUiStore } from '@renderer/features/overview/use-overview'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useAgentsStore } from '@renderer/stores/agents'
import { useAppsStore } from '@renderer/stores/apps'
import {
  openBotColumn,
  openBotMemoryDoc,
  openBotTask,
  setBotRecord,
} from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { useRemindersStore } from '@renderer/stores/reminders'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useUsageStore } from '@renderer/stores/usage'
import * as view from '@renderer/stores/view'

const NOW = Date.now()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const SOLID = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
const LONG = 'Work out why the window can hardly be dragged by its title bar while a session runs'
const NAMES = [
  'Fix',
  LONG,
  SOLID,
  '\u8def\u7531\u5668\u5728\u8282\u70b9\u4e4b\u95f4\u5207\u6362\u65f6\u7684\u91cd\u8fde\u95ee\u9898\u6392\u67e5\u4e0e\u4fee\u590d\u65b9\u6848',
]
const SAID = `${LONG}. It failed in /Users/me/code/${SOLID}/${SOLID}.ts:1204 and 12,480 other places.`
const AGENTS = ['claude-code', 'codex', 'opencode', 'antigravity', 'pi'] as AgentId[]
const MODELS = [
  'claude-opus-5-6',
  'gpt-5.9-codex-max-extra-long-context-preview-2026-12-01',
  `openrouter/${SOLID}`,
  'glm-5.2',
  'deepseek-v4',
  'gemini-3.8-flash',
  '',
]
const APP = '/Users/me/code/app'
const DEEP = `/Users/me/code/${SOLID}`
const BOT = 'bot-1'

const nameOf = (i: number): string => NAMES[i % NAMES.length]!
const many = <T>(length: number, make: (i: number) => T): T[] =>
  Array.from({ length }, (_, i) => make(i))

// ---- Routines

const ENDS: RunStatus[] = [
  'succeeded',
  'failed',
  'skipped',
  'timed_out',
  'cancelled',
  'interrupted',
  'succeeded',
]

function run(routineId: string, i: number, status: RunStatus): RoutineRun {
  const at = NOW - (i + 1) * 5 * HOUR
  const ended = !['running', 'waiting', 'queued', 'starting'].includes(status)
  return {
    id: `${routineId}-run-${i}`,
    routineId,
    trigger: i % 5 === 1 ? 'manual' : i % 7 === 3 ? 'catch-up' : 'schedule',
    scheduledFor: at,
    count: status === 'skipped' ? 128 : 1,
    status,
    reason: status === 'skipped' ? 'bot_unavailable' : null,
    sessionId: status === 'skipped' ? null : `crowd-${i % 48}`,
    startedAt: status === 'skipped' ? null : at,
    endedAt: ended ? at + 3 * HOUR : null,
    workingMs: 3 * HOUR - 13_000,
    stopReason: null,
    error: status === 'failed' ? { message: SAID, detail: SAID } : null,
    output: ended && status !== 'skipped' ? SAID : null,
    usage: null,
    changedFiles: many(i % 3, (n) => `src/${SOLID}/${n}.ts`),
    seen: i > 6,
    ...(i % 4 === 0 && ended
      ? {
          delivery: {
            direct: false,
            channelTitle: 'Feishu',
            chatTitle: nameOf(i + 1),
            state: 'failed',
            error: SAID,
            at,
          },
        }
      : {}),
  }
}

function routine(i: number, overrides: Partial<RoutineView>): RoutineView {
  const id = `r-0000000000a${i.toString(16)}`
  const runs = many(24, (n) => run(id, n, ENDS[(n + i) % ENDS.length]!))
  return {
    id,
    name: nameOf(i),
    prompt: `${SAID}\n\n${SAID}`,
    agentId: AGENTS[i % AGENTS.length]!,
    projectPath: i % 3 === 0 ? DEEP : APP,
    readRoots: [`/Users/me/${SOLID}`, `/Volumes/${SOLID}/${SOLID}`],
    options: [],
    trigger: {
      kind: 'schedule',
      schedule: { kind: 'weekly', days: [1, 2, 3, 5, 6], time: '23:45' },
    },
    scope: { level: 'read', web: true },
    timeLimitMinutes: 240,
    keptRunSessions: 200,
    enabled: true,
    createdAt: NOW - 90 * DAY,
    updatedAt: NOW - DAY,
    checkedThrough: NOW,
    state: 'on',
    nextRunAt: NOW + 26 * HOUR,
    pause: null,
    activeRun: null,
    lastRun: runs[0]!,
    unseen: { failed: 128, ended: 256 },
    runs: 12_480,
    sessions: 200,
    recent: runs.map(runDigest),
    ...overrides,
  }
}

function routines(): RoutineView[] {
  const active = (i: number, status: RunStatus) => {
    const now = run(`r-0000000000a${i}`, 0, status)
    return { activeRun: now, lastRun: now }
  }
  const every = { kind: 'every', minutes: 90, from: NOW - DAY } as const
  return [
    routine(0, {}),
    routine(1, {
      ...active(1, 'running'),
      botId: 'bot-1',
      trigger: { kind: 'schedule', schedule: every },
    }),
    routine(2, { ...active(2, 'waiting'), botId: 'bot-2', projectPath: null }),
    routine(3, {
      state: 'paused',
      pause: {
        agentId: AGENTS[0]!,
        window: 'seven_day_opus',
        usedPercent: 98,
        resetsAt: NOW + 3 * DAY,
      },
    }),
    routine(4, { state: 'off', enabled: false, nextRunAt: null }),
    routine(5, {
      waiting: { for: 'agent', at: NOW - HOUR } as unknown as RoutineView['waiting'],
      nextRunAt: null,
    }),
    routine(6, { ...active(6, 'queued'), botId: 'bot-3' }),
    routine(7, { state: 'done', nextRunAt: null }),
    routine(8, { lastRun: null, recent: [], runs: 0, unseen: { failed: 0, ended: 0 } }),
    routine(9, { trigger: { kind: 'schedule', schedule: every }, botId: 'gone' }),
  ]
}

function putRoutines(list: RoutineView[]): void {
  useRoutinesStore.setState({
    byId: Object.fromEntries(list.map((item) => [item.id, item])),
    order: list.map((item) => item.id),
    loaded: true,
    problem: null,
    error: null,
  })
}

/** The Routines list with cards in every state. */
export function workRoutines(): void {
  putRoutines(routines())
}

/** The Routines list with nothing on it but its examples. */
export function workNoRoutines(): void {
  putRoutines([])
}

/** The list that could not be read. */
export function workRoutinesFailed(): void {
  putRoutines(routines())
  useRoutinesStore.setState({ problem: { reason: SAID, backup: `${DEEP}/routines.json` } })
}

// ---- Bots

const CHANNEL = 'plugin:acme-chat:main'
const GITHUB = 'plugin:github:main'

function chat(i: number): BotChat {
  return {
    id: `chat-${i}`,
    kind: i === 0 ? 'main' : i % 3 === 0 ? 'channel' : 'user',
    sessionId: i === 0 ? 'bot-main' : `crowd-${i}`,
    title: nameOf(i + 1),
    archived: i > 24,
    createdAt: NOW - i * DAY,
    updatedAt: NOW - i * HOUR,
    level: i % 2 ? 'full' : 'read',
    ...(i % 3 === 0 && i > 0
      ? { channel: { channelKey: CHANNEL, chatId: `group-${i}`, chatTitle: nameOf(i) } }
      : {}),
  }
}

const GRANTS: BotGrant[] = [
  { kind: 'computer', hostId: null, hostName: 'This Mac', level: 'full' },
  { kind: 'computer', hostId: 'long', hostName: `${SOLID}.internal.example`, level: 'read' },
  ...many(6, (i): BotGrant => ({
    kind: i % 2 ? 'folder' : 'project',
    hostId: i % 3 ? null : 'long',
    hostName: `${SOLID}.internal.example`,
    path: `/Users/me/code/${SOLID}/${SOLID}-${i}`,
    name: nameOf(i),
    level: i % 2 ? 'read' : 'full',
  })),
  { kind: 'ssh', serverId: 'ssh-0', name: SOLID, level: 'exec' },
  { kind: 'mcp_tool', server: SOLID, tool: `${SOLID}_tool` },
]

const WEBHOOKS: BotWebhook[] = many(5, (i) => ({
  id: `hook${i}aaaaaaaaaaaaaaaaaaaa`,
  name: nameOf(i + 1),
  instruction: SAID,
  maxLevel: i % 2 ? 'read' : 'full',
  callbackUrl: `https://${SOLID}.example.com/${SOLID}`,
  enabled: i !== 2,
  authMode: i % 2 ? 'token' : 'signature',
  ...(i % 2 ? { authHeader: `x-${SOLID}` } : {}),
  project: { hostId: null, path: DEEP, name: SOLID },
  callsPerMinute: 10_000,
  createdAt: NOW - 40 * DAY,
  secretAt: NOW - 40 * DAY,
}))

const CALLS: BotWebhookDelivery[] = many(40, (i) => ({
  id: `call-${i}`,
  webhookId: WEBHOOKS[i % 2]!.id,
  at: NOW - i * 7 * MINUTE,
  status: 'accepted' as BotWebhookDelivery['status'],
  outcome: (['opened', 'joined', 'repeat'] as const)[i % 3]!,
  result: (['done', 'failed', 'stopped'] as const)[i % 3]!,
  callback: i % 2 ? 'sent' : 'failed',
  requestId: `req-${i % 14}`,
  reason: SAID,
}))

const STATUSES: BotRequestStatus[] = [
  'running',
  'waiting_user',
  'queued',
  'waiting_host',
  'delivered',
  'failed',
  'approval_timeout',
  'cancelled',
  'expired',
]

function request(i: number, botId = BOT): BotRequest {
  const status = STATUSES[i % STATUSES.length]!
  const ended = !['running', 'waiting_user', 'queued', 'waiting_host'].includes(status)
  return {
    id: `${botId === BOT ? 'req' : botId}-${i}`,
    botId,
    title: nameOf(i),
    prompt: SAID,
    source: {
      kind: i % 3 === 0 ? 'channel' : i % 3 === 1 ? 'webhook' : 'main',
      channelKey: CHANNEL,
      channelTitle: 'Acme Chat for very large companies',
      channelShortLabel: 'ACME',
      senderLabel: nameOf(i + 1),
      webhookId: WEBHOOKS[0]!.id,
      externalUrl: `https://example.com/${SOLID}`,
      asked: SAID,
    } as BotRequest['source'],
    targetHostId: i % 2 ? 'long' : null,
    targetHostName: i % 2 ? `${SOLID}.internal.example` : 'This Mac',
    targetPlatform: 'linux',
    projectPath: DEEP,
    projectName: SOLID,
    agentId: AGENTS[i % AGENTS.length]!,
    model: MODELS[1]!,
    scope: { level: 'edit', web: true } as BotRequest['scope'],
    level: 'full',
    worktree: true,
    branch: `kettu/${SOLID}-${i}`,
    sessionId: `crowd-${i + 8}`,
    status,
    summary: SAID,
    error: status === 'failed' ? SAID : null,
    dedupKey: null,
    createdAt: NOW - i * HOUR,
    updatedAt: NOW - i * HOUR,
    startedAt: NOW - i * HOUR,
    endedAt: ended ? NOW - i * MINUTE : null,
    archivedAt: null,
    attempt: 12,
    ...(status === 'delivered'
      ? {
          delivery: {
            summary: SAID,
            checks: many(4, (n) => ({ name: nameOf(n), ok: n !== 2, count: 12_480 })),
            checksMs: 4 * HOUR,
            rule: null,
            steps: [],
            base: `release/${SOLID}`,
            added: 120_480,
            removed: 98_120,
            files: 1_204,
            reportedAt: NOW - HOUR,
          },
        }
      : {}),
  }
}

function connection(): BotChannelConnectionView {
  return {
    id: 'bcc_acme0001',
    botId: BOT,
    identity: { id: 'acme', label: `@${SOLID}` },
    fields: { endpoint: `https://${SOLID}.example.com/${SOLID}` },
    set: ['endpoint'],
    active: true,
    state: 'connected',
    detail: SAID,
    conflict: true,
    connectedAt: NOW,
    owners: many(4, (i) => ({ id: `u-${i}-${SOLID}`, label: nameOf(i), pairedAt: NOW - DAY })),
    pairingCode: { code: '123456', expiresAt: NOW + 9 * MINUTE },
    groups: many(14, (i) => ({
      chatId: `group-${i}`,
      title: nameOf(i),
      state: i % 4 === 0 ? 'asking' : i % 4 === 1 ? 'declined' : 'joined',
      at: NOW - i * HOUR,
      lastAt: NOW - i * HOUR,
      ask: i % 4 === 0 ? { senderLabel: nameOf(i + 1), text: SAID, at: NOW } : null,
    })),
  }
}

function channels(): BotChannelView[] {
  const base: BotChannelView = {
    channelKey: CHANNEL,
    pluginId: 'acme-chat',
    pluginName: 'acme-chat',
    pluginTitle: 'Acme Chat for very large companies',
    pluginIcon: null,
    channelId: 'main',
    title: { en: 'Acme Chat for very large companies' },
    shortLabel: 'ACME',
    capabilities: { direct: true, group: true, pairing: true } as BotChannelView['capabilities'],
    howToAsk: '@{{handle}} <task>',
    missingRequiredSettings: [],
    config: {
      enabled: true,
      defaultBotId: null,
      ownerIds: [],
      allowGroupMention: true,
      allowedChatIds: [],
    },
    state: 'connected',
    detail: null,
    connectedAt: NOW,
    pairingCode: null,
    mode: 'connections',
    connection: {
      fields: [
        { key: 'endpoint', type: 'url', title: 'Address', required: true },
      ] as unknown as NonNullable<BotChannelView['connection']>['fields'],
      ownerIdentity: 'connection',
    },
    connections: [connection()],
    roles: [
      { id: 'owner', default: 'act', choices: ['ask', 'act'] },
      { id: 'same-team', title: { en: `Same team as ${LONG}` }, default: 'act' },
      { id: 'colleague', title: { en: 'Colleagues' }, default: 'ask' },
    ],
    replyReview: true,
  }
  return [
    base,
    {
      ...base,
      channelKey: GITHUB,
      pluginId: 'github',
      pluginName: 'github',
      pluginTitle: 'GitHub',
      title: { en: 'GitHub' },
      shortLabel: 'GH',
      state: 'error',
      detail: SAID,
      mode: 'shared',
      connection: null,
      connections: [],
    },
  ]
}

function dressBot(bot: BotView, i: number): BotView {
  const chats = many(30, chat)
  return {
    ...bot,
    name: nameOf(i).slice(0, 60),
    description: SAID.slice(0, 240),
    handle: SOLID.slice(0, 32),
    model: MODELS[1]!,
    effort: 'high',
    mainSessionId: 'bot-main',
    defaultChatId: 'chat-0',
    chats,
    chatPage: {
      open: { total: 1_250, before: { at: 1, id: 'chat-24' } },
      archived: { total: 999, before: { at: 1, id: 'chat-29' } },
      removed: [],
    },
    grants: GRANTS,
    grantHolds: [{ kind: 'ssh', serverId: 'ssh-0', was: 'write' }],
    channels: {
      [CHANNEL]: {
        enabled: true,
        maxLevel: 'full',
        scope: many(6, (n) => `acme/${SOLID}-${n}`),
        project: { hostId: null, path: DEEP, name: SOLID },
      },
      [GITHUB]: { enabled: true, scope: [`acme/${SOLID}`] },
    },
    webhooks: WEBHOOKS,
    webhookBaseUrl: `https://hooks.${SOLID}.example.com/h/`,
    webhookSource: 'official',
    webhookDeliveries: CALLS,
    roleMarkdown: `# ${LONG}\n\n${SAID}\n\n- ${SAID}\n- ${SAID}`,
    memoryCount: 300,
    activeCount: 128,
    needsYouCount: 256,
    pendingHostCount: 64,
    todayCount: 512,
    lastActivityAt: NOW,
    collab: {
      acceptHandoffs: true,
      private: bot.id !== 'bot-3',
      exceptions: ['bot-0', 'bot-2', 'bot-3'].filter((id) => id !== bot.id),
    },
    limits: {
      maxDaily: 500,
      maxConcurrent: 20,
      timeLimitMinutes: 240,
      maxUnattendedRounds: 50,
      inactivityLimitMinutes: 240,
    },
    createdBy: { kind: 'bot', at: NOW - 40 * DAY, botId: 'bot-2', botName: SOLID, request: SAID },
    handoffs: many(8, (n) => ({
      id: `handoff-${n}`,
      fromBotId: `bot-${n % 4}`,
      toBotId: BOT,
      fromSessionId: `crowd-${n}`,
      title: nameOf(n),
      chain: ['bot-0', 'bot-2', 'bot-3', BOT],
      status: (['running', 'completed', 'failed'] as const)[n % 3]!,
      createdAt: NOW - n * HOUR,
      endedAt: n % 3 ? NOW : null,
    })),
    grantAsks: many(4, (n) => ({
      sessionId: `crowd-${n}`,
      entryId: `ask-${n}`,
      projectName: n % 2 ? SOLID : null,
      hostName: `${SOLID}.internal.example`,
      level: 'full' as const,
      expiresAt: NOW + HOUR,
    })),
    channelReplies: many(3, (n) => ({
      id: `reply-${n}`,
      chatId: `chat-${n * 3 + 3}`,
      sessionId: `crowd-${n * 3 + 3}`,
      entryId: `reply-${n}`,
      channelKey: CHANNEL,
      chatTitle: nameOf(n + 1),
      createdAt: NOW - HOUR,
    })),
    pausedCalls: many(6, (n) => ({
      id: `paused-${n}`,
      at: NOW - n * HOUR,
      source: n % 2 ? ('webhook' as const) : ('channel' as const),
      channelKey: CHANNEL,
      title: nameOf(n + 1),
      chatTitle: nameOf(n + 2),
      text: SAID,
    })),
  }
}

/** Bots with everything they can hold, and their work. */
export function workBots(): void {
  const requests = many(27, (i) => request(i))
  useBotsStore.setState((s) => ({
    byId: Object.fromEntries(Object.values(s.byId).map((bot, i) => [bot.id, dressBot(bot, i)])),
    requestsById: Object.fromEntries(requests.map((it) => [it.id, it])),
    channels: channels(),
    loadedHosts: { '': true },
  }))
  useSessionsStore.setState((s) => {
    const main = s.byId['bot-main']
    const byId = { ...s.byId }
    if (main) {
      byId['bot-main'] = {
        ...main,
        bot: { ...main.bot!, botId: BOT, botName: nameOf(1), botHandle: 'bot-1' },
      }
    }
    return { byId }
  })
  putRoutines(
    routines().map((item, i) => (i < 9 ? { ...item, botId: i < 6 ? BOT : 'bot-3' } : item)),
  )
}

/** Many Bots without work for months, which the sidebar's card offers to clean up. */
export function workIdleBots(): void {
  putRoutines([])
  useBotsStore.setState((s) => {
    const like = Object.values(s.byId)[0]!
    const idle = many(16, (i) => ({
      ...like,
      id: `idle-${i}`,
      name: nameOf(i).slice(0, 60),
      status: 'idle' as const,
      paused: false,
      activeCount: 0,
      needsYouCount: 0,
      createdAt: NOW - 200 * DAY,
      lastActivityAt: NOW - 90 * DAY,
      channels: {},
      webhooks: [],
      grantAsks: [],
      channelReplies: [],
      pausedCalls: [],
    }))
    return {
      loaded: true,
      channels: [],
      requestsById: {},
      byId: Object.fromEntries(idle.map((bot) => [bot.id, bot])),
      homes: {},
    }
  })
}

/** The same Bots, paused, with what came meanwhile. */
export function workBotsPaused(): void {
  workBots()
  useBotsStore.setState((s) => ({
    byId: Object.fromEntries(
      Object.values(s.byId).map((bot) => [bot.id, { ...bot, paused: true, status: 'paused' }]),
    ) as Record<string, BotView>,
  }))
}

// ---- Overview

const KINDS = ['report', 'failed', 'hand_off', 'default_chosen'] as const
const RENDERS = ['report', 'report', 'pick', 'decision'] as const

function inboxItem(i: number): AgentInboxItem {
  return {
    id: `inbox-${i}`,
    sessionId: `crowd-${i}`,
    agentId: AGENTS[i % AGENTS.length]!,
    agentName: nameOf(i + 2),
    projectPath: DEEP,
    kind: KINDS[i % KINDS.length]!,
    renderKind: RENDERS[i % RENDERS.length]!,
    title: nameOf(i + 1),
    context: `${SAID}\n\n${SAID}`,
    taskTitle: nameOf(i),
    createdAt: NOW - i * HOUR,
    updatedAt: NOW - i * HOUR,
    unread: true,
    status: i > 23 ? 'done' : 'open',
    ...(i % 4 > 1
      ? {
          options: many(4, (n) => ({
            id: `o-${n}`,
            title: nameOf(n),
            summary: SAID,
            recommended: n === 1,
            pros: [SAID],
            cons: [SAID],
          })),
        }
      : {}),
    facts: many(5, (n) => ({ label: nameOf(n), value: nameOf(n + 1), mono: n % 2 === 0 })),
    suggestions: [LONG, SOLID],
    link: { label: SOLID, url: `https://example.com/${SOLID}`, subtitle: SOLID },
    artifacts: many(3, (n) => ({
      id: `art-${n}`,
      title: nameOf(n + 1),
      kind: 'canvas',
      version: 128,
    })),
    ...(i > 23 ? { done: { answer: 'approve' as const, at: NOW - i * HOUR, label: LONG } } : {}),
  }
}

function reminders(): SessionReminder[] {
  return many(6, (i) => ({
    id: `reminder-${i}`,
    sessionId: `crowd-${i + 30}`,
    at: NOW + (i - 3) * HOUR,
    note: nameOf(i + 1),
    setAt: NOW - DAY,
    updatedAt: NOW - DAY,
    status: i < 3 ? 'due' : 'set',
    ...(i < 3 ? { dueAt: NOW - HOUR } : {}),
  })) as SessionReminder[]
}

/** Overview with a long queue of every kind. */
export function workOverview(): void {
  workBots()
  const items = many(40, inboxItem)
  useAgentInboxStore.setState({
    byId: Object.fromEntries(items.map((item) => [item.id, item])),
    loaded: true,
    error: null,
  })
  const list = reminders()
  useRemindersStore.setState({
    byId: Object.fromEntries(list.map((item) => [item.id, item])),
    openBySession: Object.fromEntries(list.map((item) => [item.sessionId, item])),
  })
}

// ---- Usage

const LIMITS: PlanLimit[] = (
  [
    ['five_hour', '5-hour', 98],
    ['seven_day', 'Weekly', 100],
    ['seven_day_opus', `Weekly \u00b7 ${MODELS[1]!}`, 42],
    ['gemini', 'Weekly \u00b7 Gemini 3.8 Flash and every other small model', 7],
  ] as const
).map(([window, label, usedPercent], i) => ({
  window,
  label,
  usedPercent,
  resetsAt: NOW + (i + 1) * 29 * HOUR,
  state: usedPercent === 100 ? 'reached' : usedPercent > 90 ? 'warning' : 'ok',
  observedAt: NOW,
  ...(i === 3 ? { models: many(9, (n) => MODELS[n % 6]!) } : {}),
  ...(i === 0 ? { amount: { used: 1_204_880, total: 1_250_000, unit: 'credits' } } : {}),
}))

/** Usage with plans on every agent. */
export function workUsage(): void {
  useAgentsStore.setState((s) => ({
    byId: Object.fromEntries(
      Object.entries(s.byId).map(([id, agent], i) => [
        id,
        {
          ...agent,
          name: i === 1 ? nameOf(1) : agent!.name,
          account: {
            kind: 'account',
            label: i % 2 ? 'Claude Max' : 'ChatGPT Business Premium Seat',
            email: `${SOLID}-${i}@example.com`,
            tier: '20x',
          },
          limits: LIMITS.slice(0, 1 + (i % 4)),
          ...(i === 2 ? { limitsError: SAID } : {}),
          resets: { count: 12, observedAt: NOW },
        },
      ]),
    ) as typeof s.byId,
  }))
}

const parts = (n: number): TokenParts => ({
  input: 1_204_880_000 * n,
  output: 88_120_000 * n,
  reasoning: 0,
  cacheRead: 92_004_880_000 * n,
  cacheWrite: 4_880_000 * n,
  requests: 128_480 * n,
  turns: 12_480 * n,
  cost: 12_480.88 * n,
  unpricedTokens: 4_880_000,
  cacheSaved: 88_120.4 * n,
})

function summary(params: { dayStarts: number[]; clock?: unknown }): UsageSummary {
  const days = params.dayStarts.length - 1
  return {
    days: AGENTS.flatMap((agentId, a) =>
      many(days, (day) => ({ ...parts(((day * 7 + a * 3) % 10) / 10 + 0.1), day, agentId })),
    ),
    clock: params.clock
      ? AGENTS.flatMap((agentId, a) =>
          many(24, (hour) => ({ ...parts(((hour + a) % 10) / 10), hour, agentId })),
        )
      : [],
    models: MODELS.map((model, i) => ({
      ...parts(8 - i),
      agentId: AGENTS[i % AGENTS.length]!,
      model,
    })),
    projects: many(12, (i): ProjectUsage => ({
      ...parts(12 - i),
      agentId: AGENTS[i % AGENTS.length]!,
      project: i === 5 ? null : i % 2 ? `${DEEP}-${i}` : `/Users/me/code/p${i}`,
      scratch: i === 5,
    })),
    sources: Object.fromEntries(AGENTS.map((id) => [id, 'log'])),
    first: NOW - 400 * DAY,
    agents: AGENTS,
    pricesAsOf: '2026-12-01',
  }
}

const USAGE_STATUS: UsageStatus = {
  fromComputer: true,
  scanning: { files: 120_480, bytes: 98_000_000_000, doneFiles: 12_480, doneBytes: 9_000_000_000 },
  recordSince: NOW - 400 * DAY,
  logs: [],
  unavailable: false,
}

// ---- Apps

const PERMISSIONS: AppPermission[] = ['files.read', 'files.write', 'run', 'network', 'sample']

function apps(): AppSummary[] {
  return many(14, (i) => ({
    id: `app-${i}`,
    kind: i % 2 ? 'project' : 'page',
    manifest: {
      name: nameOf(i),
      description: i % 3 ? SAID : 'A small one',
      permissions: PERMISSIONS,
      dev: { command: ['npm', 'run', SOLID, '--', SOLID], install: ['npm', 'ci'] },
    },
    folder: `${DEEP}/apps/app-${i}`,
    updatedAt: NOW - i * DAY,
    allowed: PERMISSIONS.slice(0, i % 5),
    run: (['running', 'failed', 'starting', 'stopped'] as const)[i % 4]!,
    backend: 'not-required',
    errors: i % 3 === 0 ? 0 : 12_480,
    asking: i % 5 === 1 ? ['network'] : [],
    ...(i === 5 ? { install: 'needed' as const } : {}),
    folders: many(5, (n) => ({ id: `f-${n}`, path: `/Users/me/code/${SOLID}/${SOLID}-${n}` })),
    failure: SAID,
  }))
}

/** The Apps page on two computers, one of them with an error. */
export function workApps(): void {
  useAppsStore.setState({
    byHost: {
      '': { list: apps(), error: null, unsupported: false },
      studio: { list: [], error: SAID, unsupported: false },
      long: { list: apps().slice(0, 3), error: null, unsupported: false },
    },
  })
}

// ---- What the pages ask a host for

const memories: MemoryEntry[] = many(24, (i) => ({
  id: `memory-${i}`,
  title: nameOf(i),
  description: SAID,
  body: `${SAID}\n\n${SAID}`,
  createdAt: NOW - i * DAY,
  updatedAt: NOW - i * DAY,
  source: { agentId: i % 2 ? null : 'claude-code', sessionId: i % 2 ? null : `crowd-${i}` },
}))

const files = (folder: string): BotWorkspaceEntry[] =>
  many(9, (i) => ({
    name: i % 3 ? `${nameOf(i)}.md` : nameOf(i),
    path: `${folder}/${nameOf(i)}`,
    kind: i % 3 ? 'file' : 'folder',
    size: 120_480_000,
    itemCount: 12_480,
    updatedAt: NOW - i * DAY,
  }))

function permission(sessionId: string): ThreadEntry[] {
  const n = Number(sessionId.split('-').pop()) || 0
  return [
    {
      kind: 'tool',
      id: `ask-${sessionId}`,
      title: n % 2 ? SAID : `rm -rf ${DEEP}/${SOLID}`,
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [{ path: `${DEEP}/${SOLID}.ts` }],
      permission: {
        requestId: `req-${sessionId}`,
        options: [
          { id: 'yes', name: 'Allow', kind: 'allow_once' },
          { id: 'always', name: `Always allow \`${SOLID}\` in this project`, kind: 'allow_always' },
          { id: 'no', name: 'Reject', kind: 'reject_once' },
        ],
        risk: 'destructive',
        reason: SAID,
      },
      permissionResult: null,
      rawInput: `cd ${DEEP} && ${SOLID} --${SOLID}`,
      description: SAID,
    } as unknown as ThreadEntry,
  ]
}

const answers: Record<string, (params: never) => unknown> = {
  'usage.summary': summary,
  'usage.status': () => USAGE_STATUS,
  'usage.sync': () => null,
  'usage.total': () => ({ ...parts(1), total: 98_000_000_000, byAgent: {} }),
  'agents.refreshLimits': () => null,
  'usage.externalQuotas': () => ({ sources: [], cards: [], updatedAt: NOW }),
  'usage.refreshExternalQuotas': () => ({ sources: [], cards: [], updatedAt: NOW }),
  'routines.runs': ({ routineId }: { routineId: string }) => ({
    runs: many(40, (i): RunView => ({
      ...run(routineId, i, ENDS[i % ENDS.length]!),
      session: useSessionsStore.getState().byId[`crowd-${i % 48}`] ?? null,
    })),
    older: 1,
  }),
  'routines.markSeen': () => null,
  'routines.countRemoved': () => ({ count: 128 }),
  'routines.deliveryTargets': ({ botId }: { botId: string }) => ({
    targets: many(8, (i) => ({
      botId,
      channelKey: CHANNEL,
      chatId: `group-${i}`,
      direct: false,
      channelTitle: 'Acme Chat for very large companies',
      chatTitle: nameOf(i),
    })),
  }),
  'bots.show': () => null,
  'bots.chats': () => ({ chats: [], before: null }),
  'bots.requests': () => ({ requests: [], before: null }),
  'bots.keptWork': () => ({ sessions: 1_204, projects: many(6, nameOf) }),
  'bots.webhookCalls': () => ({
    calls: CALLS,
    requests: many(14, (i) => request(i)),
    before: null,
  }),
  'bots.channelGroups': () => ({ groups: connection().groups, chats: [], before: null }),
  'bots.spaceList': ({ botId }: { botId: string }) => ({
    botId,
    displayPath: `${DEEP}/bots/${botId}/workspace`,
    totalBytes: 98_000_000_000,
    notes: files('notes'),
    inbox: files('inbox'),
    temp: files('tmp'),
  }),
  'bots.memoryProposals': () =>
    many(3, (i) => ({
      sessionId: `crowd-${i}`,
      entryId: `memory-ask-${i}`,
      title: nameOf(i + 1),
      description: SAID,
      createdAt: NOW - HOUR,
    })),
  'memory.query': () => ({ items: memories, hasMore: true, total: 12_480 }),
  'memory.get': ({ id }: { id: string }) => memories.find((it) => it.id === id) ?? null,
  'sessions.requests': ({ sessionId }: { sessionId: string }) => ({
    entries: permission(sessionId),
    askedAt: { [`ask-${sessionId}`]: NOW - HOUR },
  }),
  'reminders.lastReply': () => ({ text: `${SAID}\n\n${SAID}` }),
  'apps.logs': () => ({
    lines: many(60, (i) => `${i} ${SAID}`),
    errors: many(12, (i) => ({ at: NOW - i * MINUTE, message: SAID, source: `${SOLID}.js` })),
  }),
  'apps.checkpoints': () =>
    many(12, (i) => ({ id: `c-${i}`, at: NOW - i * DAY, label: `${nameOf(i)} ${i}` })),
}

Object.assign(window, {
  answerHost: (method: string, params: unknown) =>
    (answers[method] as ((params: unknown) => unknown) | undefined)?.(params),
})

// ---- Where the walk goes

/** Opens the view called `name`, which is a function of the view store or one of these. */
export function workGo(name: string, ...args: unknown[]): void {
  const own: Record<string, (...args: never[]) => void> = {
    appDialog: (dialog: AppDialog | null) => openAppDialog(dialog),
    botColumn: openBotColumn,
    botTask: openBotTask,
    botMemory: openBotMemoryDoc,
    botRecord: setBotRecord,
    overviewTab: (tab: 'review' | 'panorama' | 'done') =>
      useOverviewUiStore.getState().setTab(tab, true),
    usage: (state: object) => useUsageStore.setState(state),
  }
  const go = (own[name] ?? view[name as keyof typeof view]) as (...args: unknown[]) => void
  go(...args)
}
