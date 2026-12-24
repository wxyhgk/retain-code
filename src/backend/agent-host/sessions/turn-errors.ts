// The errors and notices a turn or a start can end in.

import { HostError } from '../errors'

/** Bot 主会话收到工作汇报后静默超时、且自动唤醒重试仍无有效响应时抛出的显式失败错误。 */
export class BotReportStallError extends HostError {
  constructor(
    readonly noticeTitle: string,
    readonly noticeDescription: string,
  ) {
    super('agent_error', `${noticeTitle}: ${noticeDescription}`)
  }
}
