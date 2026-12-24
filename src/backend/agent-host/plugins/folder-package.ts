// The files of a plugin that came from a folder, as the encrypted sync carries them to the user's
// other computers: a plugin from the Marketplace is downloaded there again, one from a folder has
// nowhere to be downloaded from.

import { createHash } from 'node:crypto'
import {
  PLUGIN_SYNC_BYTES,
  type HostSyncPluginItem,
  type HostSyncPluginPackage,
} from '@shared/config-sync-bridge'
import type { PluginSource } from '@shared/plugins'
import { PACKED_BYTES, packFiles } from '../../../common/node/plugin-package'
import {
  PACKAGE_LIMITS,
  readPackage,
  readPackageFolder,
  type PackageFile,
  type PluginPackage,
} from './package'
import type { PluginRecord, PluginsFile } from './store'
import { modeOf } from '../marketplace/community'

/** Whether a plugin came from a folder, here or on another computer, so its files sync with it. */
export const fromFolder = (source: PluginSource): boolean =>
  source.kind === 'local' || source.kind === 'synced'

/** A package's files as they sync. Paths go in the same order everywhere, as the digest does. */
export function portablePackage(files: readonly PackageFile[]): HostSyncPluginPackage {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const hash = createHash('sha256')
  for (const { path: at, data } of sorted) hash.update(`${at}\0${data.byteLength}\0`).update(data)
  return {
    digest: hash.digest('hex'),
    files: sorted.map((file) => ({ path: file.path, dataBase64: file.data.toString('base64') })),
  }
}

/** Whether a file is an ELF or Mach-O program, by the bytes it starts with. */
const isProgram = (data: Buffer): boolean =>
  data.byteLength >= 4 && [0x7f454c46, 0xcffaedfe, 0xcafebabe].includes(data.readUInt32BE(0))

/** The package a synced item carries, checked as one from any other source is. */
export function carriedPackage(
  item: HostSyncPluginItem,
  name: string,
  appVersion: string,
): PluginPackage {
  const carried = Array.isArray(item.files) ? item.files : []
  if (carried.length > PACKAGE_LIMITS.files) throw new Error('it has too many files')
  let bytes = 0
  const files = carried.map(({ path: at, dataBase64 }): PackageFile => {
    if (typeof at !== 'string' || typeof dataBase64 !== 'string')
      throw new Error('a file is unreadable')
    const data = Buffer.from(dataBase64, 'base64')
    bytes += data.byteLength
    if (bytes > PLUGIN_SYNC_BYTES) throw new Error('it is too large')
    return { path: at, data, mode: isProgram(data) ? 0o755 : modeOf(data) }
  })
  if (portablePackage(files).digest !== item.revision)
    throw new Error('its files are not the ones sent')
  const pkg = readPackage(files, appVersion)
  if (pkg.contents.name !== name) throw new Error(`it is the plugin ${pkg.contents.name}`)
  return pkg
}

/** The plugin of a name that came from a folder; of several, the one installed last syncs. */
export function folderPlugin(file: PluginsFile, name: string): PluginRecord | undefined {
  return Object.values(file.plugins)
    .filter((record) => fromFolder(record.source) && record.contents.name === name)
    .sort((a, b) => b.installedAt - a.installedAt || (a.id < b.id ? -1 : 1))[0]
}

/** Reads package folders to sync them. A version's folder never changes, so each size is kept. */
export class FolderPackages {
  private readonly packedSizes = new Map<string, number>()

  /** The files in `dir` as they sync; fails when they are too many for it. */
  async read(dir: string): Promise<HostSyncPluginPackage> {
    const portable = portablePackage(
      await readPackageFolder(dir, { files: PACKAGE_LIMITS.files, bytes: PLUGIN_SYNC_BYTES }),
    )
    let packed = this.packedSizes.get(dir)
    if (packed === undefined) {
      packed = (await packFiles(portable.files)).byteLength
      this.packedSizes.set(dir, packed)
    }
    if (packed > PACKED_BYTES) throw new Error(`compressed it is ${packed} bytes, too many to sync`)
    return portable
  }
}
