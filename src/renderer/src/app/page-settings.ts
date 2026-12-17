// A web page keeps its window's own settings in its browser, out of its hosts' reach. A host whose
// session the page shows asks here, so that its agents can read and change them too.

import type { SettingsPatch } from '@shared/settings'
import { browserSettings } from '@shared/remote/host-admin'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'

export async function answerPageSettings(
  hostId: string | null,
  callId: string,
  patch: SettingsPatch | null,
): Promise<void> {
  if (!isWeb) return
  const { settings } = window.kettu
  const answer = async (): Promise<{ settings: SettingsPatch | null; error?: string }> => {
    try {
      // Only what the browser keeps: a host sets nothing of another one through the page.
      if (patch) await settings.update(browserSettings(patch))
      return { settings: browserSettings(await settings.get()) }
    } catch (error) {
      return { settings: null, error: errorMessage(error) }
    }
  }
  await hostAt(hostId, 'settings.pageAnswer', { callId, ...(await answer()) }).catch(() => {})
}
