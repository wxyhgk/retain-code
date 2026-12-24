import { memo, useMemo, useState } from 'react'
import { MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat } from '@shared/bots'
import { botChatDraftId } from '@shared/sidebar-drafts'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { Glyph } from '@renderer/features/shell/glyph'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot } from '@renderer/stores/view'
import { BotSubChatMenuItems } from './bot-menu'
import { DraftTag } from './draft-tag'
import { botChatStatus, hasSessionIndicator } from './row-status'
import { RowLead, SessionIndicator } from './session-indicator'
import { SubagentBadge } from './subagent-badge'
import { useBadgeSubagents, waitsOf } from './use-badge-subagents'
import { TreeLine } from './tree-line'

const noop = () => {}

/**
 * One chat on the Bot's tree line, with context and hover menus. Its marks come in a session row's
 * order: the one status, then sub-agents and draft.
 */
export const BotSubChatRow = memo(function BotSubChatRow({
  botId,
  chat,
  summary,
  title,
  isDefault,
  last,
  treeLeft,
  openChatCount,
  away,
  selected,
  isWaiting,
  isWorking,
  isUnread,
  handleRef,
  onRename,
  onSetDefault,
  onArchive,
  onRequestDelete,
}: {
  botId: string
  chat: BotChat
  summary: SessionSummary | undefined
  title: string
  isDefault: boolean
  /** The tree line turns here and stops: the last row of the list. */
  last: boolean
  treeLeft: string
  openChatCount: number
  away: boolean
  selected: boolean
  isWaiting: boolean
  /** A message is on its way, or work asked for in this chat goes on. */
  isWorking: boolean
  isUnread: boolean
  /** Picks the row up to move it; the main chat has none. */
  handleRef?: (element: Element | null) => void
  onRename: (chat: BotChat) => void
  onSetDefault: (chat: BotChat) => void
  onArchive: (chat: BotChat) => void
  onRequestDelete: (chat: BotChat) => void
}) {
  const { t } = useTranslation('sidebar')
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  const sessionIds = useMemo(() => (chat.sessionId ? [chat.sessionId] : []), [chat.sessionId])
  const subagents = useBadgeSubagents(sessionIds, away)
  const draftId = botChatDraftId(botId, chat)
  const hasDraft = useDraftedSelector((ids) => !selected && ids.has(draftId), false)
  const status = botChatStatus(summary, {
    waiting: isWaiting,
    agentsWaiting: waitsOf(subagents),
    working: isWorking,
    unread: isUnread,
    away,
  })

  const menuItems =
    menuMounted || moreMounted ? (
      <BotSubChatMenuItems
        chat={chat}
        isDefault={isDefault}
        openChatCount={openChatCount}
        away={away}
        onRename={() => onRename(chat)}
        onSetDefault={() => onSetDefault(chat)}
        onArchive={() => onArchive(chat)}
        onRequestDelete={() => onRequestDelete(chat)}
      />
    ) : null

  const rowButton = (
    <button
      ref={handleRef}
      type="button"
      data-sidebar-row=""
      data-row-title={title}
      tabIndex={-1}
      title={title}
      aria-current={selected ? 'page' : undefined}
      onClick={(event) => {
        // The click that ends a drag, which the list has dealt with.
        if (event.defaultPrevented) return
        useBotsStore.getState().showChat(botId, chat.id)
        openBot(botId)
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented) return
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          setMoreMounted(true)
          setMoreOpen(true)
        }
      }}
      className="kettu-bot-subchat"
    >
      <RowLead>
        {hasSessionIndicator(status, null) && <SessionIndicator status={status} expiring={null} />}
      </RowLead>
      <span className="kettu-bot-subchat__title">{title}</span>
      {subagents.length > 0 && <SubagentBadge subagents={subagents} onOpen={noop} />}
      <span className="kettu-bot-subchat__end">{hasDraft && <DraftTag />}</span>
    </button>
  )

  return (
    <div
      className="kettu-bot-subchat-row"
      data-menu={moreOpen || menuOpen || undefined}
      data-has-badges={subagents.length > 0 ? '' : undefined}
    >
      <TreeLine last={last} left={treeLeft} />
      <ContextMenu
        onOpenChange={(next) => {
          setMenuOpen(next)
          if (next) setMenuMounted(true)
        }}
        onOpenChangeComplete={(next) => {
          if (!next) setMenuMounted(false)
        }}
      >
        <ContextMenuTrigger render={rowButton} />
        {menuMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
      </ContextMenu>
      <span className="kettu-bot-subchat__tools">
        <DropdownMenu
          open={moreOpen}
          onOpenChange={(next) => {
            setMoreOpen(next)
            if (next) setMoreMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setMoreMounted(false)
          }}
        >
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                tabIndex={-1}
                aria-label={t('row.moreFor', { title })}
                title={t('row.more')}
                className="ui-as-chat-row__tool"
              />
            }
          >
            <Glyph icon={MoreHorizontalIcon} size={14} />
          </DropdownMenuTrigger>
          {moreMounted && <DropdownMenuContent align="start">{menuItems}</DropdownMenuContent>}
        </DropdownMenu>
      </span>
    </div>
  )
})
