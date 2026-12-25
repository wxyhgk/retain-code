import { Exchange01Icon, FolderFileStorageIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { DropdownMenuItem } from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { MenuGlyph } from '@renderer/features/shell'
import { errorMessage } from '@renderer/lib/host'
import { chooseHandoff, openHandoffDialog } from '@renderer/stores/handoff'

/** Makes a file of a session for someone else to go on with. */
export function GiveMenuItem({ sessionId, name }: { sessionId: string; name: string }) {
  const { t } = useTranslation('share')
  return (
    <DropdownMenuItem onClick={() => openHandoffDialog({ kind: 'give', sessionId, name })}>
      <MenuGlyph icon={Exchange01Icon} />
      {t('handoff.give.menu')}
    </DropdownMenuItem>
  )
}

/** Opens such a file, beside importing sessions of other tools. */
export function OpenHandoffMenuItem() {
  const { t } = useTranslation('share')
  return (
    <DropdownMenuItem
      onClick={() => void chooseHandoff().catch((error: unknown) => toast(errorMessage(error)))}
    >
      <MenuGlyph icon={FolderFileStorageIcon} />
      {t('handoff.take.menu')}
    </DropdownMenuItem>
  )
}
