// This app's own releases on GitHub: which is the latest, and downloading a file of it. They carry
// no update files signed with Kettu's key, so nothing here goes through electron-updater: a file
// counts once its bytes match the checksum GitHub lists. product-install.ts installs it.

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parallelBody } from '../../common/node/parallel-body'
import {
  latestRelease as newest,
  ReleasesError,
  type Fetch,
  type ProductRelease,
  type ReleaseFile,
} from '../../common/node/product-releases'
import { t } from './i18n'
import { evaluateRangeResponse } from './update-range-resume'

export type { Fetch, ProductRelease, ReleaseFile } from '../../common/node/product-releases'

const STALL_MS = 60_000
const MAX_BYTES = 1024 * 1024 * 1024

/** A fetch told which of a download's connections, counted from 0, the request goes on. */
export type DownloadFetch = (
  url: string,
  init: RequestInit,
  connection: number,
) => Promise<Response>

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
 * its path once its checksum matched. One kept from an earlier click is used again, and one that was
 * cut off goes on from where it stopped.
 */
export async function downloadReleaseFile(options: {
  file: ReleaseFile
  folder: string
  fetch: DownloadFetch
  userAgent: string
  signal: AbortSignal
  progress(percent: number): void
}): Promise<string> {
  const { file, folder, signal } = options
  const partialName = `${file.name}.part`
  await mkdir(folder, { recursive: true })
  for (const entry of await readdir(folder)) {
    if (
      entry !== file.name &&
      entry !== partialName &&
      /\.(?:dmg|exe|AppImage|part)$/.test(entry)
    ) {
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
  const partial = join(folder, partialName)
  const headers = { 'User-Agent': options.userAgent }
  try {
    watch()
    let start = await stat(partial).then(
      ({ size }) => size,
      () => 0,
    )
    const ask = async (): Promise<Response> => {
      const range = start > 0 ? { Range: `bytes=${start}-` } : undefined
      return options.fetch(file.url, { headers: { ...headers, ...range }, signal: stop }, 0)
    }
    let response = await ask()
    const judge = (): ReturnType<typeof evaluateRangeResponse> =>
      evaluateRangeResponse({
        status: response.status,
        sentRange: start > 0,
        expectedOffset: start,
        expectedTotal: null,
        contentRange: response.headers.get('content-range'),
        contentLength: response.headers.get('content-length'),
        etag: null,
        maxBytes: MAX_BYTES,
      })
    let answer = judge()
    if (answer.kind === 'retry_from_zero') {
      void response.body?.cancel()
      start = 0
      response = await ask()
      answer = judge()
    }
    if ((answer.kind !== 'full' && answer.kind !== 'append') || !response.body) {
      void response.body?.cancel()
      throw new Error(t('updater.releasesHttpError', { status: response.status }))
    }
    if (answer.kind === 'full') start = 0
    const { total } = answer
    const hash = createHash('sha256')
    if (start > 0) {
      for await (const chunk of createReadStream(partial)) hash.update(chunk as Buffer)
    }
    let arrived = start
    const body = parallelBody({
      response,
      start,
      total,
      url: file.url,
      headers,
      fetch: options.fetch,
      signal: stop,
      onBytes: (count) => {
        watch()
        arrived += count
        if (total) options.progress((arrived / total) * 100)
      },
    })
    await pipeline(
      body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          hash.update(chunk)
          yield chunk
        }
      },
      createWriteStream(partial, { flags: start > 0 ? 'a' : 'w' }),
      { signal: stop },
    )
    if (hash.digest('hex') !== file.sha256) {
      await rm(partial, { force: true })
      throw new Error(t('updater.diskImageMismatch'))
    }
    await rename(partial, final)
    return final
  } catch (error) {
    if (stalled.signal.aborted && !signal.aborted) {
      throw new Error(t('updater.stalled', { seconds: STALL_MS / 1000 }), { cause: error })
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}
