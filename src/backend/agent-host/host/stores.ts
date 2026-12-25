// The small stores of what the clients leave: the devices allowed, the drafts of new sessions, and
// where each device last left each artifact.

import { ArtifactPositionStore } from '../artifacts/positions'
import { DiscussionStore } from '../discussion/store'
import { DeviceAccessStore } from '../devices/access'
import { SessionDraftStore } from '../lifecycle/session-drafts'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import { FileEncodingStore } from '../text-encoding/store'

export class HostStores {
  private _deviceAccess!: DeviceAccessStore
  private _sessionDrafts!: SessionDraftStore
  /** Where each of the owner's devices last left each artifact. */
  private _artifactPositions!: ArtifactPositionStore

  /** What people say beside each session. */
  private _discussions!: DiscussionStore

  fileEncodings!: FileEncodingStore

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
  ) {}

  get deviceAccess(): DeviceAccessStore {
    return this._deviceAccess
  }

  get sessionDrafts(): SessionDraftStore {
    return this._sessionDrafts
  }

  get artifactPositions(): ArtifactPositionStore {
    return this._artifactPositions
  }

  get discussions(): DiscussionStore {
    return this._discussions
  }

  /** Builds `deviceAccess`, `sessionDrafts`, `discussions` and `artifactPositions`. */
  build(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._deviceAccess = new DeviceAccessStore(options.userDataPath, log)
    this._sessionDrafts = new SessionDraftStore(options.userDataPath, log)
    this._discussions = new DiscussionStore(options.userDataPath, log)
    this._artifactPositions = new ArtifactPositionStore(options.userDataPath, log)
    this.fileEncodings = new FileEncodingStore(options.userDataPath, log)
  }
}
