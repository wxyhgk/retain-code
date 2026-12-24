import { ArrowDown01Icon, ArrowUp01Icon } from '@hugeicons/core-free-icons'
import { Glyph } from '@renderer/features/shell/glyph'

/**
 * Opens or closes a section of the composer's tray. The arrow says it, so its words are only read
 * out and shown on hover; `more` counts what the closed row leaves out.
 */
export function TrayMore({
  open,
  label,
  more = 0,
  controls,
  onClick,
}: {
  open: boolean
  label: string
  more?: number
  controls?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="ks-more"
      aria-label={label}
      title={label}
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      data-tray-collapse={open ? '' : undefined}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      {more > 0 && <span aria-hidden>+{more}</span>}
      <Glyph icon={open ? ArrowDown01Icon : ArrowUp01Icon} size={12} />
    </button>
  )
}
