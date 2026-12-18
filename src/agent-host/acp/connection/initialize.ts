// The `initialize` handshake: what the agent can do, and the helpers that follow its sub-agents and
// background work once its version is known.

import {
  type AuthMethod,
  type InitializeResponse,
  methods,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk/unstable'
import { inferSwarmWorkerRole } from '@shared/swarm'
import { type AgentId, harnessOf } from '@shared/thread'
import { compareVersions, versionAtLeast } from '../../../node/versions'
import type { AgentInit, AuthMethodInfo } from '../../connection'
import { t } from '../../i18n'
import { findToolEntryId, type MapperEffect } from '../../session-updates'
import { ANTIGRAVITY_ACP_USAGE_VERSION } from '../../vendor-usage/antigravity'
import { offersFullAccess } from '../agy-access'
import { AgyBackgroundWait, agyTailReader } from '../agy-background-wait'
import { compactsAgy } from '../agy-compact'
import { acpDeclaresForkAtMessage } from '../agy-fork'
import { takesSystemPromptAppend } from '../agy-prompt'
import { AGY_ELICITATION } from '../agy-questions'
import { steersAgy } from '../agy-steering'
import { AGY_APP_DATA_DIR_FLAG, offersSessionArg } from '../agy-store'
import { agyStore, agyStoreFile, AgySubagents, followsSubagents } from '../agy-subagents'
import { AgySwarm } from '../agy-swarm'
import { CURSOR_PARAMETERIZED_MODEL_PICKER_META } from '../cursor-config'
import { forksAtMessage } from '../fork-point'
import { geminiOAuthAuthError, inspectGeminiSavedAuth } from '../gemini-auth'
import { hiddenRemoval } from '../hidden-sessions'
import { mcpNaming } from '../kettu-calls'
import { OmpBackgroundWait } from '../omp-background-wait'
import { OMP_ELICITATION } from '../omp-elicitation'
import { ownTitles } from '../own-titles'
import { DELEGATED_SIGN_IN } from '../sign-in'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  auth: { terminal: true },
  session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
  subagents: {},
  // Only pages a sign-in hands over: Kettu opens them on the client that asked for the sign-in.
  elicitation: { url: {} },
  // Kilo publishes its terminal sign-in command only to a client that advertises this, and Mistral
  // Vibe its sign-in whose page the client opens.
  _meta: { 'terminal-auth': true, [DELEGATED_SIGN_IN]: true },
}

/** goose reports each model call's usage only to a client that takes its own notifications. */
const GOOSE_CLIENT_CAPABILITIES = {
  ...CLIENT_CAPABILITIES,
  _meta: { ...CLIENT_CAPABILITIES._meta, goose: { customNotifications: true } },
}

/** Cursor 仅在客户端声明 `parameterizedModelPicker` 时下发独立思考强度与上下文/快速模式选项。 */
const CURSOR_CLIENT_CAPABILITIES = {
  ...CLIENT_CAPABILITIES,
  _meta: {
    ...CLIENT_CAPABILITIES._meta,
    [CURSOR_PARAMETERIZED_MODEL_PICKER_META]: true,
  },
}

/** Client capabilities advertised during an ACP v1 `initialize` handshake for `agentId`. */
export function v1ClientCapabilities(agentId?: AgentId): Record<string, unknown> {
  const harness = agentId ? harnessOf(agentId) : undefined
  if (harness === 'antigravity') return { ...CLIENT_CAPABILITIES, elicitation: AGY_ELICITATION }
  if (harness === 'omp') return { ...CLIENT_CAPABILITIES, elicitation: OMP_ELICITATION }
  if (harness === 'goose') return GOOSE_CLIENT_CAPABILITIES
  if (harness === 'cursor') return CURSOR_CLIENT_CAPABILITIES
  return CLIENT_CAPABILITIES
}

type AuthMethodMeta = {
  type?: unknown
  args?: unknown
  env?: unknown
  vars?: unknown
  'env-var'?: unknown
  'terminal-auth'?: { command?: unknown; args?: unknown } | null
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function stringMap(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

/** `_meta["terminal-auth"]`'s command, which runs as given rather than after the launch command. */
function namedCommand(meta: AuthMethodMeta | null | undefined): {
  command: string
  args: string[]
} | null {
  const named = meta?.['terminal-auth']
  if (typeof named !== 'object' || named === null) return null
  if (typeof named.command !== 'string' || named.command === '') return null
  return { command: named.command, args: stringList(named.args) }
}

// Agents that take HTTP MCP servers in `session/new` without declaring `mcpCapabilities`, from
// the version checked: agy 1.5.9 discovers, initializes and lists tools with the given headers.
const UNDECLARED_HTTP: Partial<Record<AgentId, string>> = {
  antigravity: '1.5.9',
}

function takesHttpUndeclared(agentId: AgentId | undefined, init: InitializeResponse): boolean {
  const since = agentId ? UNDECLARED_HTTP[agentId] : undefined
  const version = init.agentInfo?.version
  return since !== undefined && typeof version === 'string' && compareVersions(version, since) >= 0
}

/** Extracts env-var declarations from ACP `vars` arrays or legacy `env` string maps. */
function authEnvVars(
  method: AuthMethod,
  meta: AuthMethodMeta | null | undefined,
): { name: string; optional: boolean }[] {
  const seen = new Set<string>()
  const result: { name: string; optional: boolean }[] = []
  const rawVars = (method as { vars?: unknown }).vars ?? meta?.vars
  if (Array.isArray(rawVars)) {
    for (const item of rawVars) {
      if (typeof item !== 'object' || item === null) continue
      const { name, optional } = item as { name?: unknown; optional?: unknown }
      if (typeof name !== 'string' || name === '' || seen.has(name)) continue
      seen.add(name)
      result.push({ name, optional: optional === true })
    }
  }
  for (const [name, value] of Object.entries(
    stringMap(meta?.env ?? (method as { env?: unknown }).env),
  )) {
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    result.push({ name, optional: value === 'optional' })
  }
  return result
}

/** One of `init.authMethods`, reading the metadata forms agents publish a terminal sign-in in. */
function authMethod(method: AuthMethod): AuthMethodInfo {
  const meta = method._meta as AuthMethodMeta | null | undefined
  const named = namedCommand(meta)
  const declaredType = (method as AuthMethod & { type?: unknown }).type
  const declared = declaredType === 'terminal'
  const envDeclared =
    declaredType === 'env_var' || meta?.type === 'env_var' || meta?.type === 'env-var'
  const terminal = declared || named !== null || meta?.type === 'terminal'
  const declaredArgs = (method as { args?: string[] }).args ?? []
  const args = named?.args ?? (declared ? declaredArgs : stringList(meta?.args))
  const env = declared
    ? { ...((method as { env?: Record<string, string> }).env ?? {}) }
    : stringMap(meta?.env)
  return {
    id: method.id,
    name: method.name,
    ...(method.description ? { description: method.description } : {}),
    type: terminal ? 'terminal' : envDeclared ? 'env' : 'agent',
    ...(named ? { command: named.command } : {}),
    args: terminal ? args : [],
    env: terminal ? env : {},
    ...(envDeclared ? { envVars: authEnvVars(method, meta) } : {}),
  }
}

export class AcpInitialize {
  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<
      AcpParts,
      | 'access'
      | 'commands'
      | 'hidden'
      | 'replies'
      | 'sessions'
      | 'stores'
      | 'subagents'
      | 'usage'
      | 'waits'
    >,
  ) {}

  async initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    if (this.core.gemini) {
      const auth = await inspectGeminiSavedAuth({
        env: this.deps.hooks.env,
        home: this.deps.hooks.home,
        platform: this.deps.hooks.platform,
      })
      if (!auth.ok) throw geminiOAuthAuthError(auth.reason)
    }
    const init: InitializeResponse = await this.core.call(() =>
      this.core.connection.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: 'Kettu', title: 'Kettu', version: appVersion },
          clientCapabilities: v1ClientCapabilities(this.deps.hooks.agentId),
        },
        signal ? { cancellationSignal: signal } : undefined,
      ),
    )
    if (init.protocolVersion !== 1) {
      throw new Error(
        t('agent.protocolVersion', {
          agent: this.deps.hooks.name ?? t('agent.theAgent'),
          version: String(init.protocolVersion),
        }),
      )
    }
    const caps = init.agentCapabilities ?? {}
    const session = caps.sessionCapabilities ?? {}
    const canListSessions = session.list != null
    const canForkAtMessage =
      session.fork != null &&
      (forksAtMessage(init.agentInfo) || acpDeclaresForkAtMessage(session.fork, caps._meta))
    const result: AgentInit = {
      protocolVersion: init.protocolVersion,
      name: init.agentInfo?.title ?? init.agentInfo?.name ?? null,
      version: init.agentInfo?.version ?? null,
      capabilities: {
        loadSession: caps.loadSession === true,
        listSessions: canListSessions,
        // ACP v1 声明 `session.list` 时默认开启跨目录列表能力，若上游 CLI 拒绝缺 `cwd` 则由会话层降级。
        listAllSessions: canListSessions,
        resumeSession: session.resume != null,
        closeSession: session.close != null,
        deleteSession: session.delete != null,
        forkSession: session.fork != null,
        forkAtMessage: canForkAtMessage,
        ...(this.core.agy && canForkAtMessage ? { rewind: true } : {}),
        ownTitles: ownTitles(init.agentInfo),
        logout: caps.auth?.logout != null,
        authStatus: caps.auth?.status != null,
        // `_session/steering`, an extension advertised in the response's own `_meta`; agy takes a
        // prompt into the running turn instead.
        steering:
          (init._meta as { steering?: { supported?: unknown } } | null | undefined)?.steering
            ?.supported === true ||
          (this.core.agy && steersAgy(init.agentInfo?.version ?? null)),
        additionalDirectories: Boolean(session.additionalDirectories),
        mcpHttp:
          caps.mcpCapabilities?.http === true || takesHttpUndeclared(this.deps.hooks.agentId, init),
        mcpSse: caps.mcpCapabilities?.sse === true,
        // Every ACP agent takes stdio servers; the others it declares.
        mcpStdio: true,
        // Do not advertise embeddedMedia for agy: OpenAI-wire-protocol models reject inline binary
        // resource blobs (such as application/pdf) and poison the session history; resource links
        // let agy read attached files on demand without breaking those backends.
        prompt: {
          image: caps.promptCapabilities?.image === true,
          audio: caps.promptCapabilities?.audio === true,
          embeddedContext: caps.promptCapabilities?.embeddedContext === true,
        },
      },
      authMethods: (init.authMethods ?? []).map(authMethod),
      raw: init.agentCapabilities ?? null,
    }
    this.core.version = result.version
    this.parts.usage.agyAcpUsageSupported =
      this.core.agy && versionAtLeast(result.version, ANTIGRAVITY_ACP_USAGE_VERSION)
    this.parts.sessions.canCloseSession = result.capabilities.closeSession
    this.parts.access.fullAccess = this.core.agy && offersFullAccess(result.version, init._meta)
    this.parts.stores.agyAppDataDirRouting =
      this.core.agy && offersSessionArg(init._meta, AGY_APP_DATA_DIR_FLAG)
    this.parts.sessions.appendsSystemPrompt =
      this.core.agy && takesSystemPromptAppend(result.version, caps)
    this.parts.sessions.supportsAdditionalDirectories =
      result.capabilities.additionalDirectories === true
    this.core.naming = mcpNaming(init.agentInfo)
    this.parts.hidden.removal = hiddenRemoval(
      this.deps.hooks.agentId,
      result.capabilities,
      result.version,
    )
    this.parts.subagents.subagents?.stop()
    this.parts.subagents.subagents =
      this.core.agy && followsSubagents(result.version)
        ? new AgySubagents(
            this.deps.hooks.agyStore ??
              agyStore(agyStoreFile(this.deps.hooks.home), (parentId) => {
                const dir = this.parts.stores.agyAppDataDirOf(parentId)
                return dir ? agyStoreFile(this.deps.hooks.home, dir) : undefined
              }),
            {
              target: (id) => this.core.targets.get(id),
              prompting: (id) => this.core.prompting.has(id),
              waitingBackground: (id) => this.parts.waits.agyWait?.isWaiting(id) === true,
              hasStored: (childId, parentId) =>
                this.core.targets.get(parentId)?.hasSubagent?.(childId) === true,
              prepareLive: async (childId, parentId) => {
                await this.core.targets.get(parentId)?.prepareSubagent?.(childId)
              },
              load: (childId, parentId, quiet) =>
                this.parts.subagents.loadSubagent(childId, parentId, quiet),
              settled: (id) => {
                this.parts.access.triggerSwitchPending(id)
              },
              childEnded: (parentId, childId) => {
                this.parts.replies.finishAgySuggestion(
                  childId,
                  this.core.targets.get(childId),
                  'replay',
                )
                const commands = this.parts.commands.agyCommands.get(parentId)
                const target = this.core.targets.get(parentId)
                if (commands && target && commands.onSenderEvent(childId, Date.now())) {
                  this.parts.commands.showCommands(target, commands)
                  if (
                    !this.core.prompting.has(parentId) &&
                    !this.parts.commands.runsCommands(parentId)
                  ) {
                    this.parts.access.triggerSwitchPending(parentId)
                  }
                }
              },
              childStateChanged: (parentId) => {
                void this.parts.subagents.agySwarm?.refresh(
                  this.parts.subagents.agyRootOf(parentId),
                )
              },
              swarmMemberFor: (childId, parentId, agentName) => {
                const snap = this.parts.subagents.agySwarm?.snapshotOf(
                  this.parts.subagents.agyRootOf(parentId),
                )
                if (!snap) return null
                const matched =
                  snap.members.find(
                    (m) => m.role !== 'coordinator' && m.conversationId === childId,
                  ) ??
                  (agentName
                    ? snap.members.find((m) => m.role !== 'coordinator' && m.name === agentName)
                    : undefined)
                if (!matched) return null
                return {
                  name: matched.name,
                  role: inferSwarmWorkerRole(matched.name, matched.role),
                  model: matched.model,
                  workspaceMode: matched.workspaceMode,
                  killed: matched.state === 'killed',
                  state: matched.state,
                }
              },
              log: (level, message) => this.deps.hooks.log(level, message),
            },
          )
        : null
    if (this.parts.subagents.subagents) {
      const subagents = this.parts.subagents.subagents
      void this.core.connection.closed.then(() => subagents.stop({ converge: true }))
    }
    this.parts.subagents.agySwarm?.stop()
    this.parts.subagents.agySwarm = this.core.agy
      ? new AgySwarm({
          home: this.deps.hooks.home,
          appDataDirOf: (id) => this.parts.stores.agyAppDataDirOf(id),
          rootOf: (id) => this.parts.subagents.agyRootOf(id),
          sessionIdFor: (convId) => this.parts.subagents.resolveKettuSessionId(convId),
          memberRuntimeState: (convId, coordinatorId) => {
            if (this.core.prompting.has(convId)) {
              if (convId === coordinatorId && this.parts.waits.agyWait?.isWaiting(convId)) {
                return { running: false }
              }
              return { running: true, directPrompting: true }
            }
            if (convId === coordinatorId) return { running: false }
            return this.parts.subagents.subagents?.memberState(convId) ?? null
          },
          onSnapshot: (coordinatorId, snapshot) => {
            this.core.targets.get(coordinatorId)?.apply({
              patches: [{ op: 'session.update', changes: { swarm: snapshot } }],
              effects: [],
            })
            this.parts.subagents.subagents?.syncSwarmSnapshot(coordinatorId, snapshot)
          },
          log: (level, message) => this.deps.hooks.log(level, message),
          debounceMs: this.deps.hooks.agySwarmDebounceMs,
          pollMs: this.deps.hooks.agySwarmPollMs,
        })
      : null
    if (this.parts.subagents.agySwarm) {
      const swarm = this.parts.subagents.agySwarm
      void this.core.connection.closed.then(() => swarm.stop())
    }
    this.parts.waits.agyWait?.stop()
    this.parts.waits.agyWait =
      this.core.agy && steersAgy(result.version)
        ? new AgyBackgroundWait({
            tailReader:
              this.deps.hooks.agyTailReader !== undefined
                ? this.deps.hooks.agyTailReader
                : agyTailReader(this.deps.hooks.home, (id) =>
                    this.parts.stores.agyAppDataDirOf(id),
                  ),
            hasActiveBackground: (sessionId) =>
              this.parts.commands.agyCommands.get(sessionId)?.hasActiveBackground === true ||
              this.parts.subagents.subagents?.running(sessionId) === true,
            settleMs: this.deps.hooks.agyWaitSettleMs,
            fallbackMs: this.deps.hooks.agyWaitFallbackMs,
            retryDelaysMs: this.deps.hooks.agyWaitRetryDelaysMs,
            onWaitingChange: (sessionId, waiting, reason) => {
              const target = this.core.targets.get(sessionId)
              if (!target) return
              if (waiting) {
                this.parts.replies.flushAgySuggestionBoundary(sessionId, target, true)
                if (
                  this.parts.replies.agyPendingCompact.delete(sessionId) &&
                  compactsAgy(this.core.version)
                ) {
                  this.parts.replies.showCompaction(sessionId)
                }
              }
              const commands = this.parts.commands.agyCommands.get(sessionId)
              if (commands) {
                const now = Date.now()
                const changed = waiting
                  ? commands.setWaiting(true, now)
                  : reason === 'activity'
                    ? commands.onWakeup(now) || commands.setWaiting(false, now)
                    : commands.setWaiting(false, now)
                if (waiting) this.parts.commands.bindBackgroundCommands(sessionId, commands)
                if (changed) this.parts.commands.showCommands(target, commands)
              }
              target.apply({
                patches: [],
                effects: [{ kind: 'waitingBackground', waiting }],
              })
              const rootId = this.parts.subagents.agyRootOf(sessionId)
              if (this.parts.subagents.agySwarm?.snapshotOf(rootId)) {
                void this.parts.subagents.agySwarm.refresh(rootId)
              }
            },
          })
        : null
    if (this.parts.waits.agyWait) {
      const wait = this.parts.waits.agyWait
      void this.core.connection.closed.then(() => wait.stop())
    }
    this.parts.waits.ompWait?.stop()
    this.parts.waits.ompWait = this.core.omp
      ? new OmpBackgroundWait({
          settleMs: this.deps.hooks.ompWaitSettleMs,
          onTasksChange: (sessionId, tasks, running) => {
            const target = this.core.targets.get(sessionId)
            if (!target) return
            const ctx = target.context()
            const resolved = tasks.map((task) => {
              if (!task.entryId) return task
              const entryId = findToolEntryId(ctx, task.id)
              return entryId && entryId !== task.entryId ? { ...task, entryId } : task
            })
            target.apply({
              patches: [],
              effects: [
                { kind: 'tasks', tasks: resolved },
                { kind: 'backgroundRunning', running, listed: false },
              ],
            })
          },
          onWaitingChange: (sessionId, waiting) => {
            const target = this.core.targets.get(sessionId)
            if (!target) return
            const effects: MapperEffect[] = []
            if (waiting) {
              const ctx = target.context()
              const tasks = (this.parts.waits.ompWait?.tasksOf(sessionId) ?? []).map((task) => {
                if (!task.entryId) return task
                const entryId = findToolEntryId(ctx, task.id)
                return entryId && entryId !== task.entryId ? { ...task, entryId } : task
              })
              effects.push(
                { kind: 'tasks', tasks },
                {
                  kind: 'backgroundRunning',
                  running: this.parts.waits.ompWait?.runningOf(sessionId) === true,
                  listed: false,
                },
              )
            }
            effects.push({ kind: 'waitingBackground', waiting })
            target.apply({ patches: [], effects })
          },
        })
      : null
    if (this.parts.waits.ompWait) {
      const wait = this.parts.waits.ompWait
      void this.core.connection.closed.then(() => wait.stop())
    }
    return result
  }
}
