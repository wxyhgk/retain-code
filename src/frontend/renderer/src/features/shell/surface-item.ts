import type { ReactNode } from 'react'
import type { SurfaceControl } from '@shared/control'
import type { TabKind } from '@renderer/stores/surface-tabs'
import type { TerminalState } from '@renderer/stores/terminals'
import type { DocTab } from '@renderer/stores/view'

type Tone = 'fox' | 'live' | 'info' | 'warning' | 'neutral' | 'danger'

/** One tab of the side panel, whatever its kind. */
export interface SurfaceItem {
  key: string
  kind: TabKind
  id: string
  name: string
  /** What tells two tabs of one name apart: the folder of a file. */
  note: string
  /** The preview tab, in italics, which the next single click in a list replaces. */
  preview: boolean
  /** What a file, diff or artifact tab shows. */
  doc: DocTab | null
  /** The tooltip: the name, then what the tab is doing or who uses it. */
  title: string
  selected: boolean
  /** Who uses it in the turn that runs, drawn on the whole tab. */
  control: Exclude<SurfaceControl['kind'], 'idle'> | null
  icon: ReactNode
  /** A mark after the name: new output, a password prompt, a run, a device's state. */
  dot: { tone: Tone; label: string } | null
  /** A terminal's exit code once its shell exited. */
  code: number | null
  /** How many of the board's sub-agents wait for the user. */
  needs: number
  /** A browser tab released to save memory. */
  dim: boolean
  terminal: TerminalState | null
  /** The session's agent, which a terminal or tab the user opened can be shared with. */
  agent: string
  /** A terminal or tab the user opened that the agent may use, which the menu can take back. */
  shared: boolean
}

/**
 * The tool of the side panel's bar a tab belongs to. A diff and the branch graph are Git's and an
 * artifact is the Artifacts tool's; a plugin's pane and an app are tools of their own.
 */
export function toolOf(kind: TabKind, key: string): string {
  if (kind === 'file') return 'files'
  if (kind === 'diff' || kind === 'gitGraph') return 'git'
  if (kind === 'artifact') return 'artifacts'
  return kind === 'plugin' || kind === 'app' ? key : kind
}
