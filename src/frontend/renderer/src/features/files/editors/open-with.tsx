import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { fileTypeKey } from '@shared/file-editors'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { NO_EDITOR, type FileEditor } from '@renderer/stores/file-editors'
import { useEditorTitle } from './editor-title'

/** The menu that picks what files of this type open with, named by what this one is open in. */
export function OpenWith({
  path,
  editors,
  active,
  onPick,
}: {
  path: string
  editors: FileEditor[]
  active: FileEditor | null
  onPick: (key: string) => void
}) {
  const { t } = useTranslation('files')
  const titleOf = useEditorTitle()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="kp-btn kp-btn--sm app-region-no-drag"
            aria-label={t('editors.openWith', { type: fileTypeKey(path) })}
          />
        }
      >
        {titleOf(active)}
        <PaneIcon icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            {t('editors.openWith', { type: fileTypeKey(path) })}
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={active?.key ?? NO_EDITOR}
            onValueChange={(key: string) => onPick(key)}
          >
            <DropdownMenuRadioItem value={NO_EDITOR} closeOnClick>
              {titleOf(null)}
            </DropdownMenuRadioItem>
            {editors.map((editor) => (
              <DropdownMenuRadioItem key={editor.key} value={editor.key} closeOnClick>
                <span className="min-w-0 flex-1 truncate">{titleOf(editor)}</span>
                {editor.plugin && (
                  <span className="max-w-24 truncate text-xs text-tertiary">{editor.plugin}</span>
                )}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
