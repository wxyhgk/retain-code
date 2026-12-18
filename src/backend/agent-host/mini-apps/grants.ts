// What the user allowed each app, kept outside the apps' folders, where no page and no change of a
// manifest reaches it. A yes holds while the manifest asks for the same; what a manifest stops
// asking for, or asks for differently, is forgotten, so it takes another yes to have it again.

import path from 'node:path'
import {
  APP_ID,
  APP_PERMISSIONS,
  wantedPermissions,
  type AppFolder,
  type AppManifest,
  type AppPermission,
} from '@shared/mini-apps'
import { JsonFile, type LogFn } from '../storage'
import { grantScope } from './manifest'

export const FOLDERS = 10

interface Grant {
  permission: AppPermission
  scope: string
  at: number
}

interface AppState {
  grants: Grant[]
  folders: AppFolder[]
  /** The install command ran to its end, for an app whose packages cannot be looked for. */
  installed: boolean
}

type State = Record<string, AppState>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function parseState(data: Record<string, unknown>): State {
  const out: State = {}
  for (const [id, value] of Object.entries(isRecord(data.apps) ? data.apps : {})) {
    if (!APP_ID.test(id) || !isRecord(value)) continue
    const grants = (Array.isArray(value.grants) ? value.grants : []).flatMap((one): Grant[] => {
      if (!isRecord(one)) return []
      const permission = APP_PERMISSIONS.find((known) => known === one.permission)
      return permission && typeof one.scope === 'string' && typeof one.at === 'number'
        ? [{ permission, scope: one.scope, at: one.at }]
        : []
    })
    const folders = (Array.isArray(value.folders) ? value.folders : []).flatMap(
      (one): AppFolder[] =>
        isRecord(one) && typeof one.id === 'string' && typeof one.path === 'string'
          ? [{ id: one.id, path: one.path }]
          : [],
    )
    out[id] = { grants, folders, installed: value.installed === true }
  }
  return out
}

export class AppGrants {
  private state: State = {}
  private readonly file: JsonFile<State>

  constructor(root: string, log: LogFn) {
    this.file = new JsonFile<State>({
      file: path.join(root, 'mini-apps.json'),
      version: 1,
      migrations: {},
      parse: parseState,
      serialize: (apps) => ({ version: 1, apps }),
      empty: () => ({}),
      log,
    })
  }

  async load(): Promise<void> {
    this.state = await this.file.load()
  }

  flush(): Promise<void> {
    return this.file.flush()
  }

  /** What the app may do now: what the user allowed of what its manifest asks for. */
  allowed(id: string, manifest: AppManifest): AppPermission[] {
    const grants = this.state[id]?.grants ?? []
    return wantedPermissions(manifest).filter((permission) =>
      grants.some(
        (grant) =>
          grant.permission === permission && grant.scope === grantScope(manifest, permission),
      ),
    )
  }

  async allow(
    id: string,
    manifest: AppManifest,
    permission: AppPermission,
    allowed: boolean,
    at: number,
  ): Promise<void> {
    const state = this.of(id)
    const grants = state.grants.filter((grant) => grant.permission !== permission)
    if (allowed) grants.push({ permission, scope: grantScope(manifest, permission), at })
    await this.put(id, { ...state, grants })
  }

  /** Forgets what the manifest no longer asks for as it was allowed; says what went. */
  async settle(id: string, manifest: AppManifest): Promise<AppPermission[]> {
    const state = this.state[id]
    if (!state) return []
    const kept = new Set(this.allowed(id, manifest))
    const gone = state.grants.map((grant) => grant.permission).filter((one) => !kept.has(one))
    if (gone.length > 0) {
      const grants = state.grants.filter((grant) => kept.has(grant.permission))
      await this.put(id, { ...state, grants })
    }
    return gone
  }

  folders(id: string): AppFolder[] {
    return this.state[id]?.folders ?? []
  }

  setFolders(id: string, folders: AppFolder[]): Promise<void> {
    return this.put(id, { ...this.of(id), folders })
  }

  installed(id: string): boolean {
    return this.state[id]?.installed ?? false
  }

  setInstalled(id: string, installed: boolean): Promise<void> {
    return this.put(id, { ...this.of(id), installed })
  }

  ids(): string[] {
    return Object.keys(this.state)
  }

  async forget(id: string): Promise<void> {
    if (!this.state[id]) return
    this.state = Object.fromEntries(Object.entries(this.state).filter(([key]) => key !== id))
    await this.save()
  }

  private of(id: string): AppState {
    return this.state[id] ?? { grants: [], folders: [], installed: false }
  }

  private async put(id: string, state: AppState): Promise<void> {
    this.state = { ...this.state, [id]: state }
    await this.save()
  }

  private async save(): Promise<void> {
    this.file.save(this.state)
    await this.file.flush()
  }
}
