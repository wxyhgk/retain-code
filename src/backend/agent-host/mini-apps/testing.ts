// A MiniApps on a temporary data folder with a runner that only keeps state, for its tests.

import { writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { RuntimeAnswer } from '@shared/artifact-capabilities'
import type { Platform } from '@shared/platform'
import { tempFolder } from '../testing/temp'
import type { AppRunHooks, AppRunInfo, AppRuns, RunnableApp } from './runs'
import { MiniApps, type MiniAppsDeps } from './service'

export class FakeRuns implements AppRuns {
  readonly started: RunnableApp[] = []
  readonly states = new Map<string, AppRunInfo>()
  backendAt: { host: string; port: number } | null = null

  constructor(private readonly hooks: AppRunHooks) {}

  async start(app: RunnableApp): Promise<AppRunInfo> {
    const ok = await this.hooks.allowed(app.id)
    if (ok) this.started.push(app)
    const state = ok ? 'running' : 'failed'
    this.states.set(app.id, { run: state, backend: app.dev.backend ? state : 'stopped' })
    this.hooks.changed(app.id)
    return this.state(app.id)
  }

  startBackend(app: RunnableApp): Promise<AppRunInfo> {
    return this.start(app)
  }

  state(id: string): AppRunInfo {
    return this.states.get(id) ?? { run: 'stopped', backend: 'stopped' }
  }

  logs(id: string): string[] {
    return this.states.has(id) ? ['ready'] : []
  }

  address(id: string): { host: string; port: number } | null {
    return this.state(id).backend === 'running' ? this.backendAt : null
  }

  async stop(id: string): Promise<void> {
    this.states.delete(id)
    this.hooks.changed(id)
  }

  forget(id: string): Promise<void> {
    return this.stop(id)
  }

  async stopAll(): Promise<void> {
    this.states.clear()
  }
}

export interface TestApps {
  root: string
  apps: MiniApps
  runs: FakeRuns
  /** Writes files into an app's folder, making the folder. */
  write(id: string, files: Record<string, unknown>): Promise<string>
  /** One message of a page, as a client relays it, and the events it brought. */
  call(id: string, cap: string, op: string, args?: unknown, kind?: string): Promise<RuntimeAnswer>
  events: unknown[]
}

export async function testApps(
  options: Partial<MiniAppsDeps> & { root?: string } = {},
): Promise<TestApps> {
  const root = options.root ?? (await tempFolder('kettu-apps-'))
  let runs: FakeRuns | undefined
  const refuse = (): Promise<never> => Promise.reject(new Error('no network in tests'))
  const apps = new MiniApps({
    root,
    platform: process.platform as Platform,
    env: () => ({ PATH: process.env.PATH }),
    runner: (hooks) => (runs = new FakeRuns(hooks)),
    network: { binary: refuse, text: refuse },
    sample: { agentFor: async () => null, answer: refuse },
    changed: () => {},
    log: () => {},
    ...options,
  })
  await apps.load()
  const events: unknown[] = []
  let calls = 0
  return {
    root,
    apps,
    runs: runs!,
    events,
    async write(id, files) {
      const folder = path.join(root, 'apps', id)
      for (const [name, content] of Object.entries(files)) {
        const file = path.join(folder, name)
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content))
      }
      return folder
    },
    call(id, cap, op, args = {}, kind = 'call') {
      const n = `m${++calls}`
      return apps.message('port', id, { v: 1, id: n, kind, cap, op, args }, n, (answer) => {
        if ('event' in answer) events.push(answer.event)
      })
    },
  }
}

/** The value of an answer, or the code it was refused with. */
export function outcome(answer: RuntimeAnswer): unknown {
  if ('ok' in answer) return answer.ok ? answer.value : answer.error.code
  return 'done' in answer ? 'done' : 'event'
}
