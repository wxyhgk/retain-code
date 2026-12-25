// Makes a snapshot's file: asks the host for the chosen turns, which come cleaned, a page at a
// time, and draws them without holding up the window.

import type { SessionSummary } from '@shared/agent-host'
import { HIDDEN_SECRET } from '@shared/share-secrets'
import type { SnapshotPart } from '@shared/snapshot'
import { fullTime } from '@renderer/lib/format'
import { host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { modelName } from '../conversation-markdown'
import { agentName } from '../export-conversation'
import { pageHtml, turnHtml, type PageWord } from './page'
import { SnapshotPictures } from './pictures'

export interface SnapshotChoice {
  turns: readonly string[]
  tools: boolean
  changes: boolean
}

export interface SnapshotFile {
  title: string
  html: string
  /** The secrets that were hidden in it. */
  hidden: number
}

const word: PageWord = (key, values) => i18n.t(`share:snapshot.page.${key}` as never, values ?? {})

const breath = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function hiddenIn(parts: readonly SnapshotPart[]): number {
  return JSON.stringify(parts).split(HIDDEN_SECRET).length - 1
}

export async function buildSnapshot(
  summary: SessionSummary,
  { turns, tools, changes }: SnapshotChoice,
  signal: AbortSignal,
  progress: (done: number) => void,
): Promise<SnapshotFile> {
  const sessionId = summary.id
  const { session } = await host('sessions.snapshot', { sessionId })
  const pictures = new SnapshotPictures(sessionId)
  const drawn: string[] = []
  let title: string | null = null
  let hidden = 0
  for (let from: number | null = 0; from !== null;) {
    signal.throwIfAborted()
    const page: Awaited<ReturnType<typeof host<'snapshots.read'>>> = await host('snapshots.read', {
      sessionId,
      turns: [...turns],
      from,
      tools,
      changes,
    })
    title = page.title
    for (const { parts } of page.turns) {
      signal.throwIfAborted()
      hidden += hiddenIn(parts)
      drawn.push(await turnHtml(parts, { word, time: fullTime, pictures }))
      progress(drawn.length)
      await breath()
    }
    from = page.next
  }
  hidden += (title ?? '').split(HIDDEN_SECRET).length - 1
  const model = modelName(session)
  const name = title || i18n.t('share:untitled')
  const facts = [
    agentName(summary),
    ...(model ? [model] : []),
    word('began', { date: fullTime(summary.createdAt) }),
    word('made', { date: fullTime(Date.now()) }),
  ]
  const html = pageHtml({ title: name, language: i18n.language, facts }, drawn, word)
  return { title: name, html, hidden }
}
