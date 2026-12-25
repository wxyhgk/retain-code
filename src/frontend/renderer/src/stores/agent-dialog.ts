// The dialog that takes a guest's own coding agent into the share they opened.

import { create } from 'zustand'

export const useAgentDialogStore = create<{ open: boolean }>()(() => ({ open: false }))

export function setAgentDialog(open: boolean): void {
  useAgentDialogStore.setState({ open })
}
