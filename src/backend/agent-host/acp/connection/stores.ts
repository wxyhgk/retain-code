// The `app_data_dir` stores agy keeps sessions in: which one owns a session, and the session list
// across them.

import type { PendingPrompt } from './turns'
import { methods } from '@agentclientprotocol/sdk/unstable'
import type { Platform } from '@shared/platform'
import { normalizeLocalPath } from '../../../../common/node/paths'
import type { ListedSession } from '../../connection'
import {
  AGY_APP_DATA_DIR_FLAG,
  DEFAULT_AGY_APP_DATA_DIR,
  isSafeAgyAppDataDir,
  listAgySessionsAcrossStores,
  resolveAgyAppDataDir,
  SESSION_ARGS_META,
} from '../agy-store'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

export class AgyStores {
  /** The session router accepts per-session `--app-data-dir` routing, once `initialize` answered. */
  agyAppDataDirRouting = false
  /** Resolved `app_data_dir` for loaded/resumed agy sessions (e.g. `'antigravity'` for IDE). */
  readonly agyAppDataDirs = new Map<string, string>()
  /** Non-default `app_data_dir` observed during multi-store `session/list`, bounded LRU fallback. */
  private readonly agyListedAppDataDirs = new Map<string, string>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'config' | 'subagents'>,
  ) {}

  /** Resolved `app_data_dir` for a session (or its root parent for agy sub-agents), if non-default. */
  agyAppDataDirOf(sessionId: string): string | undefined {
    return this.agyAppDataDirs.get(this.parts.subagents.agyRootOf(sessionId))
  }

  /**
   * Resolves which `app_data_dir` owns an existing agy session and returns router `_meta` for
   * non-default stores (such as `'antigravity'` for imported IDE sessions). Never called for
   * `session/new`, which must stay in the default `'antigravity-cli'` store.
   */
  async agySessionArgsMeta(
    sessionId: string,
    useCached = false,
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.core.agy) return undefined
    let dir: string | null | undefined = useCached ? this.agyAppDataDirs.get(sessionId) : undefined
    if (dir === undefined) {
      try {
        dir = this.deps.hooks.agyAppDataDir
          ? await this.deps.hooks.agyAppDataDir(sessionId)
          : await resolveAgyAppDataDir(sessionId, this.deps.hooks.home)
      } catch (error) {
        this.deps.hooks.log(
          'warn',
          `Could not resolve agy app_data_dir for ${sessionId}: ${(error as Error).message}`,
        )
        dir = null
      }
      if (dir === null) {
        dir = this.agyListedAppDataDirs.get(sessionId) ?? null
      }
      if (dir !== null && isSafeAgyAppDataDir(dir)) this.agyAppDataDirs.set(sessionId, dir)
      else this.agyAppDataDirs.delete(sessionId)
    }
    if (
      !this.agyAppDataDirRouting ||
      !dir ||
      dir === DEFAULT_AGY_APP_DATA_DIR ||
      !isSafeAgyAppDataDir(dir)
    ) {
      return undefined
    }
    return { [SESSION_ARGS_META]: { [AGY_APP_DATA_DIR_FLAG]: dir } }
  }

  private rememberAgyListedAppDataDirs(appDataDirs: ReadonlyMap<string, string>): void {
    const LIMIT = 1024
    for (const [sessionId, dir] of appDataDirs) {
      if (dir === DEFAULT_AGY_APP_DATA_DIR || !isSafeAgyAppDataDir(dir)) continue
      this.agyListedAppDataDirs.delete(sessionId)
      this.agyListedAppDataDirs.set(sessionId, dir)
      while (this.agyListedAppDataDirs.size > LIMIT) {
        const oldest = this.agyListedAppDataDirs.keys().next().value
        if (oldest === undefined) break
        this.agyListedAppDataDirs.delete(oldest)
      }
    }
  }

  private async listSessionsFromStore(
    appDataDir: string,
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    const meta =
      appDataDir !== DEFAULT_AGY_APP_DATA_DIR
        ? { [SESSION_ARGS_META]: { [AGY_APP_DATA_DIR_FLAG]: appDataDir } }
        : undefined
    // Omit `params.cwd` when `cwd === null` to request sessions across all folders.
    const response = await this.core.call(() =>
      this.core.connection.agent.request(methods.agent.session.list, {
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
        ...(meta ? { _meta: meta } : {}),
      }),
    )
    const platform = this.deps.hooks.platform ?? (process.platform as Platform)
    return {
      sessions: response.sessions.map((info) => ({
        sessionId: info.sessionId,
        title: info.title ?? null,
        updatedAt: info.updatedAt ?? null,
        cwd: info.cwd ? normalizeLocalPath(info.cwd, platform) : info.cwd,
      })),
      nextCursor: response.nextCursor ?? null,
    }
  }

  async listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    if (!this.core.agy || !this.agyAppDataDirRouting) {
      return this.listSessionsFromStore(DEFAULT_AGY_APP_DATA_DIR, cwd, cursor)
    }
    const merged = await listAgySessionsAcrossStores({
      cursor,
      home: this.deps.hooks.home,
      resolveOwner: (sessionId) =>
        this.deps.hooks.agyAppDataDir
          ? this.deps.hooks.agyAppDataDir(sessionId)
          : resolveAgyAppDataDir(sessionId, this.deps.hooks.home),
      fetchStore: (store, storeCursor) => this.listSessionsFromStore(store, cwd, storeCursor),
      onStoreError: (store, error) => {
        this.deps.hooks.log(
          'warn',
          `Failed to list Antigravity sessions from ${store}: ${(error as Error)?.message ?? String(error)}`,
        )
      },
    })
    this.rememberAgyListedAppDataDirs(merged.appDataDirs)
    return { sessions: merged.sessions, nextCursor: merged.nextCursor }
  }

  beginPendingPrompt(sessionId: string): {
    pending: PendingPrompt
    settled: Promise<'cancelled'>
    finish: () => void
  } {
    let resolveCancelled!: () => void
    let rejectClosed!: (error: unknown) => void
    const settled = new Promise<'cancelled'>((resolve, reject) => {
      resolveCancelled = () => resolve('cancelled')
      rejectClosed = reject
    })
    // Avoid unhandled rejections if connection close settles after preparation finishes.
    settled.catch(() => {})
    const finish = (): void => {
      const group = this.parts.config.pendingPrompts.get(sessionId)
      if (!group) return
      group.delete(pending)
      if (group.size === 0 && this.parts.config.pendingPrompts.get(sessionId) === group) {
        this.parts.config.pendingPrompts.delete(sessionId)
      }
    }
    const pending: PendingPrompt = {
      cancelled: false,
      settled: false,
      waitingConfig: false,
      cancelledWhileWaitingConfig: false,
      cancelTrace: null,
      cancel: (trace = null) => {
        if (pending.settled) return
        pending.settled = true
        pending.cancelled = true
        pending.cancelledWhileWaitingConfig = pending.waitingConfig
        if (trace) pending.cancelTrace = trace
        finish()
        resolveCancelled()
      },
      reject: (error) => {
        if (pending.settled) return
        pending.settled = true
        finish()
        rejectClosed(error)
      },
    }
    let group = this.parts.config.pendingPrompts.get(sessionId)
    if (!group) {
      group = new Set()
      this.parts.config.pendingPrompts.set(sessionId, group)
    }
    group.add(pending)
    return { pending, settled, finish }
  }

  /** The app data folders of the agy sessions Kettu knows one of. */
  knownAgyAppDataDirs(): string[] {
    return [...this.agyAppDataDirs.values()]
  }

  /** The app data folder known for session `sessionId` itself. */
  storedAgyAppDataDir(sessionId: string): string | undefined {
    return this.agyAppDataDirs.get(sessionId)
  }

  rememberAgyAppDataDir(sessionId: string, dir: string): void {
    this.agyAppDataDirs.set(sessionId, dir)
  }

  /** Keeps the folder of a session its listing will no longer show. */
  rememberListedAgyAppDataDir(sessionId: string, dir: string): void {
    this.agyListedAppDataDirs.set(sessionId, dir)
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.agyAppDataDirs.delete(sessionId)
  }
}
