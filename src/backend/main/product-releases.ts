// This app's own releases on GitHub: which is the latest, and its disk image for this Mac. They
// carry no update files signed with Kettu's key, so nothing here goes through electron-updater: a
// check only reads the list, and Update opens what it downloaded for the user to install.

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import {
  compareReleaseVersions,
  isProductRelease,
  PRODUCT_RELEASES_API_URL,
  RELEASES_URL,
} from '@shared/updates'
import { readBody } from '../../common/node/read-body'
import { t } from './i18n'

const CHECK_TIMEOUT_MS = 15_000
const STALL_MS = 60_000
const MAX_LIST = 2 * 1024 * 1024
// A name from the release becomes a path, so it holds nothing but a plain name.
const FILE_NAME = /^[A-Za-z0-9._-]+$/
const DIGEST = /^sha256:([0-9a-f]{64})$/

export type Fetch = (url: string, init: RequestInit) => Promise<Response>

export interface ReleaseFile {
  name: string
  url: string
  sha256: string
}

export interface ProductRelease {
  version: string
  notes: string
  publishedAt: string | null
  files: ReleaseFile[]
}

/** The files GitHub lists for a release, each at its own address there and with its checksum. */
function releaseFiles(assets: unknown, version: string): ReleaseFile[] {
  if (!Array.isArray(assets)) return []
  return assets.flatMap((asset: Record<string, unknown> | null) => {
    const { name, browser_download_url: url, digest } = asset ?? {}
    if (typeof name !== 'string' || !FILE_NAME.test(name)) return []
    const sha256 = typeof digest === 'string' ? DIGEST.exec(digest)?.[1] : undefined
    if (!sha256 || url !== `${RELEASES_URL}/download/${version}/${name}`) return []
    return [{ name, url, sha256 }]
  })
}

/** The newest release in GitHub's list, without drafts, previews and names that are no day. */
export function newestRelease(list: unknown): ProductRelease | null {
  if (!Array.isArray(list)) throw new Error(t('updater.releasesInvalid'))
  let newest: ProductRelease | null = null
  for (const item of list as (Record<string, unknown> | null)[]) {
    const version = item?.tag_name
    if (typeof version !== 'string' || !isProductRelease(version)) continue
    if (item?.draft === true || item?.prerelease === true) continue
    if (newest && compareReleaseVersions(version, newest.version) <= 0) continue
    newest = {
      version,
      notes: typeof item?.body === 'string' ? item.body : '',
      publishedAt: typeof item?.published_at === 'string' ? item.published_at : null,
      files: releaseFiles(item?.assets, version),
    }
  }
  return newest
}

/** Asks GitHub for the newest release, or null while there is none. */
export async function latestRelease(
  fetcher: Fetch,
  userAgent: string,
): Promise<ProductRelease | null> {
  let body: Buffer | null
  try {
    const response = await fetcher(`${PRODUCT_RELEASES_API_URL}?per_page=20`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': userAgent,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    })
    if (!response.ok) {
      void response.body?.cancel()
      throw new Error(t('updater.releasesHttpError', { status: response.status }))
    }
    body = await readBody(response, MAX_LIST)
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(t('updater.releasesTimeout'), { cause: error })
    }
    throw error
  }
  let list: unknown = null
  try {
    if (body) list = JSON.parse(body.toString('utf8'))
  } catch {
    // Said below, as for any answer that is no list.
  }
  return newestRelease(list)
}

/** The release's disk image for this Mac, or null. */
export function diskImageOf(release: ProductRelease, arch: string): ReleaseFile | null {
  return release.files.find((file) => file.name.endsWith(`-${arch}.dmg`)) ?? null
}

async function sha256Of(file: string): Promise<string | null> {
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return hash.digest('hex')
}

/**
 * Downloads one file of a release into `folder`, in place of the ones kept there, and resolves with
 * its path once its checksum matched. One kept from an earlier click is used again.
 */
export async function downloadReleaseFile(options: {
  file: ReleaseFile
  folder: string
  fetch: Fetch
  userAgent: string
  signal: AbortSignal
  progress(percent: number): void
}): Promise<string> {
  const { file, folder, signal } = options
  await mkdir(folder, { recursive: true })
  for (const entry of await readdir(folder)) {
    if (entry !== file.name && /\.(?:dmg|part)$/.test(entry)) {
      await rm(join(folder, entry), { force: true })
    }
  }
  const final = join(folder, file.name)
  if ((await sha256Of(final)) === file.sha256) return final

  const stalled = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const watch = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => stalled.abort(), STALL_MS)
  }
  const stop = AbortSignal.any([signal, stalled.signal])
  const partial = `${final}.part`
  try {
    watch()
    const response = await options.fetch(file.url, {
      headers: { 'User-Agent': options.userAgent },
      signal: stop,
    })
    if (!response.ok || !response.body) {
      void response.body?.cancel()
      throw new Error(t('updater.releasesHttpError', { status: response.status }))
    }
    const total = Number(response.headers.get('content-length'))
    const hash = createHash('sha256')
    let received = 0
    await pipeline(
      Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          watch()
          hash.update(chunk)
          received += chunk.length
          if (total > 0) options.progress((received / total) * 100)
          yield chunk
        }
      },
      createWriteStream(partial),
      { signal: stop },
    )
    if (hash.digest('hex') !== file.sha256) throw new Error(t('updater.diskImageMismatch'))
    await rename(partial, final)
    return final
  } catch (error) {
    await rm(partial, { force: true })
    if (stalled.signal.aborted && !signal.aborted) {
      throw new Error(t('updater.stalled', { seconds: STALL_MS / 1000 }), { cause: error })
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}
