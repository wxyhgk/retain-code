// What an app may use, asked by Kettu and answered by the user. The host keeps the answers and
// checks them; this only says which question this window is to show, one at a time.

import { create } from 'zustand'
import type { AppAsk, AskedPermission } from '@shared/app-ask'
import type { AppPermission } from '@shared/mini-apps'
import { appRequest, receiveApp } from '@renderer/stores/apps'

/** The question the user's own click asked, such as Allow on an app that needs to run commands. */
export const useAskedPermission = create<{ asked: AskedPermission | null }>()(() => ({
  asked: null,
}))

export function askPermission(hostId: string | null, appId: string, permission: AppPermission) {
  useAskedPermission.setState({ asked: { hostId, appId, permission } })
}

export async function answerAsk(ask: AppAsk, allowed: boolean): Promise<void> {
  const { hostId, app, permission } = ask
  try {
    // Closing the user's own question changes nothing, so the host hears no answer.
    if (allowed || ask.waiting) {
      receiveApp(
        hostId,
        await appRequest(hostId, 'apps.allow', { id: app.id, permission, allowed }),
      )
    }
  } finally {
    useAskedPermission.setState({ asked: null })
  }
}
