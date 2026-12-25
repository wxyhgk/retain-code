// Git for handoffs: a child of its own with its output streamed to a file or a reader, since a
// repository is larger than a buffer, and with nothing of the repository's own let run.

import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import type { Platform } from '@shared/platform'
import { CHILD_ENV } from '../git/exec'
import { findWindowsExecutable } from '../git/executable'
import { processControl } from '../system/process-tree'
import { HandoffCancelled } from './errors'

export class GitFailure extends Error {
  constructor(
    readonly command: string,
    readonly stderr: string,
  ) {
    super(`git ${command}: ${stderr.trim().slice(0, 500)}`)
    this.name = 'GitFailure'
  }
}

export interface GitCall {
  cwd: string
  signal: AbortSignal
  env?: NodeJS.ProcessEnv
  /** What git reads: text, or a file. */
  input?: string | { file: string }
  /** Where its output goes instead of the result. */
  output?: { file: string } | { lines: (line: string) => void }
  maxBuffer?: number
  timeoutMs?: number
}

const DEFAULT_BUFFER = 128 * 1024 ** 2
const DEFAULT_TIMEOUT = 30 * 60_000

/**
 * No hook runs, no file monitor starts, and nothing is fetched from anywhere: not a submodule, not
 * an object a partial clone lacks. A path never reads as a pattern.
 */
const SAFE_CONFIG = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.allow=never',
  '-c',
  'submodule.recurse=false',
  '-c',
  'core.longpaths=true',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
]
const SAFE_ENV: NodeJS.ProcessEnv = {
  GIT_LITERAL_PATHSPECS: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
}
/** Would send every command to another repository, had the app been started with one set. */
const POINTERS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
]

export class HandoffGit {
  constructor(
    private readonly env: () => NodeJS.ProcessEnv,
    readonly platform: Platform,
  ) {}

  private childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env = { ...this.env() }
    for (const name of POINTERS) delete env[name]
    return { ...env, ...CHILD_ENV, ...SAFE_ENV, ...extra }
  }

  /** Git's output as text; throws `GitFailure` when it fails and `HandoffCancelled` when stopped. */
  async run(args: readonly string[], call: GitCall): Promise<string> {
    const { signal, input, output, maxBuffer = DEFAULT_BUFFER } = call
    if (signal.aborted) throw new HandoffCancelled()
    // A missing folder reads as a missing git otherwise.
    await stat(call.cwd)
    const env = this.childEnv(call.env)
    const file =
      this.platform === 'win32' ? ((await findWindowsExecutable('git', env)) ?? 'git') : 'git'
    const child = spawn(file, [...SAFE_CONFIG, ...args], {
      cwd: call.cwd,
      env,
      stdio: 'pipe',
      windowsHide: true,
      detached: this.platform !== 'win32',
    })
    const stop = (): void => {
      if (child.pid === undefined || child.exitCode !== null) return
      if (this.platform === 'win32') {
        void processControl(this.platform)
          .taskkill([child.pid])
          .catch(() => {})
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // It ended on its own meanwhile.
        }
      }
    }
    const timer = setTimeout(stop, call.timeoutMs ?? DEFAULT_TIMEOUT)
    signal.addEventListener('abort', stop, { once: true })
    let stderr = ''
    let text = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 16_384) stderr += chunk
    })
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    const reading = async (): Promise<void> => {
      if (output && 'file' in output) {
        return pipeline(child.stdout, createWriteStream(output.file, { mode: 0o600 }))
      }
      child.stdout.setEncoding('utf8')
      if (output) {
        for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
          output.lines(line)
        }
        return
      }
      const parts: string[] = []
      let size = 0
      for await (const chunk of child.stdout as AsyncIterable<string>) {
        size += chunk.length
        if (size > maxBuffer) {
          stop()
          throw new GitFailure(args[0]!, 'printed too much')
        }
        parts.push(chunk)
      }
      text = parts.join('')
    }
    const writing = async (): Promise<void> => {
      // Git may end before it read all, which its exit code tells better than a broken pipe.
      child.stdin.on('error', () => {})
      if (input === undefined) child.stdin.end()
      else if (typeof input === 'string') child.stdin.end(input)
      else await pipeline(createReadStream(input.file), child.stdin).catch(() => {})
    }
    try {
      const [code] = await Promise.all([closed, reading(), writing()])
      if (signal.aborted) throw new HandoffCancelled()
      if (code !== 0) throw new GitFailure(args[0]!, stderr)
      return text
    } catch (error) {
      if (signal.aborted) throw new HandoffCancelled()
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    }
  }

  /** The same, null when git fails. */
  async ask(args: readonly string[], call: GitCall): Promise<string | null> {
    try {
      return await this.run(args, call)
    } catch (error) {
      if (error instanceof HandoffCancelled) throw error
      return null
    }
  }
}
