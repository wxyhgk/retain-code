import { NOTE_QUOTE_CHARS } from '@shared/discussion'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { errorMessage } from '@renderer/lib/host'
import { discussPassage, postNote, writeNoteText } from '@renderer/stores/discussion'
import { toggleSidePane } from '@renderer/stores/view'

/**
 * Says something about lines of a file beside the session. The file stays on screen; what could
 * not be sent waits in the discussion's box.
 */
export function discussLines(
  sessionId: string,
  { path, range, text }: { path: string; range: [number, number]; text: string },
  projectPath: string,
  comment: string,
): void {
  const quote = text.slice(0, NOTE_QUOTE_CHARS) || path
  const anchor = { kind: 'file' as const, projectPath, path, lines: range, quote }
  postNote(sessionId, comment, anchor).then(
    () =>
      toast(i18n.t('share:discussion.sent'), {
        label: i18n.t('share:held.open'),
        onClick: () => toggleSidePane(sessionId, 'discussion', true),
      }),
    (error: unknown) => {
      toast(errorMessage(error))
      writeNoteText(sessionId, comment)
      discussPassage(sessionId, anchor)
    },
  )
}
