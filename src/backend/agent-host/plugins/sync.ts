// The plugins the user's other computers have, as the encrypted sync of settings reads and applies
// them here. What a plugin keeps secret never leaves the computer, and a plugin loaded from a
// folder has nowhere to be downloaded from, so its files travel with it. The service runs these changes one at a time
// with its own, and stays the owner of the records.

import { randomBytes } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { isAgentId, type AgentId } from '@shared/agents'
import {
  withLocalAgents,
  pluginPackageSyncId,
  type HostSyncInstalledPlugin,
  type HostSyncPluginItem,
  type HostSyncPluginPackage,
} from '@shared/config-sync-bridge'
import { isPluginNoticeKind, type PluginNoticeKind } from '@shared/plugin-channels'
import { settingTravels } from '@shared/plugin-settings'
import { checkSetting, type InstalledKettuPlugin, type PluginSource } from '@shared/plugins'
import { logText } from '../localized-error'
import { isNativeBinaryPackagePath } from './access'
import { carriedPackage, folderPlugin, FolderPackages, fromFolder } from './folder-package'
import type { PluginPackage } from './package'
import { ProgramNeeded } from './program-shelf'
import type { PluginsDeps } from './service'
import { keepValue } from './setting-targets'
import type { PluginRecord, PluginsFile } from './store'

/** 递归检测插件解包目录是否包含原生二进制文件（跳过符号链接）。 */
async function packageDirHasNativeBinary(dir: string, depth = 0): Promise<boolean> {
  if (depth > 12) return false
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (await packageDirHasNativeBinary(full, depth + 1)) return true
      continue
    }
    if (!entry.isFile()) continue
    const info = await lstat(full).catch(() => null)
    if (!info?.isFile()) continue
    if (isNativeBinaryPackagePath(entry.name)) return true
  }
  return false
}

/** 计算与主进程 `provider.ts` 对齐的、按来源识别的插件稳定同步标识。 */
function stablePluginSyncId(source: PluginSource): string | null {
  if (source.kind === 'local' || source.kind === 'synced') return null
  if (source.kind === 'kettu') return `kettu:${source.id}`
  try {
    const parsed = new URL(source.url)
    parsed.username = ''
    parsed.password = ''
    return `github:${parsed.toString()}`
  } catch {
    return `github:${source.url}`
  }
}

export interface PluginSyncResult {
  status: 'installed' | 'updated' | 'skipped'
  warning?: string
}

/** What this needs of the service; each change runs inside the service's queue. */
export interface PluginSyncHost<Fetched extends { pkg: PluginPackage }> {
  load(): Promise<PluginsFile>
  installed(record: PluginRecord): InstalledKettuPlugin
  packageDir(record: PluginRecord): string
  /** The id a source's plugin has on this computer. */
  idOf(source: PluginSource): string
  fetch(source: PluginSource): Promise<Fetched>
  put(id: string, source: PluginSource, fetched: Fetched): Promise<PluginRecord>
  /** The same for a package another computer sent, in place of `before`. */
  putPackage(
    id: string,
    source: PluginSource,
    pkg: PluginPackage,
    before: PluginRecord | undefined,
  ): Promise<PluginRecord>
  setEnabled(record: PluginRecord, enabled: boolean): Promise<boolean>
  uninstall(id: string): Promise<void>
  /** Keeps a changed record, and tells its script of the settings that changed. */
  changed(record: PluginRecord, settings: readonly string[]): Promise<void>
}

export class PluginSync<Fetched extends { pkg: PluginPackage }> {
  private readonly folders = new FolderPackages()

  constructor(
    private readonly deps: Pick<PluginsDeps, 'log' | 'count' | 'appVersion'>,
    private readonly host: PluginSyncHost<Fetched>,
  ) {}

  /** 导出供配置 E2EE 云同步使用的已安装插件快照，并附带原生能力/原生二进制/本地命令特征标记。 */
  async list(): Promise<HostSyncInstalledPlugin[]> {
    const file = await this.host.load()
    const records = Object.values(file.plugins).sort((a, b) =>
      a.contents.title.localeCompare(b.contents.title),
    )
    const out: HostSyncInstalledPlugin[] = []
    for (const record of records) {
      // A recall is this host's own to act on, so what syncs is what the user chose.
      const enabled = record.recall?.wasEnabled ?? record.enabled
      // What a script added here comes back from the script, not from another computer.
      const base = { ...this.host.installed(record), enabled }
      delete base.added
      const folder = fromFolder(record.source)
      if (folder && folderPlugin(file, record.contents.name) !== record) continue
      const hasNative = record.contents.native === true
      const hasStdio = record.contents.servers.some((server) => server.type === 'stdio')
      const hasNativeBinary =
        hasNative || hasStdio || (await packageDirHasNativeBinary(this.host.packageDir(record)))
      out.push({
        ...base,
        ...(hasNativeBinary ? { hasNativeBinary: true } : {}),
        ...(folder ? { package: await this.packageToSync(record) } : {}),
      })
    }
    return out
  }

  /**
   * 应用来自云同步的便携插件条目（已通过主进程 S6 门禁校验）：
   * - 已有插件：仅合并更新非密钥设置、`toolAgents`、`channelKinds` 与启停态，严禁覆盖或清空本机密钥；
   * - 来自文件夹的插件：条目自带文件，按名称匹配并更新到同一份内容；
   * - 远端新增插件：按 `source` 走既有插件下载与安全校验管线安装，并校验能力未超出已审批范围后恢复非密钥设置；
   * - 任何单插件下载/安装失败均捕获为清晰告警，绝不阻断其余同步项。
   */
  async upsert(item: HostSyncPluginItem): Promise<PluginSyncResult> {
    const { source } = item
    if (source?.kind === 'package') return this.upsertPackage(item, source.name)
    if (!source || (source.kind !== 'kettu' && source.kind !== 'github')) {
      return {
        status: 'skipped',
        warning: `Skipped plugin sync item with unsupported source: ${item.id}`,
      }
    }
    const file = await this.host.load()
    const targetId = this.host.idOf(source)
    let record =
      file.plugins[targetId] ??
      Object.values(file.plugins).find(
        (candidate) => stablePluginSyncId(candidate.source) === item.id,
      )

    if (record) {
      if (fromFolder(record.source)) {
        return {
          status: 'skipped',
          warning: `Skipped local development plugin during sync: ${record.id}`,
        }
      }
      await this.take(record, item)
      return { status: 'updated' }
    }

    // 远端新增插件：通过既有下载与包安全检查管线拉取并安装
    let fetched: Fetched
    try {
      fetched = await this.host.fetch(source)
    } catch (error) {
      return this.skipped(`Failed to download synced plugin ${item.id}: ${logText(error)}`)
    }

    if (this.exceedsApproved(item, fetched.pkg)) {
      return this.skipped(
        `Refused to install synced plugin ${item.id}: package capabilities exceed approved manifest`,
      )
    }

    try {
      record = await this.host.put(targetId, source, fetched)
      if (source.kind === 'kettu' && record.revision) {
        this.deps.count?.(source.id, record.revision, 'install')
      }
    } catch (error) {
      if (error instanceof ProgramNeeded) throw error
      return this.skipped(`Failed to install synced plugin ${item.id}: ${logText(error)}`)
    }

    await this.take(record, item)
    return { status: 'installed' }
  }

  /**
   * Installs a plugin that came from a folder on another computer, from the files its item
   * carries, or brings the copy here to the same files. A copy whose files change no longer
   * matches the folder it was added from here, if any, so it stops being one to reload.
   */
  private async upsertPackage(item: HostSyncPluginItem, name: string): Promise<PluginSyncResult> {
    const file = await this.host.load()
    const before = folderPlugin(file, name)
    const same = before && (await this.packageToSync(before))?.digest === item.revision
    let record = before
    if (!record || !same) {
      try {
        const pkg = carriedPackage(item, name, this.deps.appVersion)
        if (this.exceedsApproved(item, pkg)) {
          return this.skipped(
            `Refused to install synced plugin ${item.id}: package capabilities exceed approved manifest`,
          )
        }
        const source: PluginSource = { kind: 'synced', name }
        let id = before?.id ?? this.host.idOf(source)
        // Taken by a plugin that came this way once and was renamed since.
        if (!before && file.plugins[id]) id = `p${randomBytes(6).toString('hex')}`
        record = await this.host.putPackage(id, source, pkg, before)
      } catch (error) {
        if (error instanceof ProgramNeeded) throw error
        return this.skipped(`Failed to install synced plugin ${item.id}: ${logText(error)}`)
      }
    }
    await this.take(record, item)
    return { status: before ? 'updated' : 'installed' }
  }

  /** The files of a plugin from a folder as they sync, or null with the reason logged. */
  private async packageToSync(record: PluginRecord): Promise<HostSyncPluginPackage | null> {
    try {
      return await this.folders.read(this.host.packageDir(record))
    } catch (error) {
      this.deps.log('warn', `Could not sync the plugin ${record.contents.name}: ${logText(error)}`)
      return null
    }
  }

  private skipped(warning: string): PluginSyncResult {
    this.deps.log('warn', warning)
    return { status: 'skipped', warning }
  }

  /** 纵深防线：核对实际包的能力未超出 S6 审批清单，防范远端包能力膨胀绕过门禁。 */
  private exceedsApproved(item: HostSyncPluginItem, pkg: PluginPackage): boolean {
    const hasNative =
      pkg.contents.native === true ||
      pkg.contents.servers.some((server) => server.type === 'stdio') ||
      pkg.files.some((entry) => isNativeBinaryPackagePath(entry.path))
    const approved = new Set(item.permissions ?? [])
    return (
      (pkg.contents.script !== null && !item.hasScript) ||
      (hasNative && !item.hasNativeBinary) ||
      pkg.contents.permissions.some((permission) => !approved.has(permission))
    )
  }

  /**
   * 同步卸载远端已删除的插件。来自文件夹的插件只移除已安装的副本，绝不触碰用户的源文件夹。
   */
  async remove(stableId: string): Promise<{ removed: boolean; warning?: string }> {
    const file = await this.host.load()
    // Every copy of a folder's plugin goes, or the next one would sync in its place.
    const targets = Object.values(file.plugins).filter((candidate) =>
      fromFolder(candidate.source)
        ? pluginPackageSyncId(candidate.contents.name) === stableId
        : stablePluginSyncId(candidate.source) === stableId,
    )
    if (targets.length === 0) return { removed: false }
    try {
      for (const target of targets) await this.host.uninstall(target.id)
      return { removed: true }
    } catch (error) {
      const message = `Failed to uninstall synced plugin ${stableId}: ${logText(error)}`
      this.deps.log('warn', message)
      return { removed: false, warning: message }
    }
  }

  /** Takes what the user chose for the plugin on another computer. */
  private async take(record: PluginRecord, item: HostSyncPluginItem): Promise<void> {
    const merged = this.merge(record, item)
    const switched = await this.host.setEnabled(record, Boolean(item.enabled))
    if (merged.changed || switched) await this.host.changed(record, merged.settingKeys)
  }

  /**
   * 合并便携插件中的非密钥设置、`toolAgents` 与 `channelKinds`，绝不触碰任何 `secret` 设置或密钥库。
   */
  private merge(
    record: PluginRecord,
    item: HostSyncPluginItem,
  ): { changed: boolean; settingKeys: string[] } {
    const settingKeys: string[] = []
    let metaChanged = false

    for (const [key, rawValue] of Object.entries(item.values ?? {})) {
      const setting = record.contents.settings.find((decl) => decl.key === key)
      // 严禁写入或清空任何 secret 声明项
      if (!setting || !settingTravels(setting.type)) continue
      const checked = checkSetting(setting, rawValue)
      if ('error' in checked) continue
      if (keepValue(record, setting, checked.value)) settingKeys.push(key)
    }

    if (item.toolAgents !== undefined) {
      const nextAgents: 'all' | AgentId[] =
        item.toolAgents === 'all'
          ? 'all'
          : withLocalAgents(
              [...new Set(item.toolAgents.filter((id) => isAgentId(id)))],
              record.toolAgents,
            )
      if (JSON.stringify(nextAgents) !== JSON.stringify(record.toolAgents)) {
        record.toolAgents = nextAgents
        metaChanged = true
      }
    }

    if (item.channelKinds !== undefined) {
      const declaredChannels = new Set((record.contents.channels ?? []).map((ch) => ch.id))
      const nextChannelKinds: Record<string, PluginNoticeKind[]> = {}
      for (const [channelId, rawKinds] of Object.entries(item.channelKinds)) {
        if (!declaredChannels.has(channelId) || !Array.isArray(rawKinds)) continue
        const kinds = [...new Set(rawKinds.filter(isPluginNoticeKind))]
        if (kinds.length > 0) nextChannelKinds[channelId] = kinds
      }
      if (JSON.stringify(nextChannelKinds) !== JSON.stringify(record.channelKinds)) {
        record.channelKinds = nextChannelKinds
        metaChanged = true
      }
    }

    return {
      changed: settingKeys.length > 0 || metaChanged,
      settingKeys,
    }
  }
}
