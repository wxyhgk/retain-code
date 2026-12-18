// The apps the user made, or an agent made for them: the one place clients, pages, agents and the
// control tree reach them. Every permission is checked here, against the manifest as it is on disk
// at that moment and what the user allowed of it; a client only passes on what it was told.

import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { RuntimeAnswer } from '@shared/artifact-capabilities'
import { messageHeader } from '@shared/artifact-capabilities'
import {
  wantedPermissions,
  type AppCheckpoint,
  type AppError,
  type AppFolder,
  type AppManifest,
  type AppPermission,
  type AppSummary,
} from '@shared/mini-apps'
import type { Platform } from '@shared/platform'
import {
  RuntimeDispatcher,
  RuntimeRequests,
  type CapabilityHandler,
  type ConsentOutcome,
} from '../artifacts/runtime/dispatcher'
import { sampleCapability, type SampleDeps } from '../artifacts/runtime/sample-capability'
import { HostError, notFound } from '../errors'
import { FilesWatches } from '../files/files-watch'
import type { Env } from '../../../common/node/find-command'
import { t } from '../i18n'
import { isInside, samePath } from '../../../common/node/paths'
import type { ProcessControl } from '../system/process-tree'
import type { LogFn } from '../storage'
import { AppCheckpoints } from './checkpoints'
import { AppData, dataCapability } from './data'
import { appFilesCapability, appFilesWriteCapability, OWN_FOLDER } from './files'
import { AppGrants, FOLDERS } from './grants'
import { appNetworkCapability, type AppNetworkDeps } from './network'
import { PageReports } from './page-reports'
import { AppPrograms, runCapability } from './programs'
import type { AppRunHooks, AppRuns } from './runs'
import { AppStore, hasPackages, type ListedApp, type StoredApp } from './store'
import type { AppTemplate } from './templates'

const INSTALL_MS = 10 * 60_000
const INSTALL_BYTES = 256 * 1024
const INSTALL_LINES = 200
const CHANGED_MS = 50

/** What a page names in `kettu.use`, and the permission it takes; `data` takes none. */
const CAPABILITIES: ReadonlyMap<string, AppPermission> = new Map([
  ['files', 'files.read'],
  ['files_write', 'files.write'],
  ['run', 'run'],
  ['network', 'network'],
  ['sample', 'sample'],
])

/** How many files its pages wrote are told from an app's source. */
const PAGE_FILES = 2_000

export interface MiniAppsDeps {
  /** The host's data folder. */
  root: string
  platform: Platform
  /** What the apps' programs get as their environment. */
  env(): Env | Promise<Env>
  /** Runs the servers of project apps; without it they cannot start. */
  runner?(hooks: AppRunHooks): AppRuns
  network: AppNetworkDeps
  sample: SampleDeps
  control?: ProcessControl
  /** Something of the list changed: clients read it again. */
  changed(): void
  log: LogFn
  now?(): number
}

interface Question {
  /** Settles those waiting for the answer. */
  waiting: Set<(outcome: ConsentOutcome) => void>
}

interface Install {
  running: boolean
  failed: boolean
  lines: string[]
}

export class MiniApps {
  readonly data: AppData
  private readonly store: AppStore
  private readonly grants: AppGrants
  private readonly checkpoints: AppCheckpoints
  private readonly programs: AppPrograms
  private readonly reports: PageReports
  private readonly runs: AppRuns | null
  private readonly requests: RuntimeRequests
  private readonly watches: FilesWatches
  /** The questions open pages wait on, by `question`. */
  private readonly questions = new Map<string, Question>()
  /** What the user refused, which a page does not ask again until it loads anew. */
  private readonly refused = new Set<string>()
  private readonly installs = new Map<string, Install>()
  /** The sessions whose agent looked at an app, each with a checkpoint before it did. */
  private readonly looked = new Set<string>()
  private listed: ListedApp[] = []
  private told = ''
  private refreshing: Promise<void> | null = null
  private again: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  /** The apps' folder with its links followed, as a session's folder is kept. */
  private realApps: string

  /** The files of its own folder each app's pages wrote since the host started. */
  private readonly pageFiles = new Map<string, Set<string>>()

  constructor(private readonly deps: MiniAppsDeps) {
    const { platform, log, root } = deps
    const now = (): number => this.now()
    this.store = new AppStore(root, now)
    this.realApps = this.store.apps
    this.grants = new AppGrants(root, log)
    this.data = new AppData(this.store.data, now)
    this.checkpoints = new AppCheckpoints(this.store.checkpoints, now)
    this.reports = new PageReports(now)
    this.programs = new AppPrograms({
      platform,
      env: () => deps.env(),
      ...(deps.control ? { control: deps.control } : {}),
    })
    this.runs =
      deps.runner?.({
        allowed: (id) => this.isAllowed(id, 'run'),
        changed: () => this.tell(),
      }) ?? null
    const reach = {
      folders: (id: string) => this.foldersOf(id),
      writing: (id: string, file: string) => {
        const files = this.pageFiles.get(id) ?? new Set()
        if (files.size < PAGE_FILES) files.add(file)
        this.pageFiles.set(id, files)
      },
    }
    const handlers: CapabilityHandler[] = [
      dataCapability(this.data),
      appFilesCapability(reach, platform),
      appFilesWriteCapability(reach, platform),
      runCapability(this.programs, reach, platform),
      appNetworkCapability(deps.network),
      sampleCapability(deps.sample),
    ]
    this.requests = new RuntimeRequests(
      new RuntimeDispatcher({
        handlers: new Map(handlers.map((handler) => [handler.name, handler])),
        artifact: async (id) => {
          const app = await this.store.read(id)
          if (!app || app.problem) return null
          return {
            id,
            project: app.folder,
            title: app.manifest.name,
            head: 1,
            deleted: false,
            runtime: 1,
            capabilities: capabilitiesOf(app.manifest),
          }
        },
        project: () => null,
        allowed: (id, capability) => this.isAllowed(id, CAPABILITIES.get(capability)!),
        ask: (app, capability, _client, waitMs) =>
          this.ask(app.id, CAPABILITIES.get(capability)!, waitMs),
        log,
        now,
      }),
    )
    this.watches = new FilesWatches({
      platform,
      changed: () =>
        void this.refresh().catch((error: unknown) =>
          log('warn', `Could not read the apps: ${String(error)}`),
        ),
      log: (level, message) => log(level, message),
    })
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  async load(): Promise<void> {
    await this.grants.load()
    const root = await realpath(this.deps.root).catch(() => this.deps.root)
    this.realApps = path.join(root, 'apps')
    await this.refresh().catch((error: unknown) =>
      this.deps.log('warn', `Could not read the apps: ${String(error)}`),
    )
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.watches.stop()
    this.requests.abortAll()
    await Promise.all([this.programs.stopAll(), this.runs?.stopAll()])
    await this.grants.flush()
  }

  // The requests of clients.

  async list(): Promise<AppSummary[]> {
    await this.refresh()
    return this.summaries()
  }

  async create(
    template: AppTemplate,
    options: { name: string; id?: string; description?: string },
  ): Promise<AppSummary> {
    const { id } = await this.store.create(template, options)
    await this.drop(id)
    return this.summary(id)
  }

  async remove(id: string): Promise<void> {
    await this.need(id)
    this.programs.stop(id)
    await this.runs?.forget(id)
    await this.data.inTurn(id, () => this.store.remove(id))
    await this.drop(id)
    await this.refresh()
  }

  async allow(id: string, permission: AppPermission, allowed: boolean): Promise<AppSummary> {
    const app = await this.need(id)
    if (allowed) {
      if (app.problem || !wantedPermissions(app.manifest).includes(permission)) {
        throw new HostError('restricted', t('miniApps.notAsked'))
      }
      await this.grants.allow(id, app.manifest, permission, true, this.now())
      this.refused.delete(question(id, permission))
    } else {
      await this.grants.allow(id, app.manifest, permission, false, this.now())
      this.refused.add(question(id, permission))
      if (permission === 'run') await this.halt(id)
    }
    this.settle(id, permission, allowed ? 'allowed' : 'denied')
    return this.summary(id)
  }

  buildFailed(id: string, message: string): void {
    this.reports.buildFailed(id, message)
    this.tell()
  }

  written(id: string): string[] {
    return [...(this.pageFiles.get(id) ?? [])]
  }

  async start(id: string): Promise<AppSummary> {
    const app = await this.runnable(id)
    if (app.manifest.dev) {
      if (!this.runs) throw new HostError('unavailable', t('miniApps.noRunner'))
      const install = await this.installState(app)
      if (install === 'running') throw new HostError('busy', t('miniApps.installing'))
      if (install) throw new HostError('unavailable', t('miniApps.notInstalled'))
      await this.runs.start({ id, folder: app.folder, dev: app.manifest.dev })
    }
    return this.summary(id)
  }

  async halt(id: string): Promise<void> {
    this.programs.stop(id)
    await this.runs?.stop(id)
  }

  async stopApp(id: string): Promise<AppSummary> {
    await this.need(id)
    await this.halt(id)
    return this.summary(id)
  }

  /** Starts the install the manifest names, whose output is in the logs; answers once it runs. */
  async install(id: string): Promise<AppSummary> {
    const app = await this.runnable(id)
    const command = app.manifest.dev?.install
    if (!command) throw new HostError('unavailable', t('miniApps.noInstall'))
    if (this.installs.get(id)?.running) throw new HostError('busy', t('miniApps.installing'))
    const install: Install = { running: true, failed: false, lines: [`$ ${command.join(' ')}`] }
    this.installs.set(id, install)
    this.tell()
    void this.runInstall(id, app.folder, command, install)
    return this.summary(id)
  }

  async logs(id: string): Promise<{ lines: string[]; errors: AppError[] }> {
    await this.need(id)
    return {
      lines: [...(this.installs.get(id)?.lines ?? []), ...(this.runs?.logs(id) ?? [])],
      errors: this.reports.of(id),
    }
  }

  async listCheckpoints(id: string): Promise<AppCheckpoint[]> {
    await this.need(id)
    return this.checkpoints.list(id)
  }

  async checkpoint(id: string, label: string, changed = false): Promise<AppCheckpoint> {
    const app = await this.need(id)
    // In turn with a restore, whose half-written source would otherwise be kept.
    return this.data.inTurn(`${id}\0source`, () =>
      this.checkpoints.save(id, app.folder, label, { changed }),
    )
  }

  async restore(id: string, checkpoint: string): Promise<AppSummary> {
    const app = await this.need(id)
    await this.data.inTurn(`${id}\0source`, () =>
      this.checkpoints.restore(id, app.folder, checkpoint),
    )
    return this.summary(id)
  }

  async addFolder(id: string, folder: string): Promise<AppSummary> {
    await this.need(id)
    const { platform, root } = this.deps
    const real = await realpath(folder).catch(() => null)
    if (!real || !(await stat(real)).isDirectory()) throw notFound(t('miniApps.noFolder'))
    const own = await realpath(root).catch(() => root)
    const git = real.split(/[\\/]/).some((segment) => segment.toLowerCase() === '.git')
    // With Kettu's own data in reach, a page could allow itself the rest.
    if (
      git ||
      samePath(real, own, platform) ||
      isInside(real, own, platform) ||
      isInside(own, real, platform)
    ) {
      throw new HostError('restricted', t('miniApps.folderRefused'))
    }
    const folders = this.grants.folders(id)
    if (!folders.some((one) => samePath(one.path, real, platform))) {
      if (folders.length >= FOLDERS) {
        throw new HostError('restricted', t('miniApps.tooManyFolders', { count: FOLDERS }))
      }
      let name = folderId(real)
      for (let n = 2; name === OWN_FOLDER || folders.some((one) => one.id === name); n++) {
        name = `${folderId(real)}-${n}`
      }
      await this.grants.setFolders(id, [...folders, { id: name, path: real }])
    }
    return this.summary(id)
  }

  async removeFolder(id: string, folder: string): Promise<AppSummary> {
    await this.need(id)
    const folders = this.grants.folders(id)
    await this.grants.setFolders(
      id,
      folders.filter((one) => one.id !== folder),
    )
    return this.summary(id)
  }

  /** A client loaded the app's page: its errors and questions are those of the load before. */
  async loaded(id: string): Promise<void> {
    await this.need(id)
    this.reports.clear(id)
    for (const permission of CAPABILITIES.values()) {
      this.refused.delete(question(id, permission))
      this.settle(id, permission, 'waiting')
    }
    this.tell()
  }

  /** A message of one of the app's pages; a stream's events go to `emit`, its end is the answer. */
  async message(
    portId: string,
    id: string,
    message: unknown,
    stream: string | undefined,
    emit: (answer: RuntimeAnswer) => void,
  ): Promise<RuntimeAnswer> {
    if ((message as { kind?: unknown } | null)?.kind === 'page-error') {
      if (await this.store.read(id)) this.reports.take(id, message)
      this.tell()
      return { ...messageHeader(message), ok: true, value: null }
    }
    return this.requests.fromPort(portId, id, message, stream, emit)
  }

  portClosed(portId: string): void {
    this.requests.portClosed(portId)
  }

  // What the host's other parts ask.

  async read(id: string): Promise<StoredApp | null> {
    return this.store.read(id)
  }

  async summary(id: string): Promise<AppSummary> {
    await this.refresh()
    const app = this.listed.find((one) => one.id === id)
    if (!app) throw notFound(t('miniApps.notFound'))
    return this.summaryOf(app)
  }

  /** Where the app's backend answers, started when the user allowed its commands; or why not. */
  async backend(id: string): Promise<{ host: string; port: number }> {
    const app = await this.runnable(id)
    const { dev } = app.manifest
    if (!dev?.backend || !this.runs) throw new HostError('unavailable', t('miniApps.noRunner'))
    const address = this.runs.address(id, 'backend')
    if (address) return address
    if (await this.installState(app)) {
      throw new HostError('unavailable', t('miniApps.notInstalled'))
    }
    const { problem } = await this.runs.startBackend({ id, folder: app.folder, dev })
    const started = this.runs.address(id, 'backend')
    if (!started) throw new HostError('unavailable', problem ?? t('miniApps.notRunning'))
    return started
  }

  /** Keeps the source of the app `folder` lies in before an agent works there; null elsewhere. */
  beforeAgent(folder: string | null | undefined): Promise<void> | null {
    if (!folder) return null
    const apps = [this.store.apps, this.realApps].find((root) =>
      isInside(folder, root, this.deps.platform),
    )
    if (!apps) return null
    return this.keep(path.relative(apps, folder).split(path.sep)[0]!)
  }

  /** The same for an agent elsewhere, the first time its session looks at the app. */
  async beforeLook(sessionId: string, id: string): Promise<void> {
    const key = `${sessionId}\0${id}`
    if (this.looked.has(key)) return
    this.looked.add(key)
    await this.keep(id)
  }

  private async keep(id: string): Promise<void> {
    try {
      await this.checkpoint(id, t('miniApps.beforeAgent'), true)
    } catch (error) {
      this.deps.log('warn', `Could not keep the source of the app ${id}: ${String(error)}`)
    }
  }

  // Permissions.

  private async isAllowed(id: string, permission: AppPermission): Promise<boolean> {
    const app = await this.store.read(id)
    if (!app || app.problem || this.stopped) return false
    return this.grants.allowed(id, app.manifest).includes(permission)
  }

  private async ask(
    id: string,
    permission: AppPermission,
    waitMs: number,
  ): Promise<ConsentOutcome> {
    const key = question(id, permission)
    if (this.refused.has(key)) return 'denied'
    let asked = this.questions.get(key)
    if (!asked) {
      this.questions.set(key, (asked = { waiting: new Set() }))
      this.tell()
    }
    const { waiting } = asked
    return new Promise((resolve) => {
      const done = (outcome: ConsentOutcome): void => {
        clearTimeout(timer)
        waiting.delete(done)
        resolve(outcome)
      }
      const timer = setTimeout(() => done('waiting'), waitMs)
      waiting.add(done)
    })
  }

  private settle(id: string, permission: AppPermission, outcome: ConsentOutcome): void {
    const key = question(id, permission)
    const asked = this.questions.get(key)
    if (!asked) return
    this.questions.delete(key)
    for (const done of [...asked.waiting]) done(outcome)
  }

  private foldersOf(id: string): AppFolder[] {
    return [{ id: OWN_FOLDER, path: this.store.folderOf(id) }, ...this.grants.folders(id)]
  }

  // Reading the folders, one at a time.

  private refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.readAll().finally(() => {
        this.refreshing = null
      })
      return this.refreshing
    }
    // What is being read may miss the change that asked, so one more follows.
    this.again ??= this.refreshing
      .catch(() => {})
      .then(() => {
        this.again = null
        return this.refresh()
      })
    return this.again
  }

  private async readAll(): Promise<void> {
    if (this.stopped) return
    const apps = await this.store.list()
    if (!apps) throw new HostError('unavailable', t('miniApps.unreadable'))
    for (const id of this.grants.ids()) {
      if (!apps.some((app) => app.id === id)) {
        await this.halt(id)
        await this.drop(id)
      }
    }
    for (const app of apps) {
      // A manifest that cannot be read says nothing of what it asks for; nothing is allowed then.
      if (app.problem) continue
      const gone = await this.grants.settle(app.id, app.manifest)
      if (gone.includes('run')) await this.halt(app.id)
    }
    this.listed = apps
    if (apps.length > 0) {
      const root = this.store.apps
      this.watches.add(root, 'apps', root)
      this.watches.listed(root, {
        paths: [],
        folders: apps.flatMap((app) => [app.id, ...app.folders.map((one) => `${app.id}/${one}`)]),
        truncated: false,
      })
    }
    this.tell()
  }

  private async summaries(): Promise<AppSummary[]> {
    return Promise.all(this.listed.map((app) => this.summaryOf(app)))
  }

  private async summaryOf(app: ListedApp): Promise<AppSummary> {
    const { id, manifest, folder, updatedAt, problem } = app
    const { dev } = manifest
    const state = dev ? (this.runs?.state(id) ?? { run: 'stopped', backend: 'stopped' }) : null
    const install = await this.installState(app)
    const folders = this.grants.folders(id)
    const asking = wantedPermissions(manifest).filter((one) =>
      this.questions.has(question(id, one)),
    )
    return {
      id,
      kind: dev ? 'project' : 'page',
      manifest,
      folder,
      updatedAt,
      allowed: problem ? [] : this.grants.allowed(id, manifest),
      run: state?.run ?? 'not-required',
      backend: dev?.backend && state ? state.backend : 'not-required',
      errors: this.reports.of(id).length,
      ...(asking.length > 0 ? { asking } : {}),
      ...(install ? { install } : {}),
      ...(folders.length > 0 ? { folders } : {}),
      ...(state?.problem ? { failure: state.problem } : {}),
      ...(problem ? { problem } : {}),
    }
  }

  /** Tells the clients when a summary is another than they were told last. */
  private tell(): void {
    if (this.timer || this.stopped) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.summaries().then((all) => {
        const now = JSON.stringify(all)
        if (now === this.told || this.stopped) return
        this.told = now
        this.deps.changed()
      })
    }, CHANGED_MS)
    this.timer.unref()
  }

  // Installing.

  private async installState(app: StoredApp): Promise<AppSummary['install'] | null> {
    const install = this.installs.get(app.id)
    if (install?.running) return 'running'
    const installed = this.grants.installed(app.id)
    if (await hasPackages(app.folder, app.manifest, installed)) return null
    return install?.failed ? 'failed' : 'needed'
  }

  private async runInstall(
    id: string,
    folder: string,
    command: string[],
    install: Install,
  ): Promise<void> {
    let rest = ''
    const line = (text: string): void => {
      install.lines.push(text.slice(0, 2_000))
      // The command itself stays the first line.
      if (install.lines.length > INSTALL_LINES) install.lines.splice(1, 1)
    }
    const end = await this.programs.run(id, {
      command,
      cwd: folder,
      timeoutMs: INSTALL_MS,
      outputBytes: INSTALL_BYTES,
      shims: true,
      onOutput: (_stream, text) => {
        const lines = (rest + text).split(/\r?\n/)
        rest = lines.pop()!
        for (const one of lines) line(one)
      },
    })
    if (rest) line(rest)
    install.running = false
    install.failed = end.code !== 0 || end.stopped !== null
    if (install.failed) line(t('miniApps.installFailed', { reason: end.error ?? ended(end) }))
    if (this.installs.get(id) !== install || this.stopped) return
    if (!install.failed) await this.grants.setInstalled(id, true)
    this.tell()
  }

  // Finding an app.

  private async need(id: string): Promise<StoredApp> {
    const app = await this.store.read(id)
    if (!app) throw notFound(t('miniApps.notFound'))
    return app
  }

  /** The app, when its manifest can be used and the user allowed its commands as they are now. */
  private async runnable(id: string): Promise<StoredApp> {
    const app = await this.need(id)
    if (app.problem) throw new HostError('unavailable', app.problem)
    if (app.manifest.dev && !this.grants.allowed(id, app.manifest).includes('run')) {
      throw new HostError('restricted', t('miniApps.runNotAllowed'))
    }
    return app
  }

  private async drop(id: string): Promise<void> {
    this.reports.clear(id)
    this.installs.delete(id)
    for (const permission of CAPABILITIES.values()) {
      this.refused.delete(question(id, permission))
      this.settle(id, permission, 'denied')
    }
    for (const key of this.looked) if (key.endsWith(`\0${id}`)) this.looked.delete(key)
    await this.grants.forget(id)
  }
}

const question = (id: string, permission: AppPermission): string => `${id}\0${permission}`

function capabilitiesOf(manifest: AppManifest): string[] {
  // Not `run` for a project that only names its own server: its pages may run nothing then.
  const asked = manifest.permissions ?? []
  return [
    'data',
    ...[...CAPABILITIES]
      .filter(([, permission]) => asked.includes(permission))
      .map(([capability]) => capability),
  ]
}

function folderId(folder: string): string {
  const name = path
    .basename(folder)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return name.slice(0, 32) || 'folder'
}

function ended(end: {
  code: number | null
  signal: string | null
  stopped: string | null
}): string {
  return end.stopped ?? (end.code === null ? (end.signal ?? '') : String(end.code))
}
