// Sessions that an agent's own tools made, listed and imported. Only one the agent lists can be
// imported; the title, time and folder it was last listed with are remembered for that.

import type { ImportableSession, SessionSummary } from '@shared/agent-host'
import { harnessOf, type AgentId, type PromptCache } from '@shared/thread'
import { randomUUID } from 'node:crypto'
import { normalizeLocalPath, samePath } from '../../node/paths'
import { agentError } from '../agents'
import { AgentRequestError, type ListedSession } from '../connection'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import type { LastRequest } from '../outside-sessions'
import { sanitizedTitle } from '../session-titles'
import type { OutsideValues, SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import { MINUTE } from './records'
import { isIgnoredCodexTitle } from './titles'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

// Titles from `session/list`, kept for an import that follows; bounded like every cache here.
const LISTED_SESSIONS = 1_000

/** A session used outside Kettu longer ago than this has no cache left worth carrying over. */
const OUTSIDE_WINDOW_MS = 60 * MINUTE

/** The values a session's last request outside Kettu ran with, to take on its first attach. */
function outsideValuesOf(last: LastRequest): OutsideValues | null {
  const values: OutsideValues = {
    ...(last.model ? { model: last.model } : {}),
    ...(last.effort ? { effort: last.effort } : {}),
    ...(last.fast !== null ? { fast: last.fast } : {}),
    ...(last.mode ? { mode: last.mode } : {}),
  }
  return Object.keys(values).length > 0 ? values : null
}

/**
 * 判断跨目录 `session/list`（省略 `cwd`）失败是否适合降级回当前项目目录：
 * 排除未登录（`auth_required`）与连接关闭（`closed` / `agent_unavailable`），其余参数或请求拒绝均允许回退验证。
 */
function isListAllFallbackError(error: unknown): boolean {
  if (error instanceof AgentRequestError) {
    return error.kind !== 'auth_required' && error.kind !== 'closed'
  }
  if (error instanceof HostError) {
    return error.code !== 'auth_required' && error.code !== 'agent_unavailable'
  }
  return true
}

export class SessionImport {
  private readonly listed = new Map<
    string,
    { title: string | null; updatedAt: string | null; cwd: string | null }
  >()

  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      'agents' | 'diagnostics' | 'outside' | 'platform' | 'projects'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      'checkpoints' | 'connection' | 'projects' | 'release' | 'removal' | 'summaries'
    >,
  ) {}

  async listImportable(
    agentId: AgentId,
    projectPath: string,
    cursor: string | null,
    allFolders = false,
  ): Promise<{ sessions: ImportableSession[]; nextCursor: string | null }> {
    const canonical = await this.deps.projects.resolveDirectory(projectPath)
    const runtime = await this.deps.agents.ensureReady(agentId)
    if (!runtime.init.capabilities.listSessions) {
      throw new HostError(
        'agent_unavailable',
        t('session.cannotList', { agent: this.deps.agents.name(agentId) }),
      )
    }
    let listAll = allFolders && runtime.init.capabilities.listAllSessions === true
    const matched: ListedSession[] = []
    const seenCursors = new Set<string | null>()
    let nextCursor: string | null = cursor
    // 某些 ACP Agent（如 agy acp）会忽略 session/list 的 params.cwd 而返回所有目录会话，
    // 在「当前项目」模式下按规范化 cwd 严格过滤，若整页为空则继续向后翻页避免出现空分页。
    const MAX_FILTER_PAGES = 20
    for (let step = 0; step < MAX_FILTER_PAGES; step++) {
      if (seenCursors.has(nextCursor)) {
        nextCursor = null
        break
      }
      seenCursors.add(nextCursor)
      let page: { sessions: ListedSession[]; nextCursor: string | null }
      try {
        page = await runtime.connection.listSessions(listAll ? null : canonical, nextCursor)
      } catch (error) {
        // 若上游 CLI 拒绝首页省略 `cwd` 的 `session/list` 请求，则先回退按当前项目目录查询：
        // 带 `cwd` 成功说明仅不支持跨目录列表，自动降级为当前项目并关闭 `listAllSessions`；
        // 若带 `cwd` 同样失败，则透传原始错误避免掩盖真实故障。
        if (listAll && step === 0 && nextCursor === null && isListAllFallbackError(error)) {
          try {
            page = await runtime.connection.listSessions(canonical, null)
          } catch {
            throw agentError(error)
          }
          listAll = false
          runtime.init.capabilities.listAllSessions = false
          this.deps.agents.markListAllSessionsUnsupported?.(agentId)
          this.deps.diagnostics?.log(
            'warn',
            `${this.deps.agents.name(agentId)}: session/list without cwd failed (${(error as Error)?.message ?? String(error)}); falling back to current project folder`,
          )
        } else {
          throw agentError(error)
        }
      }
      const sessions = page.sessions.map((item) => {
        const cwd = item.cwd ? normalizeLocalPath(item.cwd, this.deps.platform) : item.cwd
        return cwd === item.cwd ? item : { ...item, cwd }
      })
      for (const item of sessions) this.remember(agentId, item)
      nextCursor = page.nextCursor
      if (listAll) {
        matched.push(...sessions)
        break
      }
      for (const item of sessions) {
        if (!item.cwd || samePath(item.cwd, canonical, this.deps.platform)) {
          matched.push(item)
        }
      }
      if (matched.length > 0 || nextCursor === null) break
    }
    const recent = listAll
      ? new Map<string, { cache: PromptCache | null; held: boolean; last: LastRequest | null }>()
      : await this.outsideStates(
          agentId,
          canonical,
          matched.filter((item) => this.isRecent(item.updatedAt)).map((item) => item.sessionId),
        )
    return {
      sessions: matched.map((item) => {
        const state = recent.get(item.sessionId)
        const existing = this.core.findByAcp(agentId, item.sessionId)
        const earlier = existing === undefined && this.core.takenEarlier(agentId, item.sessionId)
        return {
          acpSessionId: item.sessionId,
          title: isIgnoredCodexTitle(agentId, item.title) ? null : sanitizedTitle(item.title),
          updatedAt: item.updatedAt,
          imported: existing !== undefined || earlier,
          ...(item.cwd ? { cwd: item.cwd } : {}),
          ...(existing ? { importedProjectPath: existing.projectPath } : {}),
          ...(state ? { cache: state.cache, held: state.held } : {}),
        }
      }),
      nextCursor,
    }
  }

  /** Whether a listed session changed recently enough to have a prompt cache left. */
  private isRecent(updatedAt: string | null): boolean {
    const at = updatedAt ? Date.parse(updatedAt) : NaN
    return Number.isFinite(at) && this.core.now() - at < OUTSIDE_WINDOW_MS
  }

  /**
   * For Claude Code sessions of `cwd`, the cache their last request left and whether a process
   * outside Kettu still has them open; nothing for another agent's.
   */
  private async outsideStates(
    agentId: AgentId,
    cwd: string,
    ids: readonly string[],
  ): Promise<Map<string, { cache: PromptCache | null; held: boolean; last: LastRequest | null }>> {
    const reader = this.deps.outside
    const states = new Map<
      string,
      { cache: PromptCache | null; held: boolean; last: LastRequest | null }
    >()
    if (!reader || harnessOf(agentId) !== 'claude-code') return states
    const configDir = this.deps.agents.runningConfig(agentId)?.chosen ?? null
    await Promise.all(
      ids.map(async (id) => {
        const [last, holder] = await Promise.all([
          reader.lastRequest(agentId, cwd, id, configDir).catch(() => null),
          reader.holder(agentId, id, configDir).catch(() => null),
        ])
        states.set(id, {
          cache: last ? { lastRequestAt: last.at, ttl: last.ttl } : null,
          held: holder !== null,
          last,
        })
      }),
    )
    return states
  }

  /** Keeps a listed session's title, time and original folder for its import. */
  private remember(agentId: AgentId, item: ListedSession): void {
    const key = `${agentId}\n${item.sessionId}`
    this.listed.delete(key)
    const cwd = item.cwd ? normalizeLocalPath(item.cwd, this.deps.platform) : null
    this.listed.set(key, {
      title: isIgnoredCodexTitle(agentId, item.title) ? null : item.title,
      updatedAt: item.updatedAt,
      cwd,
    })
    if (this.listed.size > LISTED_SESSIONS) {
      this.listed.delete(this.listed.keys().next().value!)
    }
  }

  async importSession(params: {
    agentId: AgentId
    projectPath: string
    acpSessionId: string
    fork?: boolean
  }): Promise<SessionSummary> {
    if (!this.deps.agents.has(params.agentId))
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    this.deps.agents.assertEnabled(params.agentId)
    const projectPath = await this.deps.projects.resolveDirectory(params.projectPath)
    const existing = this.core.findByAcp(params.agentId, params.acpSessionId)
    if (existing && !params.fork) {
      let changed = false
      const live = this.core.live.get(existing.id)
      const targetChanged = !samePath(existing.projectPath, projectPath, this.deps.platform)
      if (targetChanged) {
        if (existing.origin === 'user' && existing.parentId === null && !existing.worktree) {
          const status = live?.thread.session.status
          if (status === 'running' || status === 'awaiting_permission') {
            throw new HostError(
              'busy',
              t('session.busy', { status: t(`session.status.${status}`) }),
            )
          }
          // Release any live connection tied to the old folder so the next open/turn uses the new cwd.
          if (live) {
            this.parts.release.release(live, 'reimported')
            await this.parts.release.releasing.get(existing.id)
          }
          existing.projectPath = projectPath
          const stillLive = this.core.live.get(existing.id)
          if (stillLive) {
            stillLive.record.projectPath = projectPath
            this.core.update(stillLive, { projectPath })
            this.parts.checkpoints.checkpoint(stillLive)
          }
          changed = true
        }
      }
      if (existing.archivedAt !== undefined && existing.parentId === null) {
        await this.parts.removal.syncUpstreamArchive([existing], false)
        delete existing.archivedAt
        this.core.syncRecordWaitingDecision(existing)
        this.core.syncSessionBusy(existing.id)
        this.parts.removal.takeBackSubSessions(existing)
        changed = true
      }
      const listed = this.listed.get(`${params.agentId}\n${params.acpSessionId}`)
      const listedImportTitle =
        listed?.title && !isIgnoredCodexTitle(params.agentId, listed.title) ? listed.title : null
      if (existing.title === null && listedImportTitle) {
        existing.title = listedImportTitle
        existing.titleSource = 'agent'
        const stillLive = this.core.live.get(existing.id)
        if (stillLive) {
          stillLive.record.title = listedImportTitle
          stillLive.record.titleSource = 'agent'
          this.core.update(stillLive, { title: listedImportTitle })
        }
        changed = true
      }
      if (changed) {
        await this.deps.projects.add(existing.projectPath)
        this.core.saveIndex(existing.id)
        this.core.writeIndexNow()
        this.core.touch(existing.id)
      }
      return this.parts.summaries.summary(existing.id)
    }
    if (this.core.takenEarlier(params.agentId, params.acpSessionId) && !params.fork) {
      throw new HostError('busy', t('session.alreadyInSession'))
    }
    // A fork reads the session itself and fails when it is gone.
    const found = params.fork
      ? null
      : await this.assertListed(params.agentId, projectPath, params.acpSessionId)
    const claude = harnessOf(params.agentId) === 'claude-code'
    const configDir = this.deps.agents.runningConfig(params.agentId)?.chosen ?? null
    let acpSessionId = params.acpSessionId
    if (params.fork) {
      const runtime = await this.deps.agents.ensureReady(params.agentId)
      if (!runtime.connection.copySession) {
        throw new HostError(
          'agent_unavailable',
          t('session.cannotFork', { agent: this.deps.agents.name(params.agentId) }),
        )
      }
      try {
        acpSessionId = await runtime.connection.copySession(params.acpSessionId, projectPath)
      } catch (error) {
        throw agentError(error)
      }
    } else if (claude) {
      await this.parts.removal.refuseHeld(params.agentId, acpSessionId, configDir)
    }
    // Read from the original: a copy has its history but not its settings rows.
    const last = claude
      ? await this.deps.outside
          ?.lastRequest(params.agentId, projectPath, params.acpSessionId, configDir)
          .catch(() => null)
      : null
    await this.deps.projects.add(projectPath)
    const projectOwner = this.parts.projects.projectOwnerOf(projectPath)
    const listed = found ?? this.listed.get(`${params.agentId}\n${params.acpSessionId}`)
    const importedTitle =
      listed?.title && !isIgnoredCodexTitle(params.agentId, listed.title) ? listed.title : null
    const now = this.core.now()
    const updatedAt = listed?.updatedAt ? Date.parse(listed.updatedAt) : NaN
    const outside = last ? outsideValuesOf(last) : null
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId,
      projectPath,
      ...(projectOwner ? { projectOwner } : {}),
      title: importedTitle,
      ...(importedTitle ? { titleSource: 'agent' as const } : {}),
      createdAt: now,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : now,
      lastViewedAt: now,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
      ...(last ? { cache: { lastRequestAt: last.at, ttl: last.ttl } } : {}),
      ...(outside ? { outside } : {}),
      // Claude Code keeps the instructions it recorded outside Kettu, which have nothing of Kettu's.
      ...(claude ? { instructionsAhead: true as const } : {}),
      imported: true,
    }
    this.parts.connection.stampConfig(record)
    this.core.records.set(record.id, record)
    this.core.indexRecordLinks(record)
    this.core.saveIndex(record.id)
    this.core.writeIndexNow()
    this.core.touch(record.id)
    return this.parts.summaries.summary(record.id)
  }

  /**
   * Fails unless the agent lists the session. Agents that can list across folders accept sessions
   * from moved or worktree paths as well as the target project folder.
   */
  private async assertListed(
    agentId: AgentId,
    projectPath: string,
    acpSessionId: string,
  ): Promise<ListedSession> {
    const runtime = await this.deps.agents.ensureReady(agentId)
    if (!runtime.init.capabilities.listSessions) {
      throw new HostError(
        'agent_unavailable',
        t('session.cannotList', { agent: this.deps.agents.name(agentId) }),
      )
    }
    const search = async (cwd: string | null): Promise<ListedSession | null> => {
      const asked = new Set<string | null>()
      let cursor: string | null = null
      // A cursor the agent gives twice would never end.
      while (!asked.has(cursor)) {
        asked.add(cursor)
        const page = await runtime.connection.listSessions(cwd, cursor)
        const found = page.sessions.find((item) => item.sessionId === acpSessionId)
        if (found) return found
        if (page.nextCursor === null) break
        cursor = page.nextCursor
      }
      return null
    }
    try {
      const canListAll = runtime.init.capabilities.listAllSessions === true
      const cachedCwd = this.listed.get(`${agentId}\n${acpSessionId}`)?.cwd ?? null
      if (canListAll && cachedCwd && !samePath(cachedCwd, projectPath, this.deps.platform)) {
        try {
          const fromOriginal = await search(cachedCwd)
          if (fromOriginal) {
            this.remember(agentId, fromOriginal)
            return fromOriginal
          }
        } catch (error) {
          // 历史目录可能已移动或删除，若上游仅因原路径不可用报错，继续回退到当前目录与全量检索。
          if (!isListAllFallbackError(error)) throw error
        }
      }
      const fromProject = await search(projectPath)
      if (fromProject) {
        this.remember(agentId, fromProject)
        return fromProject
      }
      if (canListAll) {
        try {
          const fromAny = await search(null)
          if (fromAny) {
            this.remember(agentId, fromAny)
            return fromAny
          }
        } catch (error) {
          // 当前项目目录的 session/list 已成功，省略 cwd 报错说明上游不支持跨目录检索，
          // 降级标记并按未找到处理，避免将参数错误伪装为导入失败。
          if (!isListAllFallbackError(error)) throw error
          runtime.init.capabilities.listAllSessions = false
          this.deps.agents.markListAllSessionsUnsupported?.(agentId)
        }
      }
    } catch (error) {
      throw agentError(error)
    }
    throw notFound(t('session.notInAgent', { agent: this.deps.agents.name(agentId) }))
  }
}
