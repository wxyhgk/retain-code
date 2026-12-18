// What Cursor's own CLI tells: its sign-in, limits and models.

import os from 'node:os'
import type { ConfigOption } from '@shared/thread'
import { cursorModelsConfigOption, parseCursorModelList } from '../acp/cursor-config'
import { type ProgramRun, runProgram } from '../install/adapter-install'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { VendorUsage } from '../vendor-usage/common'
import { type CursorSignIn, KeychainRefused, parseCursorAbout } from '../vendor-usage/cursor'
import { readerOpen, type StoredSignInReader } from '../vendor-usage/stored-sign-in'
import { agentError } from './agent-error'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

export class CursorReads {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'diagnostics' | 'env' | 'platform' | 'reportsDir' | 'runProgram'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<AgentParts, 'accounts' | 'limits' | 'roster' | 'signIn'>,
  ) {}

  /**
   * Reads the plan limits with the sign-in the harness keeps, which needs no agent running, at the
   * version a start runs: the running one's, else the installed package's or program's.
   */
  async readWithStoredSignIn(slot: Slot, reader: StoredSignInReader): Promise<void> {
    const detection = slot.h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    const version =
      slot.init?.version ??
      (adapter
        ? (adapter.current?.version ?? adapter.version)
        : (detection?.cli?.version ?? slot.h.binaryVersion))
    if (!readerOpen(reader, version)) return
    // A signed-out Cursor is told by its CLI, before any sign-in of its own is looked for.
    if (
      slot.def.id === 'cursor' &&
      (await this.readCursorSignIn(slot))?.state === 'unauthenticated'
    )
      return
    const now = Date.now()
    let usage: VendorUsage
    try {
      usage = await reader.read({
        env: this.deps.env.agentEnv(slot.id),
        home: os.homedir(),
        platform: this.deps.platform,
        now,
        ...(slot.def.id === 'cursor'
          ? {
              renew: async () => {
                await this.runCursorCli(slot, ['status'])
              },
            }
          : {}),
      })
    } catch (error) {
      if (error instanceof KeychainRefused) {
        throw new HostError('agent_error', t('agent.keychainRefused', { agent: slot.name }))
      }
      throw this.parts.limits.limitsError(slot, error)
    }
    this.parts.limits.applyVendorUsage(slot, usage, now)
  }

  /** Runs the user's Cursor CLI with `args` in place of `acp`, with the agent's environment. */
  private async runCursorCli(slot: Slot, args: string[], timeoutMs = 20_000): Promise<ProgramRun> {
    const command = this.parts.roster.display(slot)
    const run = this.deps.runProgram ?? runProgram
    return run({
      program: command.command,
      args: [...command.args.filter((arg) => arg !== 'acp'), ...args],
      cwd: os.homedir(),
      env: { ...this.deps.env.agentEnv(slot.id), ...command.env },
      platform: this.deps.platform,
      timeoutMs,
    })
  }

  /**
   * Populates Cursor's cached models via `cursor-agent --list-models` without creating an ACP
   * session (Cursor ACP does not support deleting probe sessions). Preserves existing ACP options
   * when already known and surfaces auth-required / timeout / failure states cleanly.
   */
  async readCursorCliModels(
    slot: Slot,
    log: (message: string) => void,
    { strict }: { strict: boolean },
  ): Promise<ConfigOption[] | null> {
    const agentId = slot.id
    const timeoutMs = this.core.timings.optionsMs
    const noOptionsError = () =>
      new HostError(
        'agent_unavailable',
        t('agent.noOptions', {
          agent: slot.name,
          seconds: String(timeoutMs / 1000),
        }),
      )
    let run: ProgramRun
    try {
      run = await this.runCursorCli(slot, ['--list-models'], timeoutMs)
    } catch (error) {
      log(`could not list models via CLI: ${agentError(error).message}`)
      if (strict) throw agentError(error)
      return null
    }
    const stderr = run.output.toString()
    const authNeeded =
      /authentication required|not logged in|please log in|login required|sign in/i.test(
        `${run.stdout}\n${stderr}`,
      )
    if (run.timedOut) {
      log(`timed out listing models via CLI after ${timeoutMs}ms`)
      if (strict) throw noOptionsError()
      return null
    }
    if (run.code !== 0) {
      if (authNeeded) {
        this.parts.signIn.authRequired(agentId)
        return null
      }
      log(`--list-models exited with code ${run.code ?? 'null'}`)
      if (strict) throw noOptionsError()
      return null
    }
    const option = cursorModelsConfigOption(parseCursorModelList(run.stdout))
    if (!option) {
      if (authNeeded) {
        this.parts.signIn.authRequired(agentId)
        return null
      }
      log('--list-models returned no recognizable models')
      if (strict) throw noOptionsError()
      return null
    }
    const config = [option]
    this.core.hooks.optionsSeen(agentId, config, this.deps.reportsDir)
    this.parts.signIn.signedIn(agentId)
    return config
  }

  /** Cursor's sign-in, account and plan from its CLI's `about`; null when that cannot be read. */
  private async readCursorSignIn(slot: Slot): Promise<CursorSignIn | null> {
    const run = await this.runCursorCli(slot, ['about', '--format', 'json'])
    const signIn = parseCursorAbout({
      code: run.code,
      stdout: run.stdout,
      stderr: run.output.toString(),
    })
    if (!signIn) this.deps.diagnostics.ignored(slot.id, null, 'about with an unknown answer')
    else if (signIn.account) this.parts.accounts.setAccount(slot, signIn.account)
    else this.parts.signIn.signedOut(slot)
    return signIn
  }
}
