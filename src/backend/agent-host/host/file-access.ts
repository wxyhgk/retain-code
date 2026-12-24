// macOS file access: the `request_file_access` tools and the calls through main that probe, pick
// and copy protected files.

import type { FileAccessCopiedFile, FileAccessMode, FileAccessStatus } from '@shared/file-access'
import { PRODUCT_NAME } from '@shared/product'
import os from 'node:os'
import { HostError } from '../errors'
import { probeFullDiskAccess } from '../file-access/probe'
import { FileAccessTools } from '../file-access/service'
import { t } from '../i18n'
import { fromDevice } from './common'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

export class HostFileAccess {
  /** Pending main-process macOS file access helper calls. */
  private readonly fileAccessProbeCalls = new Map<number, (status: FileAccessStatus) => void>()
  private readonly fileAccessPickCalls = new Map<
    number,
    (res: { copied?: FileAccessCopiedFile; cancelled?: boolean; error?: string }) => void
  >()
  private readonly fileAccessCopyProtectedCalls = new Map<
    number,
    (res: { copiedPath: string | null; error?: string }) => void
  >()
  private readonly fileAccessReopenCalls = new Map<
    number,
    (res: { ok: boolean; error?: string }) => void
  >()
  private nextFileAccessCall = 1
  /** macOS file access (`request_file_access`) tool service. */
  private _fileAccessTools!: FileAccessTools

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'files'>,
  ) {}

  get fileAccessTools(): FileAccessTools {
    return this._fileAccessTools
  }

  /** Builds `fileAccessTools`. */
  build(): void {
    const { options } = this
    this._fileAccessTools = new FileAccessTools({
      platform: options.platform,
      isDesktopApp: options.isDesktopApp === true || options.hasMainBrowser === true,
      homeDir: options.homeDir ?? os.homedir(),
      probeFullDiskAccess: () => this.probeFileAccess(),
      asked: (sessionId, requestId, info) =>
        this.core.sessions.fileAccessAsked(sessionId, requestId, info),
      settled: (requestId, info) => this.core.sessions.fileAccessSettled(requestId, info),
      ownerSession: (sessionId) => this.core.sessions.browserSession(sessionId),
    })
  }

  /** Probes macOS Full Disk Access via main (desktop app) or directly from a fresh child process. */
  probeFileAccess(): Promise<FileAccessStatus> {
    if (this.options.platform !== 'darwin') return Promise.resolve('unknown')
    const isDesktop = this.options.isDesktopApp === true || this.options.hasMainBrowser === true
    if (!isDesktop) return probeFullDiskAccess({ platform: this.options.platform })
    const callId = this.nextFileAccessCall++
    return new Promise<FileAccessStatus>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.fileAccessProbeCalls.delete(callId)) return
        resolve('unknown')
      }, 4_000)
      timer.unref?.()
      this.fileAccessProbeCalls.set(callId, (status) => {
        clearTimeout(timer)
        resolve(status)
      })
      this.options.send({ type: 'host:file-access-probe', callId })
    })
  }

  fileAccessProbeResult(callId: number, status: FileAccessStatus): void {
    const resolve = this.fileAccessProbeCalls.get(callId)
    if (!resolve) return
    this.fileAccessProbeCalls.delete(callId)
    resolve(status)
  }

  private pickAndCopyFileViaMain(
    sessionId: string,
    defaultPath: string,
  ): Promise<{ copied?: FileAccessCopiedFile; cancelled?: boolean; error?: string }> {
    const callId = this.nextFileAccessCall++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.fileAccessPickCalls.delete(callId)) return
        resolve({ cancelled: true })
      }, 10 * 60_000)
      timer.unref?.()
      this.fileAccessPickCalls.set(callId, (res) => {
        clearTimeout(timer)
        resolve(res)
      })
      this.options.send({
        type: 'host:file-access-pick-copy',
        callId,
        sessionId,
        defaultPath,
        destDir: this.parts.files.attachments.sentFolder,
      })
    })
  }

  fileAccessPickCopyResult(
    callId: number,
    res: { copied?: FileAccessCopiedFile; cancelled?: boolean; error?: string },
  ): void {
    const resolve = this.fileAccessPickCalls.get(callId)
    if (!resolve) return
    this.fileAccessPickCalls.delete(callId)
    resolve(res)
  }

  copyProtectedAttachmentViaMain(sourcePath: string, destDir: string): Promise<string | null> {
    const callId = this.nextFileAccessCall++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.fileAccessCopyProtectedCalls.delete(callId)) return
        resolve(null)
      }, 10_000)
      timer.unref?.()
      this.fileAccessCopyProtectedCalls.set(callId, (res) => {
        clearTimeout(timer)
        resolve(res.copiedPath)
      })
      this.options.send({
        type: 'host:file-access-copy-protected',
        callId,
        sourcePath,
        destDir,
      })
    })
  }

  fileAccessCopyProtectedResult(callId: number, copiedPath: string | null, error?: string): void {
    const resolve = this.fileAccessCopyProtectedCalls.get(callId)
    if (!resolve) return
    this.fileAccessCopyProtectedCalls.delete(callId)
    resolve({ copiedPath, ...(error ? { error } : {}) })
  }

  private requestFileAccessReopenViaMain(params: {
    sessionId: string
    entryId: string
    paths: string[]
    access: FileAccessMode
    source: 'tool' | 'fallback'
  }): Promise<{ ok: boolean; error?: string }> {
    const callId = this.nextFileAccessCall++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.fileAccessReopenCalls.delete(callId)) return
        resolve({ ok: false, error: `Timed out waiting to reopen ${PRODUCT_NAME}` })
      }, 10_000)
      timer.unref?.()
      this.fileAccessReopenCalls.set(callId, (res) => {
        clearTimeout(timer)
        resolve(res)
      })
      this.options.send({ type: 'host:file-access-reopen', callId, ...params })
    })
  }

  fileAccessReopenResult(callId: number, ok: boolean, error?: string): void {
    const resolve = this.fileAccessReopenCalls.get(callId)
    if (!resolve) return
    this.fileAccessReopenCalls.delete(callId)
    resolve({ ok, ...(error ? { error } : {}) })
  }

  handlers(): HandlersOf<`fileAccess.${string}`> {
    const { sessions } = this.core
    return {
      'fileAccess.decline': ({ sessionId, entryId }, { device }) => {
        const requestId = sessions.declineFileAccess(sessionId, entryId, fromDevice(device))
        if (!this._fileAccessTools.decline(requestId)) {
          throw new HostError('not_found', t('session.waiting.fileAccess.gone'))
        }
      },
      'fileAccess.pickFile': async (
        { sessionId, entryId, path: pickedDefault, runningSend },
        { device, portId },
      ) => {
        if (device) throw new HostError('forbidden', t('hostError.fileAccessHere'))
        const found = sessions.findFileAccessEntry(sessionId, entryId)
        if (!found) throw new HostError('not_found', t('session.waiting.fileAccess.gone'))
        const targetPath = pickedDefault ?? found.entry.paths[0] ?? ''
        const res = await this.pickAndCopyFileViaMain(sessionId, targetPath)
        if (res.error) throw new HostError('unavailable', res.error)
        if (res.cancelled || !res.copied) return { cancelled: true }
        if (found.entry.source === 'tool') {
          if (
            found.requestId === null ||
            !this._fileAccessTools.completeCopied(found.requestId, [res.copied])
          ) {
            throw new HostError('not_found', t('session.waiting.fileAccess.gone'))
          }
          return { cancelled: false, copiedPath: res.copied.copiedPath }
        }
        await sessions.completeFileAccessFallback(sessionId, entryId, {
          mode: 'copied',
          copied: [res.copied],
          runningSend,
          portId,
        })
        return { cancelled: false, copiedPath: res.copied.copiedPath }
      },
      'fileAccess.probe': async () => {
        const granted = await this._fileAccessTools.probeNow()
        return { granted }
      },
      'fileAccess.reopen': async ({ sessionId, entryId }, { device }) => {
        if (device) throw new HostError('forbidden', t('hostError.fileAccessHere'))
        const found = sessions.findFileAccessEntry(sessionId, entryId)
        if (!found) throw new HostError('not_found', t('session.waiting.fileAccess.gone'))
        const res = await this.requestFileAccessReopenViaMain({
          sessionId,
          entryId,
          paths: found.entry.paths,
          access: found.entry.access,
          source: found.entry.source,
        })
        if (!res.ok && res.error) throw new HostError('unavailable', res.error)
        return { ok: res.ok }
      },
      'fileAccess.dismissFallback': ({ sessionId, entryId }) => {
        sessions.dismissFileAccessFallback(sessionId, entryId)
      },
      'fileAccess.completeFallback': async ({ sessionId, entryId, runningSend }, { portId }) => {
        const sent = await sessions.completeFileAccessFallback(sessionId, entryId, {
          mode: 'fda',
          runningSend,
          portId,
        })
        return { sent }
      },
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.fileAccessProbeCalls.values()) resolve('unknown')
    this.fileAccessProbeCalls.clear()
    for (const resolve of this.fileAccessPickCalls.values()) resolve({ cancelled: true })
    this.fileAccessPickCalls.clear()
    for (const resolve of this.fileAccessCopyProtectedCalls.values()) resolve({ copiedPath: null })
    this.fileAccessCopyProtectedCalls.clear()
    for (const resolve of this.fileAccessReopenCalls.values()) resolve({ ok: false })
    this.fileAccessReopenCalls.clear()
  }
}
