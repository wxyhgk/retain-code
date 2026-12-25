// Makes a handoff file of a session: what leaves is gathered in a folder of its own, looked at by
// the preview or packed into the file, and gone again either way.

import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { DiscussionNote } from '@shared/discussion'
import {
  HANDOFF_LIMITS,
  type HandoffChoice,
  type HandoffPreview,
  type HandoffStage,
} from '@shared/handoff'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import type { HandoffSource } from '../sessions/handoffs'
import { readCode, type CodeState } from './code-out'
import { OutgoingEntries, turnsOf } from './entries'
import { HandoffCancelled, HandoffError, stopIfCancelled } from './errors'
import { writeHandoff, type SectionSource } from './format'
import { GitFailure, type HandoffGit } from './git'
import { folderName, LEFT_OUT_SHOWN, type HandoffManifest, type HandoffNote } from './manifest'

export interface MakeOptions {
  git: HandoffGit
  source: HandoffSource
  notes: readonly DiscussionNote[]
  secrets: readonly string[]
  home: string
  /** A new folder to work in, which the caller removes. */
  folder: string
  choice: HandoffChoice
  signal: AbortSignal
  progress(stage: HandoffStage, done: number, total: number | null): void
}

interface Gathered {
  thread: string
  pictures: string
  manifest: Omit<HandoffManifest, 'from' | 'madeAt' | 'code' | 'leftOut'>
  hidden: number
}

/** Yields to the host's other work between stretches of it. */
const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

async function gather({
  source,
  notes,
  secrets,
  home,
  folder,
  choice,
  signal,
  progress,
}: MakeOptions): Promise<Gathered> {
  const out = new OutgoingEntries({ secrets, folders: source.folders, home })
  const thread = path.join(folder, 'thread')
  const kept: { kind?: unknown }[] = []
  /** Where each entry went, for the notes about it. */
  const places = new Map<string, number>()
  async function* lines(): AsyncGenerator<string> {
    for (const [at, entry] of source.entries.entries()) {
      if (at % 50 === 0) {
        await breathe()
        stopIfCancelled(signal)
        progress('conversation', at, source.entries.length)
      }
      const made = out.entry(entry)
      if (!made) continue
      const line = JSON.stringify(made)
      if (line.length > HANDOFF_LIMITS.entry) throw new HandoffError('too_big', 'entry')
      if (kept.length >= HANDOFF_LIMITS.entries) throw new HandoffError('too_big', 'entries')
      places.set(entry.id, kept.length)
      kept.push({ kind: made.kind })
      yield `${line}\n`
    }
  }
  await pipeline(Readable.from(lines()), createWriteStream(thread, { mode: 0o600 }))
  if (turnsOf(kept) === 0) throw invalidParams(t('handoff.emptySession'))

  const pictures = path.join(folder, 'pictures')
  const sizes: HandoffManifest['pictures'] = []
  let all = 0
  async function* bytes(): AsyncGenerator<Buffer> {
    for (const { blob, data, mimeType, text } of out.bytes) {
      stopIfCancelled(signal)
      const stored = blob === undefined ? null : await source.blob(blob)
      let found = stored ? Buffer.from(stored.data) : Buffer.from(data ?? '', 'base64')
      if (text) found = Buffer.from(out.text(found.toString('utf8')))
      if (
        found.length > HANDOFF_LIMITS.picture ||
        all + found.length > HANDOFF_LIMITS.allPictures
      ) {
        found = Buffer.alloc(0)
      }
      all += found.length
      // One whose bytes are gone still has its place, so the others keep theirs.
      sizes.push({ bytes: found.length, mimeType: mimeType.slice(0, 200) })
      if (found.length > 0) yield found
    }
  }
  await pipeline(Readable.from(bytes()), createWriteStream(pictures, { mode: 0o600 }))

  const said: HandoffNote[] = !choice.notes
    ? []
    : notes.slice(-HANDOFF_LIMITS.notes).map(({ guest, text, anchor, at, settled }) => ({
        by: guest?.name ?? '',
        text: out.text(text),
        at,
        settled,
        about: !anchor
          ? null
          : anchor.kind === 'file'
            ? {
                kind: 'file',
                path: anchor.path,
                lines: anchor.lines,
                quote: out.text(anchor.quote),
              }
            : places.has(anchor.entryId)
              ? {
                  kind: 'reply',
                  entry: places.get(anchor.entryId)!,
                  start: anchor.start,
                  end: anchor.end,
                  quote: out.text(anchor.quote),
                }
              : null,
      }))
  return {
    thread,
    pictures,
    manifest: {
      title: out.text(source.title ?? '').slice(0, HANDOFF_LIMITS.title),
      project: folderName(path.basename(source.projectPath)),
      agentId: source.agentId,
      turns: turnsOf(kept),
      entries: kept.length,
      pictures: sizes,
      notes: said,
    },
    hidden: out.hidden,
  }
}

async function codeOf(
  { git, source, secrets, folder, choice, signal }: MakeOptions,
  quick: boolean,
): Promise<{ state: CodeState } | { state: null; why: string }> {
  const place = source.worktree ?? source.projectPath
  const own = path.join(folder, 'code-state')
  await mkdir(own)
  try {
    const state = await readCode(git, place, {
      signal,
      folder: own,
      secretHistory: choice.secretHistory,
      known: secrets,
      quick,
    })
    return { state }
  } catch (error) {
    if (error instanceof HandoffCancelled) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const gone = (await stat(place).catch(() => null)) === null
      return { state: null, why: gone ? t('handoff.noFolder') : t('handoff.noGit') }
    }
    if (error instanceof HandoffError) return { state: null, why: t('handoff.codeTooBig') }
    if (!(error instanceof GitFailure)) throw error
    return {
      state: null,
      why: t('handoff.codeUnread', { reason: error.stderr.trim().slice(0, 300) }),
    }
  }
}

const sizeOf = async (file: string): Promise<number> => (await stat(file)).size

/** Whose name git puts on the project's commits. */
export async function signerOf({
  git,
  source,
  signal,
}: Pick<MakeOptions, 'git' | 'source' | 'signal'>): Promise<string> {
  const name = await git.ask(['config', '--get', 'user.name'], { cwd: source.projectPath, signal })
  return name?.trim().slice(0, HANDOFF_LIMITS.name) ?? ''
}

/** Says what a file of the session would hold, and leaves nothing behind. */
export async function previewHandoff(options: MakeOptions): Promise<HandoffPreview> {
  const gathered = await gather(options)
  options.progress('code', 0, null)
  const code = await codeOf(options, false)
  const { state } = code
  const leftOut = [...(state?.leftOut ?? [])].map(([name, reason]) => ({ path: name, reason }))
  return {
    title: gathered.manifest.title,
    from: await signerOf(options),
    turns: gathered.manifest.turns,
    hidden: gathered.hidden,
    notes: options.notes.length,
    // Text deflates to about a quarter.
    bytes: Math.round((await sizeOf(gathered.thread)) / 4) + (await sizeOf(gathered.pictures)),
    code: state && {
      kind: state.manifest.kind,
      branch: state.manifest.branch,
      commits: state.manifest.commits,
      changed: state.manifest.changed,
      history: state.manifest.history,
      bytes: state.bytes,
    },
    noCode: code.state ? null : code.why,
    leftOut: leftOut.slice(0, LEFT_OUT_SHOWN),
    leftOutCount: leftOut.length,
    suspicious: state?.suspicious ?? [],
    secretHistory: state?.secretHistory.slice(0, LEFT_OUT_SHOWN) ?? [],
  }
}

/** Makes the file at `target`, in place of one there only once it is whole. */
export async function makeHandoff(
  options: MakeOptions,
  file: { target: string; from: string; password: string | null; now: number },
): Promise<number> {
  const { folder, choice, signal, progress } = options
  const gathered = await gather(options)
  let state: CodeState | null = null
  let pack: string | null = null
  if (choice.code) {
    progress('code', 0, null)
    const code = await codeOf(options, true)
    // The owner asked for the code: a file that lacks it would not be the one they chose.
    if (!code.state) throw invalidParams(code.why)
    state = code.state
    pack = path.join(folder, 'code')
    await state.pack(pack)
  }
  const manifest: HandoffManifest = {
    ...gathered.manifest,
    from: file.from.slice(0, HANDOFF_LIMITS.name),
    madeAt: file.now,
    code: state?.manifest ?? null,
    leftOut: [...(state?.leftOut ?? [])]
      .slice(0, LEFT_OUT_SHOWN)
      .map(([name, reason]) => ({ path: name, reason })),
  }
  const about = path.join(folder, 'manifest')
  await writeFile(about, JSON.stringify(manifest), { mode: 0o600 })
  const sections: SectionSource[] = [
    { name: 'manifest', file: about, pack: true },
    { name: 'thread', file: gathered.thread, pack: true },
    ...(manifest.pictures.length > 0
      ? [{ name: 'pictures' as const, file: gathered.pictures, pack: false }]
      : []),
    ...(pack ? [{ name: 'code' as const, file: pack, pack: false }] : []),
  ]
  const part = `${file.target}.${randomUUID().slice(0, 8)}.part`
  try {
    const bytes = await writeHandoff(part, sections, file.password, {
      signal,
      progress: (done, total) => progress('write', done, total),
    })
    stopIfCancelled(signal)
    await rename(part, file.target)
    return bytes
  } finally {
    await rm(part, { force: true })
  }
}
