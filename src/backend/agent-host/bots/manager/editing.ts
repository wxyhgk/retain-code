// Creating and changing Bots: drafts checked, roles written, pauses recorded and avatars kept.

import {
  authorizedHostsFromGrants,
  deduplicateBotGrants,
  grantLevelOfScope,
  grantsFromAuthorizedHosts,
  normalizeBotGrants,
} from '@shared/bot-grants'
import {
  type Bot,
  BOT_DESCRIPTION_CHARS,
  BOT_MAX_AUTHORIZED_HOSTS,
  BOT_MAX_GRANTS,
  BOT_NAME_CHARS,
  BOT_PAUSED_CALL_KEEP_MS,
  BOT_PAUSED_CALLS_KEPT,
  BOT_ROLE_CHARS,
  type BotAvatarMimeType,
  type BotChanges,
  type BotDraft,
  type BotGrant,
  type BotGrantLevel,
  type BotPausedCall,
  type BotView,
  defaultBotAuthorizedHosts,
  isBotAuthorizedHost,
  isBotGrant,
  isBotGrantLevel,
  isBotHandle,
  isDefaultBotCollab,
  normalizeBotAvatar,
  normalizeBotChannels,
  normalizeBotCollab,
  normalizeBotCreatedBy,
  normalizeBotLimits,
  normalizeBotNotify,
  slugifyBotHandle,
  settleBotGrantHolds,
  type BotAvatar,
  type BotAvatarPalette,
  isBotAvatarPalette,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import { isPermissionScope } from '@shared/routines'
import { invalidParams, notFound } from '../../errors'
import { resolveBotAgentSwitchSelection } from '../agent-switch'
import { BotRoleConflictError, type BotRoleSnapshot, hashRoleMarkdown } from '../storage'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import { WatchedMap } from '../manager-state'
import type { BotManagerDeps } from '../manager-deps'
import { ASKED_CHARS } from '../manager-timings'
import { assertBotAgentUsable, botChangeError } from '../agent-checks'
import { makeId, handleTaken } from '../chat-text'
import { legacyScopeOf } from '../grants'
import { cutText } from '@shared/whole-text'
import { roleSummary, describedBy } from '@shared/bot-role-summary'
import { roleConflictError } from '../role-files'
import { removeOldAvatar, avatarFiles } from '../avatar-files'
import {
  type PackAvatarBundle,
  isValidAvatarPackId,
  isValidAvatarPackAvatarId,
  type AvatarPackMode,
  type AvatarPackState,
  type AvatarPackImageMime,
  validatePackAvatarBundle,
} from '@shared/avatar-packs'
import type { AvatarRig } from '@shared/avatar-rig'

export class BotEditing {
  /** What came from a channel or a webhook while each Bot was paused, the newest first. */
  readonly pausedCalls = new WatchedMap<string, BotPausedCall[]>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      | 'agentOptions'
      | 'agents'
      | 'hasProviderBinding'
      | 'log'
      | 'platform'
      | 'sessions'
      | 'settings'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      | 'avatarPacks'
      | 'channelSettings'
      | 'chats'
      | 'lifecycle'
      | 'queries'
      | 'queue'
      | 'records'
      | 'runtime'
      | 'targetsUnit'
      | 'views'
      | 'workStall'
    >,
  ) {}

  /**
   * The grants a draft or change asks for, or null when it names none. Without `grants`, an
   * allowlist of computers from an older client becomes grants at its scope (full access when it
   * asked for it), keeping the SSH grants it cannot show.
   */
  private grantsOfInput(
    input: BotDraft | BotChanges,
    current: readonly BotGrant[] = [],
  ): BotGrant[] | null {
    let grants: BotGrant[]
    if (input.grants !== undefined) {
      if (
        !Array.isArray(input.grants) ||
        input.grants.length > BOT_MAX_GRANTS ||
        !input.grants.every(isBotGrant)
      ) {
        throw invalidParams('Invalid Bot grants list.')
      }
      grants = normalizeBotGrants(input.grants)
    } else if (input.authorizedHosts !== undefined || input.scope !== undefined) {
      const hosts = input.authorizedHosts ?? authorizedHostsFromGrants(current)
      if (
        !Array.isArray(hosts) ||
        hosts.length > BOT_MAX_AUTHORIZED_HOSTS ||
        !hosts.every(isBotAuthorizedHost)
      ) {
        throw invalidParams('Invalid Bot authorizedHosts list.')
      }
      if (input.scope !== undefined && !isPermissionScope(input.scope)) {
        throw invalidParams('Invalid Bot scope.')
      }
      const scopeLevel = input.scope?.level ?? legacyScopeOf(current)?.level ?? ('edit' as const)
      const level: BotGrantLevel =
        input.ownerPermissionMode === 'full-access' ? 'full' : grantLevelOfScope(scopeLevel)
      grants = normalizeBotGrants([
        ...grantsFromAuthorizedHosts(hosts, level),
        ...current.filter((grant) => grant.kind === 'ssh' || grant.kind === 'mcp_tool'),
      ])
    } else {
      return null
    }
    grants = this.deduplicatePlatformProjectFolders(grants)
    this.parts.targetsUnit.assertSafeAuthorizedHostFolders(authorizedHostsFromGrants(grants))
    return grants
  }

  /**
   * Collapses same-path folder + project pairs using host-platform path normalization (for example
   * case-insensitive Windows paths) while keeping the project grant at the higher level.
   */
  private deduplicatePlatformProjectFolders(grants: readonly BotGrant[]): BotGrant[] {
    const cachedById = new Map(
      this.parts.targetsUnit.remoteTargetsCache.map((target) => [target.hostId, target]),
    )
    const platformOf = (hostId: string | null): Platform =>
      hostId === null ? this.deps.platform : (cachedById.get(hostId)?.platform ?? 'linux')
    return deduplicateBotGrants(grants, platformOf)
  }

  /** Refuses what `create` would refuse, without creating anything. */
  async checkCreate(draft: BotDraft): Promise<void> {
    await this.parts.lifecycle.load()
    this.validDraft(draft)
  }

  private validDraft(draft: BotDraft): { name: string; handle: string; grants: BotGrant[] } {
    const name = draft.name?.trim() ?? ''
    if (!name || name.length > BOT_NAME_CHARS) {
      throw botChangeError(
        'invalid_name',
        invalidParams(`Bot name must be 1 to ${BOT_NAME_CHARS} characters.`),
      )
    }
    const handle = (draft.handle?.trim() || slugifyBotHandle(name)).toLowerCase()
    if (!isBotHandle(handle)) {
      throw botChangeError(
        'invalid_handle',
        invalidParams('Bot handle must start with a letter or digit and use a-z, 0-9, -, _.'),
      )
    }
    if (this.parts.queries.findByHandle(handle)) {
      throw handleTaken(handle)
    }
    assertBotAgentUsable(draft.agentId, this.deps.agents(), this.deps.settings())
    // Without grants a new Bot gets what it always had: every project here, read-write files.
    const fallback = grantsFromAuthorizedHosts(defaultBotAuthorizedHosts(), 'write')
    const grants = this.grantsOfInput(draft, fallback) ?? fallback
    return { name, handle, grants }
  }

  /** Creates a new Bot. */
  async create(draft: BotDraft): Promise<BotView> {
    await this.parts.lifecycle.load()
    const { name, handle, grants } = this.validDraft(draft)

    const avatar = normalizeBotAvatar(draft.avatar) ?? {
      kind: 'preset' as const,
      preset: 'fox' as const,
      palette: 'fox' as const,
    }
    const limits = normalizeBotLimits(draft.limits)
    const channels = draft.channels ? normalizeBotChannels(draft.channels) : undefined
    const roleMarkdown = (draft.roleMarkdown ?? '').slice(0, BOT_ROLE_CHARS)
    const description =
      cutText((draft.description ?? '').trim(), BOT_DESCRIPTION_CHARS) || roleSummary(roleMarkdown)
    const now = this.core.now()
    const createdBy = normalizeBotCreatedBy(draft.createdBy, now) ?? {
      kind: 'user' as const,
      at: now,
    }
    const bot: Bot = {
      id: makeId('bot'),
      name,
      handle,
      description,
      avatar,
      agentId: draft.agentId,
      model: draft.model ?? null,
      effort: draft.effort ?? null,
      grants,
      limits,
      ...(channels && Object.keys(channels).length > 0 ? { channels } : {}),
      paused: false,
      mainSessionId: null,
      chats: [],
      ...(draft.chatLevel && isBotGrantLevel(draft.chatLevel)
        ? { chatLevel: draft.chatLevel }
        : {}),
      ...(draft.showWorkInProjects === true ? { showWorkInProjects: true } : {}),
      ...(draft.syncMode === 'replica' ? { syncMode: 'replica' } : {}),
      ...(roleMarkdown ? { roleChangedAt: now } : {}),
      createdBy,
      createdAt: now,
      updatedAt: now,
    }
    const createdRole: { snapshot: BotRoleSnapshot | null } = { snapshot: null }
    await this.parts.records.writeBot(bot.id, async () => {
      await this.core.storage.saveBotConfig(bot)
      createdRole.snapshot = await this.core.storage.saveRole(bot.id, roleMarkdown)
    })
    this.core.bots.set(bot.id, bot)
    if (createdRole.snapshot) this.core.roles.set(bot.id, createdRole.snapshot)
    await this.core.channels.syncAll()
    this.deps.log('info', `Bot created: ${bot.id} (@${bot.handle}, agent=${bot.agentId})`)
    return this.parts.views.emitBotChanged(bot)
  }

  /** Refuses what `update` would refuse, without changing anything. */
  async checkUpdate(botId: string, changes: BotChanges): Promise<void> {
    await this.parts.lifecycle.load()
    const current = this.core.bots.get(botId)
    if (!current) throw botChangeError('not_found', notFound(`Bot ${botId} not found`))
    this.validChanges(current, changes)
    if (changes.roleMarkdown !== undefined) {
      const requestedRole = changes.roleMarkdown.slice(0, BOT_ROLE_CHARS)
      const disk = await this.core.storage.readRole(botId)
      const expectedHash = changes.expectedRoleHash ?? this.core.roles.get(botId)?.hash
      const sameAsDisk =
        requestedRole === disk.markdown && hashRoleMarkdown(requestedRole) === disk.hash
      if (!sameAsDisk && expectedHash !== undefined && disk.hash !== expectedHash) {
        this.parts.records.applyExternalRoleSnapshot(botId, disk)
        throw roleConflictError()
      }
    }
  }

  private validChanges(current: Bot, changes: BotChanges): { grants: BotGrant[] | null } {
    if (changes.name !== undefined) {
      const name = changes.name.trim()
      if (!name || name.length > BOT_NAME_CHARS) {
        throw botChangeError(
          'invalid_name',
          invalidParams(`Bot name must be 1 to ${BOT_NAME_CHARS} characters.`),
        )
      }
    }
    if (changes.handle !== undefined) {
      const handle = changes.handle.trim().toLowerCase()
      if (!isBotHandle(handle)) {
        throw botChangeError('invalid_handle', invalidParams('Invalid Bot handle.'))
      }
      const existing = this.parts.queries.findByHandle(handle)
      if (existing && existing.id !== current.id) throw handleTaken(handle)
    }
    if (changes.avatar !== undefined && !normalizeBotAvatar(changes.avatar)) {
      throw invalidParams('Invalid Bot avatar.')
    }
    if (changes.agentId !== undefined && changes.agentId !== current.agentId) {
      assertBotAgentUsable(changes.agentId, this.deps.agents(), this.deps.settings())
    }
    if (
      changes.chatLevel !== undefined &&
      changes.chatLevel !== null &&
      !isBotGrantLevel(changes.chatLevel)
    ) {
      throw invalidParams('Invalid chat level.')
    }
    return { grants: this.grantsOfInput(changes, current.grants) }
  }

  /** Resolves effective model and effort when switching a Bot to another agent or account. */
  resolveAgentSwitch(
    current: Pick<Bot, 'agentId' | 'model' | 'effort'>,
    changes: Pick<BotChanges, 'agentId' | 'model' | 'effort'>,
  ): { model: string | null; effort: string | null } {
    return resolveBotAgentSwitchSelection({
      current,
      changes,
      targetOptions:
        changes.agentId !== undefined ? (this.deps.agentOptions?.(changes.agentId) ?? null) : null,
      hasProviderBinding: this.deps.hasProviderBinding,
    })
  }

  /** Updates Bot settings or ROLE.md instructions. */
  async update(botId: string, changes: BotChanges): Promise<BotView> {
    await this.parts.lifecycle.load()
    const initial = this.core.bots.get(botId)
    if (!initial) throw botChangeError('not_found', notFound(`Bot ${botId} not found`))
    this.validChanges(initial, changes)

    const requestedRole =
      changes.roleMarkdown !== undefined ? changes.roleMarkdown.slice(0, BOT_ROLE_CHARS) : undefined
    const writeOutcome: {
      before: Bot
      saved: Bot
      grantsChanged: boolean
      roleWritten: boolean
      roleExternalChanged: boolean
      conflict?: BotRoleConflictError
    } = {
      before: initial,
      saved: initial,
      grantsChanged: false,
      roleWritten: false,
      roleExternalChanged: false,
    }
    await this.parts.records.writeBot(botId, async () => {
      const current = this.core.bots.get(botId)
      if (!current) throw botChangeError('not_found', notFound(`Bot ${botId} not found`))
      const { grants: nextGrants } = this.validChanges(current, changes)
      const next: Bot = { ...describedBy(current, changes) }
      if (changes.name !== undefined) next.name = changes.name.trim()
      if (changes.handle !== undefined) next.handle = changes.handle.trim().toLowerCase()
      if (changes.avatar !== undefined) next.avatar = normalizeBotAvatar(changes.avatar)!
      // The agent, model, effort and level are what new chats start on; open chats keep their own.
      if (changes.agentId !== undefined && changes.agentId !== current.agentId) {
        next.agentId = changes.agentId
        const resolved = this.resolveAgentSwitch(current, changes)
        next.model = resolved.model
        next.effort = resolved.effort
      } else {
        if (changes.model !== undefined) next.model = changes.model
        if (changes.effort !== undefined) next.effort = changes.effort
      }
      if (changes.chatLevel === null) delete next.chatLevel
      else if (changes.chatLevel !== undefined) next.chatLevel = changes.chatLevel
      if (nextGrants !== null) next.grants = nextGrants
      if (changes.limits !== undefined) {
        next.limits = normalizeBotLimits({ ...current.limits, ...changes.limits })
      }
      if (changes.channels !== undefined) {
        const normalized = normalizeBotChannels(changes.channels)
        next.channels = Object.keys(normalized).length > 0 ? normalized : undefined
      }
      if (changes.paused !== undefined) {
        next.paused = changes.paused
      }
      if (changes.notify !== undefined) {
        const notify = normalizeBotNotify({
          ...normalizeBotNotify(current.notify),
          ...changes.notify,
        })
        if (Object.values(notify).includes(false)) next.notify = notify
        else delete next.notify
      }
      if (changes.collab !== undefined) {
        const collab = normalizeBotCollab({
          ...normalizeBotCollab(current.collab),
          ...changes.collab,
        })
        // A Bot is never its own exception, and one that is gone drops out.
        collab.exceptions = collab.exceptions.filter((id) => id !== botId && this.core.bots.has(id))
        if (isDefaultBotCollab(collab)) delete next.collab
        else next.collab = collab
      }
      if (changes.showWorkInProjects !== undefined) {
        if (changes.showWorkInProjects === true) next.showWorkInProjects = true
        else delete next.showWorkInProjects
      }
      if (changes.syncMode !== undefined) {
        if (changes.syncMode === 'replica') {
          next.syncMode = 'replica'
          if (current.relocatedTo) {
            delete next.relocatedTo
            if (changes.paused === undefined) next.paused = false
          }
        } else {
          delete next.syncMode
        }
      }
      if (next.grantHolds) next.grantHolds = settleBotGrantHolds(next).grantHolds
      next.updatedAt = this.core.now()
      writeOutcome.before = current
      writeOutcome.grantsChanged = nextGrants !== null

      if (requestedRole === undefined) {
        // Non-role updates only write bot.json and never rewrite or touch ROLE.md.
        await this.core.storage.saveBotConfig(next)
        this.core.bots.set(botId, next)
        writeOutcome.saved = next
        return
      }
      const cached = this.core.roles.get(botId)
      const expectedHash = changes.expectedRoleHash ?? cached?.hash
      const disk = await this.core.storage.readRole(botId)
      const sameAsDisk =
        requestedRole === disk.markdown && hashRoleMarkdown(requestedRole) === disk.hash
      if (sameAsDisk) {
        // Keep ROLE.md mtime intact when the target text already matches disk.
        if (this.parts.records.applyExternalRoleSnapshot(botId, disk)) {
          writeOutcome.roleExternalChanged = true
          const refreshed = this.core.bots.get(botId)
          if (refreshed?.roleChangedAt !== undefined) next.roleChangedAt = refreshed.roleChangedAt
        }
        await this.core.storage.saveBotConfig(next)
        this.core.bots.set(botId, next)
        writeOutcome.saved = next
        return
      }
      try {
        const savedSnapshot = await this.core.storage.saveRole(
          botId,
          requestedRole,
          expectedHash !== undefined ? { expectedHash } : undefined,
        )
        next.roleChangedAt = next.updatedAt
        await this.core.storage.saveBotConfig(next)
        this.core.bots.set(botId, next)
        this.core.roles.set(botId, savedSnapshot)
        writeOutcome.roleWritten = true
        writeOutcome.saved = next
      } catch (error) {
        if (error instanceof BotRoleConflictError) {
          writeOutcome.conflict = error
          if (this.parts.records.applyExternalRoleSnapshot(botId, error.disk)) {
            writeOutcome.roleExternalChanged = true
          }
          return
        }
        throw error
      }
    })
    if (writeOutcome.conflict) {
      const latestBot = this.core.bots.get(botId) ?? writeOutcome.before
      await this.parts.views.emitBotChanged(latestBot)
      throw roleConflictError(writeOutcome.conflict.message)
    }
    const { before: current, saved: next, grantsChanged } = writeOutcome
    if (next.name !== current.name || next.handle !== current.handle) {
      this.deps.sessions.syncBotIdentity?.(botId, {
        botName: next.name,
        botHandle: next.handle,
      })
    }
    if (next.paused && !current.paused) {
      // What came while it was paused before is old news once it is paused again.
      this.pausedCalls.delete(botId)
    }
    if (Boolean(next.paused) !== Boolean(current.paused) && next.mainSessionId) {
      void Promise.resolve(
        this.deps.sessions.addBotEvent?.(next.mainSessionId, {
          botId,
          botName: next.name,
          event: next.paused ? 'paused' : 'resumed',
          at: next.updatedAt,
        }),
      ).catch(() => {})
    }
    if (writeOutcome.roleWritten || writeOutcome.roleExternalChanged || grantsChanged) {
      for (const sessionId of this.parts.chats.openChatSessions(next)) {
        this.deps.sessions.markBotContextDirty?.(sessionId)
      }
    }
    if (
      next.paused ||
      writeOutcome.roleWritten ||
      writeOutcome.roleExternalChanged ||
      grantsChanged ||
      next.name !== current.name ||
      next.handle !== current.handle ||
      next.description !== current.description ||
      next.chatLevel !== current.chatLevel ||
      next.agentId !== current.agentId
    ) {
      await this.deps.sessions.dropPreparedForBot?.(botId).catch(() => {})
    }
    if (changes.channels !== undefined)
      await this.parts.channelSettings.recapChangedChannels(current, next)
    await this.core.channels.syncAll()
    // Refresh role freshness on non-role saves so external ROLE.md edits surface promptly.
    const view = await this.parts.views.emitBotChanged(this.core.bots.get(botId) ?? next, {
      refreshRole: requestedRole === undefined,
    })
    // 当用户放宽或解除并发上限时，立即尝试放行排队中的待恢复与普通任务。
    if (changes.limits !== undefined) {
      for (const request of this.core.requests.values()) {
        if (request.botId === botId) this.parts.workStall.syncWorkStallMonitor(request)
      }
      this.parts.queue.scheduleDrainForBots([botId])
    }
    return view
  }

  /** Notes a channel message or webhook call turned down while the Bot is paused. */
  async recordPausedCall(bot: Bot, call: Omit<BotPausedCall, 'id' | 'at'>): Promise<void> {
    const at = this.core.now()
    const kept = (this.pausedCalls.get(bot.id) ?? []).filter(
      (item) => at - item.at < BOT_PAUSED_CALL_KEEP_MS,
    )
    const entry: BotPausedCall = {
      id: makeId('paused'),
      at,
      ...call,
      text: cutText(call.text.trim(), ASKED_CHARS),
    }
    this.pausedCalls.set(bot.id, [entry, ...kept].slice(0, BOT_PAUSED_CALLS_KEPT))
    await this.parts.views.emitBotChanged(this.core.bots.get(bot.id) ?? bot)
  }

  /** Pauses or resumes a Bot and syncs its channel adapters. */
  async setPaused(botId: string, paused: boolean): Promise<BotView> {
    const view = await this.update(botId, { paused })
    if (!paused) {
      this.parts.queue.scheduleDrainForBots([botId])
    }
    return view
  }

  /** Uploads and attaches a custom avatar image for a Bot. */
  async uploadAvatar(
    botId: string,
    mimeType: BotAvatarMimeType,
    dataBase64: string,
    crop?: { x: number; y: number; scale: number },
  ): Promise<BotView> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    let file: string
    try {
      file = await this.core.storage.saveAvatar(botId, mimeType, dataBase64)
    } catch (error) {
      throw invalidParams((error as Error).message)
    }
    return this.replaceAvatar(botId, { kind: 'image', file, ...(crop ? { crop } : {}) })
  }

  /** Gives a Bot an avatar whose files are saved, then removes the ones of the avatar before. */
  private async replaceAvatar(botId: string, avatar: BotAvatar): Promise<BotView> {
    const before = this.core.bots.get(botId)?.avatar
    const view = await this.update(botId, { avatar })
    const now = this.core.bots.get(botId)?.avatar
    if (before && now) await removeOldAvatar(this.core.storage.botDir(botId), before, now)
    return view
  }

  /**
   * Applies an avatar from an installed avatar pack (or a validated cross-host bundle transferred
   * from another host's pack) to a Bot by copying its 1-5 expression state assets and optional rig
   * into the Bot directory (so uninstalling the pack or disconnecting the source host never breaks
   * the Bot).
   */
  async applyPackAvatar(
    botId: string,
    packId: string,
    avatarId: string,
    palette?: BotAvatarPalette,
    bundle?: PackAvatarBundle,
  ): Promise<BotView> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    if (!isValidAvatarPackId(packId)) throw invalidParams(`Invalid avatar pack id: ${packId}`)
    if (!isValidAvatarPackAvatarId(avatarId)) throw invalidParams(`Invalid avatar id: ${avatarId}`)
    if (palette !== undefined && !isBotAvatarPalette(palette)) {
      throw invalidParams('Invalid Bot avatar palette')
    }

    let resolvedPackId: string
    let resolvedAvatarId: string
    let mode: AvatarPackMode
    let defaultPalette: BotAvatarPalette | undefined
    let files: Partial<Record<AvatarPackState, { mime: AvatarPackImageMime; bytes: Uint8Array }>>
    let rig: AvatarRig | undefined
    let rigAssetFiles: Record<string, { mime: AvatarPackImageMime; bytes: Uint8Array }> | undefined

    if (bundle !== undefined) {
      const checked = validatePackAvatarBundle(bundle)
      if (!checked.ok) throw invalidParams(checked.message)
      resolvedPackId = packId
      resolvedAvatarId = avatarId
      mode = checked.mode
      defaultPalette = checked.defaultPalette
      files = checked.files
      rig = checked.rig
      rigAssetFiles = checked.rigAssetFiles
    } else {
      const loaded = await this.parts.avatarPacks.readAvatarStateFiles(packId, avatarId)
      if (!loaded) throw notFound(`Avatar ${packId}/${avatarId} not found`)
      resolvedPackId = loaded.packId
      resolvedAvatarId = loaded.avatar.id
      mode = loaded.avatar.mode
      defaultPalette = loaded.avatar.defaultPalette
      files = loaded.files
      rig = loaded.rig
      rigAssetFiles = loaded.rigAssetFiles
    }

    const saved = await this.core.storage.savePackAvatarFiles(
      botId,
      files,
      rig ? { rig, assetFiles: rigAssetFiles } : undefined,
    )
    const chosenPalette = mode === 'tinted' ? (palette ?? defaultPalette ?? 'fox') : undefined
    return this.replaceAvatar(botId, {
      kind: 'pack',
      packId: resolvedPackId,
      avatarId: resolvedAvatarId,
      mode,
      ...(chosenPalette ? { palette: chosenPalette } : {}),
      file: saved.file,
      stateFiles: saved.stateFiles,
      ...(saved.rigFile ? { rigFile: saved.rigFile } : {}),
      ...(saved.rigAssets ? { rigAssets: saved.rigAssets } : {}),
    })
  }

  /** Reads a Bot's custom or copied pack avatar image as a data URL. */
  async readAvatar(botId: string, requestedFile?: string): Promise<{ dataUrl: string } | null> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) return null
    if (bot.avatar.kind === 'image') {
      const dataUrl = await this.core.storage.readAvatarDataUrl(botId, bot.avatar.file)
      return dataUrl ? { dataUrl } : null
    }
    if (bot.avatar.kind === 'pack') {
      const known = requestedFile && avatarFiles(bot.avatar).includes(requestedFile)
      const target = known ? requestedFile : bot.avatar.file
      const dataUrl = await this.core.storage.readAvatarDataUrl(botId, target)
      return dataUrl ? { dataUrl } : null
    }
    return null
  }

  dispose(): void {
    this.pausedCalls.clear()
  }

  /** What came for a Bot while it was paused, the newest first. */
  pausedCallsOf(botId: string): BotPausedCall[] {
    return this.pausedCalls.get(botId) ?? []
  }
}
