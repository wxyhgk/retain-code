// An agent: its process, sign-in, account, limits and options, and what was learned of them.

import type {
  AgentAccount,
  AgentProvider,
  AgentState,
  AgentStatus,
  LimitsErrorAction,
  ModelProvider,
  PlanLimit,
  PlanResets,
  ProviderBalance,
  ResetsError,
} from '@shared/agent-host'
import type { AddedAgent } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import type { AgentRun, ExitInfo } from '../system/agent-process'
import type { AgentDefinition, AgentProtocol, LaunchSpec } from '../catalog'
import type { AgentInit } from '../connection'
import type { Provider as DshRoute } from '../dsh/credentials'
import type { ProviderUsage } from '../opencode/provider-usage'
import { TextRing } from '../system/ring'
import type { RememberedInit } from '../storage'
import type { GrokCliIdentity } from '../vendor-usage/grok'
import type { AgentRuntime, RunningConfig } from './deps'
import type { Harness } from './harness'

/** One agent: its process, sign-in, account and limits, on its harness's shared state. */
export class Slot {
  state: AgentState = 'available'
  detail: string | null = null
  init: AgentInit | null = null
  runtime: AgentRuntime | null = null
  launched: AgentRun | null = null
  starting: Promise<AgentRuntime> | null = null
  stopping: Promise<void> | null = null
  /** What the running launch ran, which is the command shown while it runs. */
  launchSpec: LaunchSpec | null = null
  /** The harness's preferred interface, while the launch runs on it instead of its protocol. */
  protocol: AgentProtocol | null = null
  /** The version of the program whose preferred interface did not start, which runs without it. */
  preferredFailed: string | null = null
  /** The configuration folder the running launch got, for an agent whose folder can be chosen. */
  launchConfig: RunningConfig | null = null
  intentionalStop = false
  failures: number[] = []
  signIn: AgentStatus['signIn'] = 'unknown'
  /**
   * True after a live request (such as `session/prompt`) failed with 401/`auth_required`,
   * preventing local-only probes from falsely flipping `signIn` back to `'signed-in'`.
   */
  credentialExpired = false
  account: AgentAccount | null = null
  providers: AgentProvider[] = []
  providersError: string | null = null
  providersRun: Promise<void> | null = null
  providersReadAt = 0
  /** Earliest timestamp for the next non-forced provider/usage read (0 after usage errors). */
  providersNextReadAt = 0
  modelProviders: ModelProvider[] | null = null
  providerActionRun: Promise<void> | null = null
  /** DeepSeek Harness's balance at DeepSeek, on an API key or a DeepSeek account. */
  balance: ProviderUsage | null = null
  /** The DeepSeek Harness sign-in route the balance was read for. */
  balanceRoute: DshRoute | null = null
  balanceRun: Promise<void> | null = null
  balanceReadAt = 0
  limits = new Map<string, PlanLimit>()
  balances: ProviderBalance[] = []
  /** Kettu handed the harness an API key for this agent, which it never reads back. */
  apiKey = false
  /** The capabilities of the last `initialize`, from this run or an earlier one. */
  initRecord: RememberedInit | null = null
  /** The account, limits and capabilities as last remembered, so only a change is written. */
  remembered = ''
  limitsRun: Promise<void> | null = null
  /** Whether the in-flight `limitsRun` already probes Antigravity's plan tier. */
  limitsRunProbesPlan = false
  limitsReadAt = 0
  /** Whether this Antigravity slot was busy on the previous activity check, to detect busy->idle flushes. */
  agyWasBusy = false
  /** Earliest timestamp for the next non-forced limits read after a transient failure. */
  limitsNextReadAt = 0
  /** 最近一次瞬时配额读取失败的时间戳，供已过期窗口按短间隔提前重试。 */
  limitsFailedAt = 0
  /** Consecutive non-permanent limits read failures for exponential backoff. */
  limitsFailures = 0
  /** Current auth mode cannot read plan limits (e.g. non-ChatGPT Codex provider). */
  limitsUnsupported = false
  /**
   * Whether a non-forced Antigravity limits read was deferred because sessions sharing this
   * account home were busy, so it should flush automatically once all of them become idle.
   */
  limitsDeferred = false
  /**
   * Whether an in-process ACP `/usage` read already returned no usable limits during the current
   * busy period, keeping ACP `/usage` deferred until sessions become idle.
   */
  limitsDeferredAfterAcp = false
  /** Timestamp of the last deferred-limits diagnostic event; 0 when not currently deferred. */
  limitsDeferredLoggedAt = 0
  claudeAuthStatusRun: Promise<void> | null = null
  claudeAuthStatusReadAt = 0
  /** Upgrades an in-flight `claude auth status` probe to report signed-out state when refreshAccount joins it. */
  claudeAuthStatusReportSignedOut = false
  /** Why the last limits read failed; null once one succeeds. */
  limitsError: string | null = null
  /** Structured recovery details paired with `limitsError`, such as account verification. */
  limitsErrorAction: LimitsErrorAction | null = null
  /** 最近一次通过 `grok whoami` / `grok about` 补全的账号身份缓存。 */
  grokIdentityCache: { at: number; identity: GrokCliIdentity | null; failed: boolean } | null = null
  /** 在途的 `grok whoami` / `grok about` 探测请求，避免并发重复拉起子进程。 */
  grokIdentityRun: Promise<GrokCliIdentity | null> | null = null
  /** Codex's reset credits as last read; null while it holds none or none were read. */
  resets: PlanResets | null = null
  resetsError: ResetsError | null = null
  resetsRun: Promise<void> | null = null
  resetsReadAt = 0
  resetsRetry: ReturnType<typeof setTimeout> | null = null
  /** Last observed Codex credit coverage state from app-server or wham/usage. */
  codexCreditsState: 'unknown' | 'available' | 'unavailable' = 'unknown'
  codexCreditsObservedAt = 0
  /** True once wham/usage explicitly reported allowed=true with credits covering an exhausted window. */
  codexWhamAllowedObserved = false
  /** Timestamp of the latest official Codex turn that succeeded while an included window was exhausted. */
  codexExtraUsageConfirmedByTurnAt = 0
  /** Cooldown timestamp for background quota refreshes triggered by live Codex turn outcomes. */
  codexTurnRefreshAt = 0
  optionsRun: Promise<void> | null = null
  /** Queued background options re-read when an account/plan transition occurs mid-start or mid-read. */
  optionsRefreshPending = false
  /** Deferred options refresh while an Antigravity home has active turns or subagents. */
  agyOptionsRefreshPending = false
  /** Allows the next deferred Antigravity options refresh to shrink cached models (e.g. downgrade). */
  agyOptionsAllowShrink = false
  /** True while `readInHiddenSession` is probing Antigravity options/plan so `readPlan` does not schedule a duplicate refresh. */
  agyProbingOptions = false
  /** Last Antigravity quota signature for which a background stale-catalog re-probe was attempted. */
  agyStaleCatalogProbedSignature: string | null = null
  firstOptionsRun: Promise<void> | null = null
  /** Last OpenCode user-config fingerprint reflected in cached options, or null before baseline. */
  openCodeOptionsFingerprint: string | null = null
  /** Last OpenCode project-config fingerprints reflected in cached options, by `pathKey(folder)`. */
  openCodeProjectFingerprints = new Map<string, string | null>()
  /** OpenCode user-config fingerprint captured right before `runtime` launched. */
  openCodeRuntimeFingerprint: string | null = null
  /** OpenCode project-config fingerprints associated with the running `runtime`, by `pathKey`. */
  openCodeRuntimeProjectFingerprints = new Map<string, string | null>()
  /** True when OpenCode config changed while active user sessions prevented restarting its runtime. */
  openCodeRestartPending = false
  /** True when OpenCode credentials changed via Kettu and cached options must be re-read. */
  openCodeOptionsDirty = false
  /** Config probe key already queried on the current runtime while active user sessions stayed open. */
  openCodeProbedFingerprint: string | null = null
  /** Pending idle restart/refresh flush scheduled after active OpenCode sessions end. */
  openCodeIdleFlush: Promise<void> | null = null
  /** Deferred process restart queued when effective proxy changed while sessions were busy. */
  proxyRestartPending = false
  /** Pending idle restart flush triggered once sessions become idle after a proxy change. */
  proxyIdleFlush: Promise<void> | null = null
  /** Deferred recycle queued when an unhealthy subprocess (e.g. empty-model agy) could not stop yet. */
  unhealthyRestartPending = false
  /** Pending idle recycle flush for an unhealthy subprocess. */
  unhealthyIdleFlush: Promise<void> | null = null
  /** 已反映在缓存模型列表中的 Codex 配置与 model_catalog_json 指纹。 */
  codexOptionsFingerprint: string | null = null
  /** 当前运行中的 Codex app-server 启动前捕获的配置与 model_catalog_json 指纹。 */
  codexRuntimeFingerprint: string | null = null
  /** 外部目录变更时因有运行中会话而延后重启 Codex app-server 的标记。 */
  codexRestartPending = false
  /** 标记 Codex 缓存模型列表已脏，需要在空闲重启后重新读取。 */
  codexOptionsDirty = false
  /** 忙碌期间已探测过的 Codex 指纹，避免在无法重启前重复触发无效刷新。 */
  codexProbedFingerprint: string | null = null
  /** 繁忙会话全部空闲后触发的 Codex 延迟重启与刷新任务。 */
  codexIdleFlush: Promise<void> | null = null
  /** 已反映在缓存模型列表中的 Claude Code 用户配置指纹，建立基线前为 null。 */
  claudeOptionsFingerprint: string | null = null
  /** 已反映在缓存模型列表中的 Claude Code 项目级配置指纹，按 `pathKey(folder)` 索引。 */
  claudeProjectFingerprints = new Map<string, string | null>()
  /** 当前运行中的 Claude Code 连接启动前捕获的用户配置指纹。 */
  claudeRuntimeFingerprint: string | null = null
  /** 当前运行中的 Claude Code 连接启动前解析出的用户配置目录。 */
  claudeRuntimeConfigDir: string | null = null
  /** 与当前运行中的 Claude Code 连接关联的项目级配置指纹，按 `pathKey(folder)` 索引。 */
  claudeRuntimeProjectFingerprints = new Map<string, string | null>()
  /** 外部配置变更时因存在忙碌会话而延后刷新 Claude Code 模型列表的标记。 */
  claudeRefreshPending = false
  /** 外部配置目录变更时因存在活跃会话而延后重启 Claude Code 连接的标记。 */
  claudeRestartPending = false
  /** 标记 Claude Code 缓存模型列表已脏，需要在空闲刷新时重新读取。 */
  claudeOptionsDirty = false
  /** 忙碌期间已处理过的 Claude Code 配置指纹，避免在无法刷新前重复触发探测。 */
  claudeProbedFingerprint: string | null = null
  /** 忙碌会话全部空闲后触发的 Claude Code 延迟刷新任务。 */
  claudeIdleFlush: Promise<void> | null = null
  /** Last observed Hermes `config.yaml` mtime/size fingerprint reflected in cached options. */
  hermesConfigFingerprint: string | null = null
  /** Last observed ZCode `provider_config.json` stat fingerprint reflected in cached options. */
  zcodeConfigFingerprint: string | null = null
  /** Last observed binary/version fingerprint reflected in cached options for generic agents. */
  genericOptionsFingerprint: string | null = null
  /** Timestamp of the last failed or empty stale-options probe for this generic agent. */
  genericOptionsProbedAt = 0
  /** Binary/version fingerprint active at `genericOptionsProbedAt`. */
  genericOptionsProbedFingerprint: string | null = null
  /** Binary/version fingerprint whose runtime reported `unpromptedSessions === false`. */
  genericOptionsUnsupportedFingerprint: string | null = null
  /** Its sessions opening now, each settled once its start has. */
  openings = new Set<Promise<void>>()
  /** The removal of the hidden session that read the options, once its `session/new` answered. */
  optionsRemoval: Promise<void> | null = null
  progress = new TextRing(8 * 1024)
  /** Stderr written during the agent's current or most recent run, reset on each launch. */
  runStderr = new TextRing(16 * 1024)
  /** Active hook invoked when stderr indicates interactive OAuth blocking during `initialize`. */
  onStartAuthPrompt: (() => void) | null = null
  /** Snapshot of the last unexpected agent exit, cleared on the next launch. */
  lastExit: { at: number; info: ExitInfo } | null = null
  /** Snapshot of the last unexpected hosted child exit (for per-session hosted drivers). */
  lastChildExit: { at: number; info: ExitInfo } | null = null
  /** Stops the sign-in in progress; the agent is not stopped for being idle while it runs. */
  signInAbort: AbortController | null = null
  /** The process whose refused sign-in was checked against the Google sign-in agy holds. */
  signInChecked: AgentRun | null = null
  signInCheck: Promise<void> | null = null
  /** The key of its `keySignIn` changed, so its next start signs in with it. */
  keySignInPending = false
  /** The method a `sharesSignIn` agent is signed in with, as it and its files show; null unknown. */
  signInMethod: string | null = null
  /** The sign-in method the agent's last answer showed; null when it showed none, or none came. */
  answeredSignIn: string | null = null
  /** An answer of this run showed the agent's sign-in, or that it showed none. */
  signInAnswered = false
  /** The sign-in method the agent's own auth state file named when last read. */
  signInFile: string | null = null
  /** Whether an isolated Antigravity agent currently holds a usable file-backed OAuth token. */
  agyTokenPresent = false
  /** Whether the default Antigravity account uses file-based token storage with a usable local token file. */
  agyUsesFileStorage = false
  /** Observed Google account email for an Antigravity agent (from file token or read-only log). */
  agyEmail: string | null = null
  /** Latest observed local identity fingerprint for the default Antigravity agent. */
  agyIdentityKey: string | null = null
  /** Fingerprint captured on sign-out or before sign-in so pre-logout logs are not resurrected. */
  agyClearedIdentityKey: string | null = null
  /** True after an Antigravity account switch or sign-in until the new plan tier is probed. */
  agyPlanNeedsRefresh = false
  /** Monotonic epoch incremented on account transitions to drop stale in-flight log/token reads. */
  agyStateEpoch = 0
  /** It refused its account as one of its `movedAccounts`, until a sign-in or session succeeds. */
  accountRefused = false
  idleTimer: ReturnType<typeof setTimeout> | null = null
  progressTimer: ReturnType<typeof setTimeout> | null = null
  lastStatus = ''
  /** The sign-in commands its last status held; null to read them again. */
  authCommands: string[] | null = null

  /** 默认智能体的自定义展示名；未设置时为 null，回退为 Harness 原名。 */
  customName: string | null = null

  constructor(
    readonly id: AgentId,
    readonly h: Harness,
    /** An added agent's name and folder; null for the harness's default agent. */
    public added: AddedAgent | null,
  ) {}

  get def(): AgentDefinition {
    return this.h.def
  }

  get name(): string {
    return this.added?.name ?? this.customName ?? this.h.def.name
  }
}
