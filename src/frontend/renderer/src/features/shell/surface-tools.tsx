import type { ReactNode } from 'react'
import { PaneIcon } from './panel-button'
import { toolOf, type SurfaceItem } from './surface-item'
import { SURFACE_ICON, type SurfaceRow } from './surface-rows'

/** Always on the bar where they can open, in this order; the others join while they are open. */
const FIXED = ['files', 'git', 'terminal', 'browser', 'discussion'] as const

export interface SurfaceTool {
  id: string
  label: string
  icon: ReactNode
  /** The tabs it has open. */
  items: SurfaceItem[]
  /** Leaves the bar once closed, which its menu offers. */
  closable: boolean
}

const isFixed = (id: string) => FIXED.some((fixed) => fixed === id)

/** The bar's tools: the fixed ones, then those with something open or in use, in the list's order. */
export function surfaceTools(
  rows: readonly SurfaceRow[],
  items: readonly SurfaceItem[],
  terminalOnBar: boolean,
): SurfaceTool[] {
  const open = new Map<string, SurfaceItem[]>()
  for (const item of items) {
    const id = toolOf(item.kind, item.key)
    const own = open.get(id)
    if (own) own.push(item)
    else open.set(id, [item])
  }
  const tools: SurfaceTool[] = []
  const ordered = [
    ...FIXED.flatMap((id) => rows.filter((row) => row.id === id)),
    ...rows.filter((row) => !isFixed(row.id)),
  ]
  for (const row of ordered) {
    const own = open.get(row.id) ?? []
    open.delete(row.id)
    const fixed = isFixed(row.id) && !row.off && (row.id !== 'terminal' || terminalOnBar)
    if (!fixed && !row.live && own.length === 0) continue
    tools.push({
      id: row.id,
      label: row.label,
      icon: <PaneIcon icon={SURFACE_ICON[row.id]} size={16} />,
      items: own,
      closable: !isFixed(row.id) && own.length === 1,
    })
  }
  // Panes of plugins, apps, and what a read-only session shows without being able to open it.
  for (const [id, own] of open) {
    const first = own[0]!
    tools.push({ id, label: first.name, icon: first.icon, items: own, closable: own.length === 1 })
  }
  return tools
}
