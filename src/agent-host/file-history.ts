// What project files said before Kettu saved over them, kept in Kettu's data folder and never in
// the project: by file, newest last, with the oldest dropped. After RetainNote's file history.

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { FileVersion } from '@shared/files'

const MAX_VERSIONS = 20
const MAX_AGE_MS = 30 * 24 * 60 * 60_000
/** Saves this close together are one piece of work, of which only its start is kept. */
const BURST_MS = 5 * 60_000
const VERSION = /^(\d{13})\.txt$/

// Copies of these would outlive the file they are rotated out of.
const SECRET =
  /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pgpass|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\..*)?|secrets?\..*|.*\.(?:pem|key|p12|pfx|keystore))$/i

export class FileHistory {
  /** By file, the hash of what Kettu last wrote there. */
  private readonly written = new Map<string, string>()
  private swept = false

  constructor(
    private readonly folder: string,
    private readonly now: () => number = Date.now,
  ) {}

  private of(file: string): string {
    return path.join(this.folder, createHash('sha256').update(file).digest('hex').slice(0, 32))
  }

  private async times(file: string): Promise<number[]> {
    const names = await readdir(this.of(file)).catch(() => [])
    return names
      .flatMap((name) => {
        const at = Number(VERSION.exec(name)?.[1])
        return at && this.now() - at < MAX_AGE_MS ? [at] : []
      })
      .sort((a, b) => a - b)
  }

  /**
   * Keeps `before`, what `file` holds, as `after` is about to replace it. The middle of a burst of
   * Kettu's own saves is not kept unless `always`, but text another program wrote always is.
   */
  async keep(file: string, before: Buffer, after: Buffer, always = false): Promise<void> {
    const hash = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
    const own = this.written.get(file) === hash(before)
    this.written.set(file, hash(after))
    if (before.length === 0 || before.equals(after) || SECRET.test(path.basename(file))) return
    const times = await this.times(file)
    const newest = times.at(-1)
    if (own && !always && newest !== undefined && this.now() - newest < BURST_MS) return
    if (newest !== undefined && before.equals(await this.read(file, newest))) return
    const folder = this.of(file)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const at = Math.max(this.now(), (newest ?? 0) + 1)
    const temp = path.join(folder, `${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(temp, before, { mode: 0o600, flag: 'wx' })
    await rename(temp, path.join(folder, `${at}.txt`))
    const dropped = times.slice(0, Math.max(0, times.length + 1 - MAX_VERSIONS))
    await Promise.all(dropped.map((old) => rm(path.join(folder, `${old}.txt`), { force: true })))
    if (!this.swept) await this.sweep()
  }

  /** The versions kept of `file`, newest first. */
  async list(file: string): Promise<FileVersion[]> {
    return (await this.times(file)).reverse().map((at) => ({ at }))
  }

  /** A version's bytes; empty when it is no longer kept. */
  async read(file: string, at: number): Promise<Buffer> {
    return readFile(path.join(this.of(file), `${Math.trunc(at)}.txt`)).catch(() => Buffer.alloc(0))
  }

  /** Once a run, drops what is past its age, of files no longer saved too. */
  private async sweep(): Promise<void> {
    this.swept = true
    for (const name of await readdir(this.folder).catch(() => [])) {
      const folder = path.join(this.folder, name)
      const entries = await readdir(folder).catch(() => [])
      let left = entries.length
      for (const entry of entries) {
        const at = Number(VERSION.exec(entry)?.[1])
        if (at && this.now() - at < MAX_AGE_MS) continue
        await rm(path.join(folder, entry), { force: true })
        left--
      }
      if (left === 0) await rm(folder, { recursive: true, force: true })
    }
  }
}
