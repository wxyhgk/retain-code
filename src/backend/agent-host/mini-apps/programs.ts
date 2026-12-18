// Programs an app runs once and waits for: those its pages start with `run`, and the install of its
// packages. Each is its arguments, never a line for a shell, has a limit on its time and output,
// and ends with everything it started when its page, its app or the host goes. They run with the
// user's rights, which is what the user is told before allowing it.

import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { Platform } from '@shared/platform'
import { spawnAgent, type SpawnedAgent } from '../system/agent-process'
import { CapabilityError, type CapabilityHandler } from '../artifacts/runtime/dispatcher'
import { resolveInProject } from '../artifacts/runtime/files-capability'
import {
  findCommand,
  isExecutableFile,
  needsShell,
  type Env,
} from '../../../common/node/find-command'
import { isInside } from '../../../common/node/paths'
import type { ProcessControl } from '../system/process-tree'
import { requestedFolder, type AppFolders } from './files'

export const RUN_MS = 60_000
export const RUN_MAX_MS = 10 * 60_000
export const OUTPUT_BYTES = 1024 * 1024
export const INPUT_CHARS = 1024 * 1024
/** Programs one app runs at once. */
export const AT_ONCE = 4
const WORDS = 256
const COMMAND_CHARS = 64 * 1024
const STOP = { eofMs: 0, termMs: 2_000 }

export interface ProgramsDeps {
  platform: Platform
  /** What the programs get as their environment. */
  env(): Env | Promise<Env>
  control?: ProcessControl
}

/** Why a program ended before it was done. */
export type Stopped = 'time' | 'output' | 'cancelled'

export interface ProgramEnd {
  code: number | null
  signal: string | null
  stopped: Stopped | null
  /** It could not be started. */
  error?: string
}

export interface ProgramRun {
  command: readonly string[]
  cwd: string
  input?: string
  timeoutMs: number
  outputBytes: number
  signal?: AbortSignal
  /** Whether a `.cmd` of Windows may run, which needs cmd.exe; for commands of the manifest. */
  shims?: boolean
  onOutput(stream: 'stdout' | 'stderr', text: string): void
}

export class AppPrograms {
  private readonly running = new Map<string, Set<AbortController>>()
  private readonly ends = new Set<Promise<unknown>>()
  private closed = false

  constructor(private readonly deps: ProgramsDeps) {}

  count(id: string): number {
    return this.running.get(id)?.size ?? 0
  }

  /** Runs a program for the app `id` to its end; never throws. */
  async run(id: string, run: ProgramRun): Promise<ProgramEnd> {
    const controller = new AbortController()
    const cancel = (): void => controller.abort()
    if (this.closed || run.signal?.aborted)
      return { code: null, signal: null, stopped: 'cancelled' }
    run.signal?.addEventListener('abort', cancel, { once: true })
    let set = this.running.get(id)
    if (!set) this.running.set(id, (set = new Set()))
    set.add(controller)
    const end = this.execute(run, controller.signal).catch((error: unknown): ProgramEnd => ({
      code: null,
      signal: null,
      stopped: null,
      error: error instanceof Error ? error.message : String(error),
    }))
    this.ends.add(end)
    try {
      return await end
    } finally {
      this.ends.delete(end)
      set.delete(controller)
      if (set.size === 0 && this.running.get(id) === set) this.running.delete(id)
      run.signal?.removeEventListener('abort', cancel)
    }
  }

  stop(id: string): void {
    for (const controller of this.running.get(id) ?? []) controller.abort()
  }

  async stopAll(): Promise<void> {
    this.closed = true
    for (const id of [...this.running.keys()]) this.stop(id)
    await Promise.all(this.ends)
  }

  private async execute(run: ProgramRun, signal: AbortSignal): Promise<ProgramEnd> {
    const { platform } = this.deps
    const env = await this.deps.env()
    const program = await this.find(run.command[0]!, run.cwd, env)
    const args = run.command.slice(1)
    const shell = needsShell(program, platform)
    // cmd.exe alone can run a `.cmd`, and would read these characters as its own.
    if (shell && (!run.shims || args.some((word) => /["%!^&|<>\r\n]/.test(word)))) {
      throw new Error(`${run.command[0]} is a command file, which Windows runs only in a shell.`)
    }
    if (signal.aborted) return { code: null, signal: null, stopped: 'cancelled' }
    let stopped: Stopped | null = null
    let child: SpawnedAgent | null = null
    let left = run.outputBytes
    const stop = (why: Stopped): void => {
      if (stopped) return
      stopped = why
      void child?.stop()
    }
    const decoder = new StringDecoder('utf8')
    const take = (stream: 'stdout' | 'stderr', text: string): void => {
      if (text === '') return
      if (left <= 0) return stop('output')
      const bytes = Buffer.from(text, 'utf8')
      const fits = bytes.length <= left
      run.onOutput(stream, fits ? text : bytes.subarray(0, left).toString('utf8'))
      left -= bytes.length
      if (!fits) stop('output')
    }
    child = spawnAgent(
      { command: program, args, env: {}, shell, display: { command: program, args, env: {} } },
      {
        platform,
        env,
        cwd: run.cwd,
        timings: STOP,
        onStderr: (text) => take('stderr', text),
        ...(this.deps.control ? { control: this.deps.control } : {}),
      },
    )
    const { stdin, stdout } = child.child
    stdout!.on('data', (chunk: Buffer) => take('stdout', decoder.write(chunk)))
    // Until its output is closed or, with a child of its own holding it open, a moment after it.
    const closed = new Promise<void>((resolve) => child.child.once('close', () => resolve()))
    stdin!.end(run.input ?? '')
    const timer = setTimeout(() => stop('time'), run.timeoutMs)
    const cancel = (): void => stop('cancelled')
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    const exit = await child.exited
    let wait: ReturnType<typeof setTimeout> | undefined
    await Promise.race([closed, new Promise((resolve) => (wait = setTimeout(resolve, 500)))])
    clearTimeout(wait)
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    take('stdout', decoder.end())
    // Whatever it left in its group would otherwise outlive the app's hold on it.
    if (platform !== 'win32' && child.pid) killGroup(child.pid)
    return {
      code: exit.code,
      signal: exit.signal,
      stopped,
      ...(exit.error === undefined ? {} : { error: exit.error }),
    }
  }

  private async find(command: string, cwd: string, env: Env): Promise<string> {
    const { platform } = this.deps
    const isExecutable = (file: string): Promise<boolean> => isExecutableFile(file, platform)
    const relative = /[/\\]/.test(command) && !path.isAbsolute(command)
    const wanted = relative ? path.resolve(cwd, command) : command
    if (relative && !isInside(wanted, cwd, platform)) {
      throw new Error(`${command} lies outside the folder it would run in.`)
    }
    const file = await findCommand(wanted, { platform, env, isExecutable })
    if (!file) throw new Error(`There is no program ${command}.`)
    return file
  }
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Nothing is left of it.
  }
}

const fields = (args: unknown): Record<string, unknown> =>
  typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}

const invalid = (message: string): CapabilityError => new CapabilityError('invalid', message)

export function runCapability(
  programs: AppPrograms,
  deps: AppFolders,
  platform: Platform = process.platform as Platform,
): CapabilityHandler {
  return {
    name: 'run',
    consent: true,
    ops: ['exec'],
    call: (_, op) => Promise.reject(new CapabilityError('unsupported', `run.${op} streams.`)),
    async stream(ctx, op, args, emit) {
      if (op !== 'exec') throw new CapabilityError('unsupported', `run has no ${op}.`)
      const o = fields(args)
      const command = o.command
      if (
        !Array.isArray(command) ||
        command.length === 0 ||
        command.length > WORDS ||
        !command.every((word) => typeof word === 'string' && !word.includes('\0')) ||
        command[0] === ''
      ) {
        throw invalid('command must be a list of texts, the program first: ["git", "status"].')
      }
      if ((command as string[]).reduce((sum, word) => sum + word.length, 0) > COMMAND_CHARS) {
        throw new CapabilityError('too_large', 'The command is too long.')
      }
      const timeoutMs = o.timeoutMs ?? RUN_MS
      if (typeof timeoutMs !== 'number' || !(timeoutMs >= 100 && timeoutMs <= RUN_MAX_MS)) {
        throw invalid(`timeoutMs must be from 100 to ${RUN_MAX_MS}.`)
      }
      if (o.input !== undefined && typeof o.input !== 'string') throw invalid('input must be text.')
      if (typeof o.input === 'string' && o.input.length > INPUT_CHARS) {
        throw new CapabilityError('too_large', `input may be at most ${INPUT_CHARS} characters.`)
      }
      const within = o.cwd ?? ''
      if (typeof within !== 'string') throw invalid('cwd must be a folder in the app.')
      const folder = requestedFolder(deps, ctx.artifactId, args)
      const cwd = await resolveInProject(folder.path, within.replace(/(?<=[^/])\/+$/, ''), platform)
      if (!cwd || !(await stat(cwd.real).catch(() => null))?.isDirectory()) {
        throw new CapabilityError('not_found', `There is no folder ${within || folder.path}.`)
      }
      if (programs.count(ctx.artifactId) >= AT_ONCE) {
        throw new CapabilityError(
          'rate_limited',
          `An app runs at most ${AT_ONCE} programs at once.`,
        )
      }
      const end = await programs.run(ctx.artifactId, {
        command: command as string[],
        cwd: await realpath(cwd.real),
        timeoutMs,
        outputBytes: OUTPUT_BYTES,
        signal: ctx.signal,
        ...(typeof o.input === 'string' ? { input: o.input } : {}),
        onOutput: (stream, text) => emit({ type: stream, text }),
      })
      if (end.error !== undefined) throw new CapabilityError('failed', end.error)
      emit({ type: 'exit', code: end.code, signal: end.signal, stopped: end.stopped })
    },
  }
}
