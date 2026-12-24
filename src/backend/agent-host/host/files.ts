// The files of projects and sessions: the Files pane, the host's file system, media grants, HTML
// previews, attachments, and the trash and reveal calls only main can make.

import type { AttachmentGrant } from '@shared/attachments'
import { writeLog } from '@shared/log/process-log'
import { PRODUCT_NAME } from '@shared/product'
import os from 'node:os'
import path from 'node:path'
import { AgentFiles } from '../files/agent-files'
import { Attachments } from '../files/attachments'
import { HostError } from '../errors'
import { FileHistory } from '../files/file-history'
import { FilesService } from '../files/files'
import { FilesWatches } from '../files/files-watch'
import { HostFsService } from '../files/host-fs'
import { HtmlPreviews } from '../browser/html-preview'
import { MediaService } from '../files/media'
import { completePath, createDirectory, listDrives } from '../files/path-completion'
import { SessionFiles } from '../files/session-files'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

export class HostFiles {
  /** The attachments of drafts and queued prompts, until sent or removed. */
  private _attachments!: Attachments
  private _files!: FilesService
  private hostFs!: HostFsService
  /** The projects whose folders ports watch for the Files pane. */
  private _fileWatches!: FilesWatches
  private _agentFiles!: AgentFiles
  private _sessionFiles!: SessionFiles
  /** Grants for the media a thread names and the Files pane opens, which main serves. */
  private _media!: MediaService
  private _htmlPreviews!: HtmlPreviews
  /** Trash calls awaiting main's answer: null once done, else why not. */
  private readonly trashCalls = new Map<number, (error: string | null) => void>()
  private nextTrashCall = 1
  /** Pending reveal-path requests awaiting main's answer. */
  private readonly revealCalls = new Map<number, (ok: boolean) => void>()
  private nextRevealCall = 1

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'bots'>,
  ) {}

  get attachments(): Attachments {
    return this._attachments
  }

  get files(): FilesService {
    return this._files
  }

  get fileWatches(): FilesWatches {
    return this._fileWatches
  }

  get agentFiles(): AgentFiles {
    return this._agentFiles
  }

  get sessionFiles(): SessionFiles {
    return this._sessionFiles
  }

  get media(): MediaService {
    return this._media
  }

  get htmlPreviews(): HtmlPreviews {
    return this._htmlPreviews
  }

  /** Builds `media`, `htmlPreviews`, `files`, `hostFs`, `fileWatches`, `agentFiles`, `sessionFiles` and `attachments`. */
  build(): void {
    const { options } = this
    const { platform } = options
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._media = new MediaService({
      platform,
      homeDir: options.homeDir ?? os.homedir(),
      names: (sessionId, text) => this.core.sessions.names(sessionId, text),
      grant: (grant) => options.send({ type: 'host:media-grant', grant }),
    })
    this._htmlPreviews = new HtmlPreviews({
      platform,
      folderOf: (sessionId) => this.core.sessions.openWorkFolder(sessionId),
      log: (level, message) => writeLog(level, 'host', message),
    })
    this._files = new FilesService({
      exec: this.core.execRunner.exec,
      platform,
      media: (real, info) => this._media.grantFile(real, info, null, true),
      describeMedia: (real, info) => this._media.describe(real, info, true),
      trash: (paths) => this.trash(paths),
      history: new FileHistory(path.join(options.userDataPath, 'file-history')),
    })
    this.hostFs = new HostFsService({
      platform,
      homeDir: () => options.homeDir ?? os.homedir(),
      media: (real, info) => this._media.grantFile(real, info, null, true),
      describeMedia: (real, info) => this._media.describe(real, info, true),
      trash: (paths) => this.trash(paths),
    })
    this._fileWatches = new FilesWatches({
      platform,
      changed: (portId, projectPath) =>
        this.core.hub.send([portId], { type: 'files.changed', projectPath }),
      log: (level, message) => writeLog(level, 'host', message),
    })
    this._agentFiles = new AgentFiles({
      platform,
      homeDir: options.homeDir ?? os.homedir(),
      session: (sessionId) => this.core.sessions.agentSession(sessionId),
      read: (real, shown) => this._files.readAllowed(real, shown),
    })
    this._sessionFiles = new SessionFiles({
      platform,
      folder: (sessionId) => this.core.sessions.workFolder(sessionId),
      read: (folder, relative) =>
        this.filesCall(folder, (root) => this._files.read(root, relative, true)),
    })
    this._attachments = new Attachments({ userDataPath: options.userDataPath, log })
  }

  /** Moves the paths to the system's trash, which only main reaches; the daemon has none. */
  private async trash(paths: string[]): Promise<void> {
    const callId = this.nextTrashCall++
    const error = await new Promise<string | null>((resolve) => {
      this.trashCalls.set(callId, resolve)
      this.options.send({ type: 'host:trash-call', callId, paths })
    })
    if (error !== null) throw new HostError('unavailable', error)
  }

  /** `trash-result`: main's or the daemon's answer to a trash call. */
  trashResult(callId: number, error: string | null): void {
    const resolve = this.trashCalls.get(callId)
    if (!resolve) return
    this.trashCalls.delete(callId)
    resolve(error)
  }

  /** 请求主进程在本地文件管理器中打开目录或高亮文件；无主进程响应时安全超时返回 false。 */
  async revealPath(targetPath: string, isDirectory: boolean): Promise<boolean> {
    if (this.options.revealPath) {
      return this.options.revealPath(targetPath, isDirectory).catch(() => false)
    }
    const callId = this.nextRevealCall++
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.revealCalls.delete(callId)) return
        resolve(false)
      }, 5_000)
      timer.unref?.()
      this.revealCalls.set(callId, (ok) => {
        clearTimeout(timer)
        resolve(ok)
      })
      this.options.send({ type: 'host:reveal-path', callId, path: targetPath, isDirectory })
    })
  }

  /** `reveal-path-result`: main's answer to a local file-manager reveal request. */
  revealPathResult(callId: number, ok: boolean): void {
    const resolve = this.revealCalls.get(callId)
    if (!resolve) return
    this.revealCalls.delete(callId)
    resolve(ok)
  }

  /** Takes the paths main granted for attachments, then says so, before main answers the renderer. */
  grant(requestId: number, grants: AttachmentGrant[]): void {
    this._attachments.grant(grants)
    this.options.send({ type: 'host:granted', requestId })
  }

  /**
   * Refuses a canonical folder that is not a registered project folder, a repository found inside
   * one, a scratch folder or a worktree a session works in: files, git and media are read nowhere
   * else.
   */
  async assertOpenFolder(canonical: string): Promise<void> {
    if (
      this.core.scratch.contains(canonical) ||
      this.core.sessions.isSessionWorktree(canonical) ||
      this.core.sessions.isSessionProjectPath(canonical)
    ) {
      return
    }
    try {
      await this.core.projects.matchOpen(canonical)
    } catch (error) {
      if (await this.parts.bots.bots.isWorkspaceDir(canonical)) return
      throw error
    }
  }

  /**
   * Runs a file request for a registered project or a scratch folder, once the environment git
   * needs is resolved.
   */
  async filesCall<T>(projectPath: string, run: (root: string) => Promise<T>): Promise<T> {
    const canonical = await this.core.projects.resolveDirectory(projectPath)
    await this.assertOpenFolder(canonical)
    await this.core.env.ready()
    return run(canonical)
  }

  handlers(): HandlersOf<
    | `paths.${string}`
    | `attachments.${string}`
    | `files.${string}`
    | `fs.${string}`
    | `media.${string}`
  > {
    const { projects } = this.core
    return {
      'paths.complete': ({ path }) =>
        completePath(path, this.options.platform, this.options.homeDir ?? os.homedir()),
      'paths.drives': () => listDrives(this.options.platform),
      'paths.mkdir': ({ parent, name }) =>
        createDirectory(parent, name, this.options.platform, this.options.homeDir ?? os.homedir()),
      'attachments.add': ({ source, thumb }) =>
        'projectPath' in source
          ? this.filesCall(source.projectPath, async (root) => {
              const found = await this._files.locate(root, source.path)
              return this._attachments.addPath(found.path, found.kind, thumb)
            })
          : 'folderPath' in source
            ? this._attachments.addFolder(source.folderPath, this.options.platform)
            : 'filePath' in source
              ? this._attachments.addFile(source.filePath, this.options.platform, thumb)
              : this._attachments.add(source, thumb),
      'attachments.read': ({ id }) => this._attachments.read(id),
      'attachments.update': ({ id, thumb, scaled }) => this._attachments.update(id, thumb, scaled),
      'attachments.remove': ({ id }) => this._attachments.remove(id),
      'attachments.held': ({ ids }) => this._attachments.held(ids),
      'files.list': ({ projectPath }) =>
        this.filesCall(projectPath, async (root) => {
          const list = await this._files.list(root)
          this._fileWatches.listed(root, list)
          return list
        }),
      'files.watch': async ({ projectPath }, { portId }) => {
        const root = await projects.resolveDirectory(projectPath)
        await this.assertOpenFolder(root)
        if (this.core.hub.has(portId)) this._fileWatches.add(root, portId, projectPath)
      },
      'files.unwatch': async ({ projectPath }, { portId }) => {
        // The folder may be gone by now, and its watch with it.
        const root = await projects.resolveDirectory(projectPath).catch(() => projectPath)
        this._fileWatches.remove(root, portId)
      },
      'files.listFolder': ({ projectPath, path }) =>
        this.filesCall(projectPath, async (root) => {
          const list = await this._files.listFolder(root, path)
          this._fileWatches.read(root, path)
          return list
        }),
      'files.stat': ({ projectPath, path }) =>
        this.filesCall(projectPath, (root) => this.files.stat(root, path)),
      'files.read': ({ projectPath, path, asText }, { device }) =>
        this.filesCall(projectPath, async (root) => {
          // A device's media is read through its remote host, never main's media scheme.
          const content = await this._files.read(root, path, asText, device !== null)
          this._fileWatches.opened(root, path)
          return content
        }),
      'files.readBytes': ({ projectPath, path, offset, length }) =>
        this.filesCall(projectPath, async (root) => {
          const { bytes, size } = await this._files.readBytes(root, path, offset, length)
          this._fileWatches.opened(root, path)
          return { data: bytes.toString('base64'), size }
        }),
      'files.search': ({ projectPath, query, matchCase }) =>
        this.filesCall(projectPath, (root) => this._files.search(root, query, matchCase)),
      'files.replace': ({ projectPath, paths, query, replacement, matchCase }) =>
        this.filesCall(projectPath, (root) =>
          this._files.replaceText(root, paths, query, replacement, matchCase),
        ),
      'files.agentFolder': ({ sessionId }) => this._agentFiles.folder(sessionId),
      'files.readAgentFile': ({ sessionId, path }) => this._agentFiles.read(sessionId, path),
      'files.write': ({ projectPath, path, text, version }) =>
        this.filesCall(projectPath, (root) => this._files.write(root, path, text, version)),
      'files.versions': ({ projectPath, path }) =>
        this.filesCall(projectPath, (root) => this._files.versions(root, path)),
      'files.versionText': ({ projectPath, path, at }) =>
        this.filesCall(projectPath, (root) => this._files.versionText(root, path, at)),
      'files.create': ({ projectPath, path, kind }) =>
        this.filesCall(projectPath, (root) => this._files.create(root, path, kind)),
      'files.rename': ({ projectPath, from, to }) =>
        this.filesCall(projectPath, (root) => this._files.rename(root, from, to)),
      'files.copy': ({ projectPath, paths, folder }) =>
        this.filesCall(projectPath, (root) => this._files.copy(root, paths, folder)),
      'files.upload': ({ projectPath, path, source, replace }) =>
        this.filesCall(projectPath, (root) =>
          this._files.upload(
            root,
            path,
            'grantId' in source
              ? { path: this._attachments.takeGrant(source.grantId).path }
              : source,
            replace === true,
          ),
        ),
      'files.delete': ({ projectPath, paths, permanently }) =>
        this.filesCall(projectPath, (root) =>
          this._files.delete(root, paths, permanently === true),
        ),
      'files.preview': ({ sessionId, path }) => this._htmlPreviews.url(sessionId, path),
      'fs.roots': () => this.hostFs.roots(),
      'fs.listDir': ({ path, includeHidden, limit }) =>
        this.hostFs.listDir({
          path,
          ...(includeHidden === undefined ? {} : { includeHidden }),
          ...(limit === undefined ? {} : { limit }),
        }),
      'fs.stat': ({ path }) => this.hostFs.stat(path),
      'fs.read': ({ path, asText }, { device }) =>
        this.hostFs.read(path, asText === true, device !== null),
      'fs.write': ({ path, text, version }) => this.hostFs.write(path, text, version),
      'fs.mkdir': ({ path }) => this.hostFs.mkdir(path),
      'fs.rename': ({ from, to }) => this.hostFs.rename(from, to),
      'fs.delete': ({ paths, permanently }) => this.hostFs.delete(paths, permanently === true),
      'media.open': async ({ projectPath, path, sessionId }) => {
        const root = await projects.resolveDirectory(projectPath)
        await this.assertOpenFolder(root)
        return this._media.open(root, path, sessionId)
      },
      'media.authorize': async ({ projectPath, path, sessionId }, { device }) => {
        // A window has the media scheme; only a device's remote host streams from the path.
        if (!device) {
          throw new HostError('forbidden', 'Only a paired device may call "media.authorize"')
        }
        const root = await projects.resolveDirectory(projectPath)
        await this.assertOpenFolder(root)
        return this._media.authorize(root, path, sessionId ?? null)
      },
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.trashCalls.values())
      resolve(`${PRODUCT_NAME} stopped before it answered.`)
    this.trashCalls.clear()
    for (const resolve of this.revealCalls.values()) resolve(false)
    this.revealCalls.clear()
  }
}
