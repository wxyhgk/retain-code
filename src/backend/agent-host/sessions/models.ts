// The models an agent offers, read again at most once a minute, in a hidden session where that is
// safe, and shared with the other sessions the same list holds for.

import { harnessOf, type AgentId, type ConfigOption } from '@shared/thread'
import { pathKey } from '../../../common/node/paths'
import { hasModelOption, withFreshModels } from '../agent-config/agent-options'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { MODELS_FRESH_MS } from './constants'
import { workDir } from './worktree-records'

export class SessionModels {
  /** Most recent refreshed model catalog per scope (agent-wide for Codex, per-folder otherwise). */
  private readonly modelsRefreshed = new Map<string, { readAt: number; config: ConfigOption[] }>()
  /** In-flight `readConfig` lookups by catalog scope so sibling sessions coalesce onto one RPC. */
  private readonly modelsReading = new Map<string, Promise<ConfigOption[] | null>>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'agents' | 'options' | 'platform'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'activity'
      | 'checkpoints'
      | 'prompts'
      | 'providerEfforts'
      | 'release'
      | 'switching'
      | 'viewers'
    >,
  ) {}

  /** Catalog refresh scope key: agent-wide for Codex and Antigravity, per-(agent, folder) otherwise. */
  private modelCatalogScopeKey(agentId: AgentId, folder: string): string {
    const harness = harnessOf(agentId)
    return harness === 'codex' || harness === 'antigravity'
      ? agentId
      : `${agentId}\0${pathKey(folder, this.deps.platform)}`
  }

  /** Drops cached refresh timestamps for `agentId` when its account or external config changes. */
  clearModelsRefreshed(agentId: AgentId): void {
    const prefix = `${agentId}\0`
    for (const key of [...this.modelsRefreshed.keys()]) {
      if (key === agentId || key.startsWith(prefix)) this.modelsRefreshed.delete(key)
    }
  }

  /** The agent's models were just read by hand, so the sessions a window shows list them too. */
  async refreshAgentModels(agentId: AgentId): Promise<void> {
    this.clearModelsRefreshed(agentId)
    this.deps.agents.refusedLightModels?.clear(agentId)
    const shown = [...this.core.live.values()].filter(
      (live) =>
        live.record.agentId === agentId &&
        !live.prepared &&
        this.parts.viewers.watchers.get(live.id)?.size,
    )
    for (const live of shown) live.modelsReadAt = null
    await Promise.all(shown.map((live) => this.refreshModels(live.id)))
  }

  /** Agent-wide or scope-matched fresh catalog options applicable to a detached session, if any. */
  private cachedCatalogFor(record: SessionRecord): readonly ConfigOption[] | null {
    if (record.origin === 'subagent' || record.provider) return null
    const folder = workDir(record)
    const refreshed = this.modelsRefreshed.get(this.modelCatalogScopeKey(record.agentId, folder))
    if (refreshed && refreshed.config.length > 0) return refreshed.config
    const entry = this.deps.options?.get(record.agentId)
    if (!entry || entry.provisional || entry.config.length === 0) return null
    const harness = harnessOf(record.agentId)
    if (harness === 'codex' || harness === 'antigravity') return entry.config
    const folders = entry.defaults ? Object.keys(entry.defaults) : []
    if (
      folders.length === 0 ||
      folders[folders.length - 1] === pathKey(folder, this.deps.platform)
    ) {
      return entry.config
    }
    return null
  }

  /** Merges fresh agent-wide catalog choices into a detached session's saved config without changing its picks. */
  mergeDetachedCatalogModels(record: SessionRecord, config: ConfigOption[]): ConfigOption[] {
    if (config.length === 0) return config
    if (record.provider) return this.parts.providerEfforts.kept(record, config)
    const fresh = this.cachedCatalogFor(record)
    if (!fresh) return config
    return withFreshModels(config, fresh)?.config ?? config
  }

  /** Updates an already-live detached session when the cached agent-wide model catalog moved ahead. */
  syncDetachedCatalogModels(live: Live): void {
    if (live.connection || live.prepared || live.closing) return
    if (live.thread.session.status !== 'closed') return
    if (live.record.origin === 'subagent' || live.record.provider) return
    const fresh = this.cachedCatalogFor(live.record)
    if (!fresh) return
    const read = withFreshModels(live.thread.session.config, fresh)
    if (!read) return
    this.core.update(live, { config: this.parts.switching.withPendingModel(live, read.config) })
  }

  private applyFreshModels(target: Live, fresh: readonly ConfigOption[], readAt: number): void {
    target.modelsReadAt = readAt
    const read = withFreshModels(target.thread.session.config, fresh)
    if (!read) return
    if (target.connection) {
      for (const model of read.added) target.refreshedModels.add(model)
    }
    this.core.update(target, { config: this.parts.switching.withPendingModel(target, read.config) })
    if (!target.connection && target.saved) this.core.persist(target)
  }

  /** Propagates a refreshed catalog to other detached live and watched sessions in the same scope. */
  propagateFreshModels(
    agentId: AgentId,
    folder: string,
    fresh: readonly ConfigOption[],
    readAt: number | null,
    excludeSessionId?: string,
  ): void {
    if (fresh.length === 0) return
    const scopeKey = this.modelCatalogScopeKey(agentId, folder)
    for (const other of this.core.live.values()) {
      if (other.id === excludeSessionId || other.closing || other.prepared) continue
      if (other.connection || other.thread.session.status !== 'closed') continue
      if (other.record.origin === 'subagent' || other.record.provider) continue
      if (this.modelCatalogScopeKey(other.record.agentId, workDir(other.record)) !== scopeKey) {
        continue
      }
      if (readAt !== null) other.modelsReadAt = readAt
      const read = withFreshModels(other.thread.session.config, fresh)
      if (!read) continue
      this.core.update(other, { config: this.parts.switching.withPendingModel(other, read.config) })
      if (other.saved) this.core.persist(other)
    }
    for (const watchedId of this.parts.viewers.watchedSessions()) {
      if (watchedId === excludeSessionId || this.core.live.has(watchedId)) continue
      const record = this.core.records.get(watchedId)
      if (!record || record.origin === 'subagent' || record.provider) continue
      if (this.modelCatalogScopeKey(record.agentId, workDir(record)) !== scopeKey) continue
      void this.parts.checkpoints
        .readHead(record)
        .catch(() => null)
        .then((stored) => {
          if (
            this.core.stopped ||
            !stored ||
            this.core.live.has(watchedId) ||
            !this.core.records.has(watchedId) ||
            !this.parts.viewers.isWatched(watchedId)
          ) {
            return
          }
          const restored = this.deps.agents.restoreConfig(
            record.agentId,
            stored.session.config,
            record,
          )
          const read = withFreshModels(restored, fresh)
          if (!read) return
          this.parts.viewers.patchDetached(watchedId, [
            { op: 'session.update', changes: { config: read.config } },
          ])
        })
    }
  }

  /** Reuses already-live or cached model catalog options when spawning a hidden probe is unsafe. */
  private reusableLiveCatalogFor(live: Live, scopeKey: string): readonly ConfigOption[] | null {
    if (live.record.provider) return null
    const refreshed = this.modelsRefreshed.get(scopeKey)
    if (refreshed && hasModelOption(refreshed.config)) return refreshed.config
    let fallback: readonly ConfigOption[] | null = null
    for (const other of this.core.live.values()) {
      if (
        other.id === live.id ||
        other.closing ||
        other.prepared ||
        other.record.origin === 'subagent' ||
        other.record.provider ||
        other.record.agentId !== live.record.agentId
      ) {
        continue
      }
      const config = other.thread.session.config
      if (!hasModelOption(config)) continue
      if (
        other.connection &&
        this.modelCatalogScopeKey(other.record.agentId, workDir(other.record)) === scopeKey
      ) {
        return config
      }
      if (!fallback || other.connection) fallback = config
    }
    if (fallback) return fallback
    const cached = this.cachedCatalogFor(live.record)
    return cached && hasModelOption(cached) ? cached : null
  }

  /**
   * Lists the models the agent offers now in a session that listed them when it attached, or
   * kept them when its agent was let go, read from a hidden session in its folder.
   */
  async refreshModels(sessionId: string): Promise<void> {
    this.parts.prompts.assertRegistered(sessionId)
    if (this.core.recordOf(sessionId).origin === 'subagent') return
    const live = await this.parts.release.revive(sessionId)
    if (live.prepared || live.closing) return
    if (!live.connection && live.thread.session.status !== 'closed') return
    if (live.modelsRead) return live.modelsRead
    const folder = workDir(live.record)
    const scopeKey = this.modelCatalogScopeKey(live.record.agentId, folder)
    if (
      harnessOf(live.record.agentId) === 'antigravity' &&
      this.parts.activity.activeTurnCount(live.record.agentId) > 0
    ) {
      // Avoid spawning a temporary `agy acp` process in the shared `appDataDir` while active
      // Antigravity turns or subagents are running; reuse live or cached options instead.
      const reusable = this.reusableLiveCatalogFor(live, scopeKey)
      if (reusable) this.applyFreshModels(live, reusable, this.core.now())
      return
    }
    const shared = live.record.provider ? undefined : this.modelsRefreshed.get(scopeKey)
    const sharedFresh = shared !== undefined && this.core.now() - shared.readAt < MODELS_FRESH_MS
    const ownFresh =
      live.modelsReadAt !== null && this.core.now() - live.modelsReadAt < MODELS_FRESH_MS
    if (sharedFresh || ownFresh) {
      const stale =
        (await this.deps.agents.hasStaleConfigOptions?.(live.record.agentId, folder)) === true
      if (live.closing || this.core.live.get(live.id) !== live) return
      if (live.modelsRead) return live.modelsRead
      if (!stale) {
        if (sharedFresh && shared) this.applyFreshModels(live, shared.config, shared.readAt)
        return
      }
    }
    live.modelsRead = this.readModels(live, scopeKey).finally(() => {
      live.modelsRead = null
    })
    return live.modelsRead
  }

  private async readModels(live: Live, scopeKey: string): Promise<void> {
    const agentId = live.record.agentId
    const folder = workDir(live.record)
    let inflight = live.record.provider ? undefined : this.modelsReading.get(scopeKey)
    if (!inflight) {
      const read = this.deps.agents.readConfig(agentId, folder)
      if (!live.record.provider) {
        inflight = read.finally(() => {
          if (this.modelsReading.get(scopeKey) === inflight) this.modelsReading.delete(scopeKey)
        })
        this.modelsReading.set(scopeKey, inflight)
      } else {
        inflight = read
      }
    }
    const fresh = await inflight
    if (!fresh) {
      if (harnessOf(agentId) === 'antigravity') {
        const reusable = this.reusableLiveCatalogFor(live, scopeKey)
        if (reusable && !live.closing && this.core.live.get(live.id) === live) {
          this.applyFreshModels(live, reusable, this.core.now())
          return
        }
      }
      live.modelsReadAt = this.core.now()
      return
    }
    let target: Live | null = live
    if (live.closing || this.core.live.get(live.id) !== live) {
      // External config changes can gracefully release and restart the backend process; revive if still present.
      if (
        !this.core.records.has(live.id) ||
        this.core.records.get(live.id)?.archivedAt !== undefined
      ) {
        const readAt = this.core.now()
        if (!live.record.provider) {
          this.modelsRefreshed.set(scopeKey, { readAt, config: fresh })
          this.propagateFreshModels(agentId, folder, fresh, readAt)
        }
        return
      }
      target = await this.parts.release.revive(live.id).catch(() => null)
      if (!target || target.closing) {
        const readAt = this.core.now()
        if (!live.record.provider) {
          this.modelsRefreshed.set(scopeKey, { readAt, config: fresh })
          this.propagateFreshModels(agentId, folder, fresh, readAt)
        }
        return
      }
    }
    const readAt = this.core.now()
    if (!target.record.provider) {
      this.modelsRefreshed.set(scopeKey, { readAt, config: fresh })
    }
    this.applyFreshModels(target, fresh, readAt)
    if (!target.record.provider) {
      this.propagateFreshModels(agentId, folder, fresh, readAt, target.id)
    }
  }
}
