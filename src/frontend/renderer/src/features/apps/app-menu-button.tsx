import { MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AppSummary } from '@shared/mini-apps'
import { Dropdown } from '@renderer/components/affect/app-shell'
import { Glyph } from '@renderer/features/shell/glyph'
import { useAppMenu, type AppActions } from './app-menu'

/** More: everything the user can do with the app. */
export function AppMenuButton({
  hostId,
  app,
  actions,
}: {
  hostId: string | null
  app: AppSummary
  actions: AppActions
}) {
  const { t } = useTranslation('apps')
  const items = useAppMenu(hostId, app, actions)
  return (
    <Dropdown
      align="end"
      items={items}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="kp-tool app-region-no-drag"
          aria-label={t('open.more', { name: app.manifest.name })}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          <Glyph icon={MoreHorizontalIcon} size={16} />
        </button>
      )}
    />
  )
}
