// Opens a handoff file. Its parts wait, checked, in a folder of their own until the user says
// where they go; only then is anything written elsewhere, and a session made of it.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { DiscussionNote } from '@shared/discussion'
import {
  HANDOFF_LIMITS,
  type HandoffMatch,
  type HandoffOffer,
  type HandoffPlace,
  type HandoffStage,
} from '@shared/handoff'
import type { Platform } from '@shared/platform'
import type { ThreadEntry } from '@shared/thread'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import type { TakenSession } from '../sessions/handoffs'
import type { WorktreeRecord } from '../storage'
import type { StoredBlob } from '../threads/model'
import {
  checkCode,
  holdsCode,
  placeBeside,
  placeInFolder,
  type CheckedCode,
  type Placed,
} from './code-in'
import { IncomingEntries, turnsOf } from './entries'
import { HandoffError, stopIfCancelled } from './errors'
import { readHandoff } from './format'
import type { HandoffGit } from './git'
import { parseManifest, type HandoffManifest } from './manifest'
import { isSafePath } from './tree-paths'

export interface OpenOptions {
  git: HandoffGit
  /** A folder that is not there yet, for all of it. */
  folder: string
  signal: AbortSignal
  progress(stage: HandoffStage, done: number, total: number | null): void
}

async function freeFolder(parent: string, name: string): Promise<string> {
  for (let i = 1; i < 100; i++) {
    const folder = path.join(parent, i === 1 ? name : `${name}-${i}`)
    if ((await lstat(folder).catch(() => null)) === null) return folder
  }
  return path.join(parent, `${name}-${Date.now()}`)
}

/** One opened file, until it is placed or closed. */
export class OpenedHandoff {
  private constructor(
    private readonly options: OpenOptions,
    readonly manifest: HandoffManifest,
    private readonly parts: { thread: string; pictures: string | null },
    private readonly code: CheckedCode | null,
    private readonly bytes: number,
  ) {}

  /** Throws for a file with anything wrong in it, which then leaves nothing behind. */
  static async read(
    file: string,
    password: string | null,
    options: OpenOptions,
  ): Promise<OpenedHandoff> {
    const { folder, git, signal, progress } = options
    let size = 0
    const parts = await readHandoff(file, password, folder, {
      signal,
      progress: (done, total) => {
        size = total
        progress('read', done, total)
      },
    })
    try {
      if (!parts.manifest || !parts.thread) throw new HandoffError('damaged', 'sections')
      const manifest = parseManifest(await readFile(parts.manifest, 'utf8'))
      if ((manifest.code === null) !== (parts.code === undefined)) {
        throw new HandoffError('damaged', 'code')
      }
      if ((manifest.pictures.length === 0) !== (parts.pictures === undefined)) {
        throw new HandoffError('damaged', 'pictures')
      }
      const kept = manifest.pictures.reduce((sum, { bytes }) => sum + bytes, 0)
      if (parts.pictures && (await stat(parts.pictures)).size !== kept) {
        throw new HandoffError('damaged', 'pictures')
      }
      progress('check', 0, null)
      const opened = new OpenedHandoff(
        options,
        manifest,
        { thread: parts.thread, pictures: parts.pictures ?? null },
        manifest.code &&
          (await checkCode(git, parts.code!, manifest.code, path.join(folder, 'git'), signal)),
        size,
      )
      // All of the thread is read before the user is asked anything about it.
      const { entries } = await opened.entries(null, [])
      if (entries.length !== manifest.entries || turnsOf(entries) !== manifest.turns) {
        throw new HandoffError('damaged', 'counts')
      }
      return opened
    } catch (error) {
      await rm(folder, { recursive: true, force: true })
      throw error
    }
  }

  /** What it holds, for the user to decide; a new folder would go beside `parent`'s others. */
  async offer(projects: readonly HandoffMatch[], parent: string): Promise<HandoffOffer> {
    const { manifest } = this
    return {
      title: manifest.title,
      from: manifest.from,
      agentId: manifest.agentId,
      turns: manifest.turns,
      madeAt: manifest.madeAt,
      bytes: this.bytes,
      code: manifest.code && {
        kind: manifest.code.kind,
        branch: manifest.code.branch,
        commits: manifest.code.commits,
        changed: manifest.code.changed,
        history: manifest.code.history,
      },
      matches: await this.matches(projects),
      folder: await freeFolder(parent, manifest.project || 'session'),
      leftOut: manifest.leftOut,
    }
  }

  private async matches(projects: readonly HandoffMatch[]): Promise<HandoffMatch[]> {
    const { git, signal } = this.options
    const { code } = this.manifest
    if (code?.kind !== 'git') return []
    const found: HandoffMatch[] = []
    // A few at a time: someone with many projects waits for as many runs of git.
    for (let at = 0; at < projects.length; at += 6) {
      const some = projects.slice(at, at + 6)
      const held = await Promise.all(
        some.map(({ path: root }) => holdsCode(git, root, code, signal)),
      )
      found.push(...some.filter((_, i) => held[i]))
    }
    return found
  }

  /** Writes the code where the user chose; `undo` takes back all that was written. */
  async place(
    place: HandoffPlace | null,
    name: string,
    worktreesOf: (repository: string) => Promise<string>,
  ): Promise<{
    projectPath: string | null
    worktree: WorktreeRecord | null
    undo: Placed['undo']
  }> {
    const { git, signal, progress } = this.options
    const nothing = async (): Promise<void> => {}
    progress('place', 0, null)
    if (!this.code) {
      if (place?.kind !== 'folder') {
        return { projectPath: place?.path ?? null, worktree: null, undo: nothing }
      }
      await mkdir(place.path, { recursive: true })
      return { projectPath: place.path, worktree: null, undo: nothing }
    }
    if (!place) throw invalidParams(t('handoff.placeNeeded'))
    if (place.kind === 'project') {
      const { record, undo } = await placeBeside(
        git,
        this.code,
        place.path,
        worktreesOf,
        name,
        signal,
      )
      return { projectPath: place.path, worktree: record, undo }
    }
    const { undo } = await placeInFolder(git, this.code, place.path, name, signal)
    const within = this.code.manifest.folder
    const projectPath = within === '' ? place.path : path.join(place.path, ...within.split('/'))
    await mkdir(projectPath, { recursive: true })
    return { projectPath, worktree: null, undo }
  }

  /** The session to make of it. */
  taken(
    placed: { projectPath: string | null; worktree: WorktreeRecord | null },
    choice: Pick<TakenSession, 'agentId' | 'options' | 'addProject'>,
    now: number,
  ): TakenSession {
    const { manifest } = this
    return {
      title: manifest.title,
      from: manifest.from || t('handoff.someone'),
      sourceAgent: manifest.agentId,
      ...choice,
      ...placed,
      entries: async (folder) => {
        const pictures = await this.pictures()
        const { entries } = await this.entries(folder, pictures, now)
        return { entries, blobs: pictures.filter((item) => item !== null) }
      },
    }
  }

  /** What was said beside it, for the discussion of the session made of it. */
  notes(sessionId: string, folder: string, platform: Platform): DiscussionNote[] {
    return this.manifest.notes.map(({ by, text, at, settled, about }, i) => ({
      id: `handoff-${i}`,
      sessionId,
      guest: { id: 'handoff', name: by || this.manifest.from || t('handoff.someone') },
      text,
      anchor:
        about?.kind === 'reply'
          ? {
              kind: 'reply',
              entryId: `e:${about.entry + 1}`,
              start: about.start,
              end: about.end,
              quote: about.quote,
            }
          : about?.kind === 'file' && isSafePath(about.path, platform === 'win32')
            ? {
                kind: 'file',
                projectPath: folder,
                path: about.path,
                lines: about.lines,
                quote: about.quote,
              }
            : null,
      settled,
      at,
    }))
  }

  async close(): Promise<void> {
    await rm(this.options.folder, { recursive: true, force: true })
  }

  private async entries(
    folder: string | null,
    pictures: readonly (StoredBlob | null)[],
    now = Date.now(),
  ): Promise<{ entries: ThreadEntry[] }> {
    const incoming = new IncomingEntries({
      folder,
      blobs: pictures.map((picture) => picture?.hash ?? null),
      now,
    })
    const entries: ThreadEntry[] = []
    let rest = ''
    const add = (line: string): void => {
      if (entries.length >= HANDOFF_LIMITS.entries) throw new HandoffError('too_big', 'entries')
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        throw new HandoffError('damaged', 'thread')
      }
      entries.push(incoming.entry(value))
    }
    const stream = createReadStream(this.parts.thread, { encoding: 'utf8', highWaterMark: 1 << 18 })
    for await (const chunk of stream as AsyncIterable<string>) {
      stopIfCancelled(this.options.signal)
      const lines = (rest + chunk).split('\n')
      rest = lines.pop()!
      if (rest.length > HANDOFF_LIMITS.entry) throw new HandoffError('too_big', 'entry')
      for (const line of lines) add(line)
    }
    if (rest !== '') throw new HandoffError('damaged', 'thread')
    return { entries }
  }

  /** The kept bytes, each named by its own hash here, whatever the file called it. */
  private async pictures(): Promise<(StoredBlob | null)[]> {
    const file = this.parts.pictures
    if (file === null) return []
    const kept: (StoredBlob | null)[] = []
    const handle = await open(file, 'r')
    try {
      let at = 0
      for (const { bytes, mimeType } of this.manifest.pictures) {
        stopIfCancelled(this.options.signal)
        const data = Buffer.alloc(bytes)
        const { bytesRead } = await handle.read(data, 0, bytes, at)
        if (bytesRead !== bytes) throw new HandoffError('damaged', 'pictures')
        at += bytes
        kept.push(
          bytes === 0
            ? null
            : {
                hash: createHash('sha256').update(data).digest('hex'),
                mime: mimeType,
                data: new Uint8Array(data),
              },
        )
      }
      return kept
    } finally {
      await handle.close()
    }
  }
}
