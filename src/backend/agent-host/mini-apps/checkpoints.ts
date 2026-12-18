// An app's source as it was: a copy kept before an agent changes it and when the user asks, and put
// back on request, after keeping what is there. After RetainNote's app checkpoints (MIT, Peng Yu Yan).

import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from 'node:fs/promises'
import path from 'node:path'
import type { AppCheckpoint } from '@shared/mini-apps'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import { writeFileAtomic } from '../storage'
import { sourceFiles, type SourceFile } from './source-files'

export const CHECKPOINTS_KEPT = 12
export const CHECKPOINT_BYTES = 100 * 1024 * 1024
const ID = /^[0-9]{13}-[0-9a-f]{8}$/
const RECORD = 'checkpoint.json'

interface Kept extends AppCheckpoint {
  files: SourceFile[]
  /** Of the files' paths and contents, so an unchanged app is not kept twice. */
  digest: string
}

export class AppCheckpoints {
  constructor(
    /** Where the checkpoints are kept, a folder for each app. */
    private readonly folder: string,
    private readonly now: () => number = Date.now,
  ) {}

  async list(id: string): Promise<AppCheckpoint[]> {
    return (await this.kept(id)).map(({ id: at, at: time, label }) => ({ id: at, at: time, label }))
  }

  /** Copies the source; `changed` answers the latest checkpoint instead when it holds the same. */
  async save(
    id: string,
    root: string,
    label: string,
    { changed = false, keep }: { changed?: boolean; keep?: string } = {},
  ): Promise<AppCheckpoint> {
    const source = await sourceFiles(root)
    const total = source.files.reduce((sum, file) => sum + file.size, 0)
    if (source.more || total > CHECKPOINT_BYTES) {
      throw new HostError('unavailable', t('miniApps.checkpointTooLarge'))
    }
    const earlier = await this.kept(id)
    const at = Math.max(this.now(), (earlier[0]?.at ?? 0) + 1)
    const name = `${at}-${randomBytes(4).toString('hex')}`
    const partial = path.join(this.folder, id, `.partial-${name}`)
    const digest = createHash('sha256')
    const files: SourceFile[] = []
    try {
      for (const file of source.files) {
        const copy = path.join(partial, 'files', file.path)
        await mkdir(path.dirname(copy), { recursive: true })
        const bytes = await plainBytes(path.join(root, file.path))
        // Gone since it was listed, or no longer a file.
        if (!bytes) continue
        const handle = await open(copy, 'wx', 0o600)
        try {
          await handle.writeFile(bytes)
        } finally {
          await handle.close()
        }
        digest.update(`${file.path}\0${bytes.length}\0`).update(bytes)
        files.push({ ...file, size: bytes.length })
      }
      const kept: Kept = { id: name, at, label, files, digest: digest.digest('hex') }
      if (changed && earlier[0]?.digest === kept.digest) {
        await rm(partial, { recursive: true, force: true })
        return { id: earlier[0].id, at: earlier[0].at, label: earlier[0].label }
      }
      await mkdir(partial, { recursive: true })
      await writeFileAtomic(path.join(partial, RECORD), `${JSON.stringify(kept)}\n`)
      await rename(partial, path.join(this.folder, id, name))
    } catch (error) {
      await rm(partial, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    const surplus = earlier
      .filter((one) => one.id !== keep)
      .slice(CHECKPOINTS_KEPT - (keep ? 2 : 1))
    for (const old of surplus) {
      await rm(path.join(this.folder, id, old.id), { recursive: true, force: true })
    }
    return { id: name, at, label }
  }

  /** Puts the source back as it was, what came since removed, after keeping how it is now. */
  async restore(id: string, root: string, checkpoint: string): Promise<void> {
    const kept = (await this.kept(id)).find((one) => one.id === checkpoint)
    if (!kept) throw notFound(t('miniApps.noCheckpoint'))
    await this.save(id, root, t('miniApps.beforeRestore'), { keep: kept.id })
    const wanted = new Set(kept.files.map((file) => file.path))
    for (const file of (await sourceFiles(root)).files) {
      if (!wanted.has(file.path)) await rm(path.join(root, file.path), { force: true })
    }
    const from = path.join(this.folder, id, kept.id, 'files')
    for (const file of kept.files) {
      await plainFolders(root, file.path.split('/').slice(0, -1))
      const target = path.join(root, file.path)
      const there = await lstat(target).catch(() => null)
      // A link is taken away rather than written through, which would reach outside the app.
      if (there) await rm(target, { recursive: true, force: true })
      await copyFile(path.join(from, file.path), target, constants.COPYFILE_EXCL)
      await chmod(target, file.mode | 0o600)
    }
  }

  private async kept(id: string): Promise<Kept[]> {
    const names = await readdir(path.join(this.folder, id)).catch(() => [] as string[])
    const all = await Promise.all(
      names
        .filter((name) => ID.test(name))
        .map((name) =>
          readFile(path.join(this.folder, id, name, RECORD), 'utf8').then(
            (json) => JSON.parse(json) as Kept,
            () => null,
          ),
        ),
    )
    return all.filter((one): one is Kept => one !== null).sort((a, b) => b.at - a.at)
  }
}

/** A file's bytes, without following a link put in its place. */
async function plainBytes(file: string): Promise<Buffer | null> {
  const before = await lstat(file).catch(() => null)
  if (!before?.isFile()) return null
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(
    () => null,
  )
  if (!handle) return null
  try {
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

/** Makes the folders below `root`, each a real one: a link or a file in the way is taken away. */
async function plainFolders(root: string, segments: string[]): Promise<void> {
  let at = root
  for (const segment of segments) {
    at = path.join(at, segment)
    const info = await lstat(at).catch(() => null)
    if (info?.isDirectory()) continue
    if (info) await rm(at, { force: true })
    await mkdir(at)
  }
}
