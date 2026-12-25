import { useState } from 'react'
import { InformationCircleIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ThreadState } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import { isGuest } from '@renderer/lib/guest'
import { errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { signatureOf } from '../thread-items'
import { isCompletedImageGenerationTool } from './row-pictures'

/**
 * Whether the turn that `endId` ends is the thread's latest and stopped on a tool call, with no
 * word after it. A card, such as a question, a plan or an artifact, concludes a turn as words do,
 * and so do a generated picture and a request you turned down.
 */
function stoppedOnWork(state: ThreadState | null | undefined, endId: string): boolean {
  if (!state || state.session.origin !== 'user') return false
  const end = state.byId[endId]
  if (end?.kind !== 'turn_end' || end.stopReason !== 'end_turn') return false
  const { status } = state.session
  if (status !== 'ready' && status !== 'closed') return false
  const { order, byId } = state
  const signature = signatureOf(state)
  let i = order.length - 1
  // Notices and cards may follow the end; a message or more work makes the turn an earlier one.
  for (; i >= 0 && order[i] !== endId; i--) if (!'oid'.includes(signature[i]!)) return false
  for (i--; i >= 0; i--) {
    const entry = byId[order[i]!]
    switch (signature[i]) {
      case 'h':
      case 'i':
      case 'd':
      case 'n':
      case 'm':
      case 'p':
        continue
      case 'a':
        if (entry?.kind === 'agent' && !entry.markdown.trim() && entry.attachments.length === 0)
          continue
        return false
      case 'g':
      case 't':
        return !isCompletedImageGenerationTool(entry)
      case 'r': {
        const result = entry?.kind === 'tool' ? entry.permissionResult : null
        return !(typeof result === 'object' && result?.kind.startsWith('reject'))
      }
      default:
        return false
    }
  }
  return false
}

/**
 * Under a turn that ended on its own without saying what came of its work: a quiet line with a
 * button that asks for it. After RetainNote's notice of a turn with nothing said.
 */
export function NoConclusion({ sessionId, endId }: { sessionId: string; endId: string }) {
  const { t } = useTranslation('session')
  const silent = useThreadsStore((s) => stoppedOnWork(s.replicas[sessionId]?.state, endId))
  // Background work that will start a turn of its own has yet to say what came of it.
  const working = useSessionsStore((s) => !!s.byId[sessionId]?.stillRunning?.reportsBack)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!silent || working || isGuest()) return null
  const ask = () => {
    setSending(true)
    setError(null)
    // Held after a success: the line goes once the turn that starts reaches the replica.
    host('sessions.queue', {
      sessionId,
      content: [{ type: 'text', text: t('noConclusion.prompt') }],
      ...(i18n.language && { language: i18n.language }),
    })
      .then(({ itemId }) => {
        if (itemId !== null) setSending(false)
      })
      .catch((reason: unknown) => {
        setError(errorMessage(reason))
        setSending(false)
      })
  }
  return (
    <div className="flex min-h-control min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <HugeiconsIcon
        icon={InformationCircleIcon}
        strokeWidth={1.9}
        aria-hidden
        className="size-3.5 shrink-0"
      />
      <span className="min-w-0">{t('noConclusion.title')}</span>
      <Button size="xs" variant="outline" disabled={sending} onClick={ask}>
        {t('noConclusion.ask')}
      </Button>
      {error && <span className="min-w-0 text-danger wrap-anywhere">{error}</span>}
    </div>
  )
}
