// What this computer shares with guests, for the share dialog and the mark on a shared session.

import { create } from 'zustand'
import type { NewInvite, Share, ShareTarget } from '@shared/remote/share'
import type { ShareAnswer, ShareCall, ShareState } from '@shared/remote/share-control'
import { isWeb } from '@renderer/lib/platform'

export interface Sharing {
  target: ShareTarget
  /** What it is called, as the dialog's title says it. */
  name: string
}

/** An invitation just made. Its links and password are shown once and kept nowhere else. */
export interface MadeInvite extends NewInvite {
  password: string
}

interface GuestSharesStore extends ShareState {
  /** What the share dialog is about; kept while it closes. */
  sharing: Sharing | null
  open: boolean
}

export const useGuestSharesStore = create<GuestSharesStore>()(() => ({
  on: false,
  shares: [],
  sharing: null,
  open: false,
}))

const receive = ({ on, shares }: ShareState): void => useGuestSharesStore.setState({ on, shares })

/** Reads what is shared and follows it; only the computer itself shares, never a paired page. */
export function initGuestShares(): void {
  if (isWeb) return
  window.kettu.remote.onShares(receive)
  void shareCall({ do: 'list' }).catch(() => {})
}

export async function shareCall(call: ShareCall): Promise<ShareAnswer> {
  const answer = await window.kettu.remote.share(call)
  receive(answer)
  return answer
}

export function openShareDialog(sharing: Sharing): void {
  useGuestSharesStore.setState({ sharing, open: true })
  void shareCall({ do: 'list' }).catch(() => {})
}

export function closeShareDialog(): void {
  useGuestSharesStore.setState({ open: false })
}

const isOf = (share: Share, target: ShareTarget): boolean =>
  target.kind === 'session'
    ? share.target.kind === 'session' && share.target.sessionId === target.sessionId
    : share.target.kind === 'project' && share.target.projectPath === target.projectPath

export function useShareOf(target: ShareTarget): Share | null {
  return useGuestSharesStore((s) => s.shares.find((share) => isOf(share, target)) ?? null)
}
