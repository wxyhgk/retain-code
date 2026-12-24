// The context window of a session: agy's read from its transcript, kept steady across model
// switches, and CodeBuddy's from its usage updates.

import type { ContextBreakdown, ContextEstimates } from '@shared/context'
import type { Platform } from '@shared/platform'
import type { ConfigOption } from '@shared/thread'
import { withHome } from '../../system/shell-env'
import { agyDirectCli } from '../agy-clean'
import { AgyContextEstimator, readAgyContextSnapshot, readAgyMaxGenIdx } from '../agy-context'
import { DEFAULT_AGY_APP_DATA_DIR, resolveAgyAppDataDir } from '../agy-store'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

export class AcpContext {
  /** Per-session stabilized window state for agy (avoids ACP 1M vs disk 512K ping-pong). */
  readonly agyWindows = new Map<
    string,
    {
      model: string | null
      acpSize: number | null
      effectiveSize: number | null
      minGenIdx: number | null
      knownMaxGenIdx: number | null
      modelSwitchSeq: number
      maxGenPromise: Promise<void> | null
    }
  >()
  /** CodeBuddy 2.188+ 通过 `usage_update._meta['codebuddy.ai/usageByCategory']` 推送的最新上下文明细缓存。 */
  readonly codebuddyContext = new Map<string, ContextBreakdown>()
  /** Reads the skills and MCP tools an agy session can load; only on agy connections. */
  private readonly estimator: AgyContextEstimator | null = null

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'sessions' | 'stores'>,
  ) {
    if (core.agy) {
      const hooks = deps.hooks
      // agy's print mode takes no `--gemini-dir`, so an added agent's runs with its folder as home.
      // Use `display` rather than the session-router wrapper so `-p /skills` invokes `agy` directly.
      const platform = hooks.platform ?? (process.platform as Platform)
      const directCli = agyDirectCli(hooks.spec)
      const directProgram = directCli?.program
      const printArgs = directCli?.args ?? []
      const agyHome = core.agyHomeDir()
      this.estimator =
        hooks.agyContext ??
        new AgyContextEstimator({
          program: directProgram,
          args: printArgs,
          env: hooks.home && hooks.env ? withHome(hooks.env, hooks.home, platform) : hooks.env,
          platform,
          ...(agyHome ? { home: agyHome } : {}),
          ...(hooks.agyGeminiDir ? { geminiDir: hooks.agyGeminiDir } : {}),
          ...(hooks.isBusy ? { canSpawnCli: () => !hooks.isBusy!() } : {}),
          ...(hooks.fetch ? { fetch: hooks.fetch } : {}),
        })
    }
  }

  windowStateOf(sessionId: string) {
    let win = this.agyWindows.get(sessionId)
    if (!win) {
      win = {
        model: null,
        acpSize: null,
        effectiveSize: null,
        minGenIdx: null,
        knownMaxGenIdx: null,
        modelSwitchSeq: 0,
        maxGenPromise: null,
      }
      this.agyWindows.set(sessionId, win)
    }
    return win
  }

  syncAgyWindowModel(
    sessionId: string,
    config: readonly ConfigOption[],
    onChange: boolean,
  ): Promise<void> | null {
    if (!this.core.agy) return null
    const modelOption = config.find((o) => o.category === 'model')
    const nextModel =
      typeof modelOption?.value === 'string' && modelOption.value !== '' ? modelOption.value : null
    const win = this.windowStateOf(sessionId)
    if (!onChange) {
      if (nextModel !== null && win.model === null) win.model = nextModel
      return win.maxGenPromise
    }
    if (nextModel !== null && win.model !== null && nextModel !== win.model) {
      win.model = nextModel
      win.effectiveSize = null
      win.acpSize = null
      const switchToken = ++win.modelSwitchSeq
      const promise = (async () => {
        const appDataDir =
          this.parts.stores.agyAppDataDirOf(sessionId) ??
          (this.deps.hooks.agyAppDataDir
            ? await this.deps.hooks.agyAppDataDir(sessionId)
            : await resolveAgyAppDataDir(sessionId, this.deps.hooks.home)) ??
          DEFAULT_AGY_APP_DATA_DIR
        const maxIdx = await readAgyMaxGenIdx(sessionId, this.deps.hooks.home, appDataDir)
        if (win.modelSwitchSeq !== switchToken) return
        const latestKnown =
          win.knownMaxGenIdx !== null && maxIdx !== null
            ? Math.max(win.knownMaxGenIdx, maxIdx)
            : (maxIdx ?? win.knownMaxGenIdx)
        if (latestKnown !== null) {
          win.knownMaxGenIdx = latestKnown
          win.minGenIdx = latestKnown + 1
        } else {
          win.minGenIdx = 0
        }
      })().finally(() => {
        if (win.maxGenPromise === promise) win.maxGenPromise = null
      })
      win.maxGenPromise = promise
    } else if (nextModel !== null && win.model === null) {
      win.model = nextModel
    }
    return win.maxGenPromise
  }

  /** agy's context breakdown, read from its local trajectory store. */
  async readAgyContext(sessionId: string): Promise<ContextBreakdown | null> {
    const hooks = this.deps.hooks
    const win = this.agyWindows.get(sessionId)
    while (win?.maxGenPromise) await win.maxGenPromise
    const modelAtStart = win?.model ?? null
    const switchAtStart = win?.modelSwitchSeq ?? 0
    const appDataDir =
      this.parts.stores.agyAppDataDirOf(sessionId) ??
      (this.deps.hooks.agyAppDataDir
        ? await this.deps.hooks.agyAppDataDir(sessionId)
        : await resolveAgyAppDataDir(sessionId, hooks.home)) ??
      DEFAULT_AGY_APP_DATA_DIR
    const snapshot = await readAgyContextSnapshot(sessionId, hooks.home, appDataDir, Date.now(), {
      minGenIdx: win?.minGenIdx ?? null,
    })
    if (win) {
      if (snapshot.maxGenIdx !== null) {
        win.knownMaxGenIdx =
          win.knownMaxGenIdx === null
            ? snapshot.maxGenIdx
            : Math.max(win.knownMaxGenIdx, snapshot.maxGenIdx)
      }
      if (win.model !== modelAtStart || win.modelSwitchSeq !== switchAtStart) return null
      if (snapshot.breakdown && snapshot.breakdown.size > 0) {
        win.effectiveSize = snapshot.breakdown.size
      }
    }
    return snapshot.breakdown
  }

  /** The size of the skills and MCP tool definitions an agy session can load. */
  readContextEstimates(sessionId: string, cwd: string): Promise<ContextEstimates> {
    const opened = this.parts.sessions.agyOpenedOf(sessionId)
    return this.estimator!.read(cwd, opened?.options.mcpServers ?? [])
  }

  /** CodeBuddy's latest context breakdown, from its usage updates. */
  async readCodebuddyContext(sessionId: string): Promise<ContextBreakdown | null> {
    return this.codebuddyContext.get(sessionId) ?? null
  }

  noteCodebuddyContext(sessionId: string, breakdown: ContextBreakdown): void {
    this.codebuddyContext.set(sessionId, breakdown)
  }

  /** Forgets a session Kettu let go of. */
  forget(sessionId: string): void {
    this.agyWindows.delete(sessionId)
    this.codebuddyContext.delete(sessionId)
  }

  close(): void {
    this.agyWindows.clear()
  }
}
