// Which of an app's dialogs is open, one for the window, and the wish to start a new app.

import { create } from 'zustand'
import { openApps } from '@renderer/stores/view'

export type AppDialog =
  | {
      kind: 'errors' | 'logs' | 'checkpoints' | 'permissions' | 'remove'
      hostId: string | null
      appId: string
    }
  | { kind: 'create'; hostId: string | null }

interface AppDialogStore {
  dialog: AppDialog | null
  /** Goes up each time New app is chosen, for the page to put the caret in its field. */
  newAsked: number
}

export const useAppDialog = create<AppDialogStore>()(() => ({ dialog: null, newAsked: 0 }))

export const openAppDialog = (dialog: AppDialog | null): void => useAppDialog.setState({ dialog })

/** New app: the Apps page with the caret where the user says what they want. */
export function askNewApp(): void {
  openApps()
  useAppDialog.setState((s) => ({ newAsked: s.newAsked + 1 }))
}
