// What the apps need of whoever runs their servers: `AppRunner` in runner.ts fits it.

import type { AppDev, AppRunState } from '@shared/mini-apps'

export interface RunnableApp {
  id: string
  folder: string
  dev: AppDev
}

export interface AppRunInfo {
  run: AppRunState
  backend: AppRunState
  /** Why one of them is `failed`. */
  problem?: string
}

export interface AppRuns {
  /** Starts what does not run yet and waits until it answers; what went wrong is in the state. */
  start(app: RunnableApp): Promise<AppRunInfo>
  startBackend(app: RunnableApp): Promise<AppRunInfo>
  state(id: string): AppRunInfo
  logs(id: string): string[]
  address(id: string, part?: 'page' | 'backend'): { host: string; port: number } | null
  stop(id: string): Promise<void>
  /** Stops it and keeps nothing of it. */
  forget(id: string): Promise<void>
  stopAll(): Promise<void>
}

export interface AppRunHooks {
  /** Whether the user allowed the app's commands as they are now; asked before each one. */
  allowed(id: string): Promise<boolean>
  changed(id: string): void
}
