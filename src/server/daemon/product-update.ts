// This app's own releases for the daemon: the newest on GitHub, and its package unpacked beside the
// one installed. A package counts once its bytes match the checksum GitHub lists, as for the
// desktop app; tools/daemon/replace.sh then puts it in the place of the one that runs. Kettu's
// install script is not for it: that one writes the service anew and deletes the other versions.

import { execFile as nodeExecFile } from 'node:child_process'
import { access, mkdtemp, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { compareReleaseVersions } from '@shared/updates'
import { latestRelease } from '../../common/node/product-releases'
import { daemonPackageFile, UpdateError } from './update'

const execFile = promisify(nodeExecFile)

const UNPACK_TIMEOUT_MS = 10 * 60_000

export interface DaemonRelease {
  version: string
  fileName: string
  /** Null when the release has no package for this computer, or GitHub lists no checksum of it. */
  sha256: string | null
}

export async function newestDaemonRelease(options: {
  fetch: typeof fetch
  userAgent: string
  platform: NodeJS.Platform
  arch: string
}): Promise<DaemonRelease> {
  const fileName = daemonPackageFile(options.platform, options.arch)
  const release = await latestRelease((url, init) => options.fetch(url, init), options.userAgent)
  if (!release) throw new UpdateError('There is no release yet')
  const file = release.files.find(({ name }) => name === fileName)
  return { version: release.version, fileName, sha256: file?.sha256 ?? null }
}

/** Whether release `a` comes after `b`. */
export const isNewerRelease = (a: string, b: string): boolean => compareReleaseVersions(a, b) > 0

/** Unpacks a package beside the installed versions, so it moves into place with a rename. */
export async function unpackDaemon(
  archive: string,
  versionsDir: string,
): Promise<{ stageDir: string; filePath: string }> {
  const stageDir = await mkdtemp(path.join(versionsDir, '.install.'))
  try {
    await execFile('tar', ['-xzf', archive, '-C', stageDir], { timeout: UNPACK_TIMEOUT_MS })
    const [name] = await readdir(stageDir)
    if (!name) throw new UpdateError('The package is empty')
    const filePath = path.join(stageDir, name)
    await execFile(path.join(filePath, 'bin', 'kettu'), ['--version'], { timeout: 60_000 })
    return { stageDir, filePath }
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/** Whether replace.sh put the daemon back after `version` did not start here. */
export function failedToStart(versionsDir: string, version: string): Promise<boolean> {
  return access(path.join(versionsDir, `.failed-${version}`)).then(
    () => true,
    () => false,
  )
}
