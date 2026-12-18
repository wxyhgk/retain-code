import type { AppSummary } from '@shared/mini-apps'
import { Glyph } from '@renderer/features/shell/glyph'
import { APPS_ICON } from './icon'
import './apps.css'

/** The emoji an app's manifest gives, or null when it gives something else, such as a path. */
function emojiOf(app: AppSummary | null): string | null {
  const icon = app?.manifest.icon?.trim()
  if (!icon || icon.length > 12 || /[\s\w/.\\]/.test(icon)) return null
  return icon
}

/** An app's mark: the emoji its manifest gives, else the glyph of apps. */
export function AppIcon({ app, size }: { app: AppSummary | null; size: number }) {
  const emoji = emojiOf(app)
  return (
    <span
      aria-hidden
      className="k-app-icon"
      style={{ width: size, height: size, fontSize: size * 0.9 }}
    >
      {emoji ?? <Glyph icon={APPS_ICON} size={size} />}
    </span>
  )
}

/** The mark on its tile, as a card and an app's own states show it. */
export function AppTile({ app, large }: { app: AppSummary | null; large?: boolean }) {
  return (
    <span className="k-app-tile" data-large={large || undefined}>
      <AppIcon app={app} size={large ? 24 : 20} />
    </span>
  )
}
