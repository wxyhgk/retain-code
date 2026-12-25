import { Share08Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { DropdownMenuItem } from '@renderer/components/ui/dropdown-menu'
import { MenuGlyph } from '@renderer/features/shell'
import { openShareDialog, type Sharing } from '@renderer/stores/guest-shares'

/** Opens the share dialog from the menu of a session or a project. */
export function ShareMenuItem({
  disabled = false,
  target,
  name,
}: Sharing & { disabled?: boolean }) {
  const { t } = useTranslation('share')
  return (
    <DropdownMenuItem disabled={disabled} onClick={() => openShareDialog({ target, name })}>
      <MenuGlyph icon={Share08Icon} />
      {t('menu')}
    </DropdownMenuItem>
  )
}
