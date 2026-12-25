// What the agent host and the keeper, the small process that keeps agents running while Kettu is
// closed, say to each other over a socket only the user can open. A keeper outlives an update of
// the app, so a newer app may meet an older one: `hello` and `stop` never change their form.

export const KEEPER_VERSION = 1

/** What the keeper may answer by itself while no app is there, for one agent. */
export interface AwayRules {
  /** The agent's permission mode, which tells whether a command that writes has to ask. */
  mode: string
  /** Plugins look at every tool before it runs, so each tool waits for them. */
  plugins: boolean
  /** The MCP servers Kettu itself hosts, whose tools wait until it is back. */
  hosted: string[]
}

/** An agent the keeper has, as it tells a host that connects. */
export interface KeptAgent {
  /** Names this run of the agent; a session started again gets another. */
  id: string
  /** The agent's own id of its session. */
  session: string
  pid: number
  startedAt: number
  /** It works or waits for the user. */
  busy: boolean
  /** It wrote something no host has said it stored. */
  owes: boolean
  exited: boolean
  /** Files the process reads, which go once it exits. */
  files: string[]
  /** What the host asked to have back with the session. */
  note: unknown
}

export type ToKeeper =
  | { type: 'hello'; version: number }
  | {
      type: 'start'
      id: string
      session: string
      command: string
      args: string[]
      cwd: string
      env: Record<string, string | undefined>
      files: string[]
    }
  /** Has the agent's next lines sent here. What it wrote before waits for `replay`. */
  | { type: 'take'; id: string }
  | { type: 'replay'; id: string }
  | { type: 'input'; id: string; line: string }
  | { type: 'end'; id: string }
  | { type: 'signal'; id: string; signal: string }
  | { type: 'note'; id: string; note: unknown; away: AwayRules }
  /** The host has stored what the agent wrote until it last had nothing to do. */
  | { type: 'shown'; id: string }
  /** The host goes and leaves the agent running. */
  | { type: 'leave'; id: string }
  /** Ends an agent no session wants. */
  | { type: 'drop'; id: string }
  /** Ends every agent and the keeper. */
  | { type: 'stop' }

export type FromKeeper =
  | { type: 'hello'; version: number; agents: KeptAgent[]; log: string[] }
  | { type: 'started'; id: string; pid: number; startedAt: number }
  | { type: 'failed'; id: string; message: string; code: string | null }
  /** `at` is when it was written and `seen` whether a host had it before; only on replayed lines. */
  | { type: 'line'; id: string; line: string; at?: number; seen?: boolean }
  | { type: 'replayed'; id: string }
  | { type: 'stderr'; id: string; text: string }
  | { type: 'exit'; id: string; code: number | null; signal: string | null }
