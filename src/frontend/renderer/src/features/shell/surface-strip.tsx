import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Cancel01Icon, MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneIcon } from './panel-button'
import type { SurfaceItem } from './surface-item'
import type { SurfaceTool } from './surface-tools'
import { TabMark } from './tab-mark'

// The side panel's bar: one icon for each tool, always in the same place, as Orca's right sidebar
// has them (https://github.com/stablyai/orca). What a tool has open is in the row under it.

/** How many buttons of the bar fit, measured from the room its row leaves it. */
function useFitting(count: number) {
  const ref = useRef<HTMLDivElement>(null)
  const [fits, setFits] = useState(count)
  useLayoutEffect(() => {
    const bar = ref.current
    if (!bar) return
    const measure = () => {
      const button = bar.querySelector<HTMLElement>('.kp-tool')
      if (!button || bar.clientWidth === 0) return
      const gap = Number.parseFloat(getComputedStyle(bar).columnGap) || 0
      setFits(Math.max(1, Math.floor((bar.clientWidth + gap) / (button.offsetWidth + gap))))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [count])
  return { ref, fits }
}

export function SurfaceStrip({
  tools,
  active,
  onPick,
  onClose,
  children,
}: {
  tools: readonly SurfaceTool[]
  /** The tool the panel shows. */
  active: string | null
  onPick: (tool: SurfaceTool) => void
  onClose: (item: SurfaceItem) => void
  /** The button after the tools. */
  children: ReactNode
}) {
  const { t } = useTranslation(['shell', 'common'])
  // One place is the button's after the tools, and one more goes to the menu of those cut off.
  const { ref, fits } = useFitting(tools.length)
  const room = fits - 1
  let shown = [...tools]
  if (tools.length > room) {
    shown = tools.slice(0, Math.max(1, room - 1))
    const current = tools.find((tool) => tool.id === active)
    if (current && !shown.includes(current)) shown[shown.length - 1] = current
  }
  const rest = tools.filter((tool) => !shown.includes(tool))
  return (
    <div
      ref={ref}
      role="tablist"
      aria-label={t('shell:surfaces.tools')}
      data-surface-strip=""
      className="kp-strip"
    >
      {shown.map((tool) => (
        <StripButton
          key={tool.id}
          tool={tool}
          selected={tool.id === active}
          onPick={() => onPick(tool)}
          onClose={tool.closable ? () => onClose(tool.items[0]!) : null}
        />
      ))}
      {rest.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                aria-label={t('shell:surfaces.moreTools')}
                title={t('shell:surfaces.moreTools')}
                className="kp-tool app-region-no-drag"
              />
            }
          >
            <PaneIcon icon={MoreHorizontalIcon} size={16} />
            {rest.some((tool) => markOf(tool)) && (
              <span aria-hidden className="kp-strip__mark" data-tone="fox" />
            )}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {rest.map((tool) => (
              <DropdownMenuItem key={tool.id} onClick={() => onPick(tool)}>
                {tool.icon}
                <span className="truncate">{tool.label}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {children}
    </div>
  )
}

/** What the tool's tabs ask of the user while another tool shows. */
function markOf(tool: SurfaceTool): { tone: string; label: string } | null {
  const needs = tool.items.find((item) => item.needs > 0)
  if (needs) return { tone: 'fox', label: needs.title }
  return tool.items.find((item) => item.dot)?.dot ?? null
}

function StripButton({
  tool,
  selected,
  onPick,
  onClose,
}: {
  tool: SurfaceTool
  selected: boolean
  onPick: () => void
  onClose: (() => void) | null
}) {
  const { t } = useTranslation('common')
  const control = tool.items.find((item) => item.control)?.control ?? null
  const mark = selected ? null : markOf(tool)
  return (
    <ContextMenu disabled={!onClose}>
      <ContextMenuTrigger className="contents">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                role="tab"
                aria-selected={selected}
                aria-label={mark ? `${tool.label} \u00b7 ${mark.label}` : tool.label}
                data-surface-tool={tool.id}
                data-control={control ?? undefined}
                onClick={onPick}
                onAuxClick={(event) => event.button === 1 && onClose?.()}
                className="kp-tool app-region-no-drag"
              />
            }
          >
            <TabMark icon={tool.icon} control={control} />
            {mark && <span aria-hidden className="kp-strip__mark" data-tone={mark.tone} />}
          </TooltipTrigger>
          <TooltipContent>{tool.label}</TooltipContent>
        </Tooltip>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={() => onClose?.()}>
          <PaneIcon icon={Cancel01Icon} size={16} />
          {t('actions.close')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
