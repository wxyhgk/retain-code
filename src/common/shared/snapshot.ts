// A read-only snapshot of a session: chosen turns, cleaned by the host of secrets and of where
// things lie on the computer, which a window draws as one HTML file.

/** One question and what came of it, as the dialog lists it. */
export interface SnapshotTurn {
  /** The entry the turn begins with. */
  id: string
  /** The first words of the question; empty for what the agent said before any. */
  question: string
  /** The first words of the last reply. */
  answer: string
  at: number | null
}

/** A picture of a turn: its bytes in base64, or the hash `sessions.blob` reads them by. */
export type SnapshotImage = { name: string; mimeType: string } & (
  { data: string } | { hash: string }
)

/** Who a message came from. No name goes along: nobody named agreed to be published. */
export type SnapshotSender = 'you' | 'guest' | 'agent' | 'kettu'

export type SnapshotStepKind = 'read' | 'edit' | 'delete' | 'move' | 'run' | 'other'

export type SnapshotPart =
  | {
      kind: 'message'
      from: SnapshotSender
      at: number | null
      markdown: string
      images: SnapshotImage[]
      /** The names of what else was attached. */
      files: string[]
    }
  | { kind: 'reply'; markdown: string; images: SnapshotImage[]; files: string[] }
  | { kind: 'answers'; answers: { question: string; answer: string | null }[] }
  | {
      kind: 'step'
      step: SnapshotStepKind
      /** The file, the command or the tool's title. */
      target: string
      state: 'done' | 'failed' | 'stopped' | 'running'
      input: string
      output: string
      /** The output was longer than what is kept of it. */
      cut: boolean
    }
  | {
      kind: 'change'
      path: string
      added: number
      removed: number
      deleted: boolean
      /** The lines of a unified diff without its file header; empty when they are left out. */
      patch: string
      /** Why lines are missing: there are too many, or the file is one that holds secrets. */
      left: 'long' | 'secret' | null
    }

export interface SnapshotPage {
  /** The session's title, cleaned as the rest; null when it has none. */
  title: string | null
  turns: { id: string; parts: SnapshotPart[] }[]
  /** Where in the asked turns the next page begins; null after the last. */
  next: number | null
}

/** The most turns one request names. */
export const MAX_SNAPSHOT_TURNS = 5000
