// The replies Claude Code takes back when safeguards refuse and another model answers.

import { findMessageEntryId, type MapperContext, type MapperOutput } from '../session-updates'

const REPLIES_LIMIT = 200

/** The API message behind each of Claude Code's own message ids, for the replies it takes back. */
export class RepliesByUuid {
  private readonly messageIds = new Map<string, string>()

  note(uuid: unknown, messageId: string | null): void {
    if (typeof uuid !== 'string' || uuid === '' || messageId === null) return
    this.messageIds.set(uuid, messageId)
    if (this.messageIds.size > REPLIES_LIMIT) {
      this.messageIds.delete(this.messageIds.keys().next().value!)
    }
  }

  /** Takes the replies and thoughts of the messages with these ids off the thread. */
  retract(ctx: MapperContext, uuids: unknown): MapperOutput {
    const entryIds = (Array.isArray(uuids) ? uuids : []).flatMap((uuid) => {
      const messageId = this.messageIds.get(String(uuid))
      return [
        findMessageEntryId(ctx, 'agent', messageId),
        findMessageEntryId(ctx, 'thought', messageId),
      ].filter((id) => id !== null)
    })
    return { patches: [], effects: entryIds.length > 0 ? [{ kind: 'retract', entryIds }] : [] }
  }
}
