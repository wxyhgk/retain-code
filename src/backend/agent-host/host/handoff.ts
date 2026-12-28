// Handing a session to someone else, and taking one: the work behind the `handoff.*` requests, one
// folder for each, and whose it is. A guest gets a file only of what is shared with them, and only
// while the owner lets them take things along.

import { open, readdir, rm, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { SessionSummary } from '@shared/agent-host'
import { decodeProviderModelChoice, providerEffortOptionId } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import {
  handoffFileName,
  type HandoffPlace,
  type HandoffProgress,
  type HandoffStage,
} from '@shared/handoff'
import type { PortGuest } from '@shared/remote/share'
import type { AgentId } from '@shared/thread'
import { canonicalPath, isInside, samePath } from '../../../common/node/paths'
import { HostError, invalidParams, notFound } from '../errors'
import { HandoffCancelled, handoffHostError } from '../handoff/errors'
import { isLocked } from '../handoff/format'
import { HandoffGit } from '../handoff/git'
import { makeHandoff, previewHandoff, signerOf, type MakeOptions } from '../handoff/make'
import { OpenedHandoff } from '../handoff/open'
import { t } from '../i18n'
import { threadSecrets } from '../sessions/secret-scrub'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

/** How long a guest whose connection dropped may come back for the rest of their file. */
const GUEST_FILE_MS = 10 * 60_000
/** Files made for guests at once, over all of them. */
const MAX_GUEST_FILES = 3
/** The least time between two progress events. */
const PROGRESS_MS = 100

interface Job {
  id: string
  portId: string
  /** Null for the owner. */
  guestId: string | null
  sessionId: string | null
  folder: string
  stop: AbortController
  running: boolean
  file: string | null
  opened: OpenedHandoff | null
  forget: ReturnType<typeof setTimeout> | null
}

export class HostHandoff {
  private readonly jobs = new Map<string, Job>()
  private readonly root: string
  private readonly git: HandoffGit
  /** What a crash left behind is gone before anything new is written. */
  private cleared: Promise<void> | null = null

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'agents' | 'guests' | 'machine' | 'stores'>,
  ) {
    this.root = path.join(options.userDataPath, 'handoff')
    this.git = new HandoffGit(() => core.env.agentEnv() as NodeJS.ProcessEnv, options.platform)
  }

  /** A window closed or a guest left: what runs for them stops. */
  portClosed(portId: string): void {
    for (const job of [...this.jobs.values()]) {
      if (job.portId !== portId) continue
      if (job.guestId === null || job.running) this.drop(job)
      else this.forgetLater(job)
    }
  }

  /** A guest was put out or may take nothing along any more. */
  guestOut(guestId: string): void {
    for (const job of [...this.jobs.values()]) if (job.guestId === guestId) this.drop(job)
  }

  private forgetLater(job: Job): void {
    if (job.forget) clearTimeout(job.forget)
    job.forget = setTimeout(() => this.drop(job), GUEST_FILE_MS)
    job.forget.unref?.()
  }

  private drop(job: Job): void {
    if (job.forget) clearTimeout(job.forget)
    if (this.jobs.get(job.id) === job) this.jobs.delete(job.id)
    job.stop.abort()
    // What still runs in the folder ends first, and removes it then.
    if (!job.running) void this.clear(job.folder)
  }

  private async clear(folder: string): Promise<void> {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      this.core.diagnostics.log(
        'warn',
        `Could not remove a handoff's folder: ${(error as Error).message}`,
      )
    })
  }

  /** Runs work under an id until it ends, is dropped, or its asker leaves. */
  private async work<T>(
    asked: { id: string; portId: string; sessionId: string | null },
    keep: boolean,
    run: (
      job: Job,
      progress: (stage: HandoffStage, done: number, total: number | null) => void,
    ) => Promise<T>,
  ): Promise<T> {
    const guest = this.parts.guests.at(asked.portId)
    const before = this.jobs.get(asked.id)
    if (before && before.guestId !== (guest?.id ?? null))
      throw new HostError('busy', t('handoff.busy'))
    if (before) this.drop(before)
    if (guest) this.makeRoom(guest)
    const job: Job = {
      ...asked,
      guestId: guest?.id ?? null,
      folder: path.join(this.root, `${asked.id}-${Date.now().toString(36)}`),
      stop: new AbortController(),
      running: true,
      file: null,
      opened: null,
      forget: null,
    }
    this.jobs.set(job.id, job)
    let done = false
    try {
      this.cleared ??= this.clearAll()
      await this.cleared
      await this.core.env.ready()
      const result = await run(job, this.progressOf(job))
      if (job.stop.signal.aborted) throw new HandoffCancelled()
      done = true
      return result
    } catch (error) {
      if (!(error instanceof HostError) && !(error instanceof HandoffCancelled)) {
        // The reason alone: names of files and what is in them stay out of the log.
        const { name, message } = error as Error
        this.core.diagnostics.log('warn', `A handoff failed: ${name} ${message.slice(0, 300)}`)
      }
      throw handoffHostError(job.stop.signal.aborted ? new HandoffCancelled() : error)
    } finally {
      job.running = false
      if (!done || !keep) {
        if (this.jobs.get(job.id) === job) this.jobs.delete(job.id)
        await this.clear(job.folder)
      }
    }
  }

  /** One file at a time for a guest, and only so many for all of them. */
  private makeRoom(guest: PortGuest): void {
    for (const job of [...this.jobs.values()]) if (job.guestId === guest.id) this.drop(job)
    if ([...this.jobs.values()].filter((job) => job.guestId !== null).length >= MAX_GUEST_FILES) {
      throw new HostError('busy', t('handoff.busy'))
    }
  }

  private async clearAll(): Promise<void> {
    const left = await readdir(this.root).catch(() => [])
    await Promise.all(left.map((name) => this.clear(path.join(this.root, name))))
    await mkdir(this.root, { recursive: true, mode: 0o700 })
  }

  private progressOf(job: Job): (stage: HandoffStage, done: number, total: number | null) => void {
    let last = { stage: null as HandoffStage | null, at: 0 }
    return (stage, done, total) => {
      const now = Date.now()
      if (stage === last.stage && done !== total && now - last.at < PROGRESS_MS) return
      last = { stage, at: now }
      const event: HandoffProgress = { id: job.id, stage, done, total }
      this.core.hub.send([job.portId], { type: 'handoff.progress', ...event })
    }
  }

  /** The asker's own work by its id; for a guest only while its session is shared with them. */
  private mine(id: string, portId: string): Job {
    const guest = this.parts.guests.at(portId)
    const job = this.jobs.get(id)
    if (!job || job.guestId !== (guest?.id ?? null)) throw notFound(t('handoff.gone'))
    if (guest && (job.sessionId === null || !this.parts.guests.reaches(guest, job.sessionId))) {
      this.drop(job)
      throw notFound(t('handoff.gone'))
    }
    return job
  }

  private async makeOptions(
    job: Job,
    sessionId: string,
    choice: MakeOptions['choice'],
    progress: MakeOptions['progress'],
  ): Promise<MakeOptions> {
    await mkdir(job.folder, { recursive: true, mode: 0o700 })
    return {
      git: this.git,
      source: await this.core.sessions.handoffs.source(sessionId),
      notes: await this.parts.stores.discussions.list(sessionId),
      secrets: threadSecrets.list(),
      home: this.options.homeDir ?? os.homedir(),
      folder: job.folder,
      choice,
      signal: job.stop.signal,
      progress,
    }
  }

  handlers(): HandlersOf<`handoff.${string}`> {
    return {
      'handoff.preview': ({ id, sessionId, secretHistory }, { portId }) =>
        this.work({ id, portId, sessionId }, false, async (job, progress) =>
          previewHandoff(
            await this.makeOptions(
              job,
              sessionId,
              { code: true, secretHistory, notes: false },
              progress,
            ),
          ),
        ),
      'handoff.make': async ({ id, sessionId, choice, from, password, target }, { portId }) => {
        const guest = this.parts.guests.at(portId)
        // A guest gets what the owner would get without choosing anything, and names no place here.
        if (guest && (target !== null || password !== null || from !== null)) {
          throw invalidParams('A guest chooses only whether the code comes along')
        }
        const chosen = guest ? { code: choice.code, secretHistory: false, notes: false } : choice
        return this.work({ id, portId, sessionId }, target === null, async (job, progress) => {
          const options = await this.makeOptions(job, sessionId, chosen, progress)
          const kept = target ?? path.join(job.folder, 'file')
          const bytes = await makeHandoff(options, {
            target: kept,
            from: from ?? (await signerOf(options)),
            password,
            now: Date.now(),
          })
          job.file = kept
          return { id, name: handoffFileName(options.source.title ?? ''), bytes }
        })
      },
      'handoff.read': async ({ id, offset, length }, { portId }) => {
        const job = this.mine(id, portId)
        if (job.file === null || job.running) throw notFound(t('handoff.gone'))
        // Someone who came back after their connection dropped goes on from here.
        job.portId = portId
        if (job.forget) clearTimeout(job.forget)
        job.forget = null
        const handle = await open(job.file, 'r').catch(() => {
          throw notFound(t('handoff.gone'))
        })
        try {
          const { size } = await handle.stat()
          const data = Buffer.alloc(Math.min(length, Math.max(0, size - offset)))
          await handle.read(data, 0, data.length, offset)
          return { data: data.toString('base64'), size }
        } finally {
          await handle.close()
        }
      },
      'handoff.drop': ({ id }, { portId }) => {
        const job = this.jobs.get(id)
        if (job && job.guestId === (this.parts.guests.at(portId)?.id ?? null)) this.drop(job)
      },
      'handoff.inspect': ({ id, path: file, password }, { portId }) =>
        this.work({ id, portId, sessionId: null }, true, async (job, progress) => {
          if (password === null && (await isLocked(file))) return { locked: true, wrong: false }
          try {
            job.opened = await OpenedHandoff.read(file, password, {
              git: this.git,
              folder: job.folder,
              signal: job.stop.signal,
              progress,
            })
          } catch (error) {
            const wrong = (error as { fault?: unknown }).fault === 'password'
            if (wrong) return { locked: true, wrong: true }
            throw error
          }
          const projects = this.core.projects
            .list()
            .toSorted((a, b) => b.lastOpenedAt - a.lastOpenedAt)
          const parent = projects[0]
            ? path.dirname(projects[0].path)
            : (this.options.homeDir ?? os.homedir())
          return {
            locked: false,
            offer: await job.opened.offer(
              projects.map(({ path: root, name }) => ({ path: root, name })),
              parent,
            ),
          }
        }),
      'handoff.take': async ({ id, place, agentId, model, effort }, { portId }) => {
        const job = this.mine(id, portId)
        const { opened } = job
        if (!opened || job.running) throw notFound(t('handoff.gone'))
        if (!this.core.agents.has(agentId)) {
          throw invalidParams(t('agent.unknown', { agent: agentId }))
        }
        this.core.agents.assertEnabled(agentId)
        job.running = true
        try {
          if (place) await this.assertPlace(place)
          return await this.take(job, opened, place, {
            agentId,
            options: this.optionsOf(agentId, model, effort),
            addProject: place?.kind === 'folder',
          })
        } catch (error) {
          throw handoffHostError(job.stop.signal.aborted ? new HandoffCancelled() : error)
        } finally {
          job.running = false
          if (job.stop.signal.aborted) await this.clear(job.folder)
        }
      },
    }
  }

  private async assertPlace(place: { kind: 'project' | 'folder'; path: string }): Promise<void> {
    const { platform, userDataPath } = this.options
    if (place.kind === 'project') {
      if (!this.core.projects.find(place.path))
        throw invalidParams(t('project.notExist', { path: place.path }))
      return
    }
    const [target, own] = await Promise.all([
      canonicalPath(path.resolve(place.path)),
      canonicalPath(path.resolve(userDataPath)),
    ])
    if (samePath(target, own, platform) || isInside(target, own, platform)) {
      throw invalidParams(t('handoff.folderInside'))
    }
  }

  /** A choice of the agent menu as the agent's own options, which its last read list names. */
  private optionsOf(
    agentId: AgentId,
    model: string | null,
    effort: string | null,
  ): Record<string, string> {
    const known = this.parts.agents.agentOptions.get(agentId)
    const id = (category: string): string | undefined =>
      known?.config.find((option) => option.category === category)?.id
    const provided = model !== null && decodeProviderModelChoice(model) !== null
    const effortId =
      (provided ? providerEffortOptionId(harnessOf(agentId)) : null) ??
      (model === null ? undefined : known?.levels[model]?.id) ??
      id('thought_level')
    return {
      ...(model === null ? {} : { [id('model') ?? 'model']: model }),
      ...(effort === null ? {} : { [effortId ?? 'thought_level']: effort }),
    }
  }

  private async take(
    job: Job,
    opened: OpenedHandoff,
    place: HandoffPlace | null,
    choice: Parameters<OpenedHandoff['taken']>[1],
  ): Promise<SessionSummary> {
    const placed = await opened.place(place, job.id, (repository) =>
      this.parts.machine.worktrees.folderFor(repository),
    )
    const taken = opened.taken(placed, choice, Date.now())
    const summary = await this.core.sessions.handoffs.take(taken).catch(async (error: unknown) => {
      await placed.undo()
      throw error
    })
    const folder = placed.worktree?.cwd ?? placed.worktree?.path ?? summary.projectPath
    await this.parts.stores.discussions.bring(
      summary.id,
      opened.notes(summary.id, folder, this.options.platform),
    )
    this.jobs.delete(job.id)
    void this.clear(job.folder)
    return summary
  }
}
