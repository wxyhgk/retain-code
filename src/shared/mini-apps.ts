// Mini apps: software made inside Kettu. Each is a folder `apps/<id>/` in the host's data folder
// with an `app.json`, opened in a frame of its own origin. The idea and the manifest come from
// RetainNote's mini apps (MIT, Peng Yu Yan).

import type { ControlJson } from './control-tree'

export const APP_MANIFEST = 'app.json'
export const APP_ID = /^[a-z][a-z0-9-]{0,47}$/

/** What an app may ask for; the user allows each one per app, on the host, before its first use. */
export const APP_PERMISSIONS = ['files.read', 'files.write', 'run', 'network', 'sample'] as const
export type AppPermission = (typeof APP_PERMISSIONS)[number]

/** `page`: one HTML page. `project`: a project whose own dev server Kettu runs. */
export type AppKind = 'page' | 'project'

export interface AppDev {
  /** `{port}` and `{base}` are filled in. */
  command: string[]
  backend?: { command: string[]; health?: string }
}

/** A part of the app that agents reach at `/apps/<id>/<path>` in the control tree. */
export interface AppControl {
  path: string
  description: string
  /** `data`: a JSON document the app keeps. `backend`: a path of its backend under `/api/`. */
  source: { type: 'data'; document: string } | { type: 'backend'; path: string }
  kind: 'value' | 'action'
  writable?: boolean
  schema: { [key: string]: ControlJson }
}

export interface AppManifest {
  name: string
  description?: string
  icon?: string
  /** The page that opens; `index.html` when left out. */
  entry?: string
  width?: number
  height?: number
  permissions?: AppPermission[]
  dev?: AppDev
  controls?: AppControl[]
}

export type AppRunState = 'not-required' | 'stopped' | 'starting' | 'running' | 'failed'

export interface AppSummary {
  id: string
  kind: AppKind
  manifest: AppManifest
  folder: string
  updatedAt: number
  allowed: AppPermission[]
  run: AppRunState
  backend: AppRunState
  /** Errors its pages reported since they last loaded. */
  errors: number
  /** Why its manifest cannot be used; the rest then holds defaults. */
  problem?: string
}

export interface AppError {
  at: number
  message: string
  source?: string
}

export interface AppCheckpoint {
  id: string
  at: number
  label: string
}

/** The requests clients make of the host, by name; the host sends `apps.changed` after a change. */
export interface AppRequests {
  'apps.list': { params: Record<string, never>; result: AppSummary[] }
  'apps.create': {
    params: { name: string; template: 'page' | 'react'; id?: string }
    result: AppSummary
  }
  'apps.remove': { params: { id: string }; result: null }
  'apps.allow': {
    params: { id: string; permission: AppPermission; allowed: boolean }
    result: AppSummary
  }
  'apps.start': { params: { id: string }; result: AppSummary }
  'apps.stop': { params: { id: string }; result: AppSummary }
  'apps.logs': { params: { id: string }; result: { lines: string[]; errors: AppError[] } }
  'apps.checkpoints': { params: { id: string }; result: AppCheckpoint[] }
  'apps.checkpoint': { params: { id: string; label: string }; result: AppCheckpoint }
  'apps.restore': { params: { id: string; checkpoint: string }; result: AppSummary }
}
