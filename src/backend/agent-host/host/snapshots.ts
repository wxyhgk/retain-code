// What a read-only snapshot of a session is made of. The host cleans it, since only the host knows
// the secrets; a window draws the file, and main or the browser saves or uploads it.

import { realpath } from 'node:fs/promises'
import os from 'node:os'
import type { SnapshotPage } from '@shared/snapshot'
import { partsOf, summaryOf, turnsOf } from '../snapshots/content'
import { secretsInFolders, SnapshotScrub } from '../snapshots/scrub'
import { threadSecrets } from '../sessions/secret-scrub'
import type { SessionRecord } from '../storage'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf } from './parts'

/** A page ends after the turn that takes it past this many characters. */
const PAGE_CHARS = 1024 * 1024
/** Fields of a part that hold no words, which cleaning would only spoil. */
const NO_WORDS: ReadonlySet<string> = new Set([
  'kind',
  'from',
  'step',
  'state',
  'left',
  'mimeType',
  'hash',
  'data',
])

const breath = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export class HostSnapshots {
  constructor(
    _options: HostOptions,
    private readonly core: HostCore,
  ) {}

  private async scrubOf(record: SessionRecord): Promise<SnapshotScrub> {
    const { worktree, agentWorktree } = record
    const named = [
      record.projectPath,
      record.projectOwner,
      ...(record.folders ?? []),
      worktree?.path,
      worktree?.cwd,
      agentWorktree?.path,
    ].filter((folder) => folder !== undefined)
    const homes = [os.homedir(), process.env.HOME, process.env.USERPROFILE].filter(
      (folder) => folder !== undefined && folder !== '',
    ) as string[]
    const real = (folders: string[]): Promise<string[]> =>
      Promise.all(folders.map((folder) => realpath(folder).catch(() => folder)))
    const folders = [...new Set([...named, ...(await real(named))])]
    return new SnapshotScrub({
      folders,
      homes: [...homes, ...(await real(homes))],
      secrets: [...threadSecrets.list(), ...(await secretsInFolders(folders))],
    })
  }

  handlers(): HandlersOf<`snapshots.${string}`> {
    return {
      'snapshots.turns': async ({ sessionId }) => {
        const { entries } = await this.core.sessions.historyEntries(sessionId)
        return { turns: turnsOf(entries).map(summaryOf) }
      },
      'snapshots.read': async ({ sessionId, turns: asked, from, tools, changes }) => {
        const { record, entries } = await this.core.sessions.historyEntries(sessionId)
        const scrub = await this.scrubOf(record)
        const byId = new Map(turnsOf(entries).map((turn) => [turn.id, turn]))
        const title = record.customTitle ?? record.title
        const page: SnapshotPage = {
          title: title === null ? null : scrub.text(title),
          turns: [],
          next: null,
        }
        let chars = 0
        for (let index = from; index < asked.length; index++) {
          if (chars > PAGE_CHARS) {
            page.next = index
            break
          }
          const turn = byId.get(asked[index]!)
          if (!turn) continue
          const clean = (text: string): string => scrub.text(text)
          const parts = scrub.all(partsOf(turn, { tools, changes, clean }), NO_WORDS)
          chars += JSON.stringify(parts).length
          page.turns.push({ id: turn.id, parts })
          await breath()
        }
        return page
      },
    }
  }
}
