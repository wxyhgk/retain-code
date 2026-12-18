// The apps' folders, `apps/<id>` in the host's data folder: which there are, what their manifests
// say, making one and taking one away. Data and checkpoints lie beside `apps`, out of reach of the
// apps' pages; a removed app goes to `apps-trash` with both.

import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { APP_ID, APP_MANIFEST, type AppManifest } from '@shared/mini-apps'
import { HostError } from '../errors'
import { t } from '../i18n'
import { renameWithRetry, writeFileAtomic } from '../storage'
import { MANIFEST_BYTES, parseManifest, unusable, type ReadManifest } from './manifest'
import { sourceFiles } from './source-files'
import { templateFiles, type AppTemplate } from './templates'

const PAGE = 'index.html'

export interface StoredApp extends ReadManifest {
  id: string
  folder: string
}

export interface ListedApp extends StoredApp {
  updatedAt: number
  /** The folders its source lies in, for the watch. */
  folders: string[]
}

export class AppStore {
  readonly apps: string
  readonly data: string
  readonly checkpoints: string
  readonly trash: string

  constructor(
    root: string,
    private readonly now: () => number = Date.now,
  ) {
    this.apps = path.join(root, 'apps')
    this.data = path.join(root, 'app-data')
    this.checkpoints = path.join(root, 'app-checkpoints')
    this.trash = path.join(root, 'apps-trash')
  }

  folderOf(id: string): string {
    return path.join(this.apps, id)
  }

  /** The app and its manifest as they are on disk now, or null when there is none. */
  async read(id: string): Promise<StoredApp | null> {
    if (!APP_ID.test(id)) return null
    const folder = this.folderOf(id)
    // A link would show a folder that is not the app's own.
    if (!(await lstat(folder).catch(() => null))?.isDirectory()) return null
    const read = await this.manifest(id, folder)
    if (!read.problem && !read.manifest.dev) {
      const page = await lstat(path.join(folder, read.manifest.entry ?? PAGE)).catch(() => null)
      if (!page?.isFile()) {
        return {
          id,
          folder,
          ...read,
          problem: `The app has no page ${read.manifest.entry ?? PAGE}.`,
        }
      }
    }
    return { id, folder, ...read }
  }

  /** Every app; null when the folder cannot be read, which is not the same as none. */
  async list(): Promise<ListedApp[] | null> {
    let names: string[]
    try {
      names = await readdir(this.apps)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null
    }
    const found = await Promise.all(
      names
        .filter((name) => APP_ID.test(name))
        .map(async (id): Promise<ListedApp | null> => {
          const app = await this.read(id)
          if (!app) return null
          const { updatedAt, folders } = await sourceFiles(app.folder)
          return { ...app, updatedAt, folders }
        }),
    )
    return found.filter((app) => app !== null).sort((a, b) => a.id.localeCompare(b.id))
  }

  async create(
    template: AppTemplate,
    { name, id: wanted, description }: { name: string; id?: string; description?: string },
  ): Promise<StoredApp> {
    await mkdir(this.apps, { recursive: true })
    const id = await this.claim(wanted, name)
    const folder = this.folderOf(id)
    try {
      // What an app of this id removed by hand left must not become the new one's.
      await this.discard(id, [this.data, this.checkpoints])
      const files = templateFiles(template, {
        id,
        name,
        ...(description === undefined ? {} : { description }),
      })
      for (const [file, text] of Object.entries(files)) {
        const target = path.join(folder, file)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFileAtomic(target, text)
      }
    } catch (error) {
      await rm(folder, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    return (await this.read(id))!
  }

  /** Moves the app with its data and checkpoints to the trash, from where it can be put back. */
  remove(id: string): Promise<void> {
    return this.discard(id, [this.apps, this.data, this.checkpoints])
  }

  private async discard(id: string, from: string[]): Promise<void> {
    const present: string[] = []
    for (const parent of from) {
      if (await lstat(path.join(parent, id)).catch(() => null)) present.push(parent)
    }
    if (present.length === 0) return
    let into: string
    for (let at = this.now(); ; at++) {
      into = path.join(this.trash, `${id}-${at}`)
      await mkdir(this.trash, { recursive: true })
      try {
        await mkdir(into)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    for (const parent of present) {
      await renameWithRetry(path.join(parent, id), path.join(into, path.basename(parent)))
    }
  }

  /** Makes the folder of a free id: the one asked for, or one after the name. */
  private async claim(wanted: string | undefined, name: string): Promise<string> {
    const base = wanted ?? idFrom(name)
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : `-${n}`
      const id = `${base.slice(0, 48 - suffix.length).replace(/-+$/, '')}${suffix}`
      try {
        await mkdir(this.folderOf(id))
        return id
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (wanted !== undefined) throw new HostError('conflict', t('miniApps.idTaken', { id }))
      }
    }
  }

  private async manifest(id: string, folder: string): Promise<ReadManifest> {
    const file = path.join(folder, APP_MANIFEST)
    const info = await lstat(file).catch(() => null)
    if (!info) return unusable(id, `The app has no ${APP_MANIFEST}.`)
    if (!info.isFile()) return unusable(id, `${APP_MANIFEST} is not a file.`)
    if (info.size > MANIFEST_BYTES) return unusable(id, `${APP_MANIFEST} is larger than 256 KiB.`)
    try {
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        return parseManifest(id, await handle.readFile('utf8'))
      } finally {
        await handle.close()
      }
    } catch (error) {
      return unusable(id, `${APP_MANIFEST} cannot be read: ${(error as Error).message}`)
    }
  }
}

/** An id after the name: its Latin letters and digits, or `app` for a name without any. */
export function idFrom(name: string): string {
  const id = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '')
  return APP_ID.test(id) ? id : 'app'
}

/** Whether the app's packages are there; an app without a package.json is told by `installed`. */
export async function hasPackages(
  folder: string,
  manifest: AppManifest,
  installed: boolean,
): Promise<boolean> {
  if (!manifest.dev?.install) return true
  const there = async (name: string): Promise<boolean> =>
    (await lstat(path.join(folder, name)).catch(() => null)) !== null
  return (await there('package.json')) ? there('node_modules') : installed
}
