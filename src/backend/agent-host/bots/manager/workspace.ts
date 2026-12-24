// A Bot's own folders: its workspace, its space and its temporary files, listed, read, kept and
// swept.

import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { grantLevelRank } from '@shared/bot-grants'
import {
  BOT_SPACE_TEMP_KEEP_MS,
  type BotSpaceList,
  type BotWorkspaceEntry,
  type BotWorkspaceFileContent,
  type BotWorkspaceList,
  type DeviceBotWorkspaceFileContent,
  isBotPlaceGrant,
} from '@shared/bots'
import { canonicalizePath, samePath } from '../../../../common/node/paths'
import { notFound } from '../../errors'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'

/** How often delivered work is checked for a merged change whose worktree can go. */
export const DELIVERY_SWEEP_EVERY_MS = 15 * 60_000

/** How often the Bots' temporary folders are swept. */
const TEMP_SWEEP_EVERY_MS = 6 * 60 * 60_000

export class BotWorkspace {
  /** Clears what lay in the Bots' temporary folders too long. */
  private tempSweepTimer: ReturnType<typeof setInterval> | null = null
  private deliverySweepTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'describeMedia' | 'log' | 'media' | 'platform' | 'projects' | 'revealPath'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<BotParts, 'chats' | 'deliveries' | 'grants' | 'lifecycle'>,
  ) {}

  /** Expands local root paths with their resolved realpaths so symlinked grants match cleanly. */
  private expandLocalRootPaths(rawPaths: Iterable<string>): string[] {
    const out = new Set<string>()
    for (const raw of rawPaths) {
      const trimmed = raw.trim()
      if (!trimmed) continue
      out.add(trimmed)
      try {
        const resolved = realpathSync(trimmed)
        if (resolved) out.add(resolved)
      } catch {
        // Keep the configured path even if the folder is temporarily unavailable.
      }
    }
    return [...out]
  }

  /**
   * Folders on this computer a Bot session may read outside its own folder: every granted local
   * project and folder, and what the user allowed once in that session.
   */
  readRoots(botId: string, sessionId: string): string[] {
    const bot = this.core.bots.get(botId)
    if (!bot) return []
    const roots: string[] = []
    const localProjects = () =>
      this.deps
        .projects()
        .filter((p) => !p.missing)
        .map((p) => p.path)
    for (const grant of bot.grants) {
      if (!isBotPlaceGrant(grant) || grant.hostId !== null) continue
      if (grant.kind === 'computer') roots.push(...localProjects())
      else roots.push(grant.path)
    }
    for (const once of this.parts.grants.getTemporaryGrants(botId, sessionId)) {
      if (once.hostId !== null) continue
      if (once.projectMode === 'all_projects') roots.push(...localProjects())
      else roots.push(...once.projectPaths)
      if (once.folderPaths?.length) roots.push(...once.folderPaths)
    }
    return this.expandLocalRootPaths(roots)
  }

  /**
   * Local extra folders explicitly granted write/commands/full access to this Bot (never
   * registered Git projects, which still route edits through isolated worktree sessions).
   */
  writeRoots(botId: string, sessionId: string): string[] {
    const bot = this.core.bots.get(botId)
    if (!bot) return []
    const roots: string[] = []
    for (const grant of bot.grants) {
      if (grant.kind !== 'folder' || grant.hostId !== null) continue
      if (grantLevelRank(grant.level) >= grantLevelRank('write')) {
        roots.push(grant.path)
      }
    }
    for (const once of this.parts.grants.getTemporaryGrants(botId, sessionId)) {
      if (once.hostId !== null || !once.folderPaths?.length) continue
      if (grantLevelRank(once.level ?? 'read') >= grantLevelRank('write')) {
        roots.push(...once.folderPaths)
      }
    }
    return this.expandLocalRootPaths(roots)
  }

  /** Whether `canonical` is the workspace directory of any Bot on this host. */
  async isWorkspaceDir(canonical: string): Promise<boolean> {
    await this.parts.lifecycle.load()
    for (const bot of this.core.bots.values()) {
      const dir = this.core.storage.workspaceDir(bot.id)
      const resolved = await canonicalizePath(dir, this.deps.platform, realpath).catch(() => null)
      if (resolved !== null && samePath(canonical, resolved, this.deps.platform)) {
        return true
      }
    }
    return false
  }

  /** Lists the folders and files in the Bot's own folder (workspace/). */
  async listWorkspace(botId: string, relPath?: string): Promise<BotWorkspaceList> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    return this.core.storage.listWorkspace(bot.id, relPath, this.deps.platform)
  }

  /** Reads one file in the Bot's folder for preview (text up to 512 KB, or media/document grant). */
  async readWorkspaceFile(
    botId: string,
    relPath: string,
    forDevice = false,
  ): Promise<BotWorkspaceFileContent | DeviceBotWorkspaceFileContent> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    return this.core.storage.readWorkspaceFile(bot.id, relPath, this.deps.platform, {
      forDevice,
      ...(this.deps.media ? { media: this.deps.media } : {}),
      ...(this.deps.describeMedia ? { describeMedia: this.deps.describeMedia } : {}),
    })
  }

  /** Deletes a file or subfolder in the Bot's folder, or without a path empties the folder. */
  async cleanWorkspace(botId: string, relPath?: string): Promise<{ removed: number }> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    return this.core.storage.cleanWorkspace(bot.id, relPath, this.deps.platform)
  }

  /**
   * Reveals the Bot's folder, or a file in it, in the local file manager.
   * Returns `{ ok: false }` when requested by a remote device or when no local GUI is available.
   */
  async revealWorkspace(
    botId: string,
    relPath?: string,
    options?: { remote?: boolean },
  ): Promise<{ ok: boolean }> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    const target = await this.core.storage.resolveWorkspaceRevealTarget(
      bot.id,
      relPath,
      this.deps.platform,
    )
    if (options?.remote || !this.deps.revealPath) return { ok: false }
    try {
      const ok = await this.deps.revealPath(target.absolutePath, target.isDirectory)
      return { ok: ok === true }
    } catch {
      return { ok: false }
    }
  }

  /** The three parts of a Bot's space, for its panel. */
  async listSpace(botId: string): Promise<BotSpaceList> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    return this.core.storage.listSpace(bot.id, this.deps.platform)
  }

  /** Keeps a file the user handed the Bot in its inbox. */
  async addToSpace(
    botId: string,
    name: string,
    bytes: Uint8Array,
    mimeType?: string | null,
  ): Promise<BotWorkspaceEntry> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) throw notFound(`Bot ${botId} not found`)
    return this.core.storage.addToSpace(bot.id, name, bytes, this.deps.platform, mimeType)
  }

  /** Keeps a file the user sent in one of a Bot's chats; a failure only goes to the log. */
  async keepSentFile(
    sessionId: string,
    name: string,
    bytes: Uint8Array,
    mimeType?: string | null,
  ): Promise<void> {
    if (!this.core.loaded || this.core.disposed) return
    const botId = this.parts.chats.botIdOfChat(sessionId)
    if (!botId || !this.core.bots.has(botId)) return
    try {
      await this.core.storage.addToSpace(botId, name, bytes, this.deps.platform, mimeType)
    } catch (error) {
      this.deps.log('warn', `Could not keep a sent file in Bot ${botId}'s space: ${String(error)}`)
    }
  }

  /** Clears what lay in every Bot's temporary folder longer than a week. */
  async sweepTempFolders(): Promise<void> {
    if (!this.core.loaded || this.core.disposed) return
    const now = this.core.now()
    for (const botId of [...this.core.bots.keys()]) {
      if (this.core.disposed) return
      try {
        const removed = await this.core.storage.sweepTemp(
          botId,
          now,
          BOT_SPACE_TEMP_KEEP_MS,
          this.deps.platform,
        )
        if (removed > 0) this.deps.log('info', `Cleared ${removed} old items from ${botId}/tmp`)
      } catch (error) {
        this.deps.log('warn', `Could not clear Bot ${botId}'s temporary folder: ${String(error)}`)
      }
    }
  }

  startTempSweep(): void {
    if (this.core.disposed || this.tempSweepTimer) return
    void this.sweepTempFolders()
    this.tempSweepTimer = setInterval(() => void this.sweepTempFolders(), TEMP_SWEEP_EVERY_MS)
    this.tempSweepTimer.unref?.()
    if (!this.deliverySweepTimer) {
      this.deliverySweepTimer = setInterval(
        () => void this.parts.deliveries.sweepDeliveries(),
        DELIVERY_SWEEP_EVERY_MS,
      )
      this.deliverySweepTimer.unref?.()
    }
  }

  dispose(): void {
    if (this.tempSweepTimer) clearInterval(this.tempSweepTimer)
    this.tempSweepTimer = null
    if (this.deliverySweepTimer) clearInterval(this.deliverySweepTimer)
    this.deliverySweepTimer = null
  }
}
