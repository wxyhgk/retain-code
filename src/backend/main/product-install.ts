// Installing this app's own release once its file is downloaded and its checksum matched: the
// NSIS installer on Windows, the app bundle on macOS, the AppImage on Linux. The packages carry no
// developer's signature, so neither Squirrel.Mac nor electron-updater could install them. Kept
// free of Electron so it can be tested.

import { execFile as nodeExecFile, execFileSync } from 'node:child_process'
import { copyFileSync, renameSync, rmSync } from 'node:fs'
import { access, chmod, constants, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Platform } from '@shared/platform'
import { compareReleaseVersions } from '@shared/updates'
import type { ProductRelease, ReleaseFile } from './product-releases'

const execFile = promisify(nodeExecFile)

const APP_ID = 'sh.kettu.app'
/** Holds the new app until it is installed, and the replaced one until the next start. */
const STAGED = 'staged'
const REPLACED = 'replaced'

// Electron's own fs takes an app's app.asar for a folder and cannot delete it, so rm does.
const RM = '/bin/rm'

async function removeAll(path: string): Promise<void> {
  if (process.platform === 'darwin') await execFile(RM, ['-rf', path])
  else await rm(path, { recursive: true, force: true })
}

/** A release ready to replace the app at `target`; on Windows its installer finds the app itself. */
export interface PreparedUpdate {
  version: string
  /** The downloaded file. */
  file: string
  /** What replaces the app; none for an installer. */
  staged: string | null
  target: string | null
}

/** The release's file that updates the app here, or null. */
export function updateFileOf(
  release: ProductRelease,
  platform: Platform,
  arch: string,
): ReleaseFile | null {
  const ending =
    platform === 'darwin'
      ? `-${arch}.dmg`
      : platform === 'win32'
        ? `-${arch}-setup.exe`
        : `-${arch === 'x64' ? 'x86_64' : arch}.AppImage`
  return release.files.find((file) => file.name.endsWith(ending)) ?? null
}

/** The app that runs, as an update replaces it: the bundle on macOS, the AppImage on Linux. */
export function runningApp(
  platform: Platform,
  execPath: string,
  env: Record<string, string | undefined>,
): string | null {
  if (platform === 'darwin') return resolve(execPath, '..', '..', '..')
  return platform === 'linux' ? (env.APPIMAGE ?? null) : null
}

/** Copies the app out of the disk image, and checks that it is this app, whole and `version`. */
async function stageBundle(image: string, folder: string, version: string): Promise<string> {
  const staged = join(folder, STAGED)
  await removeAll(staged)
  await mkdir(staged, { recursive: true })
  const mount = await mkdtemp(join(folder, 'mount-'))
  let bundle: string
  try {
    await execFile('/usr/bin/hdiutil', [
      'attach',
      image,
      '-nobrowse',
      '-readonly',
      '-noautoopen',
      '-mountpoint',
      mount,
    ])
    try {
      const name = (await readdir(mount)).find((entry) => entry.endsWith('.app'))
      if (!name) throw new Error(`${basename(image)} holds no app`)
      bundle = join(staged, name)
      await execFile('/usr/bin/ditto', [join(mount, name), bundle])
    } finally {
      await execFile('/usr/bin/hdiutil', ['detach', mount, '-force'])
    }
  } finally {
    await rm(mount, { recursive: true, force: true })
  }
  const plist = join(bundle, 'Contents', 'Info.plist')
  const read = async (key: string): Promise<string> =>
    (await execFile('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist])).stdout.trim()
  const [id, found] = [await read('CFBundleIdentifier'), await read('CFBundleVersion')]
  if (id !== APP_ID || found !== version) {
    throw new Error(`${basename(image)} holds ${id} ${found}, not ${APP_ID} ${version}`)
  }
  await execFile('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle])
  return bundle
}

/** Readies the downloaded file, so installing it as the app quits takes no time. */
export async function prepareUpdate(options: {
  platform: Platform
  file: string
  folder: string
  version: string
  target: string | null
}): Promise<PreparedUpdate> {
  const { platform, file, folder, version, target } = options
  if (platform === 'win32') return { version, file, staged: null, target: null }
  if (!target) throw new Error('Nothing says where the app is')
  await access(dirname(target), constants.W_OK)
  if (platform === 'darwin') {
    return { version, file, staged: await stageBundle(file, folder, version), target }
  }
  await chmod(file, 0o755)
  return { version, file, staged: file, target }
}

/** Renames, or copies beside the target first when they are on two volumes. */
function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    copyFileSync(from, `${to}.new`)
    renameSync(`${to}.new`, to)
    rmSync(from, { force: true })
  }
}

/**
 * Puts the staged app in the place of the running one. Synchronous, as it runs while the app
 * quits. The bundle replaced is kept until the next start, and goes back when the new one cannot
 * take its place.
 */
export function replaceApp({ staged, target }: PreparedUpdate, folder: string): void {
  if (!staged || !target) throw new Error('No app is ready to replace this one')
  if (!staged.endsWith('.app')) return moveFile(staged, target)
  const replaced = join(folder, REPLACED)
  execFileSync(RM, ['-rf', replaced])
  renameSync(target, replaced)
  try {
    renameSync(staged, target)
  } catch (error) {
    renameSync(replaced, target)
    throw error
  }
}

const DOWNLOADED = /^[A-Za-z]+-([\d.]+)-.*\.(?:dmg|exe)(?:\.part)?$/

/**
 * Removes what earlier updates left, but not a downloaded file of a version newer than `current`,
 * nor one that was cut off; run at start, when nothing is prepared.
 */
export async function cleanUpdates(folder: string, current: string): Promise<void> {
  const entries = await readdir(folder).catch(() => [])
  for (const entry of entries) {
    const version = DOWNLOADED.exec(entry)?.[1]
    const done = version !== undefined && compareReleaseVersions(version, current) <= 0
    const unknown = version === undefined && entry.endsWith('.part')
    if (!done && !unknown && entry !== STAGED && entry !== REPLACED) continue
    await removeAll(join(folder, entry))
  }
}
