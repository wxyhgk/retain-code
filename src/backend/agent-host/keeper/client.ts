// The agent host's end of the keeper: starts it when the first agent needs it, finds the agents an
// earlier host left there, and stands in for each agent's process, so a driver cannot tell it from
// one the host spawned itself.

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { lstat, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { NodeRuntime } from '@shared/host-control'
import type { PortChannel } from '@shared/port-channel'
import { connectPort } from '@shared/socket-port'
import {
  KEEPER_VERSION,
  type AwayRules,
  type FromKeeper,
  type KeptAgent,
  type ToKeeper,
} from './protocol'

/** What a replayed line carries beside the agent's own fields. */
export interface KeptMark {
  /** 1 when a host had the line before, 2 when none had. */
  _kept?: 1 | 2
  /** When the agent wrote it. */
  _at?: number
}

/** The `subtype` of the system message that follows the last replayed line. */
export const REPLAY_DONE = 'kettu_replay_done'

/** The length a Unix socket's path may have on macOS, with its closing zero. */
const SOCKET_PATH_MAX = 103
const START_WAIT_MS = 5_000
const START_POLL_MS = 40
const HELLO_WAIT_MS = 2_000

export interface KeeperClientOptions {
  userDataPath: string
  nodeRuntime: NodeRuntime
  /** The bundle of `keeper-host.ts`. */
  hostPath: string
  log(level: 'info' | 'warn', message: string): void
}

/** Stands in for the process of an agent the keeper runs. */
export class KeptChild extends EventEmitter {
  readonly stdin: Writable
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  pid: number | undefined
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  killed = false
  /** When the agent's process started, for one an earlier host started. */
  readonly startedAt: number | null
  /** Set for an agent an earlier host started. */
  readonly adopted: KeptAgent | null
  private gone = false
  /** The agent's questions, until the driver has gone through what led to them. */
  private heldRequests: string[] | null
  private rest = ''

  constructor(
    readonly id: string,
    readonly session: string,
    adopted: KeptAgent | null,
    private readonly post: (message: ToKeeper) => void,
  ) {
    super()
    this.adopted = adopted
    this.pid = adopted?.pid
    this.startedAt = adopted?.startedAt ?? null
    this.heldRequests = adopted ? [] : null
    this.stdin = new Writable({
      decodeStrings: false,
      write: (chunk: Buffer | string, _encoding, done) => {
        const lines = (this.rest + String(chunk)).split('\n')
        this.rest = lines.pop()!
        for (const line of lines) {
          if (line !== '' && !this.gone) this.post({ type: 'input', id, line })
        }
        done()
      },
      final: (done) => {
        if (!this.gone) this.post({ type: 'end', id })
        done()
      },
    })
  }

  /** As the `ChildProcess` a driver and the SDK take. */
  get process(): ChildProcess {
    return this as unknown as ChildProcess
  }

  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    if (this.gone || typeof signal === 'number') return false
    this.killed = true
    this.post({ type: 'signal', id: this.id, signal })
    return true
  }

  ref(): void {}
  unref(): void {}

  /** What the host wants back with the session, and what may be answered without it. */
  note(note: unknown, away: AwayRules): void {
    if (!this.gone) this.post({ type: 'note', id: this.id, note, away })
  }

  /** Has the agent's lines since it last had nothing to do sent, then the new ones. */
  replay(): void {
    if (!this.gone) this.post({ type: 'replay', id: this.id })
  }

  /** The thread has what the agent wrote until it last had nothing to do. */
  shown(): void {
    if (!this.gone) this.post({ type: 'shown', id: this.id })
  }

  /** Lets the agent's questions through. */
  release(): void {
    const held = this.heldRequests
    this.heldRequests = null
    for (const line of held ?? []) this.stdout.write(`${line}\n`)
  }

  /** Leaves the agent running: for the driver its process ends here. */
  leave(): void {
    if (this.gone) return
    this.emit('left')
    this.post({ type: 'leave', id: this.id })
    this.finish(0, null)
  }

  receive(message: FromKeeper): void {
    if (this.gone) return
    switch (message.type) {
      case 'started':
        this.pid = message.pid
        this.emit('spawn')
        return
      case 'line': {
        const { line, at, seen } = message
        // Its own JSON, so a field goes in at the front without parsing it.
        if (at !== undefined && line.startsWith('{')) {
          this.stdout.write(`{"_kept":${seen ? 1 : 2},"_at":${at},${line.slice(1)}\n`)
        } else if (this.heldRequests && /"type":"control_request"/.test(line.slice(0, 200))) {
          this.heldRequests.push(line)
        } else this.stdout.write(`${line}\n`)
        return
      }
      case 'replayed':
        this.stdout.write(`{"type":"system","subtype":"${REPLAY_DONE}"}\n`)
        return
      case 'stderr':
        this.stderr.write(message.text)
        return
      case 'failed': {
        const error: NodeJS.ErrnoException = new Error(message.message)
        if (message.code) error.code = message.code
        this.gone = true
        this.stdout.end()
        this.stderr.end()
        this.emit('error', error)
        return
      }
      case 'exit':
        this.finish(message.code, message.signal as NodeJS.Signals | null)
        return
    }
  }

  /** The keeper went, and the agent with it. */
  lost(): void {
    this.finish(null, 'SIGKILL')
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.gone) return
    this.gone = true
    this.exitCode = code
    this.signalCode = signal
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }
}

export class KeeperClient {
  private port: PortChannel<ToKeeper> | null = null
  private connecting: Promise<boolean> | null = null
  private readonly children = new Map<string, KeptChild>()
  /** What an earlier host left, until each is taken. */
  private readonly left = new Map<string, KeptAgent>()
  private closed = false

  constructor(private readonly options: KeeperClientOptions) {}

  /** The agents an earlier host left running; none, and no keeper started, when none runs. */
  async probe(): Promise<KeptAgent[]> {
    const socket = await this.socket().catch(() => null)
    if (!socket) return []
    await this.connect(socket)
    return [...this.left.values()]
  }

  /** Whether an agent can be started there now, with the keeper started when none runs. */
  ready(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false)
    if (this.port) return Promise.resolve(true)
    this.connecting ??= this.launch()
      .catch((error: unknown) => {
        this.options.log('warn', `The keeper did not start: ${(error as Error).message}`)
        return false
      })
      .finally(() => (this.connecting = null))
    return this.connecting
  }

  /** The agent of a session that an earlier host left and nobody has taken. */
  find(session: string): KeptAgent | null {
    if (!this.port) return null
    return [...this.left.values()].findLast((agent) => agent.session === session) ?? null
  }

  /** Whether the agent of a session runs in the keeper now, so it can go on without the host. */
  holds(session: string): boolean {
    return [...this.children.values()].some((child) => child.session === session)
  }

  start(message: Omit<Extract<ToKeeper, { type: 'start' }>, 'type' | 'id'>): KeptChild {
    const id = randomUUID()
    const child = this.add(new KeptChild(id, message.session, null, this.post))
    this.post({ type: 'start', id, ...message })
    return child
  }

  take(agent: KeptAgent): KeptChild {
    this.left.delete(agent.id)
    const child = this.add(new KeptChild(agent.id, agent.session, agent, this.post))
    this.post({ type: 'take', id: agent.id })
    return child
  }

  /** Ends an agent an earlier host left that no session wants. */
  drop(id: string): void {
    if (!this.left.delete(id)) return
    this.post({ type: 'drop', id })
  }

  /** Whether the agent of a session was taken over from an earlier host. */
  adopted(session: string): boolean {
    return [...this.children.values()].some((child) => child.session === session && child.adopted)
  }

  /** Every agent an earlier host left that nobody has taken. */
  get waiting(): KeptAgent[] {
    return this.port ? [...this.left.values()] : []
  }

  /** Leaves these agents running when the host goes. */
  leave(sessions: ReadonlySet<string>): void {
    for (const child of [...this.children.values()]) if (sessions.has(child.session)) child.leave()
  }

  close(): void {
    this.closed = true
    this.port?.close()
    this.port = null
  }

  private add(child: KeptChild): KeptChild {
    this.children.set(child.id, child)
    const remove = (): void => {
      if (this.children.get(child.id) === child) this.children.delete(child.id)
    }
    child.once('exit', remove)
    // Without a listener of its own an 'error' throws; the driver's listeners hear it too.
    child.once('error', remove)
    return child
  }

  private readonly post = (message: ToKeeper): void => {
    this.port?.send(message)
  }

  private async launch(): Promise<boolean> {
    const socket = await this.socket()
    if (await this.connect(socket)) return true
    const { nodeRuntime, hostPath } = this.options
    const own = Object.keys(nodeRuntime.env)
    const env: NodeJS.ProcessEnv = { ...nodeRuntime.env }
    for (const name of ['HOME', 'USER', 'PATH', 'TMPDIR', 'LANG']) {
      if (process.env[name] !== undefined) env[name] = process.env[name]
    }
    const child = spawn(nodeRuntime.command, [hostPath, socket, ...own], {
      cwd: '/',
      env,
      detached: true,
      stdio: 'ignore',
    })
    let failed: Error | null = null
    child.once('error', (error) => (failed = error))
    child.unref()
    const until = Date.now() + START_WAIT_MS
    while (Date.now() < until) {
      if (failed) throw failed as Error
      if (await this.connect(socket)) return true
      await new Promise((resolve) => setTimeout(resolve, START_POLL_MS))
    }
    throw new Error('It did not answer')
  }

  private async connect(socket: string): Promise<boolean> {
    if (this.port) return true
    const port = await connectPort<ToKeeper>(socket).catch(() => null)
    if (!port) return false
    const hello = await new Promise<Extract<FromKeeper, { type: 'hello' }> | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), HELLO_WAIT_MS)
      port.onMessage((data) => {
        clearTimeout(timer)
        const message = data as FromKeeper
        resolve(message.type === 'hello' ? message : null)
      })
      port.onClose(() => resolve(null))
      port.send({ type: 'hello', version: KEEPER_VERSION })
    })
    if (hello?.version !== KEEPER_VERSION || this.closed) {
      if (hello && !this.closed) {
        this.options.log('warn', 'A keeper of another version ran; its agents end')
        port.send({ type: 'stop' })
      }
      port.close()
      return false
    }
    for (const line of hello.log) this.options.log('info', line)
    this.left.clear()
    for (const agent of hello.agents) this.left.set(agent.id, agent)
    port.onMessage((data) => {
      const message = data as FromKeeper
      if (message.type !== 'hello') this.children.get(message.id)?.receive(message)
    })
    port.onClose(() => {
      if (this.port !== port) return
      this.port = null
      this.left.clear()
      if (this.children.size > 0) this.options.log('warn', 'The keeper went away')
      for (const child of [...this.children.values()]) child.lost()
    })
    this.port = port
    return true
  }

  /** In the data folder, or in a folder of the user's own where that path is too long. */
  private async socket(): Promise<string> {
    const { userDataPath } = this.options
    const own = path.join(userDataPath, 'keeper.sock')
    if (Buffer.byteLength(own) <= SOCKET_PATH_MAX) return own
    const name = createHash('sha256').update(userDataPath).digest('hex').slice(0, 16)
    const dir = path.join(os.tmpdir(), `kettu-keeper-${name}`)
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    const stat = await lstat(dir)
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error(`${dir} is not only the user's`)
    }
    return path.join(dir, 'k.sock')
  }
}
