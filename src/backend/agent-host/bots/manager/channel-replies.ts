// Replies from a Bot's chats to its channels: sent, or kept for the owner to send.

import type { BotView } from '@shared/bots'
import type { ChannelReplies } from '../channel-replies'

export class BotChannelReplies {
  /** Set once the parts it uses are built. */
  channelReplies!: ChannelReplies

  /** The owner's answer to a reply kept for them. */
  answerChannelReply(
    botId: string,
    replyId: string,
    action: 'send' | 'keep',
    text?: string,
  ): Promise<BotView> {
    return this.channelReplies.answerKept(botId, replyId, action, text)
  }

  dispose(): void {
    this.channelReplies.clear()
  }
}
