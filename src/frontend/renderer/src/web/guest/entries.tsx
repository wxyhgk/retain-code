// The entries of a session as its guests see them.

import { memo, useState } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { GuestAuthor, GuestDiff, GuestEntry } from '@shared/guest'
import { Button } from '@renderer/components/ui/button'
import { clockTime } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useGuestViewStore } from '@renderer/stores/guest-view'
import { whyOf, type GuestClient } from './client'
import { Reply } from './reply'

type EntryOf<K extends GuestEntry['kind']> = Extract<GuestEntry, { kind: K }>

export const EntryRow = memo(function EntryRow({
  client,
  entry,
}: {
  client: GuestClient
  entry: GuestEntry
}) {
  switch (entry.kind) {
    case 'user':
      return <UserRow entry={entry} />
    case 'agent':
      return <Reply markdown={entry.markdown} streaming={entry.streaming} />
    case 'tool':
      return <ToolRow client={client} entry={entry} />
    case 'plan':
      return (
        <ul className="flex flex-col gap-1 rounded-lg bg-subtle px-3 py-2 text-small">
          {entry.items.map(({ text, done }, index) => (
            <li
              key={index}
              className={cn('wrap-anywhere', done && 'text-tertiary line-through')}
              dir="auto"
            >
              {text}
            </li>
          ))}
        </ul>
      )
    case 'notice':
      return (
        <p
          className={cn(
            'text-small wrap-anywhere',
            entry.severity === 'error'
              ? 'text-danger'
              : entry.severity === 'warning'
                ? 'text-warning'
                : 'text-tertiary',
          )}
        >
          {entry.title}
          {entry.description && ` · ${entry.description}`}
        </p>
      )
  }
})

function useAuthor(by: GuestAuthor): string {
  const { t } = useTranslation('share')
  const me = useGuestViewStore((s) => s.welcome?.name)
  if (by.kind === 'owner') return t('guest.owner')
  if (by.kind === 'other') return t('guest.other')
  if (by.name === me) return t('guest.you')
  // A guest who calls themself the owner is not to be taken for them.
  const taken = [t('guest.owner'), t('guest.other'), t('guest.you')]
  const same = taken.some((name) => name.toLowerCase() === by.name.toLowerCase())
  return same ? t('guest.named', { name: by.name }) : by.name
}

function UserRow({ entry }: { entry: EntryOf<'user'> }) {
  const { t } = useTranslation('share')
  const author = useAuthor(entry.by)
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <span className="flex max-w-full min-w-0 gap-1.5 text-caption text-tertiary">
        <b className="min-w-0 truncate font-medium text-secondary" dir="auto">
          {author}
        </b>
        {entry.at !== undefined && <span className="shrink-0">{clockTime(entry.at)}</span>}
      </span>
      <div
        dir="auto"
        className="max-w-[85%] rounded-xl bg-subtle px-3.5 py-2 whitespace-pre-wrap wrap-anywhere select-text"
      >
        {entry.text}
        {entry.attachments > 0 && (
          <span className="block text-small text-tertiary">
            {t('guest.attachments', { count: entry.attachments })}
          </span>
        )}
      </div>
    </div>
  )
}

function ToolRow({ client, entry }: { client: GuestClient; entry: EntryOf<'tool'> }) {
  const { t } = useTranslation('share')
  const [open, setOpen] = useState(false)
  const { input, output, diffs, request, answer, status } = entry
  const detailed = Boolean(input || output || diffs?.some(({ lines }) => lines))
  const said =
    answer?.kind === 'cancelled'
      ? t('guest.cancelled')
      : answer
        ? answer.kind.startsWith('allow')
          ? answer.by
            ? t('guest.allowedBy', { name: answer.by })
            : t('guest.allowed')
          : answer.by
            ? t('guest.refusedBy', { name: answer.by })
            : t('guest.refused')
        : null
  // While a request waits, what it would do shows without a click.
  const expanded = detailed && (open || request !== undefined)
  return (
    <div className="flex min-w-0 flex-col gap-2 text-small">
      <button
        type="button"
        disabled={!detailed}
        aria-expanded={detailed ? expanded : undefined}
        onClick={() => setOpen(!open)}
        className="group flex min-w-0 items-center gap-1.5 rounded-sm text-left text-secondary focus-ring enabled:hover:text-primary"
      >
        <span
          className={cn(
            'min-w-0 truncate',
            (status === 'in_progress' || status === 'pending') && !request && 'animate-pulse',
          )}
          title={entry.title}
        >
          {entry.title}
        </span>
        {(said || status === 'failed') && (
          <span className={cn('shrink-0', said ? 'text-tertiary' : 'text-danger')}>
            {said ?? t('guest.status.failed')}
          </span>
        )}
        {detailed && (
          <HugeiconsIcon
            icon={ArrowRight01Icon}
            strokeWidth={1.9}
            aria-hidden
            className={cn(
              'size-3.5 shrink-0 text-tertiary transition-transform',
              expanded && 'rotate-90',
            )}
          />
        )}
      </button>
      {expanded && (
        <div className="flex min-w-0 flex-col gap-2">
          {diffs?.map((diff) => (
            <DiffBlock key={diff.path} diff={diff} />
          ))}
          {input && <TextBlock label={t('guest.input')} text={input} />}
          {output && <TextBlock label={t('guest.output')} text={output} />}
        </div>
      )}
      {request && <RequestRow client={client} request={request} />}
    </div>
  )
}

const BLOCK =
  'max-h-80 overflow-auto rounded-lg border bg-code-block px-3 py-2 font-mono text-caption select-text'

function TextBlock({ label, text }: { label: string; text: string }) {
  return (
    <pre className={cn(BLOCK, 'whitespace-pre-wrap wrap-anywhere')} aria-label={label} tabIndex={0}>
      {text}
    </pre>
  )
}

function DiffBlock({ diff }: { diff: GuestDiff }) {
  return (
    <figure className="flex min-w-0 flex-col gap-1">
      <figcaption className="flex min-w-0 gap-2 text-caption">
        <span className="min-w-0 truncate" title={diff.path}>
          {diff.path}
        </span>
        <span className="shrink-0 text-code-success">+{diff.added}</span>
        <span className="shrink-0 text-code-danger">−{diff.removed}</span>
      </figcaption>
      {diff.lines && (
        <pre className={BLOCK} tabIndex={0}>
          {diff.lines.split('\n').map((line, index) => (
            <span
              key={index}
              className={cn(
                'block w-max min-w-full',
                line.startsWith('+') && 'bg-(--diff-add)',
                line.startsWith('-') && 'bg-(--diff-del)',
              )}
            >
              {line || ' '}
            </span>
          ))}
        </pre>
      )}
    </figure>
  )
}

function RequestRow({
  client,
  request,
}: {
  client: GuestClient
  request: NonNullable<EntryOf<'tool'>['request']>
}) {
  const { t } = useTranslation('share')
  const sessionId = useGuestViewStore((s) => s.sessionId)
  const mayApprove = useGuestViewStore((s) => s.welcome?.rights.approve === true)
  const connected = useGuestViewStore((s) => s.connected)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!mayApprove || request.options.length === 0) {
    return <p className="text-attention">{t('guest.ownerAnswers')}</p>
  }
  const answer = async (optionId: string): Promise<void> => {
    if (!sessionId) return
    setBusy(true)
    setError(null)
    try {
      await client.request('guest.answer', {
        sessionId,
        requestId: request.requestId,
        optionId,
      })
    } catch (caught) {
      setError(t('guest.answerFailed', { why: t(`guest.why.${whyOf(caught)}`) }))
      setBusy(false)
    }
  }
  return (
    // The scroller clips each entry at its edge, which would cut the last buttons' shadow.
    <div className="flex min-w-0 flex-col gap-2 pb-1">
      <div className="flex flex-wrap gap-2">
        {request.options.map(({ id, name, allows }) => (
          <Button
            key={id}
            size="sm"
            variant={allows ? 'default' : 'outline'}
            className="max-w-full"
            disabled={busy || !connected}
            onClick={() => void answer(id)}
          >
            <span className="truncate">{name}</span>
          </Button>
        ))}
      </div>
      {error && (
        <p role="alert" className="wrap-anywhere text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
