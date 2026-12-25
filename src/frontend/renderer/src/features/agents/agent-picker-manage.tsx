import { SettingsGlyph } from '@renderer/features/account/avatar'
import { isGuest } from '@renderer/lib/guest'

/** The way from the agent menu to its settings, which a guest has none of. */
export function ManageButton({
  label,
  onPoint,
  onClick,
}: {
  label: string
  onPoint: (target: HTMLButtonElement, label: string) => void
  onClick: () => void
}) {
  if (isGuest()) return null
  return (
    <button
      type="button"
      aria-label={label}
      className="kettu-agent-picker__agent kettu-agent-picker__manage"
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') onPoint(e.currentTarget, label)
      }}
      onClick={onClick}
    >
      <SettingsGlyph />
    </button>
  )
}
