import { useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { percent } from '@renderer/lib/format'
import { foldMessages } from '@renderer/stores/reply-folds'
import { useThreadsStore } from '@renderer/stores/threads'
import { FOLD_LEVELS, foldedShare, type FoldLevel } from '../reply-fold'
import { repliesOf } from './use-foldable'

/** How much of a long reply shows: all of it, its key sentences, or the point of each paragraph. */
export function ReplyFoldMenu({
  sessionId,
  agentIds,
  level,
  foot,
  open,
  onOpenChange,
}: {
  sessionId: string
  agentIds: readonly string[]
  level: FoldLevel
  foot: RefObject<HTMLElement | null>
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('session')
  // The reply above the footer changes height, so the thread scrolls with it and the footer, which
  // the pointer is on, stays where it is.
  const choose = (next: FoldLevel) => {
    const view = foot.current?.closest('[data-slot="message-scroller-viewport"]')
    const before = foot.current?.getBoundingClientRect().top
    flushSync(() => foldMessages(sessionId, agentIds, next))
    const after = foot.current?.getBoundingClientRect().top
    if (view && before !== undefined && after !== undefined) view.scrollTop += after - before
  }
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="ks-reply-foot__cost"
            data-open={open ? '' : undefined}
            title={t('replyFold.title')}
          >
            {level === 'full' ? t('replyFold.trigger') : t(`replyFold.level.${level}`)}
          </button>
        }
      />
      <DropdownMenuContent side="top" className="w-64">
        <Levels sessionId={sessionId} agentIds={agentIds} level={level} onChoose={choose} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function Levels({
  sessionId,
  agentIds,
  level,
  onChoose,
}: {
  sessionId: string
  agentIds: readonly string[]
  level: FoldLevel
  onChoose: (level: FoldLevel) => void
}) {
  const { t } = useTranslation('session')
  const [shares] = useState(() => {
    const replies = repliesOf(useThreadsStore.getState().replicas[sessionId]?.state, agentIds)
    return FOLD_LEVELS.map((each) => ({ level: each, share: foldedShare(replies, each) }))
  })
  return (
    <DropdownMenuRadioGroup value={level} onValueChange={(next) => onChoose(next as FoldLevel)}>
      {shares.map(({ level: each, share }) => (
        <DropdownMenuRadioItem
          key={each}
          value={each}
          closeOnClick
          disabled={share === null && each !== level}
        >
          <span className="flex min-w-0 flex-1 flex-col">
            <span>{t(`replyFold.level.${each}`)}</span>
            <span className="text-caption text-tertiary">
              {share === null ? t('replyFold.tooLittle') : t(`replyFold.hint.${each}`)}
            </span>
          </span>
          {share !== null && each !== 'full' && (
            <span className="shrink-0 text-small text-tertiary tabular">
              {percent(Math.round(share * 100) / 100)}
            </span>
          )}
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  )
}
