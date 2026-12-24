// The `initialize` handshake: what the agent can do. Its answer starts the helpers that follow agy's
// sub-agents and the agents' background work.

import {
  type AuthMethod,
  type InitializeResponse,
  methods,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk/unstable'
import { PRODUCT_NAME } from '@shared/product'
import { type AgentId, harnessOf } from '@shared/thread'
import { compareVersions, versionAtLeast } from '../../../../common/node/versions'
import type { AgentInit, AuthMethodInfo } from '../../connection'
import { t } from '../../i18n'
import { ANTIGRAVITY_ACP_USAGE_VERSION } from '../../vendor-usage/antigravity'
import { acpDeclaresForkAtMessage } from '../agy-fork'
import { takesSystemPromptAppend } from '../agy-prompt'
import { AGY_ELICITATION } from '../agy-questions'
import { steersAgy } from '../agy-steering'
import { CURSOR_PARAMETERIZED_MODEL_PICKER_META } from '../cursor-config'
import { forksAtMessage } from '../fork-point'
import { geminiOAuthAuthError, inspectGeminiSavedAuth } from '../gemini-auth'
import { mcpNaming } from '../kettu-calls'
import { OMP_ELICITATION } from '../omp-elicitation'
import { ownTitles } from '../own-titles'
import { DELEGATED_SIGN_IN } from '../sign-in'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'
import { CODEBUDDY_CLIENT_META } from '../codebuddy-tools'
import { DROID_ELICITATION } from '../droid-questions'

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

const CODEBUDDY_CLIENT_CAPABILITIES = {
  ...CLIENT_CAPABILITIES,
  _meta: { ...CLIENT_CAPABILITIES._meta, ...CODEBUDDY_CLIENT_META },
}

/** Client capabilities advertised during an ACP v1 `initialize` handshake for `agentId`. */
export function v1ClientCapabilities(agentId?: AgentId): Record<string, unknown> {
  const harness = agentId ? harnessOf(agentId) : undefined
  if (harness === 'antigravity') return { ...CLIENT_CAPABILITIES, elicitation: AGY_ELICITATION }
  if (harness === 'omp') return { ...CLIENT_CAPABILITIES, elicitation: OMP_ELICITATION }
  if (harness === 'droid') return { ...CLIENT_CAPABILITIES, elicitation: DROID_ELICITATION }
  if (harness === 'goose') return GOOSE_CLIENT_CAPABILITIES
  if (harness === 'cursor') return CURSOR_CLIENT_CAPABILITIES
  if (harness === 'codebuddy') return CODEBUDDY_CLIENT_CAPABILITIES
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
      'access' | 'agyModels' | 'permissions' | 'sessions' | 'subagents' | 'usage' | 'waits'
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
          clientInfo: { name: 'Kettu', title: PRODUCT_NAME, version: appVersion },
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
    this.parts.usage.learnAcpUsage(
      this.core.agy && versionAtLeast(result.version, ANTIGRAVITY_ACP_USAGE_VERSION),
    )
    this.parts.sessions.learnCapabilities({
      canCloseSession: result.capabilities.closeSession,
      appendsSystemPrompt: this.core.agy && takesSystemPromptAppend(result.version, caps),
      supportsAdditionalDirectories: result.capabilities.additionalDirectories === true,
    })
    this.parts.access.initCapabilities = {
      closeSession: result.capabilities.closeSession,
      deleteSession: result.capabilities.deleteSession,
    }
    this.core.naming = mcpNaming(init.agentInfo)
    if (this.core.agy) await this.parts.permissions.readAgyConfigServers()
    this.parts.agyModels.applyRouterFlags(this.parts.access.routerCapabilitiesMeta ?? init._meta)
    this.parts.subagents.startSubagents(result.version)
    this.parts.subagents.startSwarm()
    this.parts.waits.startAgy(result.version)
    this.parts.waits.startAgyStreamRetry()
    this.parts.waits.startOmp()
    return result
  }
}
