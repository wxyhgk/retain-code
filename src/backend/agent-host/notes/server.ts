// RetainNote's server for the Notes page. One already running, as RetainNote's own app starts, is
// used as it is, since two servers would write the same notes; else one is started here and goes
// with this host. RetainNote says where its server runs in `.retainnote-cache/server.json`.

import http from 'node:http'
import path from 'node:path'
import { notesPageOf, type NotesOpened } from '@shared/notes'
import { readJsonFile } from '../../../common/node/json-file'
import { isRetainNote, RETAIN_NOTE_SERVER } from '../../../common/node/retain-note'
import type { AppRunner, RunnableApp } from '../mini-apps/runner'

const ID = 'retainnote'
/** RetainNote's usual port: its page keeps drafts and choices per address, so it should not move. */
const PORT = 4321
const STARTED = '/api/retainnote/started'

export interface NotesTimings {
  /** How long a server that says it runs has to answer before it is taken for gone. */
  runningMs: number
  /** How long one started here has to answer once it takes connections. */
  startedMs: number
  pollMs: number
}

const TIMINGS: NotesTimings = { runningMs: 5_000, startedMs: 60_000, pollMs: 200 }

export interface NotesServerDeps {
  runner: Pick<AppRunner, 'start' | 'stop' | 'stopAll' | 'logs'>
  alive(pid: number): boolean
  delay(ms: number): Promise<void>
  timings?: Partial<NotesTimings>
}

export class NotesServer {
  private readonly timings: NotesTimings
  private opening: { folder: string; done: Promise<NotesOpened> } | null = null
  /** The folder of the server started here. */
  private started: string | null = null

  constructor(private readonly deps: NotesServerDeps) {
    this.timings = { ...TIMINGS, ...deps.timings }
  }

  /** The address of the notes in `folder`, its server started when none runs. */
  open(folder: string): Promise<NotesOpened> {
    if (this.opening?.folder === folder) return this.opening.done
    const before = this.opening?.done ?? Promise.resolve()
    const opening = {
      folder,
      done: before
        .then(() => this.find(folder))
        .catch((error: unknown): NotesOpened => ({ failure: 'failed', message: messageOf(error) }))
        .finally(() => {
          if (this.opening === opening) this.opening = null
        }),
    }
    this.opening = opening
    return opening.done
  }

  async stop(): Promise<void> {
    await this.deps.runner.stopAll()
  }

  private async find(folder: string): Promise<NotesOpened> {
    if (!(await isRetainNote(folder))) return { failure: 'not_retainnote' }
    if (this.started !== null && this.started !== folder) {
      await this.deps.runner.stop(ID)
      this.started = null
    }
    const running = await this.answering(folder, this.timings.runningMs)
    if (running) return { url: running }
    // One that was started here and stopped answering makes way for the next.
    if (this.started !== null) await this.deps.runner.stop(ID)
    this.started = folder
    const app: RunnableApp = {
      id: ID,
      folder,
      port: PORT,
      dev: { command: ['node', RETAIN_NOTE_SERVER, '--port', '{port}'] },
    }
    const state = await this.deps.runner.start(app)
    if (state.run !== 'running') return this.failed(state.problem)
    const url = await this.answering(folder, this.timings.startedMs)
    return url ? { url } : this.failed()
  }

  private failed(problem?: string): NotesOpened {
    const message = [problem, ...this.deps.runner.logs(ID).slice(-8)].filter(Boolean).join('\n')
    return { failure: 'failed', ...(message ? { message } : {}) }
  }

  /** The page of the server the folder names, once it answers; null when none runs. */
  private async answering(folder: string, withinMs: number): Promise<string | null> {
    const until = Date.now() + withinMs
    for (;;) {
      const url = await this.named(folder)
      if (url === null) return null
      if (await answers(new URL(STARTED, url))) return url
      if (Date.now() >= until) return null
      await this.deps.delay(this.timings.pollMs)
    }
  }

  private async named(folder: string): Promise<string | null> {
    const read = await readJsonFile(path.join(folder, '.retainnote-cache', 'server.json'))
    if (read.kind !== 'ok' || typeof read.value !== 'object' || read.value === null) return null
    const { pid, url } = read.value as { pid?: unknown; url?: unknown }
    if (!Number.isSafeInteger(pid) || (pid as number) <= 0 || typeof url !== 'string') return null
    return this.deps.alive(pid as number) ? notesPageOf(url) : null
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function answers(url: URL): Promise<boolean> {
  return new Promise((resolve) => {
    // eslint-disable-next-line kettu/one-way-out -- the notes' server on this computer.
    const request = http.get(url, { timeout: 2_000 }, (response) => {
      response.resume()
      resolve(response.statusCode === 200)
    })
    request.once('timeout', () => request.destroy())
    request.once('error', () => resolve(false))
  })
}
