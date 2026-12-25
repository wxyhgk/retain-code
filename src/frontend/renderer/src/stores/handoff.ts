// Handing a session to someone else and taking one: which of its dialogs is open, and how far the
// host is with the work.

import { create } from 'zustand'
import {
  HANDOFF_EXTENSION,
  HANDOFF_LIMITS,
  type HandoffProgress,
  type HandoffStage,
} from '@shared/handoff'
import { randomId } from '@shared/random-id'
import { host } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'

export type HandoffAsk =
  /** A file of a session, for the owner to save. */
  | { kind: 'give'; sessionId: string; name: string }
  /** The same for a guest, saved by their browser. */
  | { kind: 'fetch'; sessionId: string; name: string }
  /** A file to open. */
  | { kind: 'take'; path: string }

interface HandoffStore {
  /** What the dialog is about; kept while it closes. */
  ask: HandoffAsk | null
  open: boolean
  /** Told apart from one opened before about the same. */
  number: number
  /** Work runs that a press beside the dialog must not end. */
  busy: boolean
  progress: HandoffProgress | null
}

export const useHandoffStore = create<HandoffStore>()(() => ({
  ask: null,
  open: false,
  number: 0,
  busy: false,
  progress: null,
}))

export function openHandoffDialog(ask: HandoffAsk): void {
  if (useHandoffStore.getState().busy) return
  useHandoffStore.setState((s) => ({
    ask,
    open: true,
    number: s.number + 1,
    busy: false,
    progress: null,
  }))
}

export function closeHandoffDialog(): void {
  useHandoffStore.setState({ open: false, busy: false })
}

/** Asks for a file to open, and opens it. */
export async function chooseHandoff(): Promise<void> {
  const path = await window.kettu.dialogs.openHandoff()
  if (path !== null) openHandoffDialog({ kind: 'take', path })
}

/** Opens a dropped file that is a handoff; false for anything else. */
export function takeDroppedHandoff(files: readonly File[]): boolean {
  const [file] = files
  if (isWeb || files.length !== 1 || !file?.name.toLowerCase().endsWith(`.${HANDOFF_EXTENSION}`)) {
    return false
  }
  const path = window.kettu.dialogs.droppedPath(file)
  if (path === null) return false
  openHandoffDialog({ kind: 'take', path })
  return true
}

export function receiveHandoffProgress(progress: HandoffProgress): void {
  useHandoffStore.setState({ progress })
}

export const newHandoffId = (): string => `h-${randomId()}`

/** Stops the host's work of that id, or has it forget the file. */
export function dropHandoff(id: string): void {
  void host('handoff.drop', { id }).catch(() => {})
}

/** The stage of the work of that id, and the percent done where the host can tell. */
export function useHandoffProgress(id: string): { stage: HandoffStage; percent: number | null } {
  const progress = useHandoffStore((s) => (s.progress?.id === id ? s.progress : null))
  return {
    stage: progress?.stage ?? 'conversation',
    percent: progress?.total ? (progress.done / progress.total) * 100 : null,
  }
}

const RETRIES = 10
const RETRY_MS = 2000
/** Failures of the connection, which comes back by itself. */
const PASSING = new Set(['unavailable', 'host_restarted', 'host_offline', 'timeout'])

export function connectionLost(error: unknown): boolean {
  const { code } = (error ?? {}) as { code?: unknown }
  return typeof code === 'string' && PASSING.has(code)
}

/** A guest's page starts again when their rights change, which cuts a download off without a word. */
const FETCHING_KEY = 'kettu.handoff.fetching'

export function setFetching(fetching: boolean): void {
  useHandoffStore.setState({ busy: fetching })
  try {
    if (fetching) sessionStorage.setItem(FETCHING_KEY, '1')
    else sessionStorage.removeItem(FETCHING_KEY)
  } catch {
    // Without storage the page only says less.
  }
}

/** Whether the page started again in the middle of a download; true once. */
export function fetchWasCut(): boolean {
  try {
    const cut = !useHandoffStore.getState().busy && sessionStorage.getItem(FETCHING_KEY) !== null
    if (cut) sessionStorage.removeItem(FETCHING_KEY)
    return cut
  } catch {
    return false
  }
}

/** Reads a kept file part by part, going on where it was after the connection broke off. */
export async function fetchHandoff(
  id: string,
  signal: AbortSignal,
  progress: (done: number, total: number) => void,
): Promise<Blob> {
  const parts: Blob[] = []
  let done = 0
  let failed = 0
  for (;;) {
    signal.throwIfAborted()
    try {
      const { data, size } = await host('handoff.read', {
        id,
        offset: done,
        length: HANDOFF_LIMITS.chunk,
      })
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
      failed = 0
      done += bytes.length
      // As blobs the browser may keep them on disk, which a large file needs.
      parts.push(new Blob([bytes]))
      progress(done, size)
      if (done >= size || bytes.length === 0) {
        return new Blob(parts, { type: 'application/octet-stream' })
      }
    } catch (error) {
      if (!connectionLost(error) || ++failed > RETRIES) throw error
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  }
}
