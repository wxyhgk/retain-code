// A harness: its detection, installs and updates, shared by its agents.

import type { AgentStatus, AgentTask, AgentUpdate, ProgramMethod } from '@shared/agent-host'
import type { GlobalInstall, InstallPlan } from '../install/binary-install'
import type { AgentDefinition, Detection } from '../catalog'
import { TextRing } from '../system/ring'

/** An install that was stopped on purpose, which leaves the agent as it was rather than failed. */
export class InstallCancelled extends Error {}

/** What a harness's agents share: its program and installs, and the updates found for them. */
export class Harness {
  detection: Detection | null = null
  /** In-flight `detect(h)` call, awaited before reading `detection` for a new process. */
  detecting: Promise<void> | null = null
  /** Configured `binaryPath` setting that produced the current `detection`. */
  detectedBinaryPath: string | null | undefined = undefined
  /** An install on its own, from a reinstall; installs before a start run inside `starting`. */
  installing: Promise<unknown> | null = null
  installAbort: AbortController | null = null
  /** The package install a start runs, which a start of another agent of the harness waits for. */
  packageInstall: Promise<unknown> | null = null
  /** Says the agent runs an older version because the pinned one could not be installed. */
  adapterNote: string | null = null
  /** The install whose older siblings were last deleted, once it first initialized. */
  cleanedDir: string | null = null
  /** The version of Kettu's own install that last started and answered. */
  ran: string | null = null
  /** With automatic updates off, the version the user last moved to, which a start runs. */
  stay: string | null = null
  /** A new version that failed to start in place of the one before it, and why. */
  failed: { version: string; reason: string } | null = null
  /** The last move automatic updates made, and why, for the harness's page. */
  moved: Move | null = null
  /**
   * The user's CLI version the target's SDK needs, from npm, for a harness whose SDK pins its CLI;
   * null for none.
   */
  targetCli: { version: string; cli: string | null } | null = null
  /** The automatic update installing in the background, apart from the user's tasks. */
  autoRun: Promise<void> | null = null
  autoAbort: AbortController | null = null
  /** The reason an automatic update was last skipped or failed, logged once. */
  autoNote: string | null = null
  /** What the last update check found, and when it finished. */
  latest: AgentUpdate | null = null
  /** The newest version of the user's own CLI on npm, from the same check. */
  cliLatest: string | null = null
  /** The configured release channel used when checking/updating the user's CLI (e.g. Claude Code `stable`). */
  cliChannel: string | null = null
  checkedAt: number | null = null
  /** The update whose notice the user dismissed in the sidebar, until a newer one is found. */
  skipped: AgentUpdate | null = null
  /** The version of the user's own CLI whose notice the user dismissed. */
  cliSkipped: string | null = null
  /** When a check last ran for this harness, found or failed; the daily check waits from it. */
  attemptedAt: number | null = null
  rememberedUpdate = 'null'
  /** The CLI version of the install a start runs, read at detection. */
  installedCli: string | null = null
  /** How the user's CLI was installed, told by where it lives. */
  cliMethod: ProgramMethod | null = null
  /** The package manager's global install it lies in, and the folder its commands name. */
  cliGlobal: GlobalInstall | null = null
  /** The Homebrew cask token the user's CLI lives under in Caskroom (e.g. `claude-code@latest`). */
  cliBrewCask: string | null = null
  /**
   * True when the user's CLI lives inside an enclosing desktop app or store package (such as
   * Windows `WindowsApps` or a macOS `.app/Contents/` bundle) that owns its updates.
   */
  cliExternallyManaged = false
  /** A binary agent's version, from its own `--version`, until it starts and reports its own. */
  binaryVersion: string | null = null
  /** The program `binaryVersion` was read from, so an answer for another one is dropped. */
  binaryProgram: string | null = null
  /** The `--version` question that fills `binaryVersion`, while or once it is asked. */
  binaryVersionAsked: Promise<void> | null = null
  /** The `--version` failure already logged, so a repeated detection logs it once. */
  binaryVersionFailure: string | null = null
  /** The program's install routes, found at detection. */
  installPlans: InstallPlan[] = []
  /** The size of each version of Kettu's own package, without its dependencies, as npm gave it. */
  sizes = new Map<string, number>()
  /** An install or update the user asked for, which runs beside the agents' own lifecycle. */
  task: Omit<AgentTask, 'progress'> | null = null
  taskRun: Promise<void> | null = null
  taskAbort: AbortController | null = null
  taskOutput = new TextRing(8 * 1024)

  constructor(readonly def: AgentDefinition) {}
}

export type Move = NonNullable<NonNullable<AgentStatus['automatic']>['moved']>
