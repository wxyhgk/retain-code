import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_INBOX_DIR_NAME, EARLIER_INBOX_DIR_NAME } from '@shared/settings'

/**
 * Where received files go when the settings name no folder. A computer that already has the folder
 * under its earlier name goes on using it, so what it received stays in one place.
 */
export async function defaultInboxDir(home: string = homedir()): Promise<string> {
  const earlier = join(home, 'Downloads', EARLIER_INBOX_DIR_NAME)
  const kept = await stat(earlier).then(
    (stats) => stats.isDirectory(),
    () => false,
  )
  return kept ? earlier : join(home, 'Downloads', DEFAULT_INBOX_DIR_NAME)
}
