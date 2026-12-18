import { useTranslation } from 'react-i18next'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import type { FileEditor } from '@renderer/stores/file-editors'

/** Names an editor in the language shown; null is Kettu's own viewer or text editor. */
export function useEditorTitle(): (editor: FileEditor | null) => string {
  const { t, i18n } = useTranslation('files')
  return (editor) =>
    !editor
      ? t('editors.kettu')
      : editor.builtin
        ? t(`editors.builtin.${editor.builtin}`)
        : languageText(editor.title, i18n.language)
}
