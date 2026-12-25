import { useTranslation } from 'react-i18next'

/**
 * Someone else's place in what this window shows: a short line in their color at its left edge,
 * with their name when pointed at. `row` moves it aside of the others at the same place.
 */
export function PersonMark({
  name,
  color,
  top,
  row = 0,
}: {
  name: string
  color: string
  top: number
  row?: number
}) {
  const { t } = useTranslation('share')
  const label = t('presence.reads', { name })
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="person-mark"
      style={{ transform: `translate(${row * -5}px, ${top}px)`, backgroundColor: color }}
    />
  )
}
