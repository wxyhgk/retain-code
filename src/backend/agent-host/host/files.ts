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
import { FilesService, answerFileList } from '../files/files'
import { FilesWatches } from '../files/files-watch'
import { HostFsService } from '../files/host-fs'
import { HtmlPreviews } from '../browser/html-preview'
import { MediaService } from '../files/media'
import { completePath, createDirectory, listDrives } from '../files/path-completion'
import { SessionFiles } from '../files/session-files'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { IdleArchiver } from '../sessions/idle-archive'
import { effectiveIdleArchiveDays } from '@shared/idle-archive'
import { pathKey, samePath } from '../../../common/node/paths'
import { type EncodingChoice, NO_CHOICE } from '../text-encoding/decode'
import type { HostParams } from '@shared/agent-host'
import { t } from '../i18n'
import { isInsisted, readRemembered } from '../text-encoding/remembered'
import type { ProjectLinkTarget, ProjectFolderLink } from '@shared/files'
import { checkBotExtraFolderSafety } from '@shared/bots'
import { listPlaces } from '../host-places'
import { statOutsidePath } from '../../../common/node/outside-path'

export class HostFiles {
  /** The attachments of drafts and queued prompts, until sent or removed. */
  private _attachments!: Attachments
  private _files!: FilesService
  hostFs!: HostFsService

  /** Archives the sessions left without activity for as long as the user chose. */
  readonly idleArchiver = new IdleArchiver({
    now: () => Date.now(),
    days: () =>
      effectiveIdleArchiveDays(
        this.core.settings.archiveInactiveDays,
        this.core.settings.archiveInactiveConfirmedDays,
      ),
    connected: () => this.core.hub.interactivePorts().length > 0,
    candidates: (idleMs) => this.core.sessions.inactiveSessions(idleMs),
    archive: (sessionId, idleMs, wanted) =>
      this.core.sessions.archiveInactive(sessionId, idleMs, wanted),
    log: (level, message) => this.core.diagnostics.log(level, message),
  })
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
    private readonly parts: Pick<HostParts, 'bots' | 'git' | 'stores'>,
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
  async trash(paths: string[]): Promise<void> {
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
      this.core.projects.find(canonical) !== undefined ||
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
   * Allows read-only access inside any open folder, or inside a directory explicitly granted on
   * this host to the Bot owning `sessionId`. Write/mutation and Git endpoints continue to enforce
   * `assertOpenFolder` strictly.
   */
  async assertReadableFolder(canonical: string, sessionId?: string): Promise<void> {
    try {
      await this.assertOpenFolder(canonical)
      return
    } catch (error) {
      if (
        sessionId &&
        (await this.parts.bots.bots.isGrantedReadRootForSession(sessionId, canonical))
      ) {
        return
      }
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

  /**
   * Runs a read-only file request for an open folder or a directory explicitly granted on this host
   * to the Bot owning `sessionId`.
   */
  async filesReadCall<T>(
    projectPath: string,
    sessionId: string | undefined,
    run: (root: string) => Promise<T>,
  ): Promise<T> {
    const canonical = await this.core.projects.resolveDirectory(projectPath)
    await this.assertReadableFolder(canonical, sessionId)
    await this.core.env.ready()
    return run(canonical)
  }

  /**
   * Where the encoding chosen for `file` is kept: its project, and its path from there. A session's
   * worktree counts as its project, so a choice holds in both.
   */
  async encodingPlace(root: string, file: string): Promise<[string, string]> {
    const { platform } = this.options
    const paths = platform === 'win32' ? path.win32 : path.posix
    const source = this.core.sessions.worktreeProject(root)
    const project =
      source ??
      (await this.core.projects.matchOpen(root).then(
        (record) => record.path,
        () => root,
      ))
    const relative = paths.relative(source === null ? project : root, file)
    const name = relative.split(paths.sep).join('/')
    return [pathKey(project, platform), platform === 'win32' ? name.toLowerCase() : name]
  }

  async encodingChoice(root: string, file: string): Promise<EncodingChoice> {
    if (await this.parts.stores.fileEncodings.isEmpty()) return NO_CHOICE
    return this.parts.stores.fileEncodings.get(...(await this.encodingPlace(root, file)))
  }

  async setFileEncoding({
    projectPath,
    path: named,
    encoding,
    repository,
    sessionId,
  }: HostParams<'files.setEncoding'>): Promise<void> {
    await this.filesReadCall(projectPath, sessionId, async (root) => {
      const top = repository
        ? await this.parts.git.gitProjectCall(projectPath, (g, p) => g.repositoryRoot(p))
        : root
      if (top === null) throw new HostError('git_error', t('git.notRepository'))
      const place = await this.encodingPlace(root, path.join(top, named))
      const insisted = await isInsisted(encoding, (choiceOf) =>
        this.files.read(top, named, true, false, choiceOf),
      )
      await this.parts.stores.fileEncodings.set(...place, encoding, insisted)
      // Nothing changed on disk, but every window that shows the folder reads its files again.
      this.fileWatches.notify(root)
    })
  }

  /** Where a link in an open folder leads, and whether that folder can join the link's project. */
  linkTarget(projectPath: string, relativePath: string): Promise<ProjectLinkTarget> {
    return this.filesCall(projectPath, async (root) => {
      const link = await this.files.linkTarget(root, relativePath)
      if (link.kind !== 'outside') return link
      const add = this.core.projects.linkFolderAdd(root, link.target)
      // Whoever made the link chose the folder, not the user, so the wider or secret ones stay out.
      const safe = checkBotExtraFolderSafety(link.target, this.options.platform, {
        homeDir: os.homedir(),
        userDataPath: this.options.userDataPath,
      }).ok
      return { ...link, add: add.state === 'ok' && !safe ? { state: 'restricted' } : add }
    })
  }

  /** Refuses a new project folder unless its link still leads there and it is the one shown. */
  async checkLinkedFolder(link: ProjectFolderLink, canonical: string): Promise<void> {
    const { platform } = this.options
    const now = await this.linkTarget(link.projectPath, link.path)
    if (
      now.kind !== 'outside' ||
      !samePath(now.target, link.target, platform) ||
      !samePath(canonical, link.target, platform)
    ) {
      throw new HostError('conflict', t('files.linkChanged', { path: link.path }), {
        reason: 'link_changed',
      })
    }
    if (now.add.state !== 'ok') {
      throw new HostError('forbidden', t('files.linkRestricted', { path: link.target }))
    }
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
      'files.list': ({ projectPath, known }) =>
        this.filesCall(projectPath, async (root) => {
          const list = await this.files.list(root)
          this.fileWatches.listed(root, list)
          return answerFileList(list, known)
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
      'files.listFolder': ({ projectPath, path, sessionId }) =>
        this.filesReadCall(projectPath, sessionId, async (root) => {
          const list = await this.files.listFolder(root, path)
          this.fileWatches.read(root, path)
          return list
        }),
      'files.stat': ({ projectPath, path, sessionId }) =>
        this.filesReadCall(projectPath, sessionId, (root) => this.files.stat(root, path)),
      'files.read': ({ projectPath, path, asText, sessionId }, { device }) =>
        this.filesReadCall(projectPath, sessionId, async (root) => {
          // A device's media is read through its remote host, never main's media scheme.
          const content = await readRemembered(
            this.parts.stores.fileEncodings,
            (file) => this.encodingPlace(root, file),
            (choiceOf) => this.files.read(root, path, asText, device !== null, choiceOf),
          )
          this.fileWatches.opened(root, path)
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
        const root = await this.core.projects.resolveDirectory(projectPath)
        await this.assertReadableFolder(root, sessionId)
        return this.media.open(root, path, sessionId)
      },
      'media.authorize': async ({ projectPath, path, sessionId, grantSessionId }, { device }) => {
        // A window has the media scheme; only a device's remote host streams from the path.
        if (!device) {
          throw new HostError('forbidden', 'Only a paired device may call "media.authorize"')
        }
        const root = await this.core.projects.resolveDirectory(projectPath)
        await this.assertReadableFolder(root, grantSessionId ?? sessionId)
        return this.media.authorize(root, path, sessionId ?? null)
      },
      'paths.places': () => listPlaces(this.options.platform, this.options.homeDir ?? os.homedir()),
      'files.statOutside': ({ projectPath, path }) =>
        this.filesCall(projectPath, () => statOutsidePath(path, this.options.platform)),
      'files.linkTarget': ({ projectPath, path }) => this.linkTarget(projectPath, path),
      'files.setEncoding': (params) => this.setFileEncoding(params),
      'files.move': ({ projectPath, paths, folder }) =>
        this.filesCall(projectPath, (root) => this.files.move(root, paths, folder)),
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
