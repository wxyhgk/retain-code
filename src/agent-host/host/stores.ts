// The small stores of what the clients leave: the devices allowed, the drafts of new sessions, and
// where each device last left each artifact.

import { ArtifactPositionStore } from '../artifacts/positions'
import { DeviceAccessStore } from '../devices/access'
import { SessionDraftStore } from '../session-drafts'
import type { HostCore } from './core'
import type { HostOptions } from './options'

export class HostStores {
  deviceAccess!: DeviceAccessStore
  sessionDrafts!: SessionDraftStore
  /** Where each of the owner's devices last left each artifact. */
  artifactPositions!: ArtifactPositionStore

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
  ) {}

  /** Builds `deviceAccess`, `sessionDrafts` and `artifactPositions`. */
  build(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this.deviceAccess = new DeviceAccessStore(options.userDataPath, log)
    this.sessionDrafts = new SessionDraftStore(options.userDataPath, log)
    this.artifactPositions = new ArtifactPositionStore(options.userDataPath, log)
  }
}
