import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
  type RefObject,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { extractSingleLinePrefill } from '@shared/markdown-find'
import { onAppEvent } from '@renderer/app/events'
import { IconAction } from '@renderer/components/copy-action'
import { isMac } from '@renderer/lib/platform'
import type { FindSummary } from './find-summary'
import './find-bar.css'

/** The find bar of a file's preview: the words, the count, and the steps between matches. */
export function FindBar({
  inputRef,
  query,
  summary,
  onQuery,
  onStep,
  onClose,
}: {
  inputRef: Ref<HTMLInputElement>
  query: string
  summary: FindSummary
  onQuery: (query: string) => void
  onStep: (direction: 1 | -1) => void
  onClose: () => void
}) {
  const { t } = useTranslation('files')
  const { total, activeIndex, more } = summary

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const again =
      event.key === 'F3' ||
      (isMac && event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'g')
    if (event.key !== 'Escape' && !again) return
    event.preventDefault()
    event.stopPropagation()
    if (again) onStep(event.shiftKey ? -1 : 1)
    else onClose()
  }

  const count =
    query.length === 0
      ? ''
      : total === 0
        ? more
          ? '…'
          : '0 / 0'
        : `${activeIndex + 1} / ${total}${more ? '+' : ''}`

  return (
    <div
      role="search"
      aria-label={t('reader.find.label')}
      className="kp-findbar"
      data-file-find-bar=""
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      <div className="kp-findbar__bar">
        <HugeiconsIcon
          icon={Search01Icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder={t('reader.find.placeholder')}
          aria-label={t('reader.find.placeholder')}
          spellCheck={false}
          autoComplete="off"
          className="kp-findbar__input"
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              onStep(event.shiftKey ? -1 : 1)
            }
          }}
        />
        <span
          role="status"
          className="kp-findbar__count"
          data-state={query.length > 0 && total === 0 && !more ? 'none' : undefined}
        >
          {count}
        </span>
        <IconAction
          label={t('reader.find.previous')}
          disabled={total === 0}
          onClick={() => onStep(-1)}
        >
          <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={1.9} aria-hidden />
        </IconAction>
        <IconAction label={t('reader.find.next')} disabled={total === 0} onClick={() => onStep(1)}>
          <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={1.9} aria-hidden />
        </IconAction>
        <IconAction label={t('reader.find.close')} onClick={onClose}>
          <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} aria-hidden />
        </IconAction>
      </div>
    </div>
  )
}

/** A preview's own search, which says what it found through `summary`. */
export interface FindSource {
  find: (query: string) => void
  step: (direction: 1 | -1) => void
  clear: () => void
}

/**
 * The find bar of a preview that searches its document itself, opened by Mod+F routed to `target`.
 * `source` is null until the document can be searched; the words wait for it. `focusBack` gives the
 * focus to the preview as the bar closes.
 */
export function PreviewFindBar({
  target,
  source,
  summary,
  viewportRef,
  focusBack,
}: {
  target: string
  source: FindSource | null
  summary: FindSummary
  viewportRef: RefObject<HTMLElement | null>
  focusBack: () => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const state = useRef({ open: false, query: '' })

  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'find-in-file' || event.target !== target) return
        const selection = window.getSelection()
        const selected =
          selection && !selection.isCollapsed && viewportRef.current?.contains(selection.anchorNode)
            ? extractSingleLinePrefill(selection.toString())
            : null
        const next = selected ?? state.current.query
        const changed = !state.current.open || next !== state.current.query
        state.current = { open: true, query: next }
        setQuery(next)
        setOpen(true)
        if (changed && next !== '') source?.find(next)
        requestAnimationFrame(() => {
          input.current?.focus()
          input.current?.select()
        })
      }),
    [target, source, viewportRef],
  )

  // Words typed before the document could be searched.
  useEffect(() => {
    if (source && state.current.open && state.current.query !== '') source.find(state.current.query)
  }, [source])

  const close = useCallback(() => {
    state.current = { open: false, query: '' }
    setOpen(false)
    setQuery('')
    source?.clear()
    focusBack()
  }, [source, focusBack])

  if (!open) return null
  return (
    <FindBar
      inputRef={input}
      query={query}
      summary={summary}
      onQuery={(next) => {
        state.current.query = next
        setQuery(next)
        if (next === '') source?.clear()
        else source?.find(next)
      }}
      onStep={(direction) => {
        if (query !== '') source?.step(direction)
      }}
      onClose={close}
    />
  )
}
