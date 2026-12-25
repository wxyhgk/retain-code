// The Discussion tab: what the owner and the guests of a session say to each other. The agent
// sees none of it until someone takes a note into the composer and sends it.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { BubbleChatIcon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { NOTE_CHARS, type DiscussionNote, type NoteAnchor } from '@shared/discussion'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { addToComposer, showPassage } from '@renderer/features/session'
import { PaneBody, PaneEmpty, PaneIcon } from '@renderer/features/shell'
import { basename, clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { isGuest, mayWrite } from '@renderer/lib/guest'
import { errorMessage } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  isOwnNote,
  loadDiscussion,
  markDiscussionSeen,
  postNote,
  removeNote,
  setNoteAnchor,
  settleNote,
  useDiscussion,
  writeNoteText,
} from '@renderer/stores/discussion'
import { openFile } from '@renderer/stores/files'
import { addComment } from '@renderer/stores/reply-comments'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { NoteText } from './note-text'

/** Notes of one person this close together share one name. */
const TOGETHER_MS = 5 * 60_000
/** Closer to the end than this, the list goes on showing the newest note. */
const NEAR_END = 80

const timeOf = (at: number): string => (daysBefore(at) === 0 ? clockTime(at) : monthDayTime(at))

function placeName(anchor: NoteAnchor): string | null {
  if (anchor.kind === 'reply') return null
  const name = basename(anchor.path)
  if (!anchor.lines) return name
  const [first, last] = anchor.lines
  return first === last ? `${name}:${first}` : `${name}:${first}-${last}`
}

function showPlace(sessionId: string, anchor: NoteAnchor): void {
  if (anchor.kind === 'reply') {
    const { entryId, start, end, quote } = anchor
    showPassage(sessionId, { entryId, start, end, passage: quote })
    return
  }
  const panel = useSessionsStore.getState().byId[sessionId]?.projectPath ?? anchor.projectPath
  openFile(panel, anchor.path, anchor.lines?.[0] ?? null, {
    endLine: anchor.lines?.[1] ?? null,
    fromPanel: true,
    ...(panel === anchor.projectPath ? {} : { root: anchor.projectPath }),
  })
}

/** Puts a note into the composer, where it waits to be sent as the reader's own message. */
function takeOver({ id, sessionId, text, anchor }: DiscussionNote): void {
  if (!anchor) {
    addToComposer(sessionId, text)
    return
  }
  if (anchor.kind === 'reply') {
    const { entryId, start, end, quote } = anchor
    addComment(sessionId, { id, entryId, passage: quote, start, end, comment: text })
    return
  }
  const [startLine, endLine] = anchor.lines ?? [1, 1]
  addComment(sessionId, {
    id,
    entryId: `file:${anchor.path}`,
    passage: placeName(anchor) ?? anchor.path,
    start: startLine,
    end: endLine,
    comment: text,
    file: {
      projectPath: anchor.projectPath,
      path: anchor.path,
      startLine,
      endLine,
      text: anchor.quote,
    },
  })
}

function Quote({ anchor, className }: { anchor: NoteAnchor; className?: string }) {
  const place = placeName(anchor)
  return (
    <span
      className={cn('block min-w-0 border-l-2 border-strong pl-2 text-small', className)}
      title={anchor.kind === 'file' ? anchor.path : undefined}
    >
      {place && <span className="block truncate font-mono text-secondary">{place}</span>}
      <span
        className={cn(
          'line-clamp-2 wrap-anywhere text-tertiary',
          anchor.kind === 'file' && 'font-mono whitespace-pre-wrap',
        )}
      >
        {anchor.quote}
      </span>
    </span>
  )
}

function Note({ note, first }: { note: DiscussionNote; first: boolean }) {
  const { t } = useTranslation('share')
  const own = isOwnNote(note)
  const name = own
    ? t('discussion.you')
    : note.guest
      ? note.guest.name
      : t(isGuest() ? 'discussion.owner' : 'discussion.you')
  const change = (work: Promise<void>): void =>
    void work.catch((error: unknown) => toast(errorMessage(error)))
  return (
    <li
      className={cn('group/note relative px-3', first ? 'pt-3' : 'pt-1')}
      data-discussion-note={note.id}
    >
      {first && (
        <div className="flex min-w-0 items-baseline gap-2 pb-0.5">
          <b className="truncate text-body font-medium text-primary" dir="auto">
            {name}
          </b>
          {note.guest?.agent && (
            <span className="shrink-0 text-small text-tertiary">{t('agentGuest')}</span>
          )}
          <time
            className="shrink-0 text-small text-tertiary"
            dateTime={new Date(note.at).toISOString()}
          >
            {timeOf(note.at)}
          </time>
        </div>
      )}
      <div className={cn(note.settled && 'opacity-60')}>
        {note.anchor && (
          <button
            type="button"
            className="my-1 block w-full cursor-pointer rounded-sm text-left focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={t('discussion.show')}
            onClick={() => showPlace(note.sessionId, note.anchor!)}
          >
            <Quote anchor={note.anchor} />
          </button>
        )}
        <p className="text-body wrap-anywhere whitespace-pre-wrap text-primary" dir="auto">
          <NoteText text={note.text} />
        </p>
      </div>
      {note.settled && <p className="text-small text-tertiary">{t('discussion.settled')}</p>}
      <div className="absolute top-1.5 right-2 flex items-center rounded-md border border-subtle bg-popover p-0.5 opacity-0 transition-opacity group-focus-within/note:opacity-100 group-hover/note:opacity-100 pointer-coarse:static pointer-coarse:mt-1 pointer-coarse:w-fit pointer-coarse:opacity-100">
        {mayWrite() && (
          <Button variant="ghost" size="xs" onClick={() => takeOver(note)}>
            {t('discussion.take')}
          </Button>
        )}
        {note.anchor && (own || !isGuest()) && (
          <Button variant="ghost" size="xs" onClick={() => change(settleNote(note, !note.settled))}>
            {t(note.settled ? 'discussion.reopen' : 'discussion.settle')}
          </Button>
        )}
        {(own || !isGuest()) && (
          <Button variant="ghost" size="xs" onClick={() => change(removeNote(note))}>
            {t('discussion.remove')}
          </Button>
        )}
      </div>
    </li>
  )
}

function NoteBox({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('share')
  const { text, anchor } = useDiscussion(sessionId)
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  // Also when a passage is picked while the tab shows already.
  useLayoutEffect(() => input.current?.focus({ preventScroll: true }), [anchor])

  const send = async (): Promise<void> => {
    const said = text.trim()
    if (!said || busy) return
    setBusy(true)
    setError(null)
    try {
      await postNote(sessionId, said, anchor)
      writeNoteText(sessionId, '')
      setNoteAnchor(sessionId, null)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.shiftKey || (sendKey !== 'enter' && !isMod(event))) return
    event.preventDefault()
    void send()
  }
  return (
    <div className="flex flex-col gap-2 border-t border-subtle p-3">
      {anchor && (
        <div className="flex items-start gap-1">
          <Quote anchor={anchor} className="flex-1" />
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('discussion.dropQuote')}
            onClick={() => setNoteAnchor(sessionId, null)}
          >
            <PaneIcon icon={Cancel01Icon} size={13} />
          </Button>
        </div>
      )}
      <div className="flex items-end gap-2">
        <Textarea
          ref={input}
          rows={1}
          value={text}
          readOnly={busy}
          maxLength={NOTE_CHARS}
          placeholder={t('discussion.placeholder')}
          aria-label={t('discussion.placeholder')}
          onChange={(event) => writeNoteText(sessionId, event.target.value)}
          onKeyDown={onKeyDown}
          className="max-h-40 min-h-8 flex-1 resize-none"
        />
        <Button size="sm" disabled={busy || !text.trim()} onClick={() => void send()}>
          {t('discussion.send')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-small wrap-anywhere text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

export default function DiscussionPane({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('share')
  const { notes, error } = useDiscussion(sessionId)
  const list = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  const latest = notes?.at(-1)
  useEffect(() => loadDiscussion(sessionId), [sessionId])
  useLayoutEffect(() => {
    if (!latest) return
    markDiscussionSeen(sessionId)
    const box = list.current
    if (box && (atEnd.current || isOwnNote(latest))) box.scrollTop = box.scrollHeight
  }, [sessionId, latest])
  return (
    <PaneBody className="flex min-h-0 flex-col">
      <div
        ref={list}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
        onScroll={({ currentTarget: box }) => {
          atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_END
        }}
      >
        {notes === null ? (
          error === null ? (
            <div className="flex flex-col gap-3 p-3" aria-hidden>
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-4 w-4/5" />
              <Skeleton className="h-4 w-3/5" />
            </div>
          ) : (
            <PaneEmpty title={t('discussion.failed')} text={error}>
              <Button size="sm" variant="outline" onClick={() => loadDiscussion(sessionId)}>
                {t('discussion.retry')}
              </Button>
            </PaneEmpty>
          )
        ) : notes.length === 0 ? (
          <PaneEmpty
            icon={<PaneIcon icon={BubbleChatIcon} size={20} />}
            title={t('discussion.emptyTitle')}
            text={t('discussion.emptyText')}
          />
        ) : (
          <ol className="pb-2" aria-label={t('discussion.title')}>
            {notes.map((note, index) => {
              const before = notes[index - 1]
              const first =
                !before ||
                (before.guest?.id ?? null) !== (note.guest?.id ?? null) ||
                note.at - before.at > TOGETHER_MS
              return <Note key={note.id} note={note} first={first} />
            })}
          </ol>
        )}
      </div>
      <NoteBox sessionId={sessionId} />
    </PaneBody>
  )
}
