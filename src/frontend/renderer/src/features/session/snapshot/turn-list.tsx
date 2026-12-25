// The turns a snapshot can hold, all chosen at first. A click or Space leaves one out or takes it
// in, and with Shift every one from the last on; the arrow keys go through the list.

import { memo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { SnapshotTurn } from '@shared/snapshot'
import { GlideList } from '@renderer/components/glide-list'
import { cn } from '@renderer/lib/utils'
import { choose } from './choose'

export function TurnList({
  turns,
  chosen,
  disabled,
  change,
}: {
  turns: readonly SnapshotTurn[]
  chosen: ReadonlySet<string>
  disabled: boolean
  change: (chosen: Set<string>) => void
}) {
  const { t } = useTranslation('share')
  const list = useRef<HTMLDivElement>(null)
  const last = useRef<number | null>(null)
  const [current, setCurrent] = useState(0)

  const rowOf = (target: EventTarget): number => {
    const row = target instanceof Element ? target.closest<HTMLElement>('[data-turn]') : null
    return row ? Number(row.dataset.turn) : -1
  }
  const turnOver = (index: number, range: boolean): void => {
    if (disabled) return
    change(choose(turns, chosen, index, range ? last.current : null))
    last.current = index
    setCurrent(index)
  }
  const onClick = (event: MouseEvent): void => {
    const index = rowOf(event.target)
    if (index >= 0) turnOver(index, event.shiftKey)
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    const moves: Record<string, number> = {
      ArrowDown: current + 1,
      ArrowUp: current - 1,
      Home: 0,
      End: turns.length - 1,
    }
    if (event.key === ' ' || event.key === 'Enter') turnOver(current, event.shiftKey)
    else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
      if (!disabled) change(new Set(turns.map(({ id }) => id)))
    } else if (event.key in moves) {
      const next = Math.min(turns.length - 1, Math.max(0, moves[event.key]!))
      setCurrent(next)
      list.current?.querySelector<HTMLElement>(`[data-turn="${next}"]`)?.focus()
    } else return
    event.preventDefault()
  }

  return (
    <div ref={list} className="min-w-0">
      <GlideList
        rows="[data-turn]"
        glideClassName="rounded-md"
        role="listbox"
        aria-multiselectable
        aria-label={t('snapshot.turns')}
        aria-disabled={disabled}
        className="flex max-h-72 min-w-0 flex-col gap-0.5 overflow-y-auto rounded-lg bg-subtle p-1"
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        {turns.map((turn, index) => (
          <Row
            key={turn.id}
            turn={turn}
            index={index}
            on={chosen.has(turn.id)}
            focusable={index === current}
          />
        ))}
      </GlideList>
    </div>
  )
}

const Row = memo(function Row({
  turn,
  index,
  on,
  focusable,
}: {
  turn: SnapshotTurn
  index: number
  on: boolean
  focusable: boolean
}) {
  const { t } = useTranslation('share')
  return (
    <div
      role="option"
      aria-selected={on}
      tabIndex={focusable ? 0 : -1}
      data-turn={index}
      className={cn(
        'relative flex h-12 shrink-0 cursor-default flex-col justify-center rounded-md px-3 outline-none select-none focus-ring',
        '[contain-intrinsic-size:auto_3rem] [content-visibility:auto]',
        on ? 'bg-selected' : 'text-tertiary',
      )}
    >
      <span className="truncate text-ui" dir="auto">
        {turn.question || t('snapshot.noQuestion')}
      </span>
      {turn.answer && (
        <span
          className={cn('truncate text-small', on ? 'text-secondary' : 'text-tertiary')}
          dir="auto"
        >
          {turn.answer}
        </span>
      )}
    </div>
  )
})
