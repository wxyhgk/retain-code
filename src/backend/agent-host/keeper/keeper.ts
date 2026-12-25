// The keeper's agents and the host they belong to now. It ends by itself once it has neither.

import type { PortChannel } from '@shared/port-channel'
import { KeptProcess, type SpawnFn } from './agent'
import { KEEPER_VERSION, type FromKeeper, type ToKeeper } from './protocol'

export interface KeeperOptions {
  spawn?: SpawnFn
  now?: () => number
  /** Nothing is left to do. */
  done(): void
}

const CHECK_MS = 30_000
/** An agent with nothing to do and no app stays this long, for one that is only restarting. */
export const QUIET_MS = 30 * 60_000
/** No agent goes on longer than this without the app. */
export const AWAY_MS = 24 * 60 * 60_000
/** A host that just started it, or restarts, connects well within this. */
const LONELY_MS = 60_000
const LOG_LINES = 200

export class Keeper {
  private readonly agents = new Map<string, KeptProcess>()
  private port: PortChannel<FromKeeper> | null = null
  private readonly log: string[] = []
  private readonly now: () => number
  private lonelySince: number
  private readonly timer: ReturnType<typeof setInterval>

  constructor(private readonly options: KeeperOptions) {
    this.now = options.now ?? Date.now
    this.lonelySince = this.now()
    this.timer = setInterval(() => this.check(), CHECK_MS)
  }

  connect(port: PortChannel<FromKeeper>): void {
    port.onMessage((data) => {
      const message = data as ToKeeper
      if (message.type === 'hello') this.welcome(port)
      else if (this.port === port) this.handle(message)
    })
    port.onClose(() => {
      if (this.port === port) this.dropHost()
    })
  }

  /** Ends what may no longer go on without the app, and the keeper when nothing is left. */
  check(): void {
    for (const agent of this.agents.values()) {
      const { awayMs, quietMs } = agent.idle()
      if (agent.exited) {
        if (awayMs > AWAY_MS) this.agents.delete(agent.id)
      } else if (awayMs > AWAY_MS || quietMs > QUIET_MS || (!agent.attached && !agent.ready)) {
        this.note(`${agent.id}: ended after ${Math.round(awayMs / 60_000)} min without the app`)
        agent.stop()
      }
    }
    if (this.port || this.agents.size > 0) this.lonelySince = this.now()
    else if (this.now() - this.lonelySince > LONELY_MS) this.finish()
  }

  private welcome(port: PortChannel<FromKeeper>): void {
    const previous = this.port
    if (previous && previous !== port) {
      this.dropHost()
      previous.close()
    }
    this.port = port
    port.send({
      type: 'hello',
      version: KEEPER_VERSION,
      agents: [...this.agents.values()].filter((agent) => agent.ready).map((a) => a.describe()),
      log: this.log.splice(0),
    })
  }

  private dropHost(): void {
    this.port = null
    for (const agent of this.agents.values()) agent.detach()
    if (this.agents.size === 0) this.finish()
  }

  private handle(message: ToKeeper): void {
    if (message.type === 'hello') return
    if (message.type === 'stop') {
      for (const agent of this.agents.values()) agent.stop()
      if (this.agents.size === 0) this.finish()
      return
    }
    if (message.type === 'start') return this.start(message)
    const agent = this.agents.get(message.id)
    if (!agent) {
      if (message.type === 'take') {
        this.send({ type: 'failed', id: message.id, message: 'No such agent', code: null })
      }
      return
    }
    switch (message.type) {
      case 'take': {
        agent.attach((out) => this.send(out), false)
        const { pid, startedAt } = agent.describe()
        this.send({ type: 'started', id: agent.id, pid, startedAt })
        return
      }
      case 'replay':
        return agent.replay()
      case 'input':
        return agent.input(message.line)
      case 'end':
        return agent.end()
      case 'drop':
        agent.detach()
        return agent.exited ? this.forget(agent) : agent.stop()
      case 'signal':
        return agent.signal(message.signal)
      case 'note':
        return agent.setNote(message.note, message.away)
      case 'shown':
        return agent.shown()
      case 'leave':
        return agent.detach()
    }
  }

  private start(message: Extract<ToKeeper, { type: 'start' }>): void {
    const agent = new KeptProcess(message, {
      spawn: this.options.spawn,
      now: this.options.now,
      log: (text) => this.note(text),
      finished: (done) => this.forget(done),
    })
    this.agents.set(message.id, agent)
    agent.attach((out) => this.send(out), true)
  }

  private forget(agent: KeptProcess): void {
    if (this.agents.get(agent.id) === agent) this.agents.delete(agent.id)
    if (!this.port && this.agents.size === 0) this.finish()
  }

  private send(message: FromKeeper): void {
    this.port?.send(message)
  }

  /** Something for the next host's log. */
  note(text: string): void {
    this.log.push(`${new Date(this.now()).toISOString()} ${text}`)
    if (this.log.length > LOG_LINES) this.log.shift()
  }

  private finish(): void {
    clearInterval(this.timer)
    this.options.done()
  }
}
