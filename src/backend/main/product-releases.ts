// This app's own releases on GitHub: which is the latest, and downloading a file of it. They carry
// no update files signed with Kettu's key, so nothing here goes through electron-updater: a file
// counts once its bytes match the checksum GitHub lists. product-install.ts installs it.

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'
import {
  latestRelease as newest,
  ReleasesError,
  type Fetch,
  type ProductRelease,
  type ReleaseFile,
} from '../../common/node/product-releases'
import { t } from './i18n'

export type { Fetch, ProductRelease, ReleaseFile } from '../../common/node/product-releases'

const STALL_MS = 60_000
/** GitHub's newest release, or null while there is none, with what went wrong in the user's language. */
export async function latestRelease(
  fetcher: Fetch,
  userAgent: string,
): Promise<ProductRelease | null> {
  try {
    return await newest(fetcher, userAgent)
  } catch (error) {
    if (!(error instanceof ReleasesError)) throw error
    const message =
      error.problem === 'http'
        ? t('updater.releasesHttpError', { status: error.status })
        : t(error.problem === 'timeout' ? 'updater.releasesTimeout' : 'updater.releasesInvalid')
    throw new Error(message, { cause: error })
  }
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
    if (entry !== file.name && /\.(?:dmg|exe|AppImage|part)$/.test(entry)) {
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
