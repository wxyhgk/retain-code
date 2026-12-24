// Bots synchronized between devices as personas: exported, created or updated, and deleted.

import { isAgentId } from '@shared/agents'
import {
  type Bot,
  BOT_DESCRIPTION_CHARS,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  type BotAvatar,
  botSyncMode,
  isBotGrantLevel,
  isBotHandle,
  isBotSyncMode,
  isDefaultBotCollab,
  normalizeBotAvatar,
  normalizeBotCollab,
  normalizeBotLimits,
  normalizeBotNotify,
  normalizeBotRelocation,
  slugifyBotHandle,
} from '@shared/bots'
import {
  type HostSyncBotPersonaItem,
  type HostSyncBotPersonaSnapshot,
  withLocalAgentChoice,
} from '@shared/config-sync-bridge'
import { BOT_ID_RE, BotRoleConflictError, type BotRoleSnapshot, hashRoleMarkdown } from '../storage'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { cutText } from '@shared/whole-text'
import { moveProviderRefs } from '@shared/agent-providers'

export class BotPersonas {
  constructor(
    private readonly deps: Pick<BotManagerDeps, 'log' | 'sessions' | 'settings'>,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'lifecycle' | 'moves' | 'queries' | 'queue' | 'records' | 'removal' | 'views'
    >,
  ) {}

  /** Whether `botId` is an active (non-relocated) Bot owned by this host for config sync. */
  async hasSyncableBot(botId: string): Promise<boolean> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    return Boolean(bot && !bot.relocatedTo)
  }

  /** Exports active (non-relocated) Bots and ROLE.md content for E2EE config sync. */
  async exportPersonasForSync(): Promise<HostSyncBotPersonaSnapshot[]> {
    await this.parts.lifecycle.load()
    const sorted = [...this.core.bots.values()]
      .filter((bot) => !bot.relocatedTo)
      .sort((a, b) => a.createdAt - b.createdAt)
    return Promise.all(
      sorted.map(async (bot) => {
        const roleSnapshot = await this.parts.records.refreshRole(bot.id)
        const latest = this.core.bots.get(bot.id) ?? bot
        return {
          bot: structuredClone(latest),
          roleMarkdown: roleSnapshot.markdown,
        }
      }),
    )
  }

  /**
   * 应用来自云同步的 Bot 人设模板：
   * - 若本机已存在同 ID Bot：仅更新人设字段，完整保留本机已绑定渠道、Webhook、授权主机归属（hostId）与历史会话；
   * - 若本机不存在：在本地新建模板 Bot（无任何渠道绑定与跨机主机归属，写入 ROLE.md）并立即广播刷新。
   */
  async syncUpsertPersona(
    item: HostSyncBotPersonaItem,
  ): Promise<{ status: 'created' | 'updated' | 'skipped'; warning?: string }> {
    await this.parts.lifecycle.load()
    if (typeof item.id !== 'string' || !BOT_ID_RE.test(item.id)) {
      return {
        status: 'skipped',
        warning: `Skipped synced Bot persona with invalid id: ${String(item?.id)}`,
      }
    }
    const name = typeof item.name === 'string' ? cutText(item.name.trim(), BOT_NAME_CHARS) : ''
    if (!name || !isAgentId(item.agentId)) {
      return {
        status: 'skipped',
        warning: `Skipped synced Bot persona "${item.id}": missing name or invalid agentId`,
      }
    }

    const description = cutText(
      (typeof item.description === 'string' ? item.description : '').trim(),
      BOT_DESCRIPTION_CHARS,
    )
    const rawAvatar = item.avatar as BotAvatar | undefined
    // 严禁接受跨机传来的本地图片头像，仅接受预设或字母头像
    const normalizedAvatar =
      rawAvatar && rawAvatar.kind !== 'image' ? normalizeBotAvatar(rawAvatar) : null
    const safeAvatar: Exclude<BotAvatar, { kind: 'image' }> =
      normalizedAvatar && normalizedAvatar.kind !== 'image'
        ? normalizedAvatar
        : { kind: 'preset', preset: 'fox', palette: 'fox' }

    const roleMarkdown = (typeof item.roleMarkdown === 'string' ? item.roleMarkdown : '').slice(
      0,
      BOT_ROLE_CHARS,
    )
    const limits = normalizeBotLimits(item.limits)
    const resolvedHandle = this.resolveUniqueSyncHandle(item.handle, name, item.id)
    const now = this.core.now()
    const current = this.core.bots.get(item.id)
    const incomingRelocation =
      item.relocatedTo !== undefined && item.relocatedTo !== null
        ? normalizeBotRelocation(item.relocatedTo)
        : undefined

    if (incomingRelocation) {
      if (!current) return { status: 'skipped' }
      let savedRelocated: Bot | null = null
      await this.parts.records.writeBot(current.id, async () => {
        const latest = this.core.bots.get(current.id)
        if (!latest) return
        const next: Bot = {
          ...latest,
          paused: true,
          unread: false,
          relocatedTo: incomingRelocation,
          updatedAt: now,
        }
        await this.core.storage.saveBotConfig(next)
        this.core.bots.set(current.id, next)
        savedRelocated = next
      })
      if (!savedRelocated) return { status: 'skipped' }
      await this.core.channels.syncAll()
      await this.parts.views.emitBotChanged(this.core.bots.get(current.id) ?? savedRelocated)
      return { status: 'updated' }
    }

    if (current) {
      const syncOutcome: {
        before: Bot
        saved: Bot | null
        roleChanged: boolean
        warning?: string
      } = { before: current, saved: null, roleChanged: false }
      await this.parts.records.writeBot(current.id, async () => {
        const latest = this.core.bots.get(current.id)
        if (!latest) return
        syncOutcome.before = latest
        // Security boundary: preserve local channels, webhooks, grants (hostId), chats and sessions.
        const next: Bot = {
          ...latest,
          name,
          handle: resolvedHandle,
          description,
          // Preserve local custom image avatars when incoming payload carries only a fallback preset.
          avatar:
            rawAvatar && rawAvatar.kind !== 'image' && normalizedAvatar
              ? safeAvatar
              : latest.avatar,
          agentId: withLocalAgentChoice(
            item.agentId,
            latest.agentId,
            this.deps.settings().addedAgents,
          ),
          model: typeof item.model === 'string' && item.model.length > 0 ? item.model : null,
          effort: typeof item.effort === 'string' && item.effort.length > 0 ? item.effort : null,
          limits,
          updatedAt: now,
        }
        const wasRelocated = Boolean(latest.relocatedTo)
        if (isBotSyncMode(item.syncMode)) {
          if (item.syncMode === 'replica') {
            next.syncMode = 'replica'
            // Replica mode reactivates former single-host copies on this host so edits resume syncing.
            delete next.relocatedTo
            if (wasRelocated) {
              next.paused = false
            }
          } else {
            delete next.syncMode
          }
        }
        if (
          typeof item.homeClaimedAt === 'number' &&
          Number.isFinite(item.homeClaimedAt) &&
          item.homeClaimedAt > (latest.homeClaimedAt ?? 0)
        ) {
          next.homeClaimedAt = item.homeClaimedAt
        }
        if (item.forceInstantiate) {
          delete next.relocatedTo
          next.paused = false
          next.homeClaimedAt = Math.max(
            now,
            typeof item.homeClaimedAt === 'number' && Number.isFinite(item.homeClaimedAt)
              ? item.homeClaimedAt
              : 0,
            (latest.homeClaimedAt ?? 0) + 1,
          )
        }
        if (item.chatLevel !== undefined && isBotGrantLevel(item.chatLevel)) {
          next.chatLevel = item.chatLevel
        } else if (item.chatLevel === undefined) {
          delete next.chatLevel
        }
        if (item.notify !== undefined) {
          const notify = normalizeBotNotify(item.notify)
          if (Object.values(notify).includes(false)) next.notify = notify
          else delete next.notify
        } else {
          delete next.notify
        }
        if (item.collab !== undefined) {
          const collab = normalizeBotCollab(item.collab)
          collab.exceptions = collab.exceptions.filter((id) => id !== latest.id)
          if (isDefaultBotCollab(collab)) delete next.collab
          else next.collab = collab
        } else {
          delete next.collab
        }
        if (item.showWorkInProjects === true) {
          next.showWorkInProjects = true
        } else {
          delete next.showWorkInProjects
        }
        const cached = this.core.roles.get(latest.id)
        const disk = await this.core.storage.readRole(latest.id)
        const sameAsDisk =
          roleMarkdown === disk.markdown && hashRoleMarkdown(roleMarkdown) === disk.hash
        if (sameAsDisk) {
          if (this.parts.records.applyExternalRoleSnapshot(latest.id, disk)) {
            syncOutcome.roleChanged = true
            const refreshed = this.core.bots.get(latest.id)
            if (refreshed?.roleChangedAt !== undefined) next.roleChangedAt = refreshed.roleChangedAt
          }
          await this.core.storage.saveBotConfig(next)
          this.core.bots.set(latest.id, next)
          syncOutcome.saved = next
          return
        }
        if (cached && disk.hash !== cached.hash) {
          // Preserve locally edited ROLE.md on disk without silently overwriting it.
          this.deps.log(
            'warn',
            `Skipped overwriting externally modified ROLE.md during persona sync for Bot ${latest.id}`,
          )
          if (this.parts.records.applyExternalRoleSnapshot(latest.id, disk)) {
            syncOutcome.roleChanged = true
          }
          const refreshed = this.core.bots.get(latest.id)
          if (refreshed?.roleChangedAt !== undefined) next.roleChangedAt = refreshed.roleChangedAt
          await this.core.storage.saveBotConfig(next)
          this.core.bots.set(latest.id, next)
          syncOutcome.saved = next
          syncOutcome.warning = `Preserved locally modified ROLE.md for Bot "${latest.name}" (${latest.id}) during config sync.`
          return
        }
        try {
          const savedSnapshot = await this.core.storage.saveRole(latest.id, roleMarkdown, {
            expectedHash: disk.hash,
          })
          next.roleChangedAt = now
          await this.core.storage.saveBotConfig(next)
          this.core.bots.set(latest.id, next)
          this.core.roles.set(latest.id, savedSnapshot)
          syncOutcome.roleChanged = true
          syncOutcome.saved = next
        } catch (error) {
          if (error instanceof BotRoleConflictError) {
            if (this.parts.records.applyExternalRoleSnapshot(latest.id, error.disk)) {
              syncOutcome.roleChanged = true
            }
            const refreshed = this.core.bots.get(latest.id)
            if (refreshed?.roleChangedAt !== undefined) next.roleChangedAt = refreshed.roleChangedAt
            await this.core.storage.saveBotConfig(next)
            this.core.bots.set(latest.id, next)
            syncOutcome.saved = next
            syncOutcome.warning = `Preserved locally modified ROLE.md for Bot "${latest.name}" (${latest.id}) during config sync.`
            return
          }
          throw error
        }
      })
      if (!syncOutcome.saved) return { status: 'skipped' }
      const { before: prevBot, saved: next } = syncOutcome
      if (next.name !== prevBot.name || next.handle !== prevBot.handle) {
        this.deps.sessions.syncBotIdentity?.(prevBot.id, {
          botName: next.name,
          botHandle: next.handle,
        })
      }
      if (syncOutcome.roleChanged) {
        for (const sessionId of this.parts.chats.openChatSessions(next)) {
          this.deps.sessions.markBotContextDirty?.(sessionId)
        }
      }
      if (prevBot.paused !== next.paused) {
        await this.core.channels.syncAll()
        if (!next.paused) {
          this.parts.queue.scheduleDrainForBots([prevBot.id])
        }
      }
      await this.parts.views.emitBotChanged(this.core.bots.get(prevBot.id) ?? next)
      return {
        status: 'updated',
        ...(syncOutcome.warning ? { warning: syncOutcome.warning } : {}),
      }
    }

    const notify = item.notify !== undefined ? normalizeBotNotify(item.notify) : null
    const collab = item.collab !== undefined ? normalizeBotCollab(item.collab) : null
    if (collab) {
      collab.exceptions = collab.exceptions.filter((id) => id !== item.id)
    }

    // 新机创建 Bot 人设模板：零渠道绑定、零 Webhook、零跨机主机授权、未激活常驻连接
    const created: Bot = {
      id: item.id,
      name,
      handle: resolvedHandle,
      description,
      avatar: safeAvatar,
      agentId: item.agentId,
      model: typeof item.model === 'string' && item.model.length > 0 ? item.model : null,
      effort: typeof item.effort === 'string' && item.effort.length > 0 ? item.effort : null,
      grants: [],
      limits,
      paused: false,
      mainSessionId: null,
      chats: [],
      ...(item.chatLevel && isBotGrantLevel(item.chatLevel) ? { chatLevel: item.chatLevel } : {}),
      ...(notify && Object.values(notify).includes(false) ? { notify } : {}),
      ...(collab && !isDefaultBotCollab(collab) ? { collab } : {}),
      ...(item.showWorkInProjects === true ? { showWorkInProjects: true } : {}),
      ...(item.syncMode === 'replica' ? { syncMode: 'replica' } : {}),
      ...(typeof item.homeClaimedAt === 'number' && Number.isFinite(item.homeClaimedAt)
        ? { homeClaimedAt: item.homeClaimedAt }
        : item.forceInstantiate
          ? { homeClaimedAt: now }
          : {}),
      ...(roleMarkdown ? { roleChangedAt: now } : {}),
      createdBy: { kind: 'user', at: now },
      createdAt: now,
      updatedAt: now,
    }
    const syncedRole: { snapshot: BotRoleSnapshot | null } = { snapshot: null }
    await this.parts.records.writeBot(created.id, async () => {
      await this.core.storage.saveBotConfig(created)
      syncedRole.snapshot = await this.core.storage.saveRole(created.id, roleMarkdown)
    })
    this.core.bots.set(created.id, created)
    if (syncedRole.snapshot) this.core.roles.set(created.id, syncedRole.snapshot)
    await this.parts.moves.bringBack(created.id)
    await this.parts.views.emitBotChanged(this.core.bots.get(created.id) ?? created)
    return { status: 'created' }
  }

  /** Points Bots and the starts of their chats at a provider's new id. */
  async moveProvider(fromId: string, toId: string): Promise<void> {
    await this.parts.lifecycle.load()
    for (const bot of [...this.core.bots.values()]) {
      const next = moveProviderRefs(bot, fromId, toId)
      if (next === bot) continue
      this.core.bots.set(bot.id, next)
      await this.parts.records.persistBot(bot.id)
      await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? next)
    }
  }

  /** Safely deletes a Bot removed via remote sync, protecting active single-host Bots owned locally. */
  async syncDeletePersona(botId: string): Promise<boolean> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) return false
    if (botSyncMode(bot) === 'single_host' && !bot.relocatedTo) {
      this.deps.log(
        'warn',
        `Refused remote sync deletion for active single-host Bot "${bot.name}" (${bot.id}) owned by this host`,
      )
      return false
    }
    await this.parts.removal.delete(botId, true)
    return true
  }

  /** 为同步写入的 Bot 分配唯一合法 handle，冲突时自动追加序号避免覆盖本机其他 Bot。 */
  private resolveUniqueSyncHandle(
    rawHandle: string | undefined,
    name: string,
    selfId: string,
  ): string {
    const baseCandidate = (rawHandle?.trim() || slugifyBotHandle(name)).toLowerCase()
    const base = isBotHandle(baseCandidate) ? baseCandidate : slugifyBotHandle(name) || 'bot'
    const takenByOther = (candidate: string): boolean => {
      const existing = this.parts.queries.findByHandle(candidate)
      return existing !== null && existing.id !== selfId
    }
    if (!takenByOther(base)) return base
    for (let n = 2; n < 1000; n++) {
      const suffix = `-${n}`
      const candidate = `${base.slice(0, 32 - suffix.length).replace(/[-_]+$/, '')}${suffix}`
      if (isBotHandle(candidate) && !takenByOther(candidate)) return candidate
    }
    return `${base.slice(0, 20)}-${selfId.slice(-6)}`
  }
}
