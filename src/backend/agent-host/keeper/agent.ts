// One agent the keeper runs: Claude Code over its stdio, one JSON message per line. While a host is
// there every line passes through; while none is, the lines are kept, what is the user's to answer
// waits, and the rest of the agent's questions get the answer the host would have given.

import { spawn as spawnProcess, type ChildProcess } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { awayAnswer, hookTable, type HookTable } from './away'
import type { AwayRules, FromKeeper, KeptAgent, ToKeeper } from './protocol'
import { Spool } from './spool'

type Json = Record<string, unknown>

export type SpawnFn = typeof spawnProcess

export interface KeptProcessOptions {
  spawn?: SpawnFn
  now?: () => number
  log(message: string): void
  /** The process is gone and a host has been told, or its start failed. */
  finished(agent: KeptProcess): void
}

/** With a host there, beyond this the oldest lines it has had go. */
const SEEN_LIMIT = 32 * 1024 * 1024
/** With no host, beyond this the agent waits at its next line instead of filling the memory. */
const UNSEEN_LIMIT = 128 * 1024 * 1024
/** A host stores a thread within this, so what it showed longer ago is safe. */
const SHOWN_AFTER_MS = 5_000
/** Between closing its stdin, `SIGTERM` and `SIGKILL`. */
const STOP_STEP_MS = 5_000

const HOLD_ALL: AwayRules = { mode: '', plugins: true, hosted: [] }

export class KeptProcess {
  private readonly child: ChildProcess
  private readonly startedAt: number
  private readonly spool = new Spool()
  private readonly now: () => number
  private send: ((message: FromKeeper) => void) | null = null
  /** Whether the host has asked for the lines, and not only taken the agent. */
  private flowing = false
  private rest = ''
  /** The first `initialize` and its answer, which every later host gets. */
  private init: { id: string; hooks: string; answer: Json | null } | null = null
  private hooks: HookTable = {}
  private away: AwayRules = HOLD_ALL
  private note: unknown = null
  /** Questions of the agent nobody has answered, by id. */
  private readonly asked = new Map<string, { line: string; request: Json }>()
  /** Questions answered while no host was there that one still hears of; its answers are dropped. */
  private readonly told = new Map<string, string>()
  private working = false
  private tasks = 0
  private jobs = 0
  private exit: { code: number | null; signal: string | null } | null = null
  private stopping = false
  /** The host asked for its end, so it hears of it even before `replay`. */
  private ending = false
  /** When it last had something to do, or its host went. */
  private quietSince: number
  private leftAt: number | null = null

  constructor(
    private readonly start: Extract<ToKeeper, { type: 'start' }>,
    private readonly options: KeptProcessOptions,
  ) {
    this.now = options.now ?? Date.now
    this.startedAt = this.now()
    this.quietSince = this.startedAt
    this.child = (options.spawn ?? spawnProcess)(start.command, start.args, {
      cwd: start.cwd,
      env: start.env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, as the host starts an agent, so its whole tree can be stopped.
      detached: true,
    })
    const { child } = this
    child.once('spawn', () => {
      this.send?.({
        type: 'started',
        id: this.id,
        pid: child.pid ?? 0,
        startedAt: this.startedAt,
      })
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return options.log(`${this.id}: ${error.message}`)
      this.exit = { code: null, signal: null }
      this.send?.({ type: 'failed', id: this.id, message: error.message, code: error.code ?? null })
      this.removeFiles()
      options.finished(this)
    })
    child.stdin?.on('error', () => {})
    const decoder = new StringDecoder('utf8')
    child.stdout?.on('data', (chunk: Buffer) => this.read(decoder.write(chunk)))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (text: string) => this.send?.({ type: 'stderr', id: this.id, text }))
    // Once its output has been read as well.
    child.once('close', (code, signal) => {
      if (this.exit) return
      if (this.rest.trim() !== '') this.line(this.rest)
      this.exit = { code, signal }
      this.working = false
      this.tasks = 0
      this.jobs = 0
      this.asked.clear()
      this.quietSince = this.now()
      this.removeFiles()
      if (!this.send) {
        options.log(`${this.id}: exited with ${code ?? signal} while no app was there`)
        // Its last words wait for the app.
        if (!this.spool.empty && !this.stopping) return
      } else if (!this.flowing && !this.ending) return
      this.tellExit()
      options.finished(this)
    })
  }

  get id(): string {
    return this.start.id
  }

  get attached(): boolean {
    return this.send !== null
  }

  /** It works, waits for the user, or has work of its own that goes on. */
  get busy(): boolean {
    return this.working || this.tasks > 0 || this.jobs > 0 || this.asked.size > 0
  }

  /** A host can take it over: it got as far as answering the first one. */
  get ready(): boolean {
    return this.init?.answer != null
  }

  describe(): KeptAgent {
    return {
      id: this.id,
      session: this.start.session,
      pid: this.child.pid ?? 0,
      startedAt: this.startedAt,
      busy: this.busy,
      owes: !this.spool.empty,
      exited: this.exit !== null,
      files: this.start.files,
      note: this.note,
    }
  }

  /** How long it has had no host, and how long it has had nothing to do either. */
  idle(): { awayMs: number; quietMs: number } {
    const now = this.now()
    return {
      awayMs: this.leftAt === null ? 0 : now - this.leftAt,
      quietMs: this.busy || this.leftAt === null ? 0 : now - Math.max(this.quietSince, this.leftAt),
    }
  }

  get exited(): boolean {
    return this.exit !== null
  }

  // From the host.

  /** `flowing` from the start for the host that started it; one that takes it asks for `replay`. */
  attach(send: (message: FromKeeper) => void, flowing: boolean): void {
    this.send = send
    this.flowing = flowing
    this.leftAt = null
    this.child.stdout?.resume()
  }

  replay(): void {
    const { send } = this
    if (!send || this.flowing) return
    for (const { line, at, seen } of this.spool.lines()) {
      send({ type: 'line', id: this.id, line, at, seen })
    }
    for (const line of this.told.values()) send({ type: 'line', id: this.id, line })
    for (const { line } of this.asked.values()) send({ type: 'line', id: this.id, line })
    this.spool.markSeen()
    this.flowing = true
    send({ type: 'replayed', id: this.id })
    if (this.exit) {
      this.tellExit()
      this.options.finished(this)
    }
  }

  shown(): void {
    if (this.flowing) this.spool.settle(this.tasks > 0, this.now() - SHOWN_AFTER_MS)
  }

  setNote(note: unknown, away: AwayRules): void {
    this.note = note
    this.away = away
  }

  detach(): void {
    if (!this.send) return
    this.send = null
    this.flowing = false
    this.leftAt = this.now()
    // What the host was still answering is no longer answered by it.
    for (const id of [...this.asked.keys()]) void this.answerAway(id)
  }

  input(line: string): void {
    if (this.exit) return
    const message = parse(line)
    if (message?.type === 'control_response') {
      const id = String((message.response as Json | undefined)?.request_id)
      if (this.told.delete(id)) return
      this.asked.delete(id)
    } else if (message?.type === 'control_request') {
      const request = message.request as Json | undefined
      if (request?.subtype === 'initialize') {
        const hooks = JSON.stringify(request.hooks ?? null)
        if (this.init) return this.initializeAgain(String(message.request_id), hooks)
        this.init = { id: String(message.request_id), hooks, answer: null }
        this.hooks = hookTable(request.hooks)
      }
    } else if (message?.type === 'user') {
      this.working = true
    }
    this.child.stdin?.write(`${line}\n`)
  }

  end(): void {
    this.ending = true
    if (this.exit) {
      this.tellExit()
      this.options.finished(this)
    } else this.child.stdin?.end()
  }

  signal(signal: string): void {
    if (this.exit) return this.end()
    this.ending = true
    this.child.kill(signal as NodeJS.Signals)
  }

  /** Ends it as the host would: EOF, then its process group. */
  stop(): void {
    if (this.stopping || this.exit) return
    this.stopping = true
    this.child.stdout?.resume()
    this.end()
    const steps: NodeJS.Signals[] = ['SIGTERM', 'SIGKILL']
    const next = (): void => {
      const signal = steps.shift()
      if (!signal || this.exit || !this.child.pid) return
      try {
        process.kill(-this.child.pid, signal)
      } catch {
        this.child.kill(signal)
      }
      setTimeout(next, STOP_STEP_MS).unref()
    }
    setTimeout(next, STOP_STEP_MS).unref()
  }

  // From the agent.

  private read(text: string): void {
    const parts = (this.rest + text).split('\n')
    this.rest = parts.pop()!
    for (const part of parts) if (part.trim() !== '') this.line(part)
  }

  private line(line: string): void {
    const message = parse(line)
    const there = this.send !== null && this.flowing
    if (!message) {
      if (there) this.forward(line)
      return
    }
    switch (message.type) {
      case 'keep_alive':
        if (there) this.forward(line)
        return
      case 'control_response': {
        const response = message.response as Json | undefined
        if (this.init && response?.request_id === this.init.id && response.subtype === 'success') {
          this.init.answer = message
        }
        // Also before `replay`: these answer what this host asked.
        this.forward(line)
        return
      }
      case 'control_request': {
        const id = String(message.request_id)
        const request = (message.request ?? {}) as Json
        this.asked.set(id, { line, request })
        this.countJobs(request)
        if (there) this.forward(line)
        else if (!this.send) void this.answerAway(id)
        return
      }
      case 'control_cancel_request':
        this.asked.delete(String(message.request_id))
        if (there) this.forward(line)
        return
    }
    this.spool.push(line, message, this.now(), there)
    if (there) this.forward(line)
    this.follow(message)
    if (there) this.spool.trim(SEEN_LIMIT)
    else if (this.spool.bytes > UNSEEN_LIMIT && !this.send) this.child.stdout?.pause()
  }

  /** Notes whether it works, and drops what a host has had once it does not. */
  private follow(message: Json): void {
    if (message.type !== 'system') return
    if (message.subtype === 'background_tasks_changed' && Array.isArray(message.tasks)) {
      this.tasks = message.tasks.length
    } else if (message.subtype === 'session_state_changed') {
      this.working = message.state !== 'idle'
      if (!this.working) this.spool.rest(this.now())
    }
    if (!this.busy) this.quietSince = this.now()
  }

  /** The end of a turn names the jobs that wake the agent later. */
  private countJobs(request: Json): void {
    const input = request.input as Json | undefined
    if (request.subtype === 'hook_callback' && Array.isArray(input?.session_crons)) {
      this.jobs = input.session_crons.length
    }
  }

  private async answerAway(id: string): Promise<void> {
    const asked = this.asked.get(id)
    if (!asked) return
    const answer = await awayAnswer(asked.request, this.hooks, this.away).catch(
      () => 'hold' as const,
    )
    // A host may be back, or the agent may have taken the question back.
    if (answer === 'hold' || this.send || !this.asked.delete(id)) return
    if (answer.tell) this.told.set(id, asked.line)
    this.child.stdin?.write(
      `${JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: id, response: answer.response },
      })}\n`,
    )
  }

  /**
   * A second `initialize` would make the agent fail the hooks it waits for, so the first one's
   * answer goes to the host again. That holds only while the hooks are the same ones.
   */
  private initializeAgain(requestId: string, hooks: string): void {
    const { init } = this
    if (!init?.answer || init.hooks !== hooks) {
      this.options.log(`${this.id}: the app asks for other hooks; ending the agent`)
      this.forward(
        JSON.stringify({
          type: 'control_response',
          response: { subtype: 'error', request_id: requestId, error: 'The hooks changed' },
        }),
      )
      this.stop()
      return
    }
    const response = { ...(init.answer.response as Json), request_id: requestId }
    this.forward(JSON.stringify({ ...init.answer, response }))
  }

  private forward(line: string): void {
    this.send?.({ type: 'line', id: this.id, line })
  }

  private tellExit(): void {
    if (this.exit) this.send?.({ type: 'exit', id: this.id, ...this.exit })
  }

  private removeFiles(): void {
    for (const file of this.start.files) void rm(file, { force: true }).catch(() => {})
  }
}

function parse(line: string): Json | null {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null ? (value as Json) : null
  } catch {
    return null
  }
}
