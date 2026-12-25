// Above a message that came from someone else: from a guest of a shared session, who wrote it; from
// a Bot's chat channel, who wrote it, where it came from and when, whether what it asks for waits
// for the owner, and the message there it replied to.

import { useTranslation } from 'react-i18next'
import { GUEST_CHANNEL, isGuestAgent } from '@shared/from-channel'
import type { FromChannel } from '@shared/thread'
import { ChannelMark } from '@renderer/features/bots/channel-mark'
import { useChannelName, useChannelView } from '@renderer/features/bots/channel-view'
import { clockTime } from '@renderer/lib/format'
import { useSessionsStore } from '@renderer/stores/sessions'

export function ChannelSource(props: {
  sessionId: string
  channel: FromChannel
  at: number | undefined
}) {
  const { t } = useTranslation('share')
  const { channel, at } = props
  if (channel.channelKey !== GUEST_CHANNEL) return <BotChannelSource {...props} />
  return (
    <div className="flex w-full min-w-0 justify-end pb-1 text-caption text-tertiary">
      <span className="min-w-0 truncate">
        <b className="font-medium text-secondary" dir="auto">
          {channel.senderLabel}
        </b>
        {isGuestAgent(channel) && ` · ${t('agentGuest')}`}
        {at !== undefined && ` · ${clockTime(at)}`}
      </span>
    </div>
  )
}

function BotChannelSource({
  sessionId,
  channel,
  at,
}: {
  sessionId: string
  channel: FromChannel
  at: number | undefined
}) {
  const { t } = useTranslation('session')
  const botId = useSessionsStore((s) => s.byId[sessionId]?.bot?.botId)
  const view = useChannelView(botId, channel.channelKey)
  const name = useChannelName(view, channel.title)
  const time = at ? clockTime(at) : ''
  return (
    <div className="flex w-full min-w-0 flex-col items-end gap-0.5 pb-1 text-caption text-tertiary">
      <span className="flex min-w-0 items-start justify-end gap-1.5">
        <span className="flex h-lh shrink-0 items-center">
          <ChannelMark channel={view} size={14} />
        </span>
        <span className="min-w-0 text-right wrap-anywhere">
          {channel.senderLabel && !channel.direct && (
            <>
              <b className="font-medium text-secondary" dir="auto">
                {channel.senderLabel}
              </b>
              {' · '}
            </>
          )}
          {channel.chatTitle
            ? t('channelSource.group', { channel: name, chat: channel.chatTitle, time })
            : t('channelSource.direct', { channel: name, time })}
          {channel.access === 'ask' && ` · ${t('channelSource.asks')}`}
        </span>
      </span>
      {channel.quoted && (
        <span className="max-w-full truncate" title={channel.quoted.text}>
          {t('channelSource.quoted', {
            author: channel.quoted.authorLabel,
            text: channel.quoted.text,
          })}
        </span>
      )}
    </div>
  )
}
