import { FILE_EDITOR_LIMITS } from '@shared/file-editors'
import { useFileEditors, type FileEditor } from '@renderer/stores/file-editors'
import type { OpenFile } from '@renderer/stores/files'

/** The editors that can open the file, and the one it opens in, if it is not Kettu's own. */
export function useEditorOf(
  projectPath: string,
  file: OpenFile,
): { editors: FileEditor[]; editor: FileEditor | null; pending: boolean } {
  const { content } = file
  const {
    editors: all,
    chosen,
    pending,
  } = useFileEditors(
    file.root ?? projectPath,
    file.relativePath ?? file.path,
    content,
    !!file.agent,
  )
  const opens = (editor: FileEditor) =>
    editor.content === 'text'
      ? content?.kind === 'text'
      : !!content &&
        !file.agent &&
        (content.kind !== 'too-large' || content.size <= FILE_EDITOR_LIMITS.bytes)
  const editors = all.filter(opens)
  const shown = chosen && opens(chosen) && file.line === null ? chosen : null
  return { editors, editor: shown, pending }
}
