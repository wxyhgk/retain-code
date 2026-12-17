import { useEffect, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { DelegateTargetAgent } from '@shared/agent-host'
import { isRankedHarness, permissionModeRank } from '@shared/permission-modes'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTitle } from '@renderer/components/ui/popover'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { rememberOpinions } from '@renderer/stores/second-opinions'
import { useSessionsStore } from '@renderer/stores/sessions'
import { exchange } from './exchange'

/** The most of a question or an answer handed on, so a long one still leaves room to look around. */
const PART_CHARS = 60_000

const cut = (text: string): string =>
  text.length > PART_CHARS ? `${text.slice(0, PART_CHARS)}\n…` : text

/** Ends the fence a quoted text could close early. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}\n${text}\n${fence}`
}

/** The mode that asks before any change; plan mode ends by asking to carry a plan out instead. */
function carefulMode(agent: DelegateTargetAgent): string | undefined {
  const { harnessId } = agent
  if (!isRankedHarness(harnessId)) return undefined
  return agent.modes.find(({ id }) => id !== 'plan' && permissionModeRank(harnessId, id) === 1)?.id
}

/**
 * Asks other agents to judge a reply, or to answer its question without seeing it, each in a
 * session under this one that reports back here. After RetainNote's second opinion.
 */
export function SecondOpinion({
  open,
  onOpenChange,
  anchor,
  sessionId,
  agentIds,
  hostId,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  anchor: RefObject<HTMLElement | null>
  sessionId: string
  agentIds: readonly string[]
  hostId: string | null
}) {
  const { t } = useTranslation('session')
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverContent anchor={anchor} side="top" align="start" className="w-72 gap-2 p-3">
        <PopoverTitle className="text-ui font-medium">{t('secondOpinion.title')}</PopoverTitle>
        <Agents
          sessionId={sessionId}
          agentIds={agentIds}
          hostId={hostId}
          onDone={() => onOpenChange(false)}
        />
      </PopoverContent>
    </Popover>
  )
}

function Agents({
  sessionId,
  agentIds,
  hostId,
  onDone,
}: {
  sessionId: string
  agentIds: readonly string[]
  hostId: string | null
  onDone: () => void
}) {
  const { t } = useTranslation('session')
  const [agents, setAgents] = useState<DelegateTargetAgent[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [asking, setAsking] = useState(false)
  const [task, setTask] = useState<'judge' | 'answer'>('judge')
  const [hasQuestion] = useState(() => !!exchange(sessionId, agentIds)?.question)

  useEffect(() => {
    let gone = false
    host('sessions.delegateAgents', { sessionId }).then(
      (result) => {
        if (gone) return
        const ready = result.agents.filter((agent) => agent.status === 'ready')
        // Another agent's eyes are worth more than the same one's, which still comes fresh.
        ready.sort((a, b) => Number(a.isCurrent) - Number(b.isCurrent))
        setAgents(result.canDelegate ? ready : [])
        const first = ready.find((agent) => !agent.isCurrent)
        if (first) setPicked(new Set([first.id]))
      },
      (reason: unknown) => !gone && setError(errorMessage(reason)),
    )
    return () => {
      gone = true
    }
  }, [sessionId])

  const ask = async (): Promise<void> => {
    const about = exchange(sessionId, agentIds)
    const chosen = agents?.filter((agent) => picked.has(agent.id)) ?? []
    if (!about || chosen.length === 0) return
    setAsking(true)
    const text =
      task === 'answer'
        ? [t('secondOpinion.askSame'), cut(about.question)].join('\n\n')
        : [
            t('secondOpinion.ask'),
            ...(about.question ? [t('secondOpinion.question'), fenced(cut(about.question))] : []),
            t('secondOpinion.answer'),
            fenced(cut(about.answer)),
          ].join('\n\n')
    const asked = await Promise.allSettled(
      chosen.map(async (agent) => {
        const mode = carefulMode(agent)
        const child = await host('sessions.delegate', {
          sessionId,
          agentId: agent.id,
          content: [{ type: 'text', text }],
          title: t(
            task === 'answer' ? 'secondOpinion.sameSessionTitle' : 'secondOpinion.sessionTitle',
            { agent: agent.name },
          ),
          ...(mode && { mode }),
          ...(i18n.language && { language: i18n.language }),
        })
        useSessionsStore.getState().upsert(child)
        return child.id
      }),
    )
    setAsking(false)
    rememberOpinions({
      sessionId,
      entryId: agentIds.at(-1)!,
      childIds: asked.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : [])),
    })
    const failed = asked.filter((result) => result.status === 'rejected')
    if (failed.length === asked.length) {
      setError(errorMessage(failed[0]!.reason))
      return
    }
    onDone()
    toast(
      t('secondOpinion.asked', { count: asked.length - failed.length }),
      undefined,
      failed.length > 0 ? { tone: 'warning', description: errorMessage(failed[0]!.reason) } : {},
    )
  }

  if (!agents) {
    return error ? <p className="text-ui text-danger">{error}</p> : <Skeleton className="h-16" />
  }
  if (agents.length === 0)
    return <p className="text-ui text-secondary">{t('secondOpinion.none')}</p>
  return (
    <>
      {hasQuestion && (
        <Tabs value={task} onValueChange={(next) => setTask(next as 'judge' | 'answer')}>
          <TabsList className="w-full">
            <TabsTrigger value="judge">{t('secondOpinion.judge')}</TabsTrigger>
            <TabsTrigger value="answer">{t('secondOpinion.answerToo')}</TabsTrigger>
          </TabsList>
        </Tabs>
      )}
      <p className="text-meta text-tertiary">
        {t(task === 'answer' ? 'secondOpinion.sameHint' : 'secondOpinion.hint')}
      </p>
      <div className="-mx-1 flex max-h-60 flex-col overflow-y-auto">
        {agents.map((agent) => (
          <label
            key={agent.id}
            className="flex items-center gap-2 rounded-md px-1 py-1.5 text-ui hover:bg-muted"
          >
            <Checkbox
              checked={picked.has(agent.id)}
              onCheckedChange={(on) =>
                setPicked((was) => {
                  const next = new Set(was)
                  if (on) next.add(agent.id)
                  else next.delete(agent.id)
                  return next
                })
              }
            />
            <AgentMark agent={agent.id} size={16} hostId={hostId} />
            <span className="min-w-0 flex-1 truncate">{agent.name}</span>
            {agent.isCurrent && (
              <span className="text-caption text-tertiary">{t('secondOpinion.same')}</span>
            )}
          </label>
        ))}
      </div>
      {error && <p className="text-meta text-danger">{error}</p>}
      <Button
        className="self-end"
        disabled={asking || picked.size === 0}
        onClick={() => void ask()}
      >
        {t('secondOpinion.send', { count: picked.size })}
      </Button>
    </>
  )
}
