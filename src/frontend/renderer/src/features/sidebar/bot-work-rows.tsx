import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import type { BotOpenWork } from '@shared/bot-open-work'
import type { BotView } from '@shared/bots'
import { useBotWorkSender } from '@renderer/features/bots'
import { sessionTitle } from '@renderer/stores/sessions'
import { openSession, useViewStore } from '@renderer/stores/view'
import { botWorkStatus, hasSessionIndicator } from './row-status'
import { RowLead, SessionIndicator } from './session-indicator'
import { TreeLine } from './tree-line'

/** The work sessions a Bot has under way or that wait for the user, below its chats. */
export function BotWorkRows({
  bot,
  work,
  treeLeft,
}: {
  bot: BotView
  work: readonly BotOpenWork[]
  treeLeft: string
}) {
  const { t } = useTranslation('bots')
  return (
    <div className="kettu-bot-subchats__work" role="group" aria-label={t('work.underWay')}>
      {work.map((item, index) => (
        <BotWorkRow
          key={item.id}
          bot={bot}
          summary={item.summary}
          request={item.request}
          state={item.state}
          last={index === work.length - 1}
          treeLeft={treeLeft}
        />
      ))}
    </div>
  )
}

const BotWorkRow = memo(function BotWorkRow({
  bot,
  summary,
  request,
  state,
  last,
  treeLeft,
}: Omit<BotOpenWork, 'id'> & { bot: BotView; last: boolean; treeLeft: string }) {
  const sender = useBotWorkSender(bot, request)
  const current = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'session' && s.main.sessionId === summary.id,
  )
  const title = sessionTitle(summary)
  const status = botWorkStatus({ id: summary.id, summary, request, state })
  return (
    <div className="kettu-bot-subchat-row">
      <TreeLine last={last} left={treeLeft} />
      <button
        type="button"
        data-sidebar-row=""
        data-row-title={title}
        tabIndex={-1}
        title={`${title}\n${sender.label}`}
        aria-current={current ? 'page' : undefined}
        onClick={() => openSession(summary.id, summary.projectPath)}
        className="kettu-bot-subchat"
      >
        <RowLead>
          {hasSessionIndicator(status, null) && (
            <SessionIndicator status={status} expiring={null} />
          )}
        </RowLead>
        <span className="kettu-bot-subchat__title">{title}</span>
        {sender.handedOver ? (
          <span className="kettu-bot-subchat__from">{sender.label}</span>
        ) : (
          <span className="sr-only">{sender.label}</span>
        )}
      </button>
    </div>
  )
})
