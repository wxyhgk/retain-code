// Runs project apps: each app's dev server, its backend and its builds, as processes of the
// user's. Nothing starts on its own, every command needs the user's yes for that app, and a crash
// is a state to show. Each program leads a process group that is stopped whole, also when this
// host is killed before it could.
// The command's placeholders and the stop's timing come from RetainNote's project apps (MIT, Peng Yu Yan).

import { spawnWords } from '../../../common/node/windows-batch'
import { spawn, type ChildProcess } from 'node:child_process'
import { readdir, realpath, stat } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import type { NodeRuntime } from '@shared/host-control'
import type { AppDev, AppRunState } from '@shared/mini-apps'
import type { Platform } from '@shared/platform'
import type { AgentTrees } from '../system/agent-trees'
import {
  deleteEnv,
  findCommand,
  isExecutableFile,
  needsShell,
  type Env,
} from '../../../common/node/find-command'
import { t } from '../i18n'
import {
  killSurvivors,
  terminateTrees,
  type ProcessControl,
  type ProcessId,
  type Terminated,
} from '../system/process-tree'
import type { LogFn } from '../storage'

const LOOPBACK = '127.0.0.1'

/** The lines kept of each app's output, and the length of one. */
export const APP_LOG_LINES = 400
const LOG_LINE_CHARS = 2_000

export interface RunnerTimings {
  /** How long a server has to answer once started. */
  readyMs: number
  pollMs: number
  /** Between `SIGTERM` and `SIGKILL`. */
  graceMs: number
  /** The same for a quit, which main cuts short 6 s after it began. */
  quitGraceMs: number
  buildMs: number
}

export const RUNNER_TIMINGS: RunnerTimings = {
  readyMs: 60_000,
  pollMs: 100,
  graceMs: 5_000,
  quitGraceMs: 3_000,
  buildMs: 5 * 60_000,
}

/** A project app as the runner needs it; `AppSummary` fits once its manifest is spread. */
export interface RunnableApp {
  id: string
  folder: string
  dev: AppDev
  /** The port it gets while nothing else has it; another free one otherwise, and without it. */
  port?: number
}

export interface AppAddress {
  host: string
  port: number
}

export interface AppRunInfo {
  run: AppRunState
  backend: AppRunState
  /** Why `run` or `backend` is `failed`, in words for the user. */
  problem?: string
}

export interface AppRunnerOptions {
  platform: Platform
  /** The user's environment, from which what is Kettu's and the agents' is left out. */
  env(): Env | Promise<Env>
  /** Whether the user allowed this app to run commands; asked before every one. */
  allowed(id: string): boolean | Promise<boolean>
  control: ProcessControl
  /** Keeps what runs on record, so the next host stops what a killed one left behind. */
  trees?: Pick<AgentTrees, 'launched' | 'reap'>
  /** Runs `node` for a user who has none. */
  node?: NodeRuntime
  /** An app's state changed. */
  changed(id: string): void
  log: LogFn
  timings?: Partial<RunnerTimings>
}

export class AppRunError extends Error {
  constructor(
    readonly reason: 'not_allowed' | 'no_build' | 'failed',
    message: string,
  ) {
    super(message)
  }
}

type Part = 'page' | 'backend'

interface Program {
  child: ChildProcess
  id: ProcessId
  watch: ChildProcess | null
  exited: Promise<string>
  hasExited: boolean
  stopping: Promise<void> | null
}

interface Server {
  state: AppRunState
  problem: string | null
  program: Program | null
  address: AppAddress | null
  starting: Promise<void> | null
}

interface Entry {
  page: Server
  backend: Server
  lines: string[]
  build: Program | null
  /** Goes up with each stop, so a start that was still under way gives up. */
  epoch: number
}

const server = (): Server => ({
  state: 'stopped',
  problem: null,
  program: null,
  address: null,
  starting: null,
})

/** Names that hold a secret, whoever's: an app gets none it was not given itself. */
const SECRET_NAME =
  /(?:^|_)(?:[A-Z0-9]*KEYS?|[A-Z0-9]*TOKENS?|SECRETS?|PASS|PASSWD|PASSWORDS?|PASSPHRASE|CREDENTIALS?|AUTH|AUTHTOKEN|COOKIES?|DSN|WEBHOOK(?:_URL)?)(?:_|$)/i
/** Kettu's own, Electron's, and those the agents and their vendors read. */
const OWNED_NAME =
  /^(?:KETTU|ELECTRON|ANTHROPIC|CLAUDE|CLAUDECODE|OPENAI|CODEX|GEMINI|GOOGLE_GENAI|GOOGLE_GEMINI|OPENCODE|OPENROUTER|DEEPSEEK|CLINE|CURSOR|COPILOT|XAI|GROK|MISTRAL|GROQ|MOONSHOT|KIMI|ZAI|Z_AI|GLM|QWEN|DASHSCOPE|MINIMAX|PI_CODING|AGY|ANTIGRAVITY|AWS_BEARER|CODEBUDDY)(?:_|$)/i

/** The environment an app's programs get: the user's, without secrets or anything of Kettu's. */
export function appEnvironment(env: Env, platform: Platform): Env {
  const out: Env = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || OWNED_NAME.test(name) || SECRET_NAME.test(name)) continue
    // A user name and password inside an address, such as a proxy's.
    if (/:\/\/[^/\s@]+@/.test(value)) continue
    out[name] = value
  }
  deleteEnv(out, 'NODE_OPTIONS', platform)
  return out
}

/** The command with its placeholders filled in, each word still one argument. */
export function fillCommand(command: readonly string[], port: number, base: string): string[] {
  return command.map((word) => word.replaceAll('{port}', String(port)).replaceAll('{base}', base))
}

// Ends the group `$1` once the host's end of its input closes, which it does however the host goes.
const WATCH_SCRIPT =
  'read -r _; kill -s TERM -- "-$1" 2>/dev/null; i=0; ' +
  'while [ "$i" -lt 50 ] && kill -s 0 -- "-$1" 2>/dev/null; do sleep 0.1; i=$((i+1)); done; ' +
  'kill -s KILL -- "-$1" 2>/dev/null'

// Built from text, as a pattern written out may hold no control character.
const ESC = '\\u001b'
const BEL = '\\u0007'
const ANSI = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
  'g',
)

export class AppRunner {
  private readonly entries = new Map<string, Entry>()
  private readonly timings: RunnerTimings
  private readonly programs = new Set<Program>()
  private closed = false

  constructor(private readonly options: AppRunnerOptions) {
    this.timings = { ...RUNNER_TIMINGS, ...options.timings }
  }

  /**
   * Starts what of the app does not run yet and waits until it answers. It never throws: the state
   * it returns says what went wrong.
   */
  async start(app: RunnableApp): Promise<AppRunInfo> {
    await Promise.all([this.ensure(app, 'page'), this.startBackend(app)])
    return this.state(app.id)
  }

  /** The backend alone, for an app shown from its build. */
  async startBackend(app: RunnableApp): Promise<AppRunInfo> {
    if (app.dev.backend) await this.ensure(app, 'backend')
    return this.state(app.id)
  }

  state(id: string): AppRunInfo {
    const entry = this.entries.get(id)
    if (!entry) return { run: 'stopped', backend: 'stopped' }
    const problem = entry.page.problem ?? entry.backend.problem
    return {
      run: entry.page.state,
      backend: entry.backend.state,
      ...(problem !== null ? { problem } : {}),
    }
  }

  /** The last lines its programs wrote, oldest first; a backend's and a build's say so. */
  logs(id: string): string[] {
    return [...(this.entries.get(id)?.lines ?? [])]
  }

  /** Where the app's server answers now, or null while it does not. */
  address(id: string, part: Part = 'page'): AppAddress | null {
    const found = this.entries.get(id)?.[part]
    return found?.state === 'running' ? found.address : null
  }

  /** Stops everything the app runs, and resolves once it is gone. */
  async stop(id: string, options: { quitting?: boolean } = {}): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return
    entry.epoch++
    const programs = [entry.page.program, entry.backend.program, entry.build]
    for (const part of [entry.page, entry.backend]) {
      part.state = 'stopped'
      part.problem = null
      part.address = null
      // A start still under way gives up; the next one is another.
      part.starting = null
    }
    entry.build = null
    this.options.changed(id)
    await Promise.all(programs.map((program) => program && this.end(program, options)))
  }

  /** The app was removed: nothing of it is kept. */
  async forget(id: string): Promise<void> {
    await this.stop(id)
    this.entries.delete(id)
  }

  /** The host quits: every app stops and none starts again. */
  async stopAll(options: { quitting?: boolean } = { quitting: true }): Promise<void> {
    this.closed = true
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id, options)))
    await Promise.all([...this.programs].map((program) => this.end(program, options)))
  }

  /**
   * Builds the app's page and returns the folder it lies in. Throws an `AppRunError` when the app
   * has no build or it failed, whose output the log holds.
   */
  async build(app: RunnableApp): Promise<string> {
    const { command, output } = await this.buildCommand(app)
    const entry = this.entry(app.id)
    const epoch = entry.epoch
    if (entry.build) await this.end(entry.build)
    const program = await this.launch(app, command, {}, '[build] ')
    if (entry.epoch !== epoch) {
      await this.end(program)
      throw new AppRunError('failed', t('appRun.stopped'))
    }
    entry.build = program
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(t('appRun.buildSlow')), this.timings.buildMs)
    })
    const ended = await Promise.race([program.exited, late])
    clearTimeout(timer)
    await this.end(program)
    if (entry.build === program) entry.build = null
    if (ended !== '') throw new AppRunError('failed', t('appRun.buildFailed', { reason: ended }))
    return output
  }

  private async buildCommand(app: RunnableApp): Promise<{ command: string[]; output: string }> {
    const { build } = app.dev
    if (build) {
      const output = path.resolve(app.folder, build.output ?? 'dist')
      if (!isWithin(app.folder, output)) throw new AppRunError('no_build', t('appRun.noBuild'))
      return { command: fillCommand(build.command, 0, '/'), output }
    }
    const vite = path.join(app.folder, 'node_modules', 'vite', 'bin', 'vite.js')
    if (!(await isExecutableFile(vite, 'win32'))) {
      throw new AppRunError('no_build', t('appRun.noBuild'))
    }
    // Among the installed packages, where neither git nor the dev server looks.
    const output = path.join(app.folder, 'node_modules', '.kettu-web')
    return {
      command: ['node', vite, 'build', '--base', '/', '--outDir', output, '--emptyOutDir'],
      output,
    }
  }

  private entry(id: string): Entry {
    let entry = this.entries.get(id)
    if (!entry) {
      entry = { page: server(), backend: server(), lines: [], build: null, epoch: 0 }
      this.entries.set(id, entry)
    }
    return entry
  }

  private ensure(app: RunnableApp, part: Part): Promise<void> {
    const entry = this.entry(app.id)
    const target = entry[part]
    if (target.state === 'running') return Promise.resolve()
    if (target.starting) return target.starting
    const starting = this.run(app, entry, part).finally(() => {
      if (target.starting === starting) target.starting = null
    })
    target.starting = starting
    return starting
  }

  private async run(app: RunnableApp, entry: Entry, part: Part): Promise<void> {
    const target = entry[part]
    const epoch = entry.epoch
    const current = (): boolean => entry.epoch === epoch && !this.closed
    const fail = (problem: string): void => {
      target.state = 'failed'
      target.problem = problem
      target.address = null
      this.line(app.id, part === 'page' ? '' : '[backend] ', problem)
      this.options.changed(app.id)
    }
    target.state = 'starting'
    target.problem = null
    this.options.changed(app.id)
    let program: Program | null = null
    try {
      // What an earlier run of it left is gone before its port or files are wanted again.
      if (target.program) await this.end(target.program)
      const port = await freePort(app.port)
      const command = part === 'page' ? app.dev.command : app.dev.backend!.command
      const started = await this.launch(
        app,
        fillCommand(command, port, '/'),
        { PORT: String(port), HOST: LOOPBACK },
        part === 'page' ? '' : '[backend] ',
      )
      program = started
      if (!current()) return await this.end(started)
      target.program = started
      void started.exited.then((reason) => {
        if (target.program !== started || !current() || started.stopping) return
        fail(t('appRun.ended', { reason: reason || t('appRun.exit', { code: 0 }) }))
        void this.end(started)
      })
      const address = await this.ready(started, port, part === 'page' ? null : app.dev.backend!)
      if (!current() || started.hasExited || target.state !== 'starting') return
      if (!address) {
        fail(t('appRun.noAnswer', { seconds: Math.round(this.timings.readyMs / 1000), port }))
        return await this.end(started)
      }
      if (await answersOutside(port)) {
        if (!current()) return
        fail(t('appRun.notLocal'))
        return await this.end(started)
      }
      if (!current() || started.hasExited) return
      target.address = address
      target.state = 'running'
      this.options.changed(app.id)
    } catch (error) {
      if (program) await this.end(program)
      if (current()) fail(error instanceof Error ? error.message : String(error))
    }
  }

  /** Waits until the server takes connections, and a health check it has answers with success. */
  private async ready(
    program: Program,
    port: number,
    backend: { health?: string } | null,
  ): Promise<AppAddress | null> {
    const until = Date.now() + this.timings.readyMs
    while (Date.now() < until && !program.hasExited && !program.stopping) {
      // A server told `localhost` may listen on IPv6's loopback alone.
      for (const host of [LOOPBACK, '::1']) {
        if (!(await connects(host, port, 1_000))) continue
        if (!backend?.health || (await healthy(host, port, backend.health))) return { host, port }
      }
      await this.options.control.delay(this.timings.pollMs)
    }
    return null
  }

  private async launch(
    app: RunnableApp,
    command: string[],
    extra: Env,
    prefix: string,
  ): Promise<Program> {
    if (this.closed) throw new AppRunError('failed', t('appRun.stopped'))
    if (!(await this.options.allowed(app.id))) {
      throw new AppRunError('not_allowed', t('appRun.notAllowed'))
    }
    const { platform } = this.options
    const env = appEnvironment(await this.options.env(), platform)
    const folder = await realpath(app.folder)
    const resolved = await this.resolve(command[0] ?? '', folder, env)
    Object.assign(env, { NO_COLOR: '1', BROWSER: 'none' }, resolved.env, extra)
    const args = command.slice(1)
    this.line(app.id, prefix, `$ ${command.join(' ')}`)
    if (this.closed) throw new AppRunError('failed', t('appRun.stopped'))
    // cmd.exe alone can run a `.cmd` file; a word that would mean something to it is refused.
    const cmd = needsShell(resolved.file, platform)
    if (cmd && args.some((word) => /["%!^&|<>\r\n]/.test(word))) {
      throw new AppRunError('failed', t('appRun.badArgument'))
    }
    const words = spawnWords(resolved.file, args, cmd)
    const child = spawn(words.file, words.args, {
      cwd: folder,
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: words.windowsVerbatimArguments,
    })
    const id: ProcessId = { pid: child.pid ?? 0, startedAt: Date.now() }
    const program: Program = {
      child,
      id,
      watch: null,
      exited: new Promise((resolve) => {
        child.once('error', (error) => {
          if (child.pid) return
          program.hasExited = true
          resolve(error.message)
        })
        child.once('exit', (code, signal) => {
          program.hasExited = true
          resolve(
            code === 0 ? '' : signal ? t('appRun.signal', { signal }) : t('appRun.exit', { code }),
          )
        })
      }),
      hasExited: false,
      stopping: null,
    }
    for (const stream of [child.stdout!, child.stderr!]) this.read(app.id, prefix, stream)
    if (child.pid) {
      this.programs.add(program)
      this.options.trees?.launched(id)
      // On Windows the programs lie in a job object that ends with this process.
      if (platform !== 'win32') program.watch = watchGroup(child.pid)
    }
    return program
  }

  /** The program a command names: on PATH, or a file of the app's own folder. */
  private async resolve(
    command: string,
    folder: string,
    env: Env,
  ): Promise<{ file: string; env: Env }> {
    const { platform, node } = this.options
    if (command === '') throw new AppRunError('failed', t('appRun.noCommand'))
    const isExecutable = (file: string): Promise<boolean> => isExecutableFile(file, platform)
    const own = /[/\\]/.test(command) && !path.isAbsolute(command)
    if (own) {
      const inside = path.resolve(folder, command)
      if (!isWithin(folder, inside)) {
        throw new AppRunError('failed', t('appRun.noProgram', { command }))
      }
      command = inside
    }
    const file = await findCommand(command, { platform, env, isExecutable })
    if (file) return { file, env: {} }
    if (command === 'node' && node) return { file: node.command, env: node.env }
    throw new AppRunError('failed', t('appRun.noProgram', { command }))
  }

  private read(id: string, prefix: string, stream: NodeJS.ReadableStream): void {
    let rest = ''
    stream.setEncoding('utf8')
    stream.on('data', (text: string) => {
      const lines = (rest + text).split(/\r?\n|\r/)
      rest = lines.pop()!.slice(-LOG_LINE_CHARS)
      for (const line of lines) this.line(id, prefix, line)
    })
    stream.on('end', () => {
      if (rest) this.line(id, prefix, rest)
    })
    stream.on('error', () => {})
  }

  private line(id: string, prefix: string, text: string): void {
    const clean = text.replace(ANSI, '').trimEnd()
    if (!clean) return
    const { lines } = this.entry(id)
    lines.push(`${prefix}${clean.slice(0, LOG_LINE_CHARS)}`)
    if (lines.length > APP_LOG_LINES) lines.splice(0, lines.length - APP_LOG_LINES)
  }

  /** Ends a program with everything it started: `SIGTERM`, and `SIGKILL` to what is left. */
  private end(program: Program, { quitting = false } = {}): Promise<void> {
    program.stopping ??= this.endTree(program, quitting).catch((error: unknown) => {
      this.options.log('warn', `Could not stop an app's program: ${String(error)}`)
    })
    return program.stopping
  }

  private async endTree(program: Program, quitting: boolean): Promise<void> {
    const { control, trees, platform } = this.options
    const { pid } = program.id
    if (!this.programs.has(program)) return
    const root = { ...program.id, ...(program.hasExited ? { seenAt: Date.now() } : {}) }
    let terminated: Terminated | null = null
    // Its own group hears it at once; the listing finds what left the group.
    if (platform !== 'win32') signal(control, -pid, 'SIGTERM')
    try {
      terminated = await terminateTrees(control, [root], { quitting })
    } catch (error) {
      this.options.log('warn', `Could not list an app's processes: ${String(error)}`)
      if (platform === 'win32') await control.taskkill([pid], { quitting }).catch(() => {})
    }
    if (platform !== 'win32') {
      const until = Date.now() + (quitting ? this.timings.quitGraceMs : this.timings.graceMs)
      const left = (): boolean =>
        signal(control, -pid, 0) ||
        (terminated?.members.some((row) => row.pgid !== pid && signal(control, row.pid, 0)) ??
          false)
      while (left() && Date.now() < until) await control.delay(25)
      if (left()) {
        signal(control, -pid, 'SIGKILL')
        if (terminated) killSurvivors(control, terminated)
      }
    }
    program.watch?.kill('SIGKILL')
    this.programs.delete(program)
    // Takes it off the record, and stops what a listing alone could not tell.
    await trees?.reap(program.id, 'a mini app', { quitting })
  }
}

/** Sends a signal; false when nothing is there to get it. */
function signal(control: ProcessControl, target: number, name: NodeJS.Signals | 0): boolean {
  try {
    control.kill(target, name)
    return true
  } catch {
    return false
  }
}

function watchGroup(pid: number): ChildProcess {
  const watch = spawn('/bin/sh', ['-c', WATCH_SCRIPT, 'kettu-app-watch', String(pid)], {
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
    env: { PATH: '/usr/bin:/bin' },
  })
  watch.on('error', () => {})
  watch.stdin.on('error', () => {})
  watch.unref()
  return watch
}

/** Whether `file` is `folder` or lies in it, by their paths as written. */
export function isWithin(folder: string, file: string): boolean {
  const relative = path.relative(folder, file)
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  )
}

async function freePort(wanted?: number): Promise<number> {
  // A server told `localhost` may take either loopback, so the port must be free on both.
  if (
    wanted !== undefined &&
    !(await connects(LOOPBACK, wanted, 1_000)) &&
    !(await connects('::1', wanted, 1_000))
  ) {
    return wanted
  }
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen({ host: LOOPBACK, port: 0, exclusive: true }, () => {
      const { port } = probe.address() as net.AddressInfo
      probe.close(() => resolve(port))
    })
  })
}

function connects(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (value: boolean): void => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/** Whether the port answers on an address other computers could reach. */
async function answersOutside(port: number): Promise<boolean> {
  const addresses = Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((address) => !address.internal && address.family === 'IPv4')
    .map((address) => address.address)
  const found = await Promise.all(addresses.map((address) => connects(address, port, 300)))
  return found.includes(true)
}

function healthy(host: string, port: number, health: string): Promise<boolean> {
  return new Promise((resolve) => {
    // eslint-disable-next-line kettu/one-way-out -- the app's own server on this computer.
    const request = http.get(
      { host, port, path: health.startsWith('/') ? health : `/${health}`, timeout: 2_000 },
      (response) => {
        response.resume()
        resolve((response.statusCode ?? 500) >= 200 && (response.statusCode ?? 500) < 300)
      },
    )
    request.once('timeout', () => request.destroy())
    request.once('error', () => resolve(false))
  })
}

/** Folders whose files no change of an app's own sources goes into. */
const UNWATCHED = new Set(['node_modules'])
const WATCHED_FILES = 5_000

/** Tells one state of an app's files from another, by their sizes and times of change. */
export async function filesMark(folder: string, skip: readonly string[] = []): Promise<string> {
  const skipped = new Set(skip.map((name) => path.resolve(folder, name)))
  let count = 0
  let mark = 0
  const visit = async (dir: string): Promise<void> => {
    const items = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const item of items) {
      if (item.name.startsWith('.') || UNWATCHED.has(item.name) || count >= WATCHED_FILES) continue
      const full = path.join(dir, item.name)
      if (skipped.has(full)) continue
      if (item.isDirectory()) await visit(full)
      else if (item.isFile()) {
        count++
        const info = await stat(full).catch(() => null)
        if (!info) continue
        for (const char of `${full}\0${info.size}\0${info.mtimeMs}`) {
          mark = (Math.imul(mark, 31) + char.codePointAt(0)!) | 0
        }
      }
    }
  }
  await visit(folder)
  return `${count}:${mark >>> 0}`
}
