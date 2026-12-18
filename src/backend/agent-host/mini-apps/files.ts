// `files` and `files_write`: what an app's pages read and write in the app's own folder and the
// folders the user let it reach, after the user allowed each. Reading is the artifacts' `files`
// over another folder. A path never leaves its folder: no link out, nothing under `.git`.

import { randomBytes } from 'node:crypto'
import { lstat, mkdir, open, rm } from 'node:fs/promises'
import path from 'node:path'
import { APP_MANIFEST, type AppFolder } from '@shared/mini-apps'
import type { Platform } from '@shared/platform'
import { CapabilityError, type CapabilityHandler } from '../artifacts/runtime/dispatcher'
import {
  filesCapability,
  projectPathProblem,
  resolveInProject,
} from '../artifacts/runtime/files-capability'
import { renameWithRetry } from '../storage'

/** The id of the app's own folder, beside those the user picked. */
export const OWN_FOLDER = 'app'

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

export interface AppFolders {
  /** The folders the app's pages may reach now, its own first; none when the app is gone. */
  folders(id: string): AppFolder[]
  /** Told before a page writes a file of the app's own folder. */
  writing?(id: string, path: string): void
}

const fields = (args: unknown): Record<string, unknown> =>
  typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}

/** The folder a request names by its id, the app's own when it names none. */
export function requestedFolder(deps: AppFolders, id: string, args: unknown): AppFolder {
  const named = fields(args).folder ?? OWN_FOLDER
  const folder = deps.folders(id).find((one) => one.id === named)
  if (!folder) throw new CapabilityError('not_found', 'The app may not reach that folder.')
  return folder
}

export function appFilesCapability(
  deps: AppFolders,
  platform: Platform = process.platform as Platform,
): CapabilityHandler {
  const inner = filesCapability(platform)
  return {
    name: 'files',
    consent: true,
    ops: [...inner.ops, 'folders'],
    async call(ctx, op, args) {
      if (op === 'folders') return deps.folders(ctx.artifactId)
      const folder = requestedFolder(deps, ctx.artifactId, args)
      return inner.call({ ...ctx, project: folder.path }, op, args)
    },
  }
}

export function appFilesWriteCapability(
  deps: AppFolders,
  platform: Platform = process.platform as Platform,
): CapabilityHandler {
  return {
    name: 'files_write',
    consent: true,
    ops: ['write'],
    async call(ctx, op, args) {
      if (op !== 'write') throw new CapabilityError('unsupported', `files_write has no ${op}.`)
      const o = fields(args)
      if (typeof o.path !== 'string') throw new CapabilityError('invalid', 'path must be text.')
      let bytes: Buffer
      if (typeof o.text === 'string') bytes = Buffer.from(o.text, 'utf8')
      else if (typeof o.base64 === 'string' && BASE64.test(o.base64)) {
        bytes = Buffer.from(o.base64, 'base64')
      } else throw new CapabilityError('invalid', 'The content must be text or bytes.')
      const folder = requestedFolder(deps, ctx.artifactId, args)
      const wanted = o.path.replace(/^\.\/+/, '')
      // What the app may do is the user's and its maker's to change, not its pages'.
      if (folder.id === OWN_FOLDER && wanted.toLowerCase() === APP_MANIFEST) {
        throw new CapabilityError('not_allowed', `Pages may not write ${APP_MANIFEST}.`)
      }
      if (folder.id === OWN_FOLDER) deps.writing?.(ctx.artifactId, wanted)
      await writeInside(folder.path, wanted, bytes, platform)
      return { path: wanted, size: bytes.length }
    },
  }
}

/** Writes a file of `root`, whole or not at all, making the folders it lies in. */
export async function writeInside(
  root: string,
  wanted: string,
  bytes: Uint8Array,
  platform: Platform,
): Promise<void> {
  const problem = wanted === '' ? 'is empty' : projectPathProblem(wanted)
  if (problem) throw new CapabilityError('invalid', `The path ${problem}.`)
  const segments = wanted.split('/')
  const name = segments.pop()!
  const outside = new CapabilityError('not_found', `${wanted} cannot be written.`)
  // Folder by folder, each checked once its links are followed, before anything is made in it.
  let under = ''
  let real = (await resolveInProject(root, '', platform))?.real
  if (real === undefined) throw outside
  for (const segment of segments) {
    under = under === '' ? segment : `${under}/${segment}`
    try {
      await mkdir(path.join(real, segment))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw outside
    }
    const found = await resolveInProject(root, under, platform)
    if (!found || !(await lstat(found.real)).isDirectory()) throw outside
    real = found.real
  }
  const target = path.join(real, name)
  const there = await lstat(target).catch(() => null)
  // A link's target may be anywhere, so it is neither followed nor replaced.
  if (there && !there.isFile()) throw outside
  const partial = path.join(real, `.${randomBytes(8).toString('hex')}.partial`)
  try {
    const handle = await open(partial, 'wx', there ? there.mode & 0o777 : 0o666)
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await renameWithRetry(partial, target)
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {})
    throw new CapabilityError('failed', `${wanted} cannot be written: ${(error as Error).message}`)
  }
}
