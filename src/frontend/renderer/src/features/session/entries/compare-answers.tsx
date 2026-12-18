import { useEffect, useState, type ReactNode } from 'react'
import { ArrowUpRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentId, ThreadEntry } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { CopyButton } from '@renderer/features/git/copy-button'
import { Glyph } from '@renderer/features/shell/glyph'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { turnDuration } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { agentName } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { Markdown } from '../markdown'
import { SessionIdContext } from '../media/grants'
import { exchange } from './exchange'

/** What a session's latest turn said after its last work, or before it when it ended on work. */
function lastAnswer(entries: readonly ThreadEntry[]): string {
  const parts: string[] = []
  for (const entry of entries.toReversed()) {
    if (entry.kind === 'agent') {
      if (entry.markdown.trim()) parts.unshift(entry.markdown.trim())
    } else if (entry.kind === 'user' && !entry.steered) break
    else if (parts.length > 0 && (entry.kind === 'tool' || entry.kind === 'thought')) break
  }
  return parts.join('\n\n')
}

/**
 * A reply and what the agents asked about it answered: side by side, or a tab each in a narrow
 * window. After RetainNote's side-by-side comparison.
 */
export function CompareAnswers({
  open,
  onOpenChange,
  sessionId,
  agentIds,
  agentId,
  hostId,
  opinionIds,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  agentIds: readonly string[]
  agentId: AgentId
  hostId: string | null
  opinionIds: readonly string[]
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(760px,85svh)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(92vw,1280px)]">
        <Answers
          sessionId={sessionId}
          agentIds={agentIds}
          agentId={agentId}
          hostId={hostId}
          opinionIds={opinionIds}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  )
}

function Answers({
  sessionId,
  agentIds,
  agentId,
  hostId,
  opinionIds,
  onClose,
}: {
  sessionId: string
  agentIds: readonly string[]
  agentId: AgentId
  hostId: string | null
  opinionIds: readonly string[]
  onClose: () => void
}) {
  const { t } = useTranslation('session')
  const narrow = useNarrowWindow()
  const [about] = useState(() => exchange(sessionId, agentIds))
  const children = useSessionsStore(
    useShallow((s) => opinionIds.flatMap((id) => (s.byId[id] ? [s.byId[id]] : []))),
  )
  const columns = [
    {
      key: sessionId,
      agentId,
      name: agentName(agentId, hostId),
      view: (heading: ReactNode) => (
        <Column
          heading={heading}
          note={t('compareAnswers.thisReply')}
          sessionId={sessionId}
          text={about?.answer ?? ''}
        />
      ),
    },
    ...children.map((child) => ({
      key: child.id,
      agentId: child.agentId,
      name: agentName(child.agentId, hostId),
      view: (heading: ReactNode) => <Opinion heading={heading} child={child} onClose={onClose} />,
    })),
  ]
  return (
    <>
      <DialogHeader className="gap-1 px-5 pt-4 pb-3 pr-12">
        <DialogTitle>{t('compareAnswers.title')}</DialogTitle>
        {about?.question && (
          <DialogDescription className="line-clamp-2">{about.question}</DialogDescription>
        )}
      </DialogHeader>
      {narrow ? (
        <Tabs defaultValue={sessionId} className="min-h-0 flex-1 gap-0">
          <div className="overflow-x-auto px-5 pb-3">
            <TabsList>
              {columns.map((column) => (
                <TabsTrigger key={column.key} value={column.key}>
                  <AgentMark agent={column.agentId} size={14} hostId={hostId} />
                  {column.name}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {columns.map((column) => (
            <TabsContent
              key={column.key}
              value={column.key}
              className="flex min-h-0 flex-col border-t border-subtle"
            >
              {column.view(null)}
            </TabsContent>
          ))}
        </Tabs>
      ) : (
        <div className="grid min-h-0 flex-1 auto-cols-[minmax(20rem,1fr)] grid-flow-col divide-x divide-border-subtle overflow-x-auto border-t border-subtle">
          {columns.map((column) => (
            <section
              key={column.key}
              aria-label={column.name}
              className="flex min-h-0 min-w-0 flex-col"
            >
              {column.view(
                <>
                  <AgentMark agent={column.agentId} size={16} hostId={hostId} />
                  <h3 className="truncate text-ui font-medium">{column.name}</h3>
                </>,
              )}
            </section>
          ))}
        </div>
      )}
    </>
  )
}

/** One answer under its agent's name; `children` stands in while there is none. */
function Column({
  heading,
  note,
  sessionId,
  text,
  actions,
  children,
}: {
  heading: ReactNode
  note: string | null
  sessionId: string
  text: string
  actions?: ReactNode
  children?: ReactNode
}) {
  const { t } = useTranslation('session')
  return (
    <>
      <header className="flex min-h-11 shrink-0 items-center gap-2 px-4">
        {heading}
        {note && <span className="shrink-0 text-small text-tertiary tabular">{note}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {text && <CopyButton text={text} label={t('replyFooter.copyReply')} />}
          {actions}
        </span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-5 text-ui" data-selectable="">
        {text ? (
          <SessionIdContext value={sessionId}>
            <Markdown markdown={text} />
          </SessionIdContext>
        ) : (
          children
        )}
      </div>
    </>
  )
}

/** What a session asked for its opinion answered, read once its turn is over. */
function Opinion({
  heading,
  child,
  onClose,
}: {
  heading: ReactNode
  child: SessionSummary
  onClose: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const { id, status, updatedAt } = child
  const waiting = status === 'awaiting_permission'
  const running = status === 'running' || status === 'starting'
  const [read, setRead] = useState<{ text: string } | { error: string } | null>(null)
  const [tries, setTries] = useState(0)
  useEffect(() => {
    if (waiting || running) return
    let gone = false
    host('sessions.snapshot', { sessionId: id }).then(
      (snapshot) => !gone && setRead({ text: lastAnswer(snapshot.entries) }),
      (reason: unknown) => !gone && setRead({ error: errorMessage(reason) }),
    )
    return () => {
      gone = true
    }
  }, [id, waiting, running, updatedAt, tries])

  const text = !waiting && !running && read && 'text' in read ? read.text : ''
  return (
    <Column
      heading={heading}
      note={text ? turnDuration(child.lastTurn?.workedMs) : null}
      sessionId={id}
      text={text}
      actions={
        <Button
          variant="quiet"
          size="icon-xs"
          aria-label={t('compareAnswers.open')}
          title={t('compareAnswers.open')}
          onClick={() => {
            onClose()
            openSession(id, child.projectPath)
          }}
        >
          <Glyph icon={ArrowUpRight01Icon} />
        </Button>
      }
    >
      {waiting ? (
        <p className="text-secondary">{t('compareAnswers.waiting')}</p>
      ) : running ? (
        <p className="flex items-center gap-2 text-secondary">
          <Spinner />
          {t('compareAnswers.running')}
        </p>
      ) : !read ? (
        <Skeleton className="h-24" />
      ) : 'error' in read ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-danger wrap-anywhere">{read.error}</p>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setRead(null)
              setTries((n) => n + 1)
            }}
          >
            {t('common:actions.retry')}
          </Button>
        </div>
      ) : child.error ? (
        <p className="text-danger wrap-anywhere">{child.error}</p>
      ) : (
        <p className="text-secondary">{t('compareAnswers.none')}</p>
      )}
    </Column>
  )
}
