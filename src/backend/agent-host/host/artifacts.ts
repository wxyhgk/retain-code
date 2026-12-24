// The artifacts: their store and data, the threads database they live in, their project files, the
// page runtime's requests and consents, and what main asks of them.

import type { RuntimeAnswer } from '@shared/artifact-capabilities'
import { OWNER } from '@shared/artifact-comments'
import { ARTIFACT_ENTRY, artifactFileType, DISK_FILE_BYTES } from '@shared/artifact-files'
import { officeFormatOf, type OfficeSummary } from '@shared/artifact-office-file'
import type { ArtifactExportFormat } from '@shared/artifact-types'
import { NO_SESSION, type ArtifactImportResult } from '@shared/artifacts'
import type {
  ArtifactContentResult,
  ArtifactExportResult,
  ArtifactListResult,
} from '@shared/host-control'
import path from 'node:path'
import { readDocumentFile, readImport, readSheetFile, readSlidesFile } from '../artifacts/import'
import { officeSummary, officeFileLost } from '../artifacts/office-summary'
import { LOCAL_DEVICE } from '../artifacts/positions'
import { ArtifactProjectFiles, csvShapeOf } from '../artifacts/project-files'
import type { DeclaredArtifact } from '../artifacts/runtime/calls'
import { ArtifactConsents } from '../artifacts/runtime/consent'
import { ArtifactData } from '../artifacts/runtime/data'
import { dbCapability } from '../artifacts/runtime/db-capability'
import {
  registerCapability,
  RuntimeDispatcher,
  RuntimeRequests,
} from '../artifacts/runtime/dispatcher'
import { filesCapability } from '../artifacts/runtime/files-capability'
import { sampleCapability } from '../artifacts/runtime/sample-capability'
import { ArtifactError, ArtifactStore, versionSummary } from '../artifacts/store'
import { registerContentCapability } from '../artifacts/types/capability'
import { ExportError, exportVersion, savedVersion } from '../artifacts/types/export'
import { ArtifactTypes } from '../artifacts/types/registry'
import { upgradeContent } from '../artifacts/types/writes'
import { ArtifactWriters } from '../artifacts/writers'
import { toArrayBuffer } from '../files/attachments'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { ThreadStore } from '../threads/store'
import type { WrittenDocument } from '../workflow/engine'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { forCaller, changesFor } from '../artifacts/known-types'
import { unsavedHandlers } from '../artifacts/unsaved-handlers'

export class HostArtifacts {
  /** Every session's thread, read a page at a time, in a worker of its own. */
  private _threads!: ThreadStore | null
  /** Every project's artifacts, kept in the thread database and the data folder. */
  private _artifacts!: ArtifactStore
  /** The artifacts' own data, which their pages and the agents read and write. */
  private _artifactData!: ArtifactData
  private _artifactWriters!: ArtifactWriters
  /** What the user allowed the artifacts' pages, and the questions asking for it. */
  private _consents!: ArtifactConsents
  /** The page runtime's requests in flight, from main and from devices' remote hosts. */
  private _runtimeRequests!: RuntimeRequests
  /** The types artifacts are made from: their formats, guidance and exports. */
  private readonly _artifactTypes = new ArtifactTypes()
  private _artifactProjectFiles!: ArtifactProjectFiles

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'files' | 'lightTasks' | 'stores'>,
  ) {}

  get threads(): ThreadStore | null {
    return this._threads
  }

  get artifacts(): ArtifactStore {
    return this._artifacts
  }

  get artifactData(): ArtifactData {
    return this._artifactData
  }

  get artifactWriters(): ArtifactWriters {
    return this._artifactWriters
  }

  get consents(): ArtifactConsents {
    return this._consents
  }

  get runtimeRequests(): RuntimeRequests {
    return this._runtimeRequests
  }

  get artifactTypes(): ArtifactTypes {
    return this._artifactTypes
  }

  get artifactProjectFiles(): ArtifactProjectFiles {
    return this._artifactProjectFiles
  }

  /** Builds `threads`, `artifacts`, `artifactData`, `artifactProjectFiles` and `artifactWriters`. */
  build(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    const contentDir = path.join(options.userDataPath, 'artifacts', 'content')
    this._threads = options.threadWorker
      ? new ThreadStore({
          file: path.join(options.userDataPath, 'state', 'threads.db'),
          contentDir,
          createWorker: options.threadWorker,
          deferSearchIndex: true,
          log,
          readerOnDemand: true,
        })
      : null
    this._artifacts = new ArtifactStore({
      threads: this._threads,
      contentDir,
      log,
      initialAccountId: options.accountId ?? null,
      changed: () => {
        this.core.hub.broadcast({ type: 'artifacts.changed' })
        this.options.send({ type: 'host:artifacts-changed' })
      },
      accountChanged: () => {
        this._runtimeRequests.abortAll()
        this.core.hub.broadcast({ type: 'artifacts.consentsChanged' })
      },
      version: (portIds, id, version) =>
        this.core.hub.send(portIds, { type: 'artifacts.version', id, version }),
      versioned: (id, version) => void this._artifactProjectFiles.versioned(id, version),
      // Each port hears of the other clients showing the artifact, named as it knows them.
      activity: (portIds, activity) => {
        const showing = [...portIds]
        for (const portId of showing) {
          this.core.hub.send([portId], {
            type: 'artifacts.activity',
            ...activity,
            clients: this.core.hub.viewers(showing, portId).map((viewer) => ({
              ...viewer,
              page:
                activity.pages.get(
                  showing.find((p) =>
                    viewer.kind === 'host'
                      ? !this.core.hub.deviceOf(p)
                      : this.core.hub.deviceOf(p)?.id === viewer.id,
                  ) ?? '',
                ) ?? null,
            })),
          })
        }
      },
      comments: (portIds, id) => this.core.hub.send(portIds, { type: 'artifacts.comments', id }),
      seen: (id, version) => this.core.hub.broadcast({ type: 'artifacts.seen', id, version }),
      writing: (id, writing) => this.core.hub.broadcast({ type: 'artifacts.writing', id, writing }),
      canvas: (portIds, event) =>
        this.core.hub.send(portIds, { type: 'artifacts.canvas', ...event }),
      saveEdits: (portId, request) =>
        this.core.hub.send([portId], { type: 'artifacts.saveEdits', ...request }),
      unwatched: (id) => this._consents.unwatched(id),
    })
    this._artifactData = new ArtifactData({ store: this._artifacts })
    this._artifactProjectFiles = new ArtifactProjectFiles({
      userDataPath: options.userDataPath,
      log,
      read: (id, version) => this._artifacts.read(id, version === undefined ? {} : { version }),
      markdown: (found) => exportVersion(this._artifacts, found, 'md'),
      office: (found, format, file) => savedVersion(this.artifacts, found, format, file),
      write: (project, relative, bytes, replace, expectedStamp) =>
        this.parts.files.filesCall(project, (root) =>
          this.parts.files.files.save(root, relative, bytes, replace, expectedStamp),
        ),
      stamp: (project, relative) =>
        this.parts.files.filesCall(project, (root) =>
          this.parts.files.files.fileStamp(root, relative),
        ),
      scratch: (project) => this.core.scratch.contains(project),
      changed: () => {
        this.core.hub.broadcast({ type: 'artifacts.changed' })
        this.options.send({ type: 'host:artifacts-changed' })
      },
      bytes: (project, relative) =>
        this.parts.files.filesCall(project, (root) =>
          this.parts.files.files.fileBytes(root, relative, DISK_FILE_BYTES),
        ),
      lost: officeFileLost,
      syncStopped: (id, file, reason) =>
        this.core.hub.broadcast({ type: 'artifacts.syncStopped', id, path: file, reason }),
    })
    this._artifactWriters = new ArtifactWriters({
      store: this._artifacts,
      log,
      turn: (sessionId) => {
        const turn = this.core.sessions.runningTurn(sessionId)
        return turn === null
          ? undefined
          : {
              session: sessionId,
              current: () => this.core.sessions.runningTurn(sessionId) === turn,
            }
      },
    })
    registerContentCapability({ store: this._artifacts, types: this._artifactTypes })
  }

  /** Builds `consents` and `runtimeRequests`. */
  buildRuntime(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._consents = new ArtifactConsents({
      store: this._artifacts,
      isDevice: (portId) => this.core.hub.deviceOf(portId) !== null,
      send: (portIds, event) => this.core.hub.send(portIds, event),
      broadcast: (event) => this.core.hub.broadcast(event),
      agentName: async (folder) =>
        (await this.parts.lightTasks.sampleAgent(this.projectOf(folder)))?.name ?? null,
    })
    registerCapability(dbCapability(this._artifactData))
    registerCapability(filesCapability(platform))
    registerCapability(
      sampleCapability({
        agentFor: (project) => this.parts.lightTasks.sampleAgent(project),
        answer: (agent, question) => this.parts.lightTasks.answerQuestion(agent, question),
      }),
    )
    this._runtimeRequests = new RuntimeRequests(
      new RuntimeDispatcher({
        artifact: (id) => this.declaredArtifact(id),
        project: (folder) => this.projectOf(folder),
        allowed: (id, capability) => this._consents.allowed(id, capability),
        ask: (artifact, capability, client, waitMs) =>
          this._consents.ask(artifact, capability, client, waitMs),
        log,
      }),
    )
  }

  /** Whether `sessionId` wrote a version of the document artifact at or after `since`. */
  async documentWritten(
    artifactId: string,
    sessionId: string,
    since: number,
  ): Promise<WrittenDocument> {
    let found
    try {
      found = await this._artifacts.get(artifactId)
    } catch {
      return { ok: false, why: 'not_found' }
    }
    if (found.type?.name !== 'document') return { ok: false, why: 'not_document' }
    const versions = await this._artifacts.versions(artifactId)
    const own = versions.find((v) => v.author === sessionId && v.createdAt >= since)
    if (!own) return { ok: false, why: 'not_written' }
    return { ok: true, version: found.version.version, title: found.artifact.title }
  }

  /** `host:artifact-claim-owner`: binds Kettu account ownership onto an unowned local artifact. */
  claimArtifactOwner(id: string, accountId: string): void {
    void this._artifacts.claimOwner(id, accountId).catch((error: unknown) => {
      this.core.diagnostics.log(
        'warn',
        `Could not record owner for artifact ${id}: ${(error as Error).message}`,
      )
    })
  }

  /** `host:artifact-content-request`: the files of a version, for main's protocol. */
  async artifactContent(requestId: number, id: string, version: number | null): Promise<void> {
    let result: ArtifactContentResult
    try {
      result = { kind: 'found', ...(await this._artifacts.content(id, version ?? undefined)) }
    } catch (error) {
      if (error instanceof ArtifactError) {
        result = { kind: 'not_found' }
      } else {
        this.core.diagnostics.log(
          'warn',
          `Could not find ${id}'s content: ${(error as Error).message}`,
        )
        result = { kind: 'failed' }
      }
    }
    this.options.send({ type: 'host:artifact-content', requestId, result })
  }

  /** `host:artifact-runtime`: a page's message main relayed from an artifact origin it serves. */
  artifactRuntime(requestId: number, artifactId: string, message: unknown): void {
    this._runtimeRequests.fromMain(requestId, artifactId, message, (answer: RuntimeAnswer) =>
      this.options.send({ type: 'host:artifact-runtime-answer', requestId, answer }),
    )
  }

  /** `host:artifact-runtime-cancel`: the page closed its request, which ends a stream. */
  artifactRuntimeCancel(requestId: number): void {
    this._runtimeRequests.cancelMain(requestId)
  }

  /** The artifact's folder as a project, or null for a scratch folder, which is No project. */
  private projectOf(folder: string): string | null {
    return this.core.scratch.contains(folder) ? null : folder
  }

  /**
   * The artifact as the runtime checks a page's request against it: what its latest version
   * declares, and for one made from a type, what its type's viewer uses.
   */
  private async declaredArtifact(id: string): Promise<DeclaredArtifact | null> {
    const [declared, found] = await Promise.all([
      this._artifacts.runtime('declaration', { id, project: null, version: null }),
      this._artifacts.get(id),
    ]).catch(() => [null, null] as const)
    if (!declared || !found?.type) return declared
    const implied = this._artifactTypes.capabilities(found.type.name)
    return { ...declared, capabilities: [...new Set([...declared.capabilities, ...implied])] }
  }

  /** `host:artifact-list-request`: every artifact, for main to publish them and unpublish the gone. */
  async artifactList(requestId: number): Promise<void> {
    let result: ArtifactListResult
    try {
      result = {
        kind: 'listed',
        artifacts: await this._artifacts.briefs(),
      }
    } catch (error) {
      this.core.diagnostics.log('warn', `Could not list the artifacts: ${(error as Error).message}`)
      result = { kind: 'failed' }
    }
    this.options.send({ type: 'host:artifact-list', requestId, result })
  }

  /** `host:artifact-export-request`: a typed version converted for main to save. */
  async artifactExport(
    requestId: number,
    id: string,
    version: number,
    format: ArtifactExportFormat,
    sheet?: number,
    results?: unknown,
  ): Promise<void> {
    let result: ArtifactExportResult
    try {
      const found = await this._artifacts.get(id, { version })
      const files = await exportVersion(this._artifacts, found, format, sheet, results)
      result = { kind: 'exported', title: found.artifact.title, files }
    } catch (error) {
      if (error instanceof ArtifactError && error.reason === 'not_found') {
        result = { kind: 'not_found' }
      } else {
        const message = (error as Error).message
        this.core.diagnostics.log('warn', `Could not export ${id} as ${format}: ${message}`)
        result = { kind: 'failed', message }
      }
    }
    this.options.send({ type: 'host:artifact-export', requestId, result })
  }

  /**
   * `host:artifact-import-request`: makes an artifact of a file or folder the user chose, in
   * `project` or, when it is null, in a new scratch folder, which the page lists under No project.
   */
  async artifactImport(requestId: number, file: string, project: string | null): Promise<void> {
    let result: NonNullable<ArtifactImportResult>
    try {
      let folder: string | null = null
      if (project !== null) {
        folder = await this.core.projects.resolveDirectory(project)
        if (!this.core.scratch.contains(folder)) this.core.projects.match(folder)
      }
      const read = await readImport(file)
      if ('failed' in read) {
        result = read
      } else {
        // Made only now, so a file that cannot be read leaves no empty folder behind.
        // Imported no-project artifacts always keep an isolated scratch-* subfolder.
        folder ??= await this.core.scratch.create({ isolated: true })
        const { id } = await this.artifacts.create({
          project: folder,
          sessionId: NO_SESSION,
          title: read.title,
          files: read.files,
          pages: read.pages,
          note: read.note ?? null,
          ...(read.type && {
            type: { name: read.type, format: this.artifactTypes.current(read.type) },
          }),
        })
        result = { id }
      }
    } catch (error) {
      this.core.diagnostics.log('warn', `Could not import an artifact: ${(error as Error).message}`)
      result = { failed: 'unavailable' }
    }
    this.options.send({ type: 'host:artifact-import', requestId, result })
  }

  /**
   * Makes a typed artifact of an Office file of a project, in that project, linked to the file so
   * it can be saved back. The file is read here, on the host that has it, with its path checked.
   */
  async openOfficeFile(projectPath: string, file: string, sync: boolean): Promise<{ id: string }> {
    const { root, bytes, stamp } = await this.parts.files.filesCall(projectPath, async (root) => ({
      root,
      // Taken before the read, so a write that lands during it still counts as a change.
      stamp: await this.parts.files.files.fileStamp(root, file),
      bytes: await this.parts.files.files.fileBytes(root, file, DISK_FILE_BYTES),
    }))
    const read =
      (await readDocumentFile(file, bytes)) ??
      (await readSlidesFile(file, bytes)) ??
      (await readSheetFile(file, bytes))
    if (!read) throw invalidParams(`${file} is no Word, PowerPoint, Excel or CSV file`)
    if ('failed' in read) {
      throw invalidParams(
        read.failed === 'too_large' || read.failed === 'too_many'
          ? t('artifacts.fileTooLarge')
          : t('artifacts.officeUnreadable', { path: file }),
      )
    }
    const { id } = await this.artifacts.create({
      project: root,
      sessionId: NO_SESSION,
      title: read.title,
      files: read.files,
      pages: read.pages,
      note: read.note ?? t('artifacts.importedFrom', { file: path.posix.basename(file) }),
      ...(read.type && {
        type: { name: read.type, format: this.artifactTypes.current(read.type) },
      }),
    })
    await this.artifactProjectFiles.link(
      id,
      file,
      sync,
      stamp,
      officeFormatOf(file) === 'csv' ? csvShapeOf(bytes) : undefined,
      read.lost,
    )
    return { id }
  }

  /** What an Office file of a project holds, read on the host that has it, its path checked. */
  async officeFileSummary(projectPath: string, file: string): Promise<OfficeSummary> {
    const bytes = await this.parts.files.filesCall(projectPath, (root) =>
      this.parts.files.files.fileBytes(root, file, DISK_FILE_BYTES),
    )
    try {
      return await officeSummary(file, bytes)
    } catch (error) {
      if (error instanceof HostError) throw error
      throw invalidParams(t('artifacts.officeUnreadable', { path: file }))
    }
  }

  handlers(): HandlersOf<`artifacts.${string}`> {
    const { artifacts } = this
    return {
      'artifacts.list': async ({ deleted, types }, { device }) => {
        const [list, synced, office] = await Promise.all([
          this.artifacts.list({ deleted: deleted ?? false }),
          this.artifactProjectFiles.all(),
          this.artifactProjectFiles.allOffice(),
        ])
        return list.map((artifact) => ({
          ...forCaller(artifact, device, types),
          scratch: this.core.scratch.contains(artifact.project),
          projectFile: synced.get(artifact.id) ?? null,
          officeFile: office.get(artifact.id) ?? null,
        }))
      },
      'artifacts.hidden': () => artifacts.hiddenIds(),
      'artifacts.read': async ({ id, version, types }, { device }) => {
        const [read, strict] = await Promise.all([
          this.artifacts.read(id, version === undefined ? {} : { version }),
          this.artifacts.isStrict(id),
        ])
        return {
          title: read.artifact.title,
          version: read.version.version,
          // A typed artifact's page is its type's viewer, which has no text of its own, and a
          // canvas document need not have an entry page.
          html:
            read.type || !read.files.some((f) => f.path === ARTIFACT_ENTRY)
              ? ''
              : await this.artifacts.entryText(read),
          type: forCaller(read, device, types).type,
          strict,
          seen: read.artifact.seen,
          files: read.files.map((file) => ({
            path: file.path,
            size: file.size,
            type: artifactFileType(file.path),
            hash: file.hash,
          })),
        }
      },
      'artifacts.file': async ({ id, version, path }) => {
        const found = await artifacts.read(id, { version })
        const file = found.files.find((f) => f.path === path)
        if (!file) throw new HostError('not_found', t('hostError.noArtifactFile', { path }))
        return {
          type: artifactFileType(path),
          bytes: toArrayBuffer(await artifacts.bytes(found, file)),
        }
      },
      'artifacts.content': async ({ id, version }, { device }) => {
        // A window has main's protocol; only a device's remote host serves the files from disk.
        if (!device) {
          throw new HostError('forbidden', 'Only a paired device may call "artifacts.content"')
        }
        return artifacts.content(id, version)
      },
      'artifacts.versions': async ({ id }) => (await artifacts.versions(id)).map(versionSummary),
      'artifacts.changes': async ({ id, from, to, types }, { device }) => ({
        changes: changesFor(await this.artifacts.changes(id, from, to), device, types),
      }),
      'artifacts.rename': ({ id, title }) => artifacts.rename(id, title),
      'artifacts.saveToProject': async ({ id, version, path: file, sync, replace }) => ({
        path: await this._artifactProjectFiles.save({ id, version, file, sync, replace }),
      }),
      'artifacts.stopSync': async ({ id }) => {
        await artifacts.reaches(id)
        await this._artifactProjectFiles.stop(id)
      },
      'artifacts.openOfficeFile': ({ projectPath, path: file, sync }) =>
        this.openOfficeFile(projectPath, file, sync),
      'artifacts.officeSummary': ({ projectPath, path: file }) =>
        this.officeFileSummary(projectPath, file),
      'artifacts.saveBack': async ({ id, version, sync, ask, replace }) => {
        await artifacts.reaches(id)
        return {
          path: await this._artifactProjectFiles.saveBack({
            id,
            version,
            ...(sync !== undefined && { sync }),
            ...(ask !== undefined && { ask }),
            ...(replace !== undefined && { replace }),
          }),
        }
      },
      'artifacts.delete': async ({ id, permanently }) => {
        if (permanently) await artifacts.erase(id)
        else await artifacts.delete(id)
      },
      'artifacts.undelete': ({ id }) => artifacts.undelete(id),
      'artifacts.restoreVersion': ({ id, version, baseVersion }) =>
        artifacts.restore({ id, version, baseVersion, author: null }),
      'artifacts.watch': async ({ id }, { portId }) => {
        await artifacts.watch(id, portId)
        // Opening a typed artifact moves its content to a newer format, as a new version.
        void upgradeContent(artifacts, this._artifactTypes, id, (level, message) =>
          this.core.diagnostics.log(level, message),
        ).catch(() => {})
      },
      'artifacts.export': async ({ id, version, format, sheet, results }) => {
        const found = await artifacts.read(id, { version })
        try {
          const files = await exportVersion(artifacts, found, format, sheet, results)
          return {
            title: found.artifact.title,
            files: files.map((file) => ({ path: file.path, bytes: toArrayBuffer(file.bytes) })),
          }
        } catch (error) {
          if (error instanceof ExportError) throw invalidParams(error.message)
          throw error
        }
      },
      'artifacts.unwatch': ({ id }, { portId }) => artifacts.unwatch(id, portId),
      'artifacts.comments': ({ id }) => artifacts.threads(id),
      'artifacts.comment': ({ id, anchor, body }) =>
        artifacts.addThread(id, { anchor, body, author: { person: OWNER, session: null } }),
      'artifacts.reply': ({ id, threadId, body }) =>
        artifacts.reply(id, threadId, { body, author: { person: OWNER, session: null } }),
      'artifacts.resolve': ({ id, threadId, resolved }) =>
        artifacts.resolve(id, threadId, resolved),
      'artifacts.deleteComment': ({ id, threadId }) => artifacts.deleteThread(id, threadId),
      'artifacts.deleteCommentMessage': ({ id, threadId, commentN }) =>
        artifacts.deleteComment(id, threadId, commentN),
      'artifacts.repin': ({ id, threadId, anchor }) => artifacts.repin(id, threadId, anchor),
      'artifacts.markSent': ({ id, threadIds, sessionId, sentComments }) =>
        this.artifacts.markSent(id, threadIds, sessionId, sentComments),
      'artifacts.editElement': ({ style, text, ...edit }) =>
        this.artifacts.editElement({ ...edit, change: { style, text } }),
      'artifacts.view': ({ id, page }, { portId }) => artifacts.view(id, portId, page),
      'artifacts.seen': async ({ id, version }) => ({ seen: await artifacts.see(id, version) }),
      'artifacts.position': async ({ id }, { portId }) => {
        await artifacts.reaches(id)
        return this.parts.stores.artifactPositions.get(
          this.core.hub.deviceOf(portId)?.id ?? LOCAL_DEVICE,
          id,
        )
      },
      'artifacts.keepPosition': async ({ id, position }, { portId }) => {
        await artifacts.reaches(id)
        await this.parts.stores.artifactPositions.keep(
          this.core.hub.deviceOf(portId)?.id ?? LOCAL_DEVICE,
          id,
          position,
        )
      },
      'artifacts.setParams': (params) => this.artifacts.setParams(params),
      'artifacts.runtime': ({ artifactId, message, stream }, { portId, device }) => {
        // A window's frames reach the runtime through main; only a device's remote host relays.
        if (!device) {
          throw new HostError('forbidden', 'Only a paired device may call "artifacts.runtime"')
        }
        return this._runtimeRequests.fromPort(portId, artifactId, message, stream, (answer) => {
          if (stream !== undefined) {
            this.core.hub.send([portId], { type: 'artifacts.runtime', stream, answer })
          }
        })
      },
      'artifacts.consent': ({ requestId, allow }, { portId }) =>
        this._consents.answer(requestId, allow, portId),
      'artifacts.consents': () => this._consents.list(),
      'artifacts.revokeConsent': ({ id }) => this._consents.revoke(id),
      ...unsavedHandlers(this.artifacts),
    }
  }
}
