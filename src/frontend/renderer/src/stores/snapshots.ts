// The snapshot dialog: which session it is about, kept while it closes.

import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'

interface SnapshotsStore {
  summary: SessionSummary | null
  open: boolean
}

export const useSnapshotsStore = create<SnapshotsStore>()(() => ({ summary: null, open: false }))

export function openSnapshotDialog(summary: SessionSummary): void {
  useSnapshotsStore.setState({ summary, open: true })
}

export function closeSnapshotDialog(): void {
  useSnapshotsStore.setState({ open: false })
}
